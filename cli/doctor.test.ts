import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRuntime } from '../agent/runtime.js';
import { MODELLO_MAGIC_GGML, MODELLO_MIN_BYTE } from '../core/audio/trascrivi.js';
import {
  inferenceChain,
  loadConfig,
  paths,
  saveConfig,
  writeSecret,
} from '../core/config/config.js';
import { recordCopied, recordDefaultCopyIntent } from '../core/config/defaults-drift.js';
import { linkId, writeLaneChainState } from '../core/config/provider-chain.js';
import { muffinWorkspace, WORKSPACE_ENV } from '../core/config/workspace.js';
import { type ControlServer, serveControlSocket } from '../core/gateway/control-socket.js';
import { GatewayLock } from '../core/gateway/lock.js';
import type { SupervisorProbes } from '../core/gateway/supervisor.js';
import {
  ConsolidationLog,
  type ConsolidationOutcome,
  type ConsolidationRun,
} from '../core/memory/consolidator.js';
import type { Embedder } from '../core/memory/embed.js';
import { MEMORY_SCHEMA } from '../core/memory/schema.js';
import { MemoryStore } from '../core/memory/store.js';
import { VectorIndex } from '../core/memory/vectors.js';
import { sealOwnerBinding } from '../core/rot/owner.js';
import { seal, sha256 } from '../core/rot/verify.js';
import { SandboxExecutor } from '../core/sandbox/executor.js';
import { JobFireStore } from '../core/scheduler/job-fires.js';
import type { StatoSuperficie } from '../core/surface/salute.js';
import { TurnStore } from '../core/turns/store.js';
import {
  AVVIO_TROPPO_LUNGO_MS,
  type Check,
  GUASTO_DOPO_MS,
  guastoDopoMsDaEnv,
  quantoDura,
  runDoctor,
  sandboxOkDetail,
} from './doctor.js';
import { runInit } from './init.js';

const modelloPlausibileBytes = (): Buffer => {
  const byte = Buffer.alloc(MODELLO_MIN_BYTE);
  byte.writeUInt32LE(MODELLO_MAGIC_GGML, 0);
  return byte;
};

/**
 * Doctor exists to say which of two indistinguishable states you are in.
 *
 * The cache dialect is the precedent: inferred from the endpoint, invisible to
 * the owner, and a wrong inference pays full input price on every turn in
 * silence. Where the permission matrix comes from is the same shape of fact —
 * the sealed file and the compiled fallback produce identical behaviour on a
 * default install, and the owner has no other way to learn which one answered.
 */

it.each([
  { refreshToken: 'refresh', level: 'ok', detail: 'will attempt to refresh', remedy: undefined },
  { refreshToken: '', level: 'fail', detail: 'expired', remedy: 'muffin chatgpt login' },
  // A valid token on an exhausted plan is not a usable model.
  {
    refreshToken: 'refresh',
    level: 'fail',
    detail: 'Plan usage limit reached',
    remedy: 'check https://chatgpt.com/settings/usage',
    planLimited: true,
  },
])(
  'ChatGPT doctor reports an expired or limited session with a $level result',
  async ({ refreshToken, level, detail, remedy, ...limit }) => {
    const planLimited = 'planLimited' in limit && limit.planLimited === true;
    const dir = home();
    const config = loadConfig(dir);
    saveConfig(
      {
        ...config,
        provider: {
          kind: 'openai-chatgpt',
          baseUrl: 'https://api.openai.com/v1',
          apiKeyRef: 'secret://chatgpt',
        },
      },
      dir,
    );
    const file = join(dir, 'secrets', 'chatgpt');
    writeFileSync(
      file,
      `${JSON.stringify({
        version: 1,
        hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
        activeProfileId: 'p1',
        profiles: [
          {
            id: 'p1',
            clientId: 'client',
            subject: 'subject-1',
            tokens: {
              accessToken: 'access',
              refreshToken,
              idToken: 'id',
              tokenType: 'Bearer',
              scopes: ['chatgpt.tokens.use.direct', 'offline_access', 'resource.invoke'],
              receivedAt: 1,
              idTokenReceivedAt: 1,
              expiresAt: planLimited ? Date.now() + 3_600_000 : 1,
              pendingIdentity: false,
            },
            ...(planLimited ? { planLimit: { at: 1 } } : {}),
          },
        ],
      })}\n`,
      { mode: 0o600 },
    );
    try {
      const c = await check(dir, 'ChatGPT');
      expect(c?.level).toBe(level);
      expect(c?.detail).toContain(detail);
      expect(c?.remedy).toBe(remedy);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'muffin-doctor-'));
  // The persistent secret store defaults to the *real* `~/.config`, so without
  // this every assertion about which backend answered would depend on whether
  // the person running the suite has migrated their own key. A test whose result
  // is a property of the developer's machine is not a test.
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
  runInit({ home: dir, apiKey: 'sk-never-called' });
  return dir;
}

afterEach(() => vi.unstubAllEnvs());

const check = async (dir: string, name: string): Promise<Check | undefined> =>
  (await runDoctor(dir)).checks.find((c) => c.name === name);

const checkWith = async (
  dir: string,
  name: string,
  options: Parameters<typeof runDoctor>[1],
): Promise<Check | undefined> =>
  (await runDoctor(dir, options)).checks.find((c) => c.name === name);

const writeOwnerProfile = (dir: string, file: string, model: string, raw?: string): void => {
  const d = join(dir, 'profiles');
  mkdirSync(d, { recursive: true });
  writeFileSync(
    join(d, file),
    raw ??
      JSON.stringify({
        schemaVersion: 1,
        name: file.replace(/\.json$/, ''),
        match: [model],
        maxToolsExposed: 20,
        maxToolCallsPerTurn: 50,
        thinking: 'off',
        sampling: 'deterministic',
        recovery: ['nudge'],
        notes: 'test owner profile',
      }),
  );
};

const checkWithModel = async (
  dir: string,
  model: string,
  name: string,
): Promise<Check | undefined> => {
  const configFile = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.models.main = model;
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  return check(dir, name);
};

describe('doctor names the source of the permission matrix', () => {
  it('says the sealed file when the sealed file spoke', async () => {
    const dir = home();
    const c = await check(dir, 'policy matrix');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('rot/policy.json');
    rmSync(dir, { recursive: true, force: true });
  });

  it('says fallback, with the reason, when the file could not be used', async () => {
    const dir = home();
    writeFileSync(join(paths(dir).rot, 'policy.json'), 'not json at all');
    const c = await check(dir, 'policy matrix');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('fallback');
    expect(c?.remedy).toBeTruthy();
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * ADR-0059 separated "dove gira il processo" da "dove un turno può scrivere":
 * il workspace è un fratello della casa, creato al primo `buildRuntime`. Fino
 * a questa slice nessuna delle due porte che l'owner guarda (un turno,
 * `muffin doctor`) diceva dove fosse — solo una riga di boot su stderr, che
 * finisce in `gateway.err` e in nessun posto che qualcuno legge.
 *
 * `describeWorkspace` (`core/config/workspace.ts`) non crea mai la cartella:
 * per questo "esiste già" e "non esiste ancora" restano due risposte diverse,
 * cosa che chiamare `resolveWorkspace` da una diagnosi non permetterebbe (crea
 * la cartella incondizionatamente).
 */
describe('doctor nomina il workspace di ADR-0059, mai la casa', () => {
  it("dice che non esiste ancora su un'installazione fresca, ma resta un ok — niente da fare qui", async () => {
    // Coordinatore, 03/09: un `warn` senza un'azione insegna a scorrere oltre
    // gli avvisi, ed è la regola che una slice mergiata oggi ha già fissato —
    // lead con la conseguenza e l'azione, mai un warn dove non c'è azione.
    // «si crea da sola» non è qualcosa che l'owner deve fare: resta un `ok`
    // con la nota dentro, non un `warn`.
    const dir = home();
    expect(existsSync(muffinWorkspace(dir))).toBe(false);
    const c = await check(dir, 'workspace');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain(muffinWorkspace(dir));
    expect(c?.detail).toContain('atterrano le scritture');
    expect(c?.detail).toContain('si crea da sola al primo turno che ci scrive');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('è ok, con lo stesso testo, una volta che il workspace esiste già', async () => {
    const dir = home();
    mkdirSync(muffinWorkspace(dir), { recursive: true });
    const c = await check(dir, 'workspace');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain(muffinWorkspace(dir));
    expect(c?.detail).toContain('atterrano le scritture');
    // Distinto dal caso "non esiste ancora": una volta creato non porta più
    // la nota su come si crea.
    expect(c?.detail).not.toContain('si crea da sola');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('dice che MUFFIN_WORKSPACE è stato ignorato, e perché, quando punta dentro la casa — questo resta un warn: è genuinamente suo da correggere', async () => {
    const dir = home();
    vi.stubEnv(WORKSPACE_ENV, dir);
    const c = await check(dir, 'workspace');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain(dir);
    expect(c?.detail).toContain(muffinWorkspace(dir));
    expect(c?.detail).toContain('ignorato');
    expect(c?.remedy).toContain(WORKSPACE_ENV);
    rmSync(dir, { recursive: true, force: true });
  });

  it('nomina esattamente il path che il runtime vero risolve, ok — stessa funzione di `resolveWorkspace`, non un secondo calcolo', async () => {
    // cwd = home forza il caso rilocalizzato: lo scenario misurato dall'ADR
    // (la unit del gateway fissa WorkingDirectory sulla casa). buildRuntime
    // crea davvero la cartella (resolveWorkspace fa mkdirSync), quindi qui
    // il check è 'ok' — non il ramo "non esiste ancora".
    const dir = home();
    const runtime = buildRuntime(dir, dir);
    const risolto = runtime.workspace;
    runtime.close();
    expect(risolto).toBe(muffinWorkspace(dir));

    const c = await check(dir, 'workspace');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain(risolto);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor distinguishes seal checking from OS write protection', () => {
  it('describes the default without directing the owner to change it', async () => {
    const dir = home();
    const c = await check(dir, 'root of trust mode');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('rot/');
    expect(c?.detail).toMatch(/ADR-0108|nessun sigillo/i);
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor names which profile the configured model resolves to', () => {
  it('is ok, naming the resolved profile, when nothing was dropped', async () => {
    const dir = home(); // cli/init.ts writes models.main = claude-sonnet-5
    const c = await check(dir, 'model profile');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toBe('claude-sonnet-5 -> frontier · shipped: frontier.json');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails and names the cost when the configured model falls back to conservative', async () => {
    // D3 + D4 (judge, 2026-08-13): `profile.ts:109` and ADR-0037 both say a
    // stale profile is "nominato in `doctor`" — false until this test: the
    // problems used to reach only `bootLines` (stderr at boot), which
    // `doctor` never ran. A `profilesDir` stands in for `agent/profiles/`
    // here so the test never touches the real shipped files — another agent
    // in this worktree is concurrently editing unrelated ones.
    const dir = home();
    const profilesDir = mkdtempSync(join(tmpdir(), 'muffin-doctor-profiles-'));
    writeFileSync(
      join(profilesDir, 'frontier.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'frontier',
        match: ['*claude-sonnet-5*'],
        maxToolsExposed: 24,
        maxToolCallsPerTurn: 30,
        thinking: 'allowed', // stale, pre-ADR-0037 vocabulary — dropped at the boundary
        sampling: 'model-default',
        recovery: ['nudge', 'retryOnce'],
        notes: '',
      }),
    );
    const report = await runDoctor(dir, { profilesDir });
    const c = report.checks.find((x) => x.name === 'model profile');

    expect(c?.level).toBe('fail');
    expect(c?.detail).toContain('frontier.json'); // which file
    expect(c?.detail).toContain('thinking'); // which field (D4 half 1: the zod path)
    expect(c?.detail).toContain('claude-sonnet-5'); // which configured model paid for it
    expect(c?.detail).toContain('conservativo');
    // The cost, not just the fact (D4 half 2): the fallback's own numbers,
    // named — not merely "something changed".
    expect(c?.detail).toContain('sampling deterministic');
    expect(c?.detail).toContain('tool caricati per pertinenza');
    expect(c?.detail).not.toContain('tool esposti');
    expect(c?.detail).toContain('15 call/turno');
    expect(report.exitCode).toBe(2);

    rmSync(dir, { recursive: true, force: true });
    rmSync(profilesDir, { recursive: true, force: true });
  });

  it('warns without failing when a problem fires but the configured model is unaffected', async () => {
    // A dropped profile that the owner's actual model never would have
    // matched is still worth a line — just not a `fail`: nothing this owner
    // runs today is degraded by it.
    const dir = home();
    const profilesDir = mkdtempSync(join(tmpdir(), 'muffin-doctor-profiles-'));
    writeFileSync(
      join(profilesDir, 'frontier.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'frontier',
        match: ['*claude-sonnet-5*'],
        maxToolsExposed: 24,
        maxToolCallsPerTurn: 30,
        thinking: 'adaptive',
        sampling: 'model-default',
        recovery: ['nudge', 'retryOnce'],
        notes: '',
      }),
    );
    writeFileSync(
      join(profilesDir, 'consumer-local.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'consumer-local',
        match: ['*gemma*'],
        maxToolsExposed: 10,
        maxToolCallsPerTurn: 15,
        thinking: 'allowed', // stale — this file is dropped, frontier is not
        recovery: [],
        notes: '',
      }),
    );
    const report = await runDoctor(dir, { profilesDir });
    const c = report.checks.find((x) => x.name === 'model profile');

    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('consumer-local.json');
    expect(c?.detail).toContain('claude-sonnet-5 risolve comunque su "frontier"');
    expect(report.exitCode).toBeLessThan(2);

    rmSync(dir, { recursive: true, force: true });
    rmSync(profilesDir, { recursive: true, force: true });
  });
});

describe('doctor names whether the reasoning setting can reach the endpoint (#789)', () => {
  const selfHosted = (over: {
    thinking?: 'off' | 'medium';
    reasoningDialect?: 'reasoning_effort';
  }): string => {
    const dir = home();
    const config = loadConfig(dir);
    saveConfig(
      {
        ...config,
        provider: {
          kind: 'openai-compat',
          apiKeyRef: config.provider.apiKeyRef,
          baseUrl: 'https://vllm.example.test/v1',
          ...(over.reasoningDialect ? { reasoningDialect: over.reasoningDialect } : {}),
        },
        ...(over.thinking ? { thinking: over.thinking } : {}),
      },
      dir,
    );
    return dir;
  };

  it('says nothing when nothing is configured: the server decides, and that is not news', async () => {
    const dir = selfHosted({});
    expect(await check(dir, 'reasoning')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns when a level or off is set on an endpoint that neither is OpenRouter nor declares a dialect', async () => {
    for (const thinking of ['medium', 'off'] as const) {
      const dir = selfHosted({ thinking });
      const c = await check(dir, 'reasoning');
      expect(c?.level).toBe('warn');
      expect(c?.detail).toContain(`thinking ${thinking}`);
      expect(c?.remedy).toContain('reasoningDialect');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is ok, naming the dialect, once the owner declared it', async () => {
    const dir = selfHosted({ thinking: 'medium', reasoningDialect: 'reasoning_effort' });
    const c = await check(dir, 'reasoning');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('thinking medium');
    expect(c?.detail).toContain('reasoning_effort');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor runs the root-of-trust readers invariant', () => {
  it('passes on a fresh install', async () => {
    const dir = home();
    expect((await check(dir, 'rot readers'))?.level).toBe('ok');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails, and exits non-zero, on a sealed file nothing reads', async () => {
    // The wiring half: an invariant that runs nowhere is the defect examining
    // itself. Asserted on the exit code too, because a check that only prints
    // is a check a script can ignore.
    const dir = home();
    writeFileSync(join(paths(dir).rot, 'decorative.json'), '{"binding":true}\n');
    seal(dir, '1', new Date());
    const report = await runDoctor(dir);
    const c = report.checks.find((x) => x.name === 'rot readers');
    expect(c?.level).toBe('fail');
    expect(c?.detail).toContain('decorative.json');
    expect(report.exitCode).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor reads undelivered turns — D3 (judge, PR #42)', () => {
  /**
   * `TurnStore.undelivered()` had zero callers and zero tests before this:
   * B8's own guarantee ("un job che dice inviato è arrivato") was checkable
   * in principle and unchecked in practice. This is the wiring test —
   * `runDoctor` is the real production entry point, not `undelivered()`
   * called directly, so it proves the mechanism is reached rather than only
   * that its logic is correct.
   */
  it('warns, naming the count and the oldest, when a done turn never settled its delivery', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    const counters = {
      iterations: 1,
      recoveriesUsed: 0,
      transportRetriesLeft: 3,
      truncationsUsed: 0,
      toolCallsMade: 0,
      nudgedForCompletion: false,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      spentUsd: 0,
      resumes: 0,
      contextBuilt: false,
    };
    // A turn created with a `replyTo` starts `delivery: 'pending'`
    // (core/turns/store.ts `create`) — exactly what a process dying between
    // "the answer is ready" and "the surface confirmed it went out" leaves
    // behind, since nothing but a settled delivery ever moves it off `pending`.
    const undelivered = store.create({
      id: 'turn-undelivered-1',
      principal: { kind: 'owner', connector: 'telegram', externalId: '1' },
      tenant: 'host',
      surface: 'telegram',
      sessionId: 'sess-1',
      model: 't',
      messages: [],
      taint: 0,
      counters,
      replyTo: { chatId: 1, messageId: 1 },
    });
    store.finish(
      'turn-undelivered-1',
      { outcome: 'answered', messages: [], taint: 0, counters },
      undelivered.claimToken,
    );
    db.close();

    const c = await check(dir, 'consegne');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('1 turni');
    expect(c?.detail).toContain('turn-undeliv'); // TurnRecord.id.slice(0, 12)
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok, naming none missing, when every delivered turn actually settled', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    const counters = {
      iterations: 1,
      recoveriesUsed: 0,
      transportRetriesLeft: 3,
      truncationsUsed: 0,
      toolCallsMade: 0,
      nudgedForCompletion: false,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      spentUsd: 0,
      resumes: 0,
      contextBuilt: false,
    };
    const settled = store.create({
      id: 'turn-settled-1',
      principal: { kind: 'owner', connector: 'telegram', externalId: '1' },
      tenant: 'host',
      surface: 'telegram',
      sessionId: 'sess-1',
      model: 't',
      messages: [],
      taint: 0,
      counters,
      replyTo: { chatId: 1, messageId: 1 },
    });
    store.finish(
      'turn-settled-1',
      { outcome: 'answered', messages: [], taint: 0, counters },
      settled.claimToken,
    );
    store.delivered('turn-settled-1', 'sent'); // the settlement `Scheduler.settle` writes in production
    db.close();

    const c = await check(dir, 'consegne');
    expect(c?.level).toBe('ok');
    rmSync(dir, { recursive: true, force: true });
  });

  it('says nothing at all on a fresh install — no turns table yet, not a fabricated "ok"', async () => {
    // Same posture as the 'turni' check right above this one in doctor.ts: an
    // absent table means no turn has ever run here, which is the correct
    // state on day one, not a second thing to report alongside it.
    const dir = home();
    expect(await check(dir, 'consegne')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor consegne distinguishes silent receipts — #844', () => {
  /**
   * #598 S4 leaves `turns.delivery = pending` on a silent-settled turn by
   * design, so without the `job_fires.silent` read the `consegne` check warns
   * about an intentional silence. These are wiring tests through `runDoctor`
   * (same posture as D3 above): a silent fire receipt must never warn, a
   * genuine miss must warn exactly as today, and a settled-but-not-silent
   * fire (the empty-text branch shape) must keep warning.
   */
  const counters844 = {
    iterations: 1,
    recoveriesUsed: 0,
    transportRetriesLeft: 3,
    truncationsUsed: 0,
    toolCallsMade: 0,
    nudgedForCompletion: false,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: false,
  };

  function donePendingTurn(store: TurnStore, id: string): void {
    const created = store.create({
      id,
      principal: { kind: 'owner', connector: 'telegram', externalId: '1' },
      tenant: 'host',
      surface: 'telegram',
      sessionId: 'sess-844',
      model: 't',
      messages: [],
      taint: 0,
      counters: counters844,
      replyTo: { chatId: 1, messageId: 1 },
    });
    store.finish(
      id,
      { outcome: 'answered', messages: [], taint: 0, counters: counters844 },
      created.claimToken,
    );
  }

  it('a silent-settled turn alone reads ok with an informative line, never warn', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    const fires = new JobFireStore(db);
    donePendingTurn(store, 'turn-844-sil-01');
    // Production shape (`agent/scheduler-run.ts` + S4 branch): the occurrence
    // is claimed, bound to the turn, and settled with the silent receipt.
    fires.claim('job-844-silent', '2026-10-04T10:00:00.000Z');
    fires.bind('job-844-silent', '2026-10-04T10:00:00.000Z', 'turn-844-sil-01');
    fires.settle('job-844-silent', '2026-10-04T10:00:00.000Z', { silent: true });
    db.close();

    const c = await check(dir, 'consegne');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('ricevuta silenziosa');
    rmSync(dir, { recursive: true, force: true });
  });

  it('silent + genuine: the warning names only the genuine turn', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    const fires = new JobFireStore(db);
    donePendingTurn(store, 'turn-844-sil-02');
    fires.claim('job-844-silent', '2026-10-04T10:00:00.000Z');
    fires.bind('job-844-silent', '2026-10-04T10:00:00.000Z', 'turn-844-sil-02');
    fires.settle('job-844-silent', '2026-10-04T10:00:00.000Z', { silent: true });
    // Genuinely undelivered: done + pending, no silent fire anywhere near it.
    donePendingTurn(store, 'turn-844-gen-01');
    db.close();

    const c = await check(dir, 'consegne');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('1 turni');
    expect(c?.detail).toContain('turn-844-gen'); // genuine slice(0, 12)
    expect(c?.detail).not.toContain('turn-844-sil'); // silent never named
    rmSync(dir, { recursive: true, force: true });
  });

  it('a settled-but-not-silent fire still warns — empty-text branch unchanged', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    const fires = new JobFireStore(db);
    // Same durable shape as the empty-text branch in
    // `core/scheduler/scheduler.ts`: occurrence settled, schedule advanced,
    // turn row untouched (`pending`) — but no silent receipt (`silent = 0`).
    donePendingTurn(store, 'turn-844-empty-01');
    fires.claim('job-844-empty', '2026-10-04T11:00:00.000Z');
    fires.bind('job-844-empty', '2026-10-04T11:00:00.000Z', 'turn-844-empty-01');
    fires.settle('job-844-empty', '2026-10-04T11:00:00.000Z');
    db.close();

    const c = await check(dir, 'consegne');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('turn-844-emp');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor names the spend cap and where it came from', () => {
  it('says the sealed file, with the numbers', async () => {
    // Same class of invisible fact as the matrix above, and worse in
    // consequence: `rot/budgets.json` and `config.json` carried identical caps
    // for months, so nothing anywhere distinguished "the seal holds the cap"
    // from "the seal holds a copy of the cap".
    const dir = home();
    const c = await check(dir, 'tetto di spesa');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('rot/budgets.json');
    expect(c?.detail).toContain('80');
    rmSync(dir, { recursive: true, force: true });
  });

  it('names declared unmetered endpoints with their sealed source (#499)', async () => {
    const dir = home();
    const file = join(paths(dir).rot, 'budgets.json');
    const budgets = JSON.parse(readFileSync(file, 'utf8'));
    budgets.unmetered = [{ host: '192.168.1.10', port: 8080, note: 'GPU LAN' }];
    writeFileSync(file, `${JSON.stringify(budgets, null, 2)}\n`);
    seal(dir, '1', new Date());
    const c = await check(dir, 'endpoint non conteggiati');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('192.168.1.10:8080');
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns when the unmetered section is malformed, metering instead (#499)', async () => {
    const dir = home();
    const file = join(paths(dir).rot, 'budgets.json');
    const budgets = JSON.parse(readFileSync(file, 'utf8'));
    budgets.unmetered = 'all';
    writeFileSync(file, `${JSON.stringify(budgets, null, 2)}\n`);
    seal(dir, '1', new Date());
    const c = await check(dir, 'endpoint non conteggiati');
    expect(c?.level).toBe('warn');
    expect(c?.remedy).toMatch(/riavvia|muffin migrate|nessun sigillo/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('names an owner-resolved profile with its file, not as a silent default (#764)', async () => {
    // The green lie this kills: an owner model falling to the conservative
    // floor read as healthy (`model -> conservative`, no why). Now the source
    // is on the line.
    const dir = home();
    writeOwnerProfile(dir, 'owner-lan.json', 'my-lan-model');
    const c = await checkWithModel(dir, 'my-lan-model', 'model profile');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('owner-lan');
    expect(c?.detail).toContain('owner: owner-lan.json');
    rmSync(dir, { recursive: true, force: true });
  });

  it('names a shipped resolution with its file (#764)', async () => {
    const dir = home();
    const c = await checkWithModel(dir, 'qwen3.8-27b', 'model profile');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('shipped: consumer-qwen3.json');
    rmSync(dir, { recursive: true, force: true });
  });

  it('says why a model lands on the floor instead of printing a green default (#764)', async () => {
    const dir = home();
    const c = await checkWithModel(dir, 'model-that-matches-nothing', 'model profile');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('conservative');
    expect(c?.detail).toContain('nessun profilo matcha');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails, naming the home directory, when the only owner file is broken (#764)', async () => {
    // D4: a problem fired AND the model landed on the floor. The remedy must
    // name the home profiles dir, not the release tree.
    const dir = home();
    writeOwnerProfile(dir, 'broken.json', 'my-lan-model', '{ not json');
    const c = await checkWithModel(dir, 'my-lan-model', 'model profile');
    expect(c?.level).toBe('fail');
    expect(c?.detail).toContain('broken.json');
    expect(c?.remedy).toContain(join(dir, 'profiles'));
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns (not fails) when a broken owner file coexists with a valid resolution (#764)', async () => {
    const dir = home();
    writeOwnerProfile(dir, 'owner-lan.json', 'my-lan-model');
    writeOwnerProfile(dir, 'broken.json', 'my-lan-model', '{ not json');
    const c = await checkWithModel(dir, 'my-lan-model', 'model profile');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('owner-lan');
    expect(c?.detail).toContain('broken.json');
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns, with the reason, when the compiled floor is what answered', async () => {
    const dir = home();
    writeFileSync(join(paths(dir).rot, 'budgets.json'), 'not json at all');
    const c = await check(dir, 'tetto di spesa');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('compilati');
    expect(c?.remedy).toContain('`muffin migrate`');
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a config still carrying the old cap, instead of migrating in silence', async () => {
    const dir = home();
    const file = paths(dir).config;
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.schemaVersion = 1;
    config.budget = { monthlyUsd: 500, perTenantDailyUsd: 9 };
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    const c = await check(dir, 'config migrata');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('monthlyUsd 500');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor names which secret store answered', () => {
  it('reports a missing independent light credential without borrowing the main key', async () => {
    const dir = home();
    const config = loadConfig(dir);
    saveConfig(
      {
        ...config,
        lightProvider: {
          kind: 'openai-compat',
          baseUrl: 'https://light.invalid/v1',
          apiKeyRef: 'secret://missing_light_fixture',
        },
      },
      dir,
    );
    try {
      expect((await check(dir, 'api key'))?.level).toBe('ok');
      const light = await check(dir, 'api key (light)');
      expect(light?.level).toBe('fail');
      expect(light?.detail).toContain('missing_light_fixture');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('names the backend and the path, so a chain is never silent', async () => {
    const dir = home();
    const c = await check(dir, 'api key');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('home');
    expect(c?.detail).toContain(
      join(
        paths(dir).secrets,
        (loadConfig(dir).provider.apiKeyRef ?? '').slice('secret://'.length),
      ),
    );
    // Never the value. The check counts characters precisely so it does not
    // have to print any of them.
    expect(c?.detail).not.toContain('sk-never-called');
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns when a second copy exists, because the losing one looks identical', async () => {
    // The failure this exists for: an owner migrates the key to the persistent
    // store, the old copy in the home keeps answering, and every symptom of a
    // successful migration is present.
    const dir = home();
    writeSecret(
      (loadConfig(dir).provider.apiKeyRef ?? '').slice('secret://'.length),
      'sk-never-called',
      dir,
      'persistent',
    );
    const c = await check(dir, 'api key');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('non viene mai usata');
    expect(c?.remedy).toBeTruthy();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor names the memory questions waiting on the owner', () => {
  /**
   * The one memory state that cannot resolve itself. A judge `review` verdict
   * leaves **both** beliefs current on purpose — the system refuses to guess —
   * so recall keeps returning both and nothing in the lane will ever choose.
   * Before this, the register had no reader anywhere in production: the rows
   * accumulated and the only number that surfaced was a total over every row
   * ever written, which on an append-only table only grows.
   *
   * Silent when there is nothing open, because a line that fires on the empty
   * case is the firehose ADR-0028 exists to prevent, smaller.
   */
  const seedContradiction = (dir: string): void => {
    const db = new DatabaseCtor(paths(dir).db);
    const store = new MemoryStore(db);
    const episodeId = store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'il commercialista ora è Lucia',
      trustTier: 0,
      createdAt: '2026-08-13T10:00:00Z',
    });
    const subjectId = store.upsertEntity('host', 'owner', 'person', '2026-08-13T10:00:00Z');
    const believe = (object: string, at: string) =>
      store.addFact({
        tenantId: 'host',
        subjectId,
        predicate: 'accountant',
        objectValue: object,
        episodeId,
        trustTier: 0,
        confidence: 0.9,
        extractionV: 1,
        recordedAt: at,
      });
    store.recordReview({
      tenantId: 'host',
      kind: 'contradiction',
      existingFactId: believe('Marco', '2026-06-01T10:00:00Z'),
      incomingFactId: believe('Lucia', '2026-08-13T10:00:00Z'),
      detail: 'nessuna delle due frasi dice quando',
      createdAt: '2026-08-13T10:00:01Z',
    });
    db.close();
  };

  it('says nothing on an install with no open question', async () => {
    const dir = home();
    expect(await check(dir, 'memoria da decidere')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns, with the command that answers it, when one is open', async () => {
    const dir = home();
    seedContradiction(dir);
    const c = await check(dir, 'memoria da decidere');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('1 contraddizioni');
    expect(c?.remedy).toContain('muffin memory review');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor names turns whose answer has nowhere to go', () => {
  /**
   * D2, judge round 2: `LaneEvent.undeliverable` was emitted but reached only
   * the stderr of whichever process resumed the turn — invisible to `doctor`,
   * which opens its own handle on the same database and never saw the event.
   * `agent/turn-lane.ts` now writes `delivery = 'undeliverable'` on the row
   * itself, which is what this check reads back. The mutation that proves it
   * is load-bearing: deleting that write leaves this warn permanently absent.
   */
  const seedUndeliverable = (dir: string): void => {
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    store.create({
      id: 'turn-undeliverable',
      principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
      tenant: 'host',
      surface: 'telegram',
      sessionId: 's1',
      model: 'claude-opus-5',
      messages: [],
      taint: 0,
      counters: {
        iterations: 0,
        recoveriesUsed: 0,
        transportRetriesLeft: 2,
        truncationsUsed: 0,
        toolCallsMade: 0,
        nudgedForCompletion: false,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        spentUsd: 0,
        resumes: 0,
        contextBuilt: false,
      },
    });
    store.delivered('turn-undeliverable', 'undeliverable');
    db.close();
  };

  it('says nothing on an install where every answer had somewhere to go', async () => {
    const dir = home();
    expect(await check(dir, 'turni senza indirizzo')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns, and names the count, when one is stranded', async () => {
    const dir = home();
    seedUndeliverable(dir);
    const c = await check(dir, 'turni senza indirizzo');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('1 turni con risposta senza indirizzo');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor names continuable leases awaiting the owner', () => {
  const seedContinuable = (dir: string): void => {
    const db = new DatabaseCtor(paths(dir).db);
    const store = new TurnStore(db);
    const created = store.create({
      id: 'turn-continuabile',
      principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
      tenant: 'host',
      surface: 'telegram',
      sessionId: 's1',
      model: 'claude-opus-5',
      messages: [],
      taint: 0,
      counters: {
        iterations: 3,
        recoveriesUsed: 5,
        transportRetriesLeft: 7,
        truncationsUsed: 0,
        toolCallsMade: 2,
        nudgedForCompletion: false,
        usage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        spentUsd: 0,
        resumes: 0,
        contextBuilt: true,
        activeModelMs: 0,
      },
    });
    expect(
      store.releaseContinuable(
        'turn-continuabile',
        {
          messages: [],
          taint: 0,
          counters: {
            iterations: 3,
            recoveriesUsed: 5,
            transportRetriesLeft: 7,
            truncationsUsed: 0,
            toolCallsMade: 2,
            nudgedForCompletion: false,
            usage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            spentUsd: 0,
            resumes: 0,
            contextBuilt: true,
            activeModelMs: 0,
          },
          reason: { class: 'provider_empty', lease: 0, at: '2026-09-18T17:14:09.000Z' },
        },
        created.claimToken,
      ),
    ).toBe(true);
    db.close();
  };

  it('says nothing when no lease is awaiting continuation', async () => {
    const dir = home();
    expect(await check(dir, 'turni continuabili')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('names the count and the way back when one is', async () => {
    const dir = home();
    seedContinuable(dir);
    const c = await check(dir, 'turni continuabili');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('1 lease esaurite');
    expect(c?.detail).toContain('muffin resume');
    rmSync(dir, { recursive: true, force: true });
  });

  it('splits the rows the chat resolver can no longer reach', async () => {
    const dir = home();
    seedContinuable(dir);
    const db = new DatabaseCtor(paths(dir).db);
    db.prepare(`UPDATE turns SET updated_at = ? WHERE id = 'turn-continuabile'`).run(
      new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    );
    db.close();
    const c = await check(dir, 'turni continuabili');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('1 oltre la finestra di ripresa');
    expect(c?.detail).toContain('nessuna riprendibile in chat');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor tells the four consolidation outcomes apart', () => {
  // Seed persisted summaries: they record the outcome and counts, not the stage
  // that produced an error.
  const seedRun = (
    dir: string,
    outcome: ConsolidationOutcome,
    errors = 0,
    over: Partial<ConsolidationRun> = {},
  ): void => {
    const db = new DatabaseCtor(paths(dir).db);
    new ConsolidationLog(db).record({
      ranAt: new Date('2026-08-15T09:00:00Z'),
      trigger: 'idle',
      outcome,
      episodes: 12,
      facts: 3,
      superseded: 0,
      indexed: 4,
      review: 0,
      errors,
      ms: 8_000,
      merged: 0,
      ...over,
    });
    db.close();
  };

  it('is ok, with the numbers, on a clean run', async () => {
    const dir = home();
    seedRun(dir, 'ran');
    const report = await runDoctor(dir);
    const c = report.checks.find((x) => x.name === 'consolidamento');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('/ran');
    expect(c?.detail).toContain('12 episodi');
    expect(c?.detail).toContain('3 fatti');
    expect(c?.detail).toContain('4 indicizzati');
    expect(c?.detail).not.toContain('nel batch');
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns with the aggregate error count', async () => {
    const dir = home();
    seedRun(dir, 'ran', 4);
    const report = await runDoctor(dir);
    const c = report.checks.find((x) => x.name === 'consolidamento');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('4 errori nel batch (fase non registrata)');
    expect(c?.detail).toContain('12 episodi');

    rmSync(dir, { recursive: true, force: true });
  });

  it.each([0, 2])(
    'reports a batch error without diagnosing a failed extraction (%i indexed)',
    async (indexed) => {
      // Indexing alone can fail after an extraction that yields no facts, even
      // after some of the backlog has already been indexed.
      const dir = home();
      seedRun(dir, 'ran', 1, { episodes: 1, facts: 0, indexed });
      const c = await check(dir, 'consolidamento');
      expect(c?.level).toBe('warn');
      expect(c?.detail).toContain('1 episodio');
      expect(c?.detail).toContain('0 fatti');
      expect(c?.detail).toContain(`${indexed} indicizzati`);
      expect(c?.detail).toContain('1 errore nel batch (fase non registrata)');
      expect(c?.detail).not.toMatch(/fallit|riprov|andato a vuoto/);
      expect(c?.remedy).toBeUndefined();
      rmSync(dir, { recursive: true, force: true });
    },
  );

  it('reports a batch error without hiding a stored fact', async () => {
    // A sweep error can be recorded after a new fact has already been stored.
    const dir = home();
    seedRun(dir, 'ran', 1, { episodes: 1, facts: 1 });
    const c = await check(dir, 'consolidamento');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('1 fatto');
    expect(c?.detail).toContain('1 errore nel batch');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails on a run that threw and points to its logs', async () => {
    const dir = home();
    seedRun(dir, 'error', 1, { episodes: 0, facts: 0, indexed: 0 });
    const report = await runDoctor(dir);
    const c = report.checks.find((x) => x.name === 'consolidamento');
    expect(c?.level).toBe('fail');
    expect(c?.detail).toContain('fallito');
    expect(c?.detail).toContain('1 errore nel batch');
    expect(c?.remedy).toContain('log');
    expect(c?.remedy).not.toContain('memory extract');
    expect(report.exitCode).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns, naming the cap, when the budget stopped the lane', async () => {
    const dir = home();
    seedRun(dir, 'budget', 0, { episodes: 0, facts: 0, indexed: 0 });
    const c = await check(dir, 'consolidamento');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('budget mensile esaurito');
    expect(c?.remedy).toMatch(/riavvia|muffin rot migrate|nessun sigillo/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok on a lock refusal, and says so — it is the guarantee working', async () => {
    // The lock refusal itself contributes an error before any work is attempted.
    const dir = home();
    seedRun(dir, 'busy', 1, { episodes: 0, facts: 0, indexed: 0 });
    const c = await check(dir, 'consolidamento');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('busy');
    expect(c?.detail).not.toContain('nel batch');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor asks whether a supervisor, not just a process, is behind the gateway', () => {
  // A1 (ADR-0035, owner's words): `readGateway` alone is true for a bare
  // `muffin gateway run` in a terminal, exactly the state that does not
  // survive a reboot or a logout. `unitFileExists` is always stubbed here —
  // never left to the real probe — because its default reads the *actual*
  // machine's `~/Library/LaunchAgents` or `~/.config/systemd/user`, and a
  // test whose result depends on whether the developer running it has ever
  // installed a real unit is not a test (this file's own header names the
  // same trap for XDG_CONFIG_HOME).

  it('warns with the install command when nothing is installed and no gateway runs', async () => {
    const dir = home();
    const report = await runDoctor(dir, { supervisorProbes: { unitFileExists: () => false } });
    const c = report.checks.find((x) => x.name === 'supervisore');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('non riparte da solo');
    expect(c?.remedy).toContain('gateway install --write');
    // Never the ceiling severity — a missing supervisor does not fail doctor.
    expect(report.exitCode).not.toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('names the live-but-unsupervised case when a gateway is actually running', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    // The same shape `readGateway` reads: a pid this process can truthfully
    // call `kill(pid, 0)` on — its own — is what makes the row a *live*
    // claim rather than a dead one.
    db.exec(
      `CREATE TABLE IF NOT EXISTS gateway_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER, taken_at TEXT, since TEXT, status TEXT)`,
    );
    db.prepare(
      `INSERT INTO gateway_lock (id, pid, taken_at, since, status) VALUES (1, ?, ?, ?, 'in attesa')`,
    ).run(process.pid, new Date().toISOString(), new Date().toISOString());
    db.close();

    const report = await runDoctor(dir, { supervisorProbes: { unitFileExists: () => false } });
    const gateway = report.checks.find((x) => x.name === 'gateway');
    const supervisor = report.checks.find((x) => x.name === 'supervisore');
    expect(gateway?.level).toBe('ok'); // sanity: the fixture really did register as a live gateway
    expect(supervisor?.level).toBe('warn');
    expect(supervisor?.detail).toContain('vive finché il terminale');
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports exited_at only when the process has actually left', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const lock = new GatewayLock(db, () => true);
    lock.claim(new Date(), 'in attesa', process.pid);
    db.prepare(`UPDATE gateway_lock SET exited_at = ?, exit_reason = ? WHERE id = 1`).run(
      '2026-11-14T12:00:00.000Z',
      'non-uscito',
    );
    db.close();

    const live = await runDoctor(dir, { supervisorProbes: { unitFileExists: () => false } });
    const liveGateway = live.checks.find((x) => x.name === 'gateway');
    expect(liveGateway?.level).toBe('ok');
    expect(liveGateway?.detail).not.toContain('non-uscito');

    const goneDb = new DatabaseCtor(paths(dir).db);
    goneDb.prepare(`UPDATE gateway_lock SET taken_at = ? WHERE id = 1`).run('2000-01-01T00:00:00Z');
    const expired = await runDoctor(dir, { supervisorProbes: { unitFileExists: () => false } });
    expect(expired.checks.find((x) => x.name === 'gateway')?.detail).not.toContain('non-uscito');

    goneDb
      .prepare(`UPDATE gateway_lock SET pid = NULL, exited_at = ?, exit_reason = ? WHERE id = 1`)
      .run('2026-11-14T12:00:00.000Z', 'SIGTERM');
    goneDb.close();
    const gone = await runDoctor(dir, { supervisorProbes: { unitFileExists: () => false } });
    const goneGateway = gone.checks.find((x) => x.name === 'gateway');
    expect(goneGateway?.detail).toContain('SIGTERM');
    expect(goneGateway?.detail).toContain('2026-11-14 12:00');
    expect(goneGateway?.detail).not.toContain('non-uscito');
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok once the unit is installed and the platform confirms it is engaged', async () => {
    const dir = home();
    const engaged: Partial<SupervisorProbes> =
      process.platform === 'darwin'
        ? { unitFileExists: () => true, launchdLoaded: () => true }
        : {
            unitFileExists: () => true,
            systemdHome: () => ({ directory: dir, matches: true }),
            systemdBindingLoaded: () => true,
            systemdEnabled: () => true,
            lingerEnabled: () => true,
          };
    const report = await runDoctor(dir, { supervisorProbes: engaged });
    const supervisor = report.checks.find((x) => x.name === 'supervisore');
    expect(supervisor?.level).toBe('ok');
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * ADR-0026 has claimed since it was written that "`doctor` controlla la
 * lunghezza di `TMPDIR` su Linux (#213)". Until this slice that sentence was
 * false — nothing in `doctor.ts` read TMPDIR at all — which is exactly the
 * shape of invisible fact this file exists to catch everywhere else. The
 * `platform` override (test-only, like `supervisorProbes` above) exercises
 * the Linux branch on whichever OS runs the suite, the same reasoning
 * `core/sandbox/probe.test.ts` uses to mock `node:os` for the same reason.
 */
describe('doctor names a TMPDIR that would break the Linux sandbox sockets (#213, ADR-0026)', () => {
  it('warns, naming the length, the limit and #213, when TMPDIR is past the socket-path limit on Linux', async () => {
    const dir = home(); // must exist before TMPDIR is stubbed: home() mkdtemps under the real one
    vi.stubEnv('TMPDIR', '/x'.repeat(60)); // 120 chars, past the 108-byte sun_path limit
    const report = await runDoctor(dir, { platform: 'linux' });
    const c = report.checks.find((x) => x.name === 'tmpdir');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('120');
    expect(c?.detail).toContain('108');
    expect(c?.detail).toContain('#213');
    expect(c?.remedy).toBeTruthy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns anche nella fascia 74–108: il budget è del path del socket, non della directory', async () => {
    // Il difetto del giro 1 del judge: 108 speso tutto su TMPDIR nudo, mentre
    // il bridge del sandbox appende il suo socket più lungo (35 caratteri
    // misurati, claude-socks-<16hex>.sock) direttamente sotto quella
    // directory. Un TMPDIR di 80 caratteri lasciava doctor verde e il sandbox
    // rotto a runtime.
    const dir = home();
    vi.stubEnv('TMPDIR', '/x'.repeat(40)); // 80 chars: sotto 108 da solo, oltre col percorso reale
    const report = await runDoctor(dir, { platform: 'linux' });
    const c = report.checks.find((x) => x.name === 'tmpdir');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('80');
    expect(c?.detail).toContain('35');
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok, naming the limit, when TMPDIR is short on Linux', async () => {
    const dir = home();
    vi.stubEnv('TMPDIR', '/tmp');
    const report = await runDoctor(dir, { platform: 'linux' });
    const c = report.checks.find((x) => x.name === 'tmpdir');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('/tmp');
    rmSync(dir, { recursive: true, force: true });
  });

  it('says nothing on a platform where the sandbox does not proxy through a Unix socket', async () => {
    const dir = home();
    vi.stubEnv('TMPDIR', '/x'.repeat(60));
    const report = await runDoctor(dir, { platform: 'darwin' });
    expect(report.checks.find((x) => x.name === 'tmpdir')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('sandboxOkDetail — the sandbox "ok" line is honest about which platform actually contained it', () => {
  it('is a plain summary for seatbelt', async () => {
    const line = sandboxOkDetail({ available: true, mechanism: 'seatbelt' });
    expect(line).toContain('seatbelt');
    expect(line).not.toContain('weaker');
  });

  it('claims no Linux gap on bubblewrap: `available` already means the AF_UNIX filter held', async () => {
    // The caveat this test used to pin ("weaker than macOS") described the
    // `allowAllUnixSockets: true` era. `verify()` now reports `available` only
    // after the behavioral seccomp leg held, so the caveat would be false on
    // every host doctor can print this line for.
    const line = sandboxOkDetail({ available: true, mechanism: 'bubblewrap' });
    expect(line).toContain('bubblewrap');
    expect(line.toLowerCase()).not.toContain('weaker');
    expect(line).not.toMatch(/unix.socket/i);
  });
});

describe('la riga sandbox di doctor viene dalla porta vera, non dal probe economico', () => {
  /**
   * La rete che mancava (judge #129, secondo follow-up): il meccanismo era
   * coperto, ma niente inchiodava *doctor* a `verify()`. Un ritorno accidentale
   * a `probeSandbox()` — una riga — non lo avrebbe visto nessun test, e
   * riaprirebbe esattamente il reperto: doctor verde su una macchina dove il
   * primo comando contenuto muore con l'errore grezzo di bwrap dentro un job.
   */
  it('un contenimento che fallisce alla prova reale finisce nella riga, con la sua ragione', async () => {
    const dir = home();
    const spia = vi.spyOn(SandboxExecutor.prototype, 'verify').mockResolvedValue({
      available: false,
      mechanism: 'bubblewrap',
      reason: 'contain_failed',
      detail: "bwrap: Can't mount proc on /newroot/proc: Operation not permitted",
      remedy: 'questa macchina non può contenere: nessun comando verrà eseguito',
    });
    try {
      const line = await check(dir, 'sandbox');
      expect(spia).toHaveBeenCalled(); // rossa se doctor tornasse al probe nudo
      expect(line?.level).toBe('warn');
      expect(line?.detail).toContain('contain_failed');
      expect(line?.detail).toContain('mount proc');
      expect(line?.remedy).toContain('non può contenere');
    } finally {
      spia.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('un contenimento bubblewrap che regge resta un warn: il setup-time non e provato (#642)', async () => {
    // La prova dice che il deny/allow regge; non dice niente sulla classe
    // symlink di setup di settembre 2026 (CVE-2026-87766), che avviene prima
    // che qualunque cosa giri. Una riga verde qui affermerebbe un confine che
    // questa sonda non vede — quindi warn, con il livello di patch nominato.
    // La versione è un fixture dichiarata (0.11.1 = il bwrap reale di
    // centria-zero), non una lettura della macchina che gira il test: senza
    // questo seam l'esito dipenderebbe da `bwrap --version` sull'host.
    const dir = home();
    const spia = vi.spyOn(SandboxExecutor.prototype, 'verify').mockResolvedValue({
      available: true,
      mechanism: 'bubblewrap',
    });
    try {
      const line = await checkWith(dir, 'sandbox', { bubblewrapVersion: 'bubblewrap 0.11.1' });
      expect(spia).toHaveBeenCalled();
      expect(line?.level).toBe('warn');
      expect(line?.detail).toContain('bubblewrap');
      expect(line?.detail).toMatch(/CVE-2026-87766/);
      expect(line?.remedy).toBeTruthy();
      // Il rimedio non promette più che la shell continui a funzionare: su
      // questa postura il runtime la toglie, e doctor deve dirlo lo stesso.
      expect(line?.remedy).not.toMatch(/keeps working/i);
    } finally {
      spia.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bubblewrap con postura trusted (fixture dichiarata ≥ 0.12.0): sandbox ok e shell_run ok (#642)', async () => {
    const dir = home();
    const spia = vi.spyOn(SandboxExecutor.prototype, 'verify').mockResolvedValue({
      available: true,
      mechanism: 'bubblewrap',
    });
    try {
      const sandboxLine = await checkWith(dir, 'sandbox', {
        bubblewrapVersion: 'bubblewrap 0.12.0',
      });
      expect(sandboxLine?.level).toBe('ok');
      expect(sandboxLine?.detail).toContain('bubblewrap');
      const shell = await checkWith(dir, 'capacità: shell_run', {
        bubblewrapVersion: 'bubblewrap 0.12.0',
      });
      expect(shell?.level).toBe('ok');
      expect(shell?.detail).toMatch(/intero host|whole host/i);
    } finally {
      spia.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('doctor sees defaults drift (persona.md, voice.md, rot/*) — deriva-defaults-2026-08-26', () => {
  /**
   * The property the task brief names as the one that matters most: a file
   * the owner edited must never come back proposing to overwrite it. Real
   * repository, real worktree resolution (`findCurrentWorktreeRoot`, `cli/git-root.ts`)
   * — the deep case-by-case logic already has its own thorough coverage in
   * `core/config/defaults-drift.test.ts`; what these tests hold onto is the
   * *wiring*: that `runDoctor` calls it, at all, and turns the verdict into
   * the right level.
   */

  it('a fresh install reports every tracked default as up-to-date, ok — never a warn A10 does not expect', async () => {
    const dir = home();
    // Init and doctor must agree on the tree the running CLI came from, even
    // when the primary checkout has older defaults than this linked worktree.
    const r = await runDoctor(dir);
    const defaultsChecks = r.checks.filter((c) => c.name.startsWith('default '));
    // At minimum the files the research doc measured — a fresh `muffin init`
    // just copied them from this very checkout, so every one must read as
    // up-to-date, not merely "present".
    for (const relPath of [
      'skills/voce/SKILL.md',
      'rot/policy.json',
      'rot/egress.json',
      'rot/budgets.json',
    ]) {
      const c = defaultsChecks.find((x) => x.name === `default ${relPath}`);
      expect(c, `missing check for ${relPath}`).toBeTruthy();
      expect(c?.level, `${relPath}: ${c?.detail}`).toBe('ok');
    }
    // `rot/identity.md` left the drift list (ADR-0112): the foundation is
    // read from the product, and the identity check says so.
    expect(defaultsChecks.find((x) => x.name === 'default rot/identity.md')).toBeUndefined();
    const identita = r.checks.find((x) => x.name === 'identità');
    expect(identita?.level).toBe('ok');
    expect(identita?.detail).toContain('fondazione letta dal prodotto');
    rmSync(dir, { recursive: true, force: true });
  });

  it('persona.md and voice.md on an existing home stay prompt sources, and doctor does not reseal', async () => {
    const dir = home();
    const identity = join(dir, 'rot', 'identity.md');
    const before = readFileSync(identity);
    writeFileSync(join(dir, 'persona.md'), 'vecchio patto\n');
    writeFileSync(join(dir, 'voice.md'), 'vecchia voce\n');
    const c = await check(dir, 'prompt sources');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('persona.md');
    expect(c?.detail).toContain('voice.md');
    expect(c?.detail).toContain('patto');
    expect(c?.remedy).toBeUndefined();
    expect(existsSync(join(dir, 'persona.md'))).toBe(true);
    expect(existsSync(join(dir, 'voice.md'))).toBe(true);
    expect(readFileSync(identity)).toEqual(before);
    rmSync(dir, { recursive: true, force: true });
  });

  it('an owner edit reads as ok — "è suo", never a proposal to overwrite it', async () => {
    const dir = home();
    writeFileSync(
      join(dir, 'skills', 'voce', 'SKILL.md'),
      "testo scritto a mano dall'owner, non spedito da nessun commit\n",
    );
    const c = await check(dir, 'default skills/voce/SKILL.md');
    expect(c?.level).toBe('ok');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('guides migration to register an already published default without writing', async ({
    onTestFinished,
  }) => {
    const dir = home();
    const checkout = mkdtempSync(join(tmpdir(), 'muffin-doctor-pending-copy-'));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    });
    const path = 'persona.md';
    const previous = 'previous shipped default\n';
    const proposed = 'next shipped default\n';
    const installed = join(dir, path);
    mkdirSync(join(checkout, 'defaults'));
    writeFileSync(join(checkout, 'defaults', path), proposed);
    writeFileSync(installed, previous);
    recordCopied(dir, [{ path, content: Buffer.from(previous) }]);
    recordDefaultCopyIntent(dir, { path, previous: sha256(previous), proposed: sha256(proposed) });
    writeFileSync(installed, proposed);
    const manifest = paths(dir).defaultsManifest;
    const before = readFileSync(manifest);

    const check = await checkWith(dir, `default ${path}`, { checkoutRoot: checkout });
    expect(check?.level).toBe('warn');
    expect(check?.detail).toContain('copia da registrare');
    expect(check?.remedy).toContain('`muffin migrate --apply`');
    expect(readFileSync(installed, 'utf8')).toBe(proposed);
    expect(readFileSync(manifest)).toEqual(before);
  });

  it('with no checkout resolvable and no registry, degrades to one declared line instead of staying silently green', async () => {
    const dir = home();
    // Wipe the registry `muffin init` just wrote, so this exercises the
    // "neither source available" branch rather than the registry-only one.
    rmSync(paths(dir).defaultsManifest, { force: true });
    const r = await runDoctor(dir, { checkoutRoot: null });
    const c = r.checks.find((x) => x.name === 'defaults');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('checkout Git leggibile');
    rmSync(dir, { recursive: true, force: true });
  });

  it('adopting a rot/ default names muffin rot migrate and does not recommend a reseal (ADR-0108)', async () => {
    // A synthetic checkout, independent of this repository's own history, so
    // the "installed content matches an old shipped commit" fact is
    // constructed rather than borrowed from real history.
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-doctor-drift-checkout-')));
    const sh = (cmd: string, args: string[]): void => {
      const r = spawnSync(cmd, args, { cwd: checkout, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
    };
    mkdirSync(join(checkout, 'defaults', 'rot'), { recursive: true });
    writeFileSync(join(checkout, 'defaults', 'rot', 'policy.json'), '{"v":1}\n');
    sh('git', ['init', '-q']);
    sh('git', ['config', 'user.email', 't@t']);
    sh('git', ['config', 'user.name', 't']);
    sh('git', ['add', '.']);
    sh('git', ['commit', '-qm', 'v1']);
    writeFileSync(join(checkout, 'defaults', 'rot', 'policy.json'), '{"v":2}\n');
    sh('git', ['add', '.']);
    sh('git', ['commit', '-qm', 'v2']);

    const dir = home();
    writeFileSync(join(paths(dir).rot, 'policy.json'), '{"v":1}\n'); // stuck at the v1 commit, never touched since
    // `home()` already ran a real `muffin init` against THIS repository, so
    // the registry it wrote (rule 1) names the real, shipped policy.json —
    // not the synthetic v1/v2 fabricated above. Dropping it forces this test
    // through rule 2 (Git history) against the synthetic checkout instead,
    // which is the fallback this test actually means to exercise.
    rmSync(paths(dir).defaultsManifest, { force: true });

    try {
      const c = await checkWith(dir, 'default rot/policy.json', { checkoutRoot: checkout });
      expect(c?.level).toBe('warn');
      expect(c?.remedy).toBeTruthy();
      expect(c!.remedy).toContain('muffin rot migrate');
      expect(c!.remedy).toContain('`muffin migrate`');
      expect(c!.remedy).toMatch(/ADR-0108|non serve un sigillo/);
      expect(c!.remedy).not.toContain('safe mode');
      expect(c!.remedy).not.toContain('rot reseal');
      expect(c!.remedy).not.toContain('cp ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('several sealed rot/ files diverging together get one grouped remedy, not one paragraph per file — 03/09/2026 UX pass', async () => {
    // Same synthetic-checkout technique as the single-file test above, but
    // with two sealed files both stuck at v1 while HEAD moved to v2. Before
    // this slice each file produced its own full "questo file è dentro il
    // sigillo…" paragraph, `muffin rot reseal` named once per file — the
    // owner read the same explanation twice for one `muffin update`.
    const checkout = realpathSync(
      mkdtempSync(join(tmpdir(), 'muffin-doctor-drift-group-checkout-')),
    );
    const sh = (cmd: string, args: string[]): void => {
      const r = spawnSync(cmd, args, { cwd: checkout, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
    };
    mkdirSync(join(checkout, 'defaults', 'rot'), { recursive: true });
    writeFileSync(join(checkout, 'defaults', 'rot', 'egress.json'), '{"e":1}\n');
    writeFileSync(join(checkout, 'defaults', 'rot', 'policy.json'), '{"v":1}\n');
    sh('git', ['init', '-q']);
    sh('git', ['config', 'user.email', 't@t']);
    sh('git', ['config', 'user.name', 't']);
    sh('git', ['add', '.']);
    sh('git', ['commit', '-qm', 'v1']);
    writeFileSync(join(checkout, 'defaults', 'rot', 'egress.json'), '{"e":2}\n');
    writeFileSync(join(checkout, 'defaults', 'rot', 'policy.json'), '{"v":2}\n');
    sh('git', ['add', '.']);
    sh('git', ['commit', '-qm', 'v2']);

    const dir = home();
    writeFileSync(join(paths(dir).rot, 'egress.json'), '{"e":1}\n');
    writeFileSync(join(paths(dir).rot, 'policy.json'), '{"v":1}\n');
    rmSync(paths(dir).defaultsManifest, { force: true });

    try {
      const report = await runDoctor(dir, { checkoutRoot: checkout });

      // No per-file check for the two that diverged together — they are
      // folded into the group instead of repeating.
      expect(report.checks.find((c) => c.name === 'default rot/egress.json')).toBeUndefined();
      expect(report.checks.find((c) => c.name === 'default rot/policy.json')).toBeUndefined();

      const group = report.checks.find((c) => c.name === 'default rot/*');
      expect(group).toBeTruthy();
      expect(group?.level).toBe('warn');
      expect(group?.detail).toContain('rot/egress.json');
      expect(group?.detail).toContain('rot/policy.json');
      expect(group?.remedy).toBeTruthy();
      expect(group?.remedy).toContain('muffin rot migrate');
      expect(group?.remedy).toContain('`muffin migrate`');
      expect(group?.remedy).toMatch(/ADR-0108|non serve un sigillo/);
      expect(group?.remedy).not.toContain('rot reseal');
      expect(group?.remedy).not.toContain('cp ');
      expect(group?.remedy).not.toContain('safe mode');
      expect(group?.detail).toContain('rot/egress.json');
      expect(group?.detail).toContain('rot/policy.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});

/**
 * Contare non è chiedere.
 *
 * I due numeri della riga `vector index` dicono che ciò che è **già**
 * indicizzato è coerente. Non dicono niente su ciò che verrà. Sull'installazione
 * dell'owner, il 27/08: ollama giù dal 25, tre righe in `memory_review` che lo
 * dicevano, il gateway che stampava «il recall resta testuale» a ogni giro — e
 * questa riga verde, «55 chunks, 55 vectors, in sync». Tutto vero, tutto
 * fuorviante. `agent/runtime.ts` lo scrive accanto al punto in cui costruisce
 * l'embedder: la differenza «deve essere visibile in `doctor`». Non lo era.
 */
describe("l'indice coerente non dice che l'embedder risponda", () => {
  class Finto implements Embedder {
    readonly id = 'finto:test';
    readonly dimensions = 4;
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((_, i) => Float32Array.from([1, 0, 0, i]));
    }
  }

  /** Una home con l'indice pieno e coerente — l'unico stato in cui la riga era verde. */
  async function conIndice(): Promise<string> {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const index = new VectorIndex(db, new Finto());
    await index.index(
      'host',
      [{ kind: 'episode', sourceId: 1, text: 'un frammento qualsiasi' }],
      '2026-08-27T00:00:00Z',
    );
    db.close();
    return dir;
  }

  it('resta verde quando la sonda risponde', async () => {
    const dir = await conIndice();
    const c = await checkWith(dir, 'vector index', { embedderProbe: async () => {} });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('in sync');
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a successful cold-start probe beyond the former 1.5-second deadline', async () => {
    const dir = await conIndice();
    const c = await checkWith(dir, 'vector index', {
      embedderProbe: async () => {
        // A successful response beyond the former deadline must stay healthy.
        await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
      },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('in sync');
    rmSync(dir, { recursive: true, force: true });
  }, 15_000);

  /**
   * Il posto dove l'owner legge davvero la causa. Il difetto era a monte —
   * `embed.ts` passava `error.message` a `EmbedderUnavailable`, e quando
   * ollama e' giu' quel messaggio e' la parola `fetch failed` e nient'altro:
   * questa riga stampava «l'embedder non risponde (embedder "…" non
   * disponibile: fetch failed)», che dice solo che qualcosa e' fallito.
   *
   * Niente `embedderProbe` e niente errore finto: la sonda vera, su una porta
   * **davvero chiusa** — aperta e richiusa qui sopra, cosi' e' chiusa per
   * costruzione e non per convenzione. E' la sola forma di questo test che
   * misuri `ECONNREFUSED` invece di scriverlo. (La porta 1 dell'altro test
   * non serve: `undici` la rifiuta come «bad port» prima di connettersi, e
   * quel fallimento non ha `cause.code`.)
   */
  it('la riga vector index nomina la causa quando ollama e giu', async () => {
    const dir = await conIndice();
    const chiusa = createNetServer();
    await new Promise<void>((r) => chiusa.listen(0, '127.0.0.1', () => r()));
    const porta = (chiusa.address() as { port: number }).port;
    await new Promise<void>((r) => chiusa.close(() => r()));

    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.embedder = {
      kind: 'ollama',
      model: 'qwen3-embedding:0.6b',
      dimensions: 7,
      baseUrl: `http://127.0.0.1:${porta}`,
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const c = await checkWith(dir, 'vector index', {});
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('ECONNREFUSED');
    // La riga resta quella che era: la causa si aggiunge, non sostituisce.
    expect(c?.detail).toContain("l'embedder non risponde");
    rmSync(dir, { recursive: true, force: true });
  }, 15_000);

  it('avvisa quando i numeri tornano ma l embedder non risponde, e dice perché', async () => {
    const dir = await conIndice();
    const c = await checkWith(dir, 'vector index', {
      embedderProbe: async () => {
        throw new Error('fetch failed');
      },
    });
    expect(c?.level).toBe('warn');
    // I due numeri restano: non sono sbagliati, sono insufficienti.
    expect(c?.detail).toContain('coerenti');
    expect(c?.detail).toContain('fetch failed');
    expect(c?.detail).toContain('solo testuale');
    expect(c?.remedy).toContain('ollama');
    rmSync(dir, { recursive: true, force: true });
  });

  it('interroga l embedder della config, non Ollama per definizione', async () => {
    // La cucitura, misurata: sostituire `makeEmbedder(config.embedder, …)` con
    // `undefined` in `cli/doctor.ts` lasciava **48 test verdi**. Cioè `doctor`
    // poteva interrogare Ollama su una macchina configurata per un altro
    // embedder — dire «giù» su una macchina sana e «su» su una rotta, che è
    // esattamente il `doctor` verde con la memoria spenta da cui nasce questo
    // blocco.
    //
    // Niente `embedderProbe` qui: l override è il pezzo che questo test deve
    // NON usare. La porta 1 rifiuta sempre e senza rete, e il messaggio porta
    // l id dell embedder — che è il nome del modello configurato, e non quello
    // di default.
    const dir = await conIndice();
    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.embedder = {
      kind: 'ollama',
      model: 'un-modello-inventato',
      dimensions: 7,
      baseUrl: 'http://127.0.0.1:1',
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const c = await checkWith(dir, 'vector index', {});
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('un-modello-inventato');
    expect(c?.detail).not.toContain('qwen3-embedding');
    rmSync(dir, { recursive: true, force: true });
  }, 15_000);

  it('nomina la config rotta invece di ricadere su Ollama', async () => {
    // Il `catch {}` che stava qui buttava via l'errore di `makeEmbedder` e
    // lasciava `configurato = undefined` — e `undefined` faceva cadere la sonda
    // sul default Ollama. Su una macchina con Ollama **vivo** la sonda
    // rispondeva e la riga tornava verde.
    //
    // Misurato prima di ripararlo, con questo stesso server finto su
    // `OLLAMA_URL` e questa stessa config: «LIVELLO: ok | DETTAGLIO: 1 chunks,
    // 1 vectors, in sync | RIMEDIO: undefined», mentre `agent/runtime.ts:352`
    // inghiottiva lo stesso errore e girava con `vectors === undefined`. Cioè
    // esattamente lo stato da cui nasce questo blocco, ricreato dalla manopola
    // nuova per un campo dimenticato in config.json.
    //
    // Niente `embedderProbe`: l'override è il pezzo che questo test deve NON
    // usare, perché la prova sta proprio nel non interrogare Ollama.
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embedding: Array.from({ length: 1024 }, () => 0.1) }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    vi.stubEnv('OLLAMA_URL', `http://127.0.0.1:${port}`);

    const dir = await conIndice();
    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    // `dimensions` dimenticata: `makeEmbedder` lancia, e il suo messaggio la
    // nomina. Questo è l'unico posto che lo legge.
    config.embedder = {
      kind: 'openai-compat',
      model: 'text-embedding-3-small',
      apiKeyRef: 'secret://emb',
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const c = await checkWith(dir, 'vector index', {});
    expect(c?.level).toBe('fail');
    expect(c?.detail).toContain('dimensions');
    expect(c?.detail).not.toContain('in sync');
    expect(c?.remedy).toContain('config.embedder');

    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('nomina la config rotta anche a indice VUOTO — l installazione fresca', async () => {
    // Il calcolo della config stava dentro il ramo `chunks > 0`, quindi su
    // un'installazione appena fatta il ramo `chunks === 0` scattava per primo e
    // la config non veniva mai costruita.
    //
    // Misurato prima di ripararlo, su questa stessa home: `warn | empty: recall
    // is full-text only | run muffin memory extract`. La stessa home con **un**
    // chunk indicizzato, config identica: `fail | mancano dimensions`.
    //
    // Ed è l'installazione che la slice dice di servire: VPS senza Ollama,
    // `makeEmbedder` lancia, `agent/runtime.ts:352` inghiotte, `vectors =
    // undefined`, quindi `chunks` resta 0 per sempre — e il rimedio prescritto,
    // `muffin memory extract`, ripassa da `makeEmbedder` e non indicizza
    // niente. Ciclo permanente, causa sbagliata, rimedio inerte.
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    // La tabella c'è ed è vuota: lo stato di un'installazione fresca, non
    // quello di un DB senza memoria.
    new VectorIndex(db, new Finto());
    expect((db.prepare(`SELECT count(*) AS n FROM chunks`).get() as { n: number }).n).toBe(0);
    db.close();

    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.embedder = {
      kind: 'openai-compat',
      model: 'text-embedding-3-small',
      apiKeyRef: 'secret://emb',
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const c = await checkWith(dir, 'vector index', { embedderProbe: async () => {} });
    expect(c?.level).toBe('fail');
    expect(c?.detail).toContain('dimensions');
    expect(c?.remedy).toContain('config.embedder');
    // Il rimedio che non poteva funzionare non deve più comparire.
    expect(c?.remedy).not.toContain('memory extract');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('a indice VUOTO nomina l embedder irraggiungibile invece di prescrivere extract — installazione fresca', async () => {
    // Il ramo `chunks === 0` prescriveva `muffin memory extract` senza chiedere
    // se l'embedder risponde: con Ollama giù, extract ripassa da makeEmbedder
    // e non indicizza niente — causa sbagliata, rimedio inerte (#738).
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    // La tabella c'è ed è vuota: lo stato di un'installazione fresca, non
    // quello di un DB senza memoria.
    new VectorIndex(db, new Finto());
    expect((db.prepare(`SELECT count(*) AS n FROM chunks`).get() as { n: number }).n).toBe(0);
    db.close();

    const c = await checkWith(dir, 'vector index', {
      embedderProbe: async () => {
        throw new Error('fetch failed');
      },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('empty');
    expect(c?.detail).toContain('non risponde');
    expect(c?.detail).toContain('fetch failed');
    // Il rimedio inerte non deve più comparire; quello locale sì.
    expect(c?.remedy).not.toContain('memory extract');
    expect(c?.remedy).toContain('ollama');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('a indice VUOTO con embedder raggiungibile resta la riga empty + extract', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    new VectorIndex(db, new Finto());
    db.close();

    const c = await checkWith(dir, 'vector index', { embedderProbe: async () => {} });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('empty');
    expect(c?.detail).not.toContain('non risponde');
    expect(c?.remedy).toContain('memory extract');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('non dice «in sync» mentre delle sorgenti aspettano ancora un vettore', async () => {
    // Contare `chunks` contro `chunks_vec` dice solo che ciò che è già
    // indicizzato è coerente. Dopo un cambio di embedder il backlog si drena a
    // scaglioni (`indexBacklog` ha `limit = 200`), quindi i due numeri tornano
    // mentre una parte del corpus è fuori dal recall semantico.
    //
    // Misurato prima di ripararlo, in piccolo per non pagare 250 giri: 3
    // episodi, uno solo indicizzato — `ok: "1 chunks, 1 vectors, in sync"`, con
    // 2 episodi che il recall non vede. È alla lettera il «55 chunks, 55
    // vectors, in sync: vero e fuorviante» da cui nasce questa slice.
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    db.exec(MEMORY_SCHEMA);
    const ins = db.prepare(
      `INSERT INTO episodes (tenant_id, connector, thread_key, role, kind, content, trust_tier, created_at, extraction_v)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (const t of ['uno', 'due', 'tre'])
      ins.run('host', 'cli', 't1', 'user', 'message', t, 0, '2026-08-27', 0);
    // La **stessa** identità che la config nomina qui sotto, o i tre episodi
    // risulterebbero pendenti per il motivo sbagliato — un id diverso — invece
    // che per il drenaggio a metà, che è il caso in prova.
    const index = new VectorIndex(db, {
      id: 'ollama:test',
      dimensions: 4,
      embed: new Finto().embed,
    });
    // Uno solo dei tre: i conteggi tornano, il corpus no.
    await index.index(
      'host',
      [{ kind: 'episode', sourceId: 1, text: 'uno' }],
      '2026-08-27T00:00:00Z',
    );
    db.close();

    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.embedder = { kind: 'ollama', model: 'test', dimensions: 4 };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const c = await checkWith(dir, 'vector index', { embedderProbe: async () => {} });
    expect(c?.level).toBe('warn');
    expect(c?.detail).not.toContain('in sync');
    expect(c?.detail).toContain('2 sorgenti');
    expect(c?.remedy).toContain('memory extract');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('con `openai-compat` non manda l owner ad avviare ollama', async () => {
    // Il rimedio seguiva l'abitudine e non la config: «avvia ollama … oppure
    // OLLAMA_URL» a chi ha configurato un endpoint remoto manda a riparare la
    // cosa sbagliata — e la seconda metà era pure inerte, perché `makeEmbedder`
    // lascia vincere `config.embedder.baseUrl` su `OLLAMA_URL`.
    const dir = await conIndice();
    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.embedder = {
      kind: 'openai-compat',
      model: 'text-embedding-3-small',
      dimensions: 4,
      apiKeyRef: 'secret://emb',
      baseUrl: 'http://127.0.0.1:1/v1',
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    writeSecret('emb', 'sk-never-called', dir);

    const c = await checkWith(dir, 'vector index', {
      embedderProbe: async () => {
        throw new Error('fetch failed');
      },
    });
    expect(c?.level).toBe('warn');
    expect(c?.remedy).not.toContain('ollama');
    expect(c?.remedy).toContain('config.embedder');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('non resta appesa a un embedder che accetta la connessione e non risponde', async () => {
    // Il caso opposto alla porta chiusa, e il motivo per cui il tetto esiste:
    // `doctor` è ciò che si lancia quando la macchina è già strana.
    const dir = await conIndice();
    const c = await checkWith(dir, 'vector index', {
      embedderProbe: () => new Promise<void>(() => {}),
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('nessuna risposta entro');
    rmSync(dir, { recursive: true, force: true });
  }, 10_000);
});

/**
 * La prima domanda di qualunque diagnosi: quale build sto guardando.
 */
describe('doctor dice quale commit sta girando', () => {
  it('pulito: il commit e la data, e basta', async () => {
    const dir = home();
    const c = await checkWith(dir, 'build', {
      build: { sha: 'abc123def4567890', date: '2026-08-27', dirty: false },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('abc123def456');
    expect(c?.detail).toContain('2026-08-27');
    rmSync(dir, { recursive: true, force: true });
  });

  it('modificato: avvisa, perché quel SHA non descrive ciò che gira', async () => {
    // Non un `fail`: su una macchina di sviluppo è lo stato normale. Ma neanche
    // un `ok` silenzioso, che direbbe una cosa precisa e falsa.
    const dir = home();
    const c = await checkWith(dir, 'build', {
      build: { sha: 'abc123def4567890', date: '2026-08-27', dirty: true },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('non committate');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fuori da un checkout: lo dichiara invece di inventare', async () => {
    const dir = home();
    const c = await checkWith(dir, 'build', { build: null });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('non so quale commit');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('MUFFIN_GUASTO_DOPO_MS — la sola manopola sulla soglia', () => {
  it('e assente su tutto quello che un installazione vera imposterebbe', () => {
    expect(guastoDopoMsDaEnv(undefined)).toBe(GUASTO_DOPO_MS);
    expect(guastoDopoMsDaEnv('')).toBe(GUASTO_DOPO_MS);
  });

  it('un refuso nell ambiente non fa uscire doctor: resta il default', () => {
    expect(guastoDopoMsDaEnv('non-un-numero')).toBe(GUASTO_DOPO_MS);
    expect(guastoDopoMsDaEnv('0')).toBe(GUASTO_DOPO_MS);
    expect(guastoDopoMsDaEnv('-1')).toBe(GUASTO_DOPO_MS);
  });

  it('e un valore vero passa', () => {
    expect(guastoDopoMsDaEnv('1500')).toBe(1500);
  });
});

describe('quantoDura — un lampo e un guasto che dura non si somigliano', () => {
  const t0 = new Date('2026-08-30T12:00:00Z');
  const meno = (ms: number): string => new Date(t0.getTime() - ms).toISOString();

  it('sotto il minuto non finge una precisione', () => {
    expect(quantoDura(meno(20_000), t0)).toBe('meno di un minuto');
  });

  it('minuti, ore e giorni, al singolare quando e uno', () => {
    expect(quantoDura(meno(60_000), t0)).toBe('1 minuto');
    expect(quantoDura(meno(25 * 60_000), t0)).toBe('25 minuti');
    expect(quantoDura(meno(3_600_000), t0)).toBe('1 ora');
    expect(quantoDura(meno(19 * 3_600_000), t0)).toBe('19 ore');
    expect(quantoDura(meno(5 * 24 * 3_600_000), t0)).toBe('5 giorni');
  });

  it('una data illeggibile lo dice invece di stampare NaN', () => {
    expect(quantoDura('non-una-data', t0)).toBe('un tempo non registrato');
  });
});

/**
 * Il difetto misurato il 30/08/2026 sulla macchina dell'owner.
 *
 * Telegram era abilitata e aveva portato 44 turni veri. Nell'arco di vita di un
 * gateway il polling era fallito 3187 volte, e `doctor` stampava `gateway
 * attivo · socket concorde` e `nessuna delivery mancante`. Vere tutte e due, e
 * **cieche per costruzione**: una superficie che non riceve non produce turni,
 * quindi non produce consegne, quindi non ne mancano. Quei numeri restano
 * identici che il guasto duri cinque secondi o un giorno, ed e' proprio la
 * differenza fra i due casi che serviva sapere.
 */
describe('doctor guarda se una superficie abilitata sta rispondendo', () => {
  const aperti: ControlServer[] = [];
  afterEach(async () => {
    while (aperti.length > 0) await aperti.pop()?.close();
  });

  /** Una home con Telegram abilitata e un gateway vivo tenuto da questo processo. */
  const conTelegram = (): string => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    const esito = new GatewayLock(db).claim(new Date(), 'in attesa', process.pid);
    if (!('release' in esito)) throw new Error('la fixture non ha preso il lock');
    db.close();
    const file = join(paths(dir).home, 'config.json');
    const config = JSON.parse(readFileSync(file, 'utf8')) as { surfaces: Record<string, unknown> };
    config.surfaces = {
      ...config.surfaces,
      enabled: ['cli', 'telegram'],
      telegram: { ownerUserId: 1, ownerChatId: 1 },
    };
    writeFileSync(file, JSON.stringify(config, null, 2));
    return dir;
  };

  const gatewayCheDice = async (dir: string, risposta: unknown): Promise<void> => {
    aperti.push(
      await serveControlSocket(dir, (verb) => {
        if (verb === 'identify') {
          return {
            protocol: 1,
            pid: process.pid,
            home: dir,
            codeSha: null,
            startedAt: new Date().toISOString(),
          };
        }
        if (verb === 'superfici') return risposta;
        return null;
      }),
    );
  };

  const caduta = (ore: number): StatoSuperficie => ({
    id: 'telegram',
    connessa: false,
    da: new Date(Date.now() - ore * 3_600_000).toISOString(),
    causa: 'Telegram 0: TypeError (ECONNRESET)',
    fallimentiDiFila: 3187,
  });

  it('una superficie caduta si vede: da quanto, con che causa, quante volte', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, { superfici: [caduta(19)] });

    const c = await check(dir, 'superficie telegram');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('19 ore');
    expect(c?.detail).toContain('ECONNRESET');
    expect(c?.detail).toContain('3187');
    expect(c?.remedy).toContain('gateway');
  });

  /**
   * La riga che rende la prima una notizia e non rumore: dice **perche** gli
   * altri indicatori restano verdi. Senza, l'owner legge il `!` e poi vede
   * `consegne ✓` e conclude che il `!` esagera.
   */
  it('e dice perche le consegne e i turni non lo denunciano', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, { superfici: [caduta(19)] });

    const c = await check(dir, 'superficie telegram');
    expect(c?.detail).toContain('non arriva niente');
  });

  it('quando risponde, lo dice una volta e non allarma', async () => {
    const dir = conTelegram();
    const viva: StatoSuperficie = {
      id: 'telegram',
      connessa: true,
      da: new Date(Date.now() - 3_600_000).toISOString(),
      fallimentiDiFila: 0,
    };
    await gatewayCheDice(dir, { superfici: [viva] });

    const report = await runDoctor(dir);
    expect(report.checks.find((c) => c.name === 'superficie telegram')).toBeUndefined();
    const riga = report.checks.find((c) => c.name === 'superfici');
    expect(riga?.level).toBe('ok');
    expect(riga?.detail).toContain('telegram');
    // Non «in ascolto»: la parola deve reggere per la superficie piu' debole,
    // e per Discord `connessa` significa «ultimo READY/RESUMED senza chiusure
    // da allora» — vero adesso a meno di circa due `heartbeat_interval`, che e'
    // quanto il rilevamento zombie ci mette a chiudere un socket muto.
    // «Connesse» e' quello che si sa; «in ascolto» prometterebbe l'istante.
    expect(riga?.detail).not.toContain('in ascolto');
  });

  /**
   * I due falsi positivi trovati dal giudice sulla #260, e il secondo li'
   * riprodotto sul binario vero.
   *
   * Il primo: fra l'avvio del connettore e il primo `getMe` passano fino a due
   * minuti, e in quella finestra `doctor` diceva «non e stata nemmeno
   * tentata», usciva 1 e consigliava di riavviare — cioe' di rifare partire
   * l'handshake. Il secondo: un `ECONNRESET` fra due long poll lascia la
   * superficie caduta per i cinque secondi prima del tentativo dopo, e un
   * `doctor` in quella finestra stampava un guasto.
   *
   * Un `!` su uno stato sano e' il modo piu' rapido per insegnare a scorrere
   * oltre `doctor`: e' il difetto che questa slice esiste per chiudere, al
   * contrario.
   */
  it('mentre aspetta il primo battito, tace', async () => {
    const dir = conTelegram();
    const inAvvio: StatoSuperficie = {
      id: 'telegram',
      connessa: false,
      inAvvio: true,
      da: new Date(Date.now() - 90_000).toISOString(),
      fallimentiDiFila: 0,
    };
    await gatewayCheDice(dir, { superfici: [inAvvio] });

    const report = await runDoctor(dir);
    expect(report.checks.find((c) => c.name.startsWith('superfic'))).toBeUndefined();
  });

  /**
   * Il terzo modo di stare zitti, e l'unico che non aveva un limite superiore.
   * Una superficie che entra in avvio e non emette mai ne' `connessa` ne'
   * `caduta` — un upgrade WebSocket che stalla, che Node non limita — resterebbe
   * invisibile per sempre. «In avvio da tre ore» non e' un «non lo so» onesto.
   */
  it('ma un avvio che non finisce mai smette di essere un avvio', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, {
      superfici: [
        {
          id: 'telegram',
          connessa: false,
          inAvvio: true,
          da: new Date(Date.now() - AVVIO_TROPPO_LUNGO_MS - 1000).toISOString(),
          fallimentiDiFila: 0,
        } satisfies StatoSuperficie,
      ],
    });

    const c = await check(dir, 'superficie telegram');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('in avvio da');
    // Non «riavvia»: riavviare rifa partire proprio l'handshake che non finisce.
    expect(c?.remedy).toContain('primo piano');
    expect(c?.remedy).not.toMatch(/^riavvia/);
  });

  it('un lampo fra due long poll non e un guasto', async () => {
    const dir = conTelegram();
    const lampo: StatoSuperficie = {
      id: 'telegram',
      connessa: false,
      da: new Date(Date.now() - 3_000).toISOString(),
      causa: 'Telegram 0: TypeError (ECONNRESET)',
      fallimentiDiFila: 1,
    };
    await gatewayCheDice(dir, { superfici: [lampo] });

    expect(await check(dir, 'superficie telegram')).toBeUndefined();
  });

  it('ma appena supera la soglia lo dice', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, { superfici: [caduta(GUASTO_DOPO_MS / 3_600_000 + 0.001)] });

    expect((await check(dir, 'superficie telegram'))?.level).toBe('warn');
  });

  /**
   * Una superficie senza owner non si ripara riavviando il gateway: si ripara
   * con `surface enable`, che la riga d'avvio accanto dice gia'. Il rimedio
   * sbagliato e' peggio di nessun rimedio.
   */
  it('e quando chi registra sa il rimedio, e quello che stampa', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, {
      superfici: [
        {
          id: 'telegram',
          connessa: false,
          da: new Date(Date.now() - 3_600_000).toISOString(),
          causa: 'abilitata ma senza owner',
          rimedio: '`muffin surface enable telegram`',
          fallimentiDiFila: 1,
        } satisfies StatoSuperficie,
      ],
    });

    const c = await check(dir, 'superficie telegram');
    expect(c?.remedy).toBe('`muffin surface enable telegram`');
    expect(c?.remedy).not.toContain('riavvia');
  });

  it('abilitata ma mai tentata non passa per sana', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, { superfici: [] });

    const c = await check(dir, 'superficie telegram');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('non ne ha notizia');
  });

  /**
   * Un gateway avviato prima di questa versione non conosce il verbo, e le
   * superfici salgono **dopo** il socket. In tutti e due i casi la risposta
   * onesta e il silenzio: inventare un guasto da un «non lo so» sarebbe la
   * stessa bugia al contrario.
   */
  it('un «non lo so» non diventa un guasto', async () => {
    const dir = conTelegram();
    await gatewayCheDice(dir, null);

    const report = await runDoctor(dir);
    expect(report.checks.find((c) => c.name.startsWith('superfic'))).toBeUndefined();
  });

  it('senza superfici oltre alla cli non chiede niente al gateway', async () => {
    const dir = home();
    const db = new DatabaseCtor(paths(dir).db);
    new GatewayLock(db).claim(new Date(), 'in attesa', process.pid);
    db.close();
    let chiesto = false;
    aperti.push(
      await serveControlSocket(dir, (verb) => {
        if (verb === 'superfici') chiesto = true;
        return verb === 'identify'
          ? { protocol: 1, pid: process.pid, home: dir, codeSha: null, startedAt: '' }
          : null;
      }),
    );
    await runDoctor(dir);
    expect(chiesto).toBe(false);
  });
});

describe('doctor says whether a voice note would be understood, before the first one arrives', () => {
  // Voice notes arrive from Telegram/Discord: the row only has something to
  // say once such a surface is enabled. `runInit` enables the CLI alone.
  const conTelegram = (dir: string): string => {
    const file = join(paths(dir).home, 'config.json');
    const config = JSON.parse(readFileSync(file, 'utf8')) as { surfaces: Record<string, unknown> };
    config.surfaces = { ...config.surfaces, enabled: ['cli', 'telegram'] };
    writeFileSync(file, JSON.stringify(config, null, 2));
    return dir;
  };

  it('says there is nothing to prepare when no voice-carrying surface is enabled', async () => {
    const dir = home();
    const c = await checkWith(dir, 'note vocali', {
      voce: { accettaAudio: async () => false, path: join(dir, 'vuota') },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toMatch(/nessuna superficie vocale/);
  });

  it('warns in auto when the model listens but the local fallback is not ready', async () => {
    const dir = conTelegram(home());
    const c = await checkWith(dir, 'note vocali', {
      voce: { accettaAudio: async () => true, path: join(dir, 'vuota') },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toMatch(/accetta audio; un file non inviabile ricade/);
    expect(c?.detail).toMatch(/trascrizione in casa non è pronta/);
  });

  it('names the eligible voice model on a paused chain without promising transferable text', async () => {
    const dir = conTelegram(home());
    const config = loadConfig(dir);
    const model = 'fixture-voice-secondary';
    saveConfig({ ...config, fallbacks: { main: [{ provider: config.provider, model }] } }, dir);
    const [primary] = inferenceChain(config);
    const now = Date.now();
    writeLaneChainState(dir, 'main', {
      active: linkId(primary),
      since: now,
      cooldowns: {
        [linkId(primary)]: { reason: 'quota', at: now, until: now + 60_000, declared: true },
      },
    });
    const c = await checkWith(dir, 'note vocali', { voce: { accettaAudio: async () => false } });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain(model);
    expect(c?.detail).toContain('trascrizione automatica è sospesa');
  });

  it('warns, naming each missing prerequisite with its command, when the model does not listen and nothing is installed', async () => {
    const dir = conTelegram(home());
    const c = await checkWith(dir, 'note vocali', {
      voce: { accettaAudio: async () => false, path: join(dir, 'vuota') },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toMatch(/ffmpeg non è installato/);
    expect(c?.detail).toMatch(/whisper\.cpp non è installato/);
    expect(c?.detail).toMatch(/modello whisper/);
    expect(c?.detail).toMatch(/la prima nota vocale fallirebbe/);
    expect(c?.remedy).toContain('brew install ffmpeg');
    expect(c?.remedy).toContain('brew install whisper-cpp');
    expect(c?.remedy).toContain('ggml-base.bin');
  });

  it('is ok, naming the local transcription, when the smoke transcription passes', async () => {
    const dir = conTelegram(home());
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    mkdirSync(join(dir, 'models'));
    writeFileSync(join(dir, 'models', 'ggml-base.bin'), modelloPlausibileBytes());
    const c = await checkWith(dir, 'note vocali', {
      voce: {
        accettaAudio: async () => false,
        path: bin,
        smoke: async () => ({ ok: true, timings: { ffmpegMs: 12, whisperMs: 340 } }),
      },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toMatch(/si trascrive in casa/i);
    expect(c?.detail).toMatch(/prova di trascrizione riuscita/);
    expect(c?.detail).toContain(join(dir, 'models', 'ggml-base.bin'));
  });

  it('warns when the pieces exist but the smoke transcription fails (#1316)', async () => {
    const dir = conTelegram(home());
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    mkdirSync(join(dir, 'models'));
    writeFileSync(join(dir, 'models', 'ggml-base.bin'), modelloPlausibileBytes());
    const c = await checkWith(dir, 'note vocali', {
      voce: {
        accettaAudio: async () => false,
        path: bin,
        smoke: async () => ({
          ok: false,
          why: 'whisper.cpp ha fallito: failed to load model',
          timings: {},
        }),
      },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toMatch(/prova di trascrizione fallisce/);
  });

  it('audio.mode local skips the catalogue question and reports the last voice note', async () => {
    const dir = conTelegram(home());
    const config = loadConfig(dir);
    saveConfig({ ...config, audio: { mode: 'local' } }, dir);
    writeFileSync(
      join(dir, 'voice-last.json'),
      JSON.stringify({
        at: '2026-12-29T08:00:00.000Z',
        outcome: 'local',
        durationSeconds: 20,
        timings: { ffmpegMs: 100, whisperMs: 2000, totalMs: 2200 },
      }),
    );
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    mkdirSync(join(dir, 'models'));
    writeFileSync(join(dir, 'models', 'ggml-base.bin'), modelloPlausibileBytes());
    const c = await checkWith(dir, 'note vocali', {
      voce: {
        accettaAudio: async () => {
          throw new Error('catalogue must not be asked in local mode');
        },
        path: bin,
        smoke: async () => ({ ok: true, timings: { ffmpegMs: 1, whisperMs: 2 } }),
      },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toMatch(/audio\.mode è "local"/);
    const ultimo = await checkWith(dir, 'ultimo vocale', {});
    expect(ultimo?.level).toBe('ok');
    expect(ultimo?.detail).toContain('trascritto in casa');
    expect(ultimo?.detail).toContain('whisper 2000ms');
  });

  it('reports the missing local model with the consent flag as remedy', async () => {
    const dir = conTelegram(home());
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    const c = await checkWith(dir, 'note vocali', {
      voce: { accettaAudio: async () => false, path: bin },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toMatch(/modello whisper configurato non c'è/);
    expect(c?.remedy).toContain('ggml-base.bin');
  });

  it('reports the hold when the probe fails, even with a configured local transcriber', async () => {
    const dir = conTelegram(home());
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    mkdirSync(join(dir, 'models'));
    writeFileSync(join(dir, 'models', 'ggml-base.bin'), '');
    const c = await checkWith(dir, 'note vocali', {
      voce: {
        accettaAudio: async () => {
          throw new Error('rete giù');
        },
        path: bin,
      },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('capacità audio non verificata');
    expect(c?.detail).toContain('senza invio né trascrizione');
  });

  it('voice out absent from config is off and declared, not a warning (#1319)', async () => {
    const dir = conTelegram(home());
    const c = await checkWith(dir, 'voce in uscita', {
      voce: { accettaAudio: async () => false, path: join(dir, 'vuota') },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toMatch(/spenta: nessun audio\.tts/);
  });

  it('voice out declared but pieces missing warns with the Piper remedies (#1319)', async () => {
    const dir = conTelegram(home());
    const config = loadConfig(dir);
    saveConfig(
      { ...config, audio: { tts: { piperModel: join(dir, 'models', 'voce.onnx') } } },
      dir,
    );
    const c = await checkWith(dir, 'voce in uscita', {
      voce: { accettaAudio: async () => false, path: join(dir, 'vuota') },
    });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toMatch(/piper non è installato/);
    expect(c?.detail).toMatch(/voce piper configurata non c'è/);
    expect(c?.remedy).toContain('pip install piper-tts');
    expect(c?.remedy).toContain('it_IT-paola-medium.onnx');
  });

  it('voice out ready when the synthesis smoke passes, and reports the last spoken reply (#1319)', async () => {
    const dir = conTelegram(home());
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'piper'), '');
    mkdirSync(join(dir, 'models'));
    const modello = join(dir, 'models', 'it_IT-paola-medium.onnx');
    writeFileSync(modello, Buffer.alloc(2 * 1024 * 1024));
    writeFileSync(`${modello}.json`, '{}');
    const config = loadConfig(dir);
    saveConfig({ ...config, audio: { tts: { piperModel: modello } } }, dir);
    writeFileSync(
      join(dir, 'voice-out-last.json'),
      JSON.stringify({
        at: '2026-12-29T09:00:00.000Z',
        outcome: 'sent',
        trigger: 'specchio',
        chars: 42,
        timings: { piperMs: 300, ffmpegMs: 50, uploadMs: 200, totalMs: 600 },
      }),
    );
    const c = await checkWith(dir, 'voce in uscita', {
      voce: {
        accettaAudio: async () => false,
        path: bin,
        smokeOut: async () => ({ ok: true, timings: { piperMs: 280, ffmpegMs: 40 } }),
      },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toMatch(/Piper locale pronto/);
    expect(c?.detail).toMatch(/prova di sintesi riuscita/);
    const ultima = await checkWith(dir, 'ultima voce in uscita', {});
    expect(ultima?.level).toBe('ok');
    expect(ultima?.detail).toContain('bolla vocale inviata');
    expect(ultima?.detail).toContain('piper 300ms');
    expect(ultima?.detail).not.toContain('Domani');
  });
});

/**
 * "Perché non ho `web_search`" costava tre turni di retry, il 03/09/2026:
 * `config.json` dichiarava Tavily, `rot/egress.json` non allowlistava
 * `api.tavily.com`, e la ragione stava già una volta sola in `gateway.err`
 * dal boot — nessuna delle due porte che l'owner guarda (un turno, `muffin
 * doctor`) la diceva. Questo blocco prova che ora entrambe la dicono, dalla
 * stessa funzione (`diagnoseSearch`, `agent/tools/search.ts`), non da due
 * letture che potrebbero divergere.
 */
describe('doctor nomina le capacità spente o tagliate, come sys.inspect', () => {
  it('web_search: stessa ragione e stesso rimedio di `sys.inspect`, dalla stessa fonte', async () => {
    const dir = home();
    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.search = { provider: 'tavily', apiKeyRef: 'secret://tavily' };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    writeSecret('tavily', 'tvly-test-key', dir);
    // rot/egress.json resta quello di `muffin init`: nessun host allowlistato
    // — la lacuna esatta dell'owner.

    const workspace = mkdtempSync(join(tmpdir(), 'muffin-doctor-capgap-ws-'));
    const runtime = buildRuntime(dir, workspace);
    const gap = runtime.capabilityGaps.find((g) => g.capability === 'web_search');
    runtime.close();
    expect(gap).toBeDefined();

    const c = await check(dir, 'capacità: web_search');
    expect(c?.level).toBe('warn');
    // Non "menziona la stessa cosa" — è letteralmente la stessa stringa,
    // perché entrambe le porte chiamano `diagnoseSearch` e nessuna delle due
    // la riscrive con parole proprie.
    expect(c?.detail).toBe(gap?.reason);
    expect(c?.remedy).toBe(gap?.remedy);
    expect(c?.detail).toContain('api.tavily.com');
    expect(c?.remedy).toMatch(/riavvia|muffin rot migrate|nessun sigillo/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('web_search: ok una volta che l’host è allowlistato e il sigillo è rifatto', async () => {
    const dir = home();
    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.search = { provider: 'tavily', apiKeyRef: 'secret://tavily' };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    writeSecret('tavily', 'tvly-test-key', dir);
    const egressPath = join(paths(dir).rot, 'egress.json');
    const egress = JSON.parse(readFileSync(egressPath, 'utf8'));
    egress.allow = ['api.tavily.com'];
    writeFileSync(egressPath, JSON.stringify(egress, null, 2));
    seal(dir, '1', new Date());

    const c = await check(dir, 'capacità: web_search');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('attivo');
    rmSync(dir, { recursive: true, force: true });
  });

  it('web_search: nessuna riga quando la ricerca non è configurata affatto', async () => {
    // La postura deliberata di `agent/runtime.ts`: assente non è un guasto.
    const dir = home();
    const c = await check(dir, 'capacità: web_search');
    expect(c).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('shell_run: spento con la stessa ragione del check `sandbox`, non una parola generica', async () => {
    const dir = home();
    const spia = vi.spyOn(SandboxExecutor.prototype, 'verify').mockResolvedValue({
      available: false,
      mechanism: 'bubblewrap',
      reason: 'contain_failed',
      detail: "bwrap: Can't mount proc on /newroot/proc: Operation not permitted",
      remedy: 'questa macchina non può contenere: nessun comando verrà eseguito',
    });
    try {
      const c = await check(dir, 'capacità: shell_run');
      expect(c?.level).toBe('warn');
      expect(c?.detail).toContain('contain_failed');
      expect(c?.remedy).toContain('non può contenere');
      // Distinto da "tagliato dal tetto": nessuna capacità spenta usa quella
      // parola, e nessuna capacità tagliata dice "non disponibile".
      expect(c?.detail).not.toContain('tetto');
    } finally {
      spia.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shell_run: spento con postura unverified quando il probe regge, CVE nominato (#642)', async () => {
    // Stesso shape di centria-zero: deny/allow verde, bwrap 0.11.1. Prima
    // della boundary condivisa doctor avvertiva sulla riga `sandbox` mentre
    // la riga capacità restava ok — i due non potevano più essere distinti
    // senza leggere due sorgenti diverse. Ora leggono lo stesso verdetto.
    const dir = home();
    const spia = vi.spyOn(SandboxExecutor.prototype, 'verify').mockResolvedValue({
      available: true,
      mechanism: 'bubblewrap',
    });
    try {
      const c = await checkWith(dir, 'capacità: shell_run', {
        bubblewrapVersion: 'bubblewrap 0.11.1',
      });
      expect(c?.level).toBe('warn');
      expect(c?.detail).toMatch(/CVE-2026-87766/);
      expect(c?.detail).toMatch(/unverified/);
      expect(c?.detail).not.toContain('tetto');
      expect(c?.remedy).not.toMatch(/keeps working/i);
    } finally {
      spia.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shell_run: ok quando il contenimento regge', async () => {
    const dir = home();
    // Seatbelt spia: l'esito non deve dipendere da `bwrap --version` su questa
    // macchina (macOS senza bwrap, Linux con 0.11.1, o un host già ≥ 0.12.0).
    const spia = vi.spyOn(SandboxExecutor.prototype, 'verify').mockResolvedValue({
      available: true,
      mechanism: 'seatbelt',
    });
    try {
      const c = await check(dir, 'capacità: shell_run');
      expect(c?.level).toBe('ok');
      // …ma non silenzioso sul perimetro di lettura (#645): la corsia legge
      // l'intero host tranne la deny-list, e la riga lo dice invece di
      // presentarla come lettura di progetto.
      expect(c?.detail).toMatch(/intero host|whole host/i);
    } finally {
      spia.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tetto tool: capability oltre la proiezione restano discoverable, non risultano invisibili', async () => {
    const dir = home();
    const configPath = paths(dir).config;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.models.main = 'modello-mai-schedato-xyz';
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const c = await check(dir, 'capacità: tool');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('conservative');
    expect(c?.detail).toContain('capability native');
    expect(c?.detail).toContain('capability_search');
    expect(c?.detail).not.toContain('invisibili');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('tetto tool: ok quando il profilo risolto copre tutto il catalogo nativo', async () => {
    const dir = home();
    const c = await check(dir, 'capacità: tool');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('il nucleo resta visibile');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * Da dove viene il legame owner — DAY-1 B15.
 *
 * Stessa famiglia di fatto invisibile del tetto di spesa qui sopra, con la
 * posta più alta: `surfaces.telegram.ownerUserId` decide **chi ha autorità**,
 * e in un `config.json` ordinario lo riscrive qualunque processo che gira come
 * l'owner. I quattro stati vanno detti separati, o «c'è un owner» finisce per
 * leggersi come «l'owner è protetto».
 */
describe('doctor names where the owner binding lives', () => {
  const conConfigTelegram = (dir: string, ownerUserId: number): void => {
    const config = loadConfig(dir);
    saveConfig(
      {
        ...config,
        surfaces: {
          ...config.surfaces,
          enabled: [...config.surfaces.enabled, 'telegram'],
          telegram: { ownerUserId, ownerChatId: ownerUserId },
        },
      },
      dir,
    );
  };

  it('says nothing at all when nothing is bound anywhere', async () => {
    const dir = home();
    expect(await check(dir, 'owner binding')).toBeUndefined();
    expect(await check(dir, 'owner binding legacy')).toBeUndefined();
  });

  it('names the sealed file when the binding is inside the seal', async () => {
    const dir = home();
    expect(
      sealOwnerBinding(dir, { telegram: { userId: 999, chatId: 999 } }, { out: () => {} }).ok,
    ).toBe(true);
    const c = await check(dir, 'owner binding');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('rot/owner.json — telegram 999');
  });

  it('calls a config-only binding legacy, and names the command that seals it', async () => {
    const dir = home();
    conConfigTelegram(dir, 111);
    const c = await check(dir, 'owner binding legacy');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('telegram 111');
    // La conseguenza, non solo lo stato: è la riga che dice perché importa.
    expect(c?.detail).toMatch(/qualunque processo che gira come te/);
    expect(c?.remedy).toContain('muffin surface enable telegram');
  });

  it('on hardened does not promise an automatic reseal — it names the privilege owning rot/', async () => {
    const dir = home();
    conConfigTelegram(dir, 111);
    const c = await checkWith(dir, 'owner binding legacy', { hardened: true });
    expect(c?.level).toBe('warn');
    expect(c?.remedy).toContain('muffin surface enable telegram');
    // La bugia misurata in #569: su hardened l'enable girato da questo
    // processo non scrive rot/owner.json né risigilla, quindi il rimedio non
    // può promettere il giro automatico — deve nominare il privilegio.
    expect(c?.remedy).not.toContain('scrive rot/owner.json e risigilla nello stesso giro');
    expect(c?.remedy).toMatch(/hardened/);
    expect(c?.remedy).toMatch(/privilegio che possiede rot\//);
  });

  it('with the single-user override keeps promising the automatic reseal', async () => {
    const dir = home();
    conConfigTelegram(dir, 111);
    const c = await checkWith(dir, 'owner binding legacy', { hardened: false });
    expect(c?.level).toBe('warn');
    expect(c?.remedy).toContain('scrive rot/owner.json nello stesso giro');
  });

  it('says which of two disagreeing bindings wins', async () => {
    const dir = home();
    conConfigTelegram(dir, 111);
    sealOwnerBinding(dir, { telegram: { userId: 999, chatId: 999 } }, { out: () => {} });
    const c = await check(dir, 'owner binding');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('rot/owner.json 999');
    expect(c?.detail).toContain('config.json 111');
    expect(c?.detail).toMatch(/vince rot\/owner\.json/);
  });

  it('a hand-edited valid owner.json still binds without a reseal (ADR-0108)', async () => {
    const dir = home();
    conConfigTelegram(dir, 111);
    sealOwnerBinding(dir, { telegram: { userId: 999, chatId: 999 } }, { out: () => {} });
    writeFileSync(
      join(dir, 'rot', 'owner.json'),
      JSON.stringify({ schemaVersion: 1, telegram: { userId: 111, chatId: 111 } }),
    );
    const c = await check(dir, 'owner binding');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('telegram 111');
  });
});

describe('model routing (issue #501)', () => {
  it('warns, with remedy, when pins derive from another model era', async () => {
    const dir = home();
    const c = loadConfig(dir);
    saveConfig(
      {
        ...c,
        models: { main: 'google/gemma-4-31b-it', light: 'google/gemma-4-26b-a4b-it' },
        provider: { ...c.provider, routing: { only: ['alibaba'] }, routingForFamily: 'qwen' },
      },
      dir,
    );
    const found = await check(dir, 'model routing');
    expect(found?.level).toBe('warn');
    expect(found?.detail).toContain('alibaba');
    expect(found?.remedy).toContain('muffin model main google/gemma-4-31b-it');
    rmSync(dir, { recursive: true, force: true });
  });

  it('is silent with no pins or marker, ok when the marker confirms', async () => {
    const plain = home();
    expect(await check(plain, 'model routing')).toBeUndefined();
    rmSync(plain, { recursive: true, force: true });

    const dir = home();
    const c = loadConfig(dir);
    saveConfig(
      {
        ...c,
        provider: { ...c.provider, routing: { dataCollection: 'deny' }, routingForFamily: 'qwen' },
        models: { main: 'qwen/qwen3.8-27b', light: 'qwen/qwen3.8-flash' },
      },
      dir,
    );
    // Solo policy, niente pin: niente da confrontare, nemmeno col marcatore.
    expect(await check(dir, 'model routing')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('ok quando il marcatore conferma i pin', async () => {
    const dir = home();
    const c = loadConfig(dir);
    saveConfig(
      {
        ...c,
        provider: { ...c.provider, routing: { only: ['alibaba'] }, routingForFamily: 'qwen' },
        models: { main: 'qwen/qwen3.8-27b', light: 'qwen/qwen3.8-flash' },
      },
      dir,
    );
    const found = await check(dir, 'model routing');
    expect(found?.level).toBe('ok');
    expect(found?.detail).toContain('qwen');
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * DT-09 §3: il drift del vault in una riga — l'etichetta stale finché il
 * watcher non è cablato in un processo longevo.
 *
 * La forma è quella che `audit()` già garantisce (`core/vault/vault.ts`):
 * directory contro indice, stesso censimento del reindex. Qui si prova solo
 * che `doctor` la riporta col rimedio giusto, sul tenant `host` come
 * `muffin vault check`.
 */
describe('doctor reports vault drift with the reindex remedy', () => {
  it('is ok on a fresh home — empty vault, nothing to drift', async () => {
    const dir = home();
    const c = await check(dir, 'vault');
    expect(c?.level).toBe('ok');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok, naming the alignment, once the index matches the directory', async () => {
    const dir = home();
    writeFileSync(join(paths(dir).vault, 'nota.md'), '# Nota\n\ntesto\n');
    const runtime = buildRuntime(dir, dir);
    await runtime.vault.reindex('host');
    runtime.close();

    const c = await check(dir, 'vault');
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain('allineato');
    expect(c?.remedy).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns with the reindex remedy when a hand edit made the index stale', async () => {
    const dir = home();
    writeFileSync(join(paths(dir).vault, 'nota.md'), '# Nota\n\nprima\n');
    const runtime = buildRuntime(dir, dir);
    await runtime.vault.reindex('host');
    runtime.close();
    writeFileSync(join(paths(dir).vault, 'nota.md'), '# Nota\n\nseconda, a mano\n');

    const c = await check(dir, 'vault');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain("cambiati dopo l'indice");
    expect(c?.remedy).toContain('muffin vault reindex');
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns when a file was never indexed at all', async () => {
    const dir = home();
    writeFileSync(join(paths(dir).vault, 'nota.md'), '# Nota\n\ntesto\n');
    const runtime = buildRuntime(dir, dir);
    await runtime.vault.reindex('host');
    runtime.close();
    writeFileSync(join(paths(dir).vault, 'altra.md'), '# Altra\n\nmai vista\n');

    const c = await check(dir, 'vault');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('non indicizzati');
    expect(c?.remedy).toContain('muffin vault reindex');
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns when an indexed file disappeared from disk', async () => {
    const dir = home();
    writeFileSync(join(paths(dir).vault, 'nota.md'), '# Nota\n\ntesto\n');
    const runtime = buildRuntime(dir, dir);
    await runtime.vault.reindex('host');
    runtime.close();
    rmSync(join(paths(dir).vault, 'nota.md'));

    const c = await check(dir, 'vault');
    expect(c?.level).toBe('warn');
    expect(c?.detail).toContain('file spariti');
    expect(c?.remedy).toContain('muffin vault reindex');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('doctor says whether a photo would be seen, before the first one arrives', () => {
  const conTelegram = (dir: string): string => {
    const file = join(paths(dir).home, 'config.json');
    const config = JSON.parse(readFileSync(file, 'utf8')) as { surfaces: Record<string, unknown> };
    config.surfaces = { ...config.surfaces, enabled: ['cli', 'telegram'] };
    writeFileSync(file, JSON.stringify(config, null, 2));
    return dir;
  };

  it('says nothing when no photo-carrying surface is enabled', async () => {
    const dir = home();
    const c = await checkWith(dir, 'vista', { vista: { vedeImmagini: async () => true } });
    expect(c).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok, naming the model, when the configured model sees images', async () => {
    const dir = conTelegram(home());
    const c = await checkWith(dir, 'vista', { vista: { vedeImmagini: async () => true } });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toMatch(/vede le immagini/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ok, naming who describes, when the main model is blind but the light one sees', async () => {
    const dir = conTelegram(home());
    const config = loadConfig(dir);
    const c = await checkWith(dir, 'vista', {
      vista: { vedeImmagini: async (modello: string) => modello === config.models.light },
    });
    expect(c?.level).toBe('ok');
    expect(c?.detail).toContain(config.models.light);
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns with the remedy when nobody sees', async () => {
    const dir = conTelegram(home());
    const c = await checkWith(dir, 'vista', { vista: { vedeImmagini: async () => false } });
    expect(c?.level).toBe('warn');
    expect(c?.detail).toMatch(/restano fuori dal turno/);
    expect(c?.remedy).toContain('/model');
    rmSync(dir, { recursive: true, force: true });
  });
});
