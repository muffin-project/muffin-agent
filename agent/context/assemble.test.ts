import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../../cli/init.js';
import { paths } from '../../core/config/config.js';
import type { Principal } from '../../core/policy/types.js';
import type { TodoItem } from '../../core/turns/todo.js';
import { buildRuntime, type Runtime } from '../runtime.js';
import {
  buildSystemPromptBlocks,
  minimalSystemPrompt,
  renderSystemPrompts,
  tenantClass,
  todoSection,
  visibleTools,
} from './assemble.js';

/**
 * The prompt is a function of the tenant, and the tool list is a function of the
 * principal.
 *
 * Asserted through `buildRuntime` — the production assembly — for the same
 * reason `persona.test.ts` is: what was wrong here was never the builder. The
 * defect was that `buildSystemPrompt` took no tenant at all, so a group turn
 * received, byte for byte, the owner's prompt: the owner's private pact from
 * `identity.md`, and the persona section that tells the agent to *elicit
 * personal facts* one at a time — in the one tenant whose memory is not the
 * owner's.
 */

const WORKSPACE = mkdtempSync(join(tmpdir(), 'muffin-assemble-ws-'));

/**
 * Il nonce del recinto delle skill, fissato.
 *
 * È per-installazione e casuale, e deve esserlo: se fosse una costante di
 * repository chiunque lo saprebbe. Ma un prompt fissato per byte non può
 * dipendere da un valore casuale, quindi il test lo scrive prima di bootare —
 * dichiarando così che il prompt varia per *questo* valore e per nient'altro.
 */
const NONCE_FISSO = 'aaaaaaaaaaaa';

function bootHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'muffin-assemble-'));
  // No turn runs, so the key is never used — the check stays model-free.
  runInit({ home, apiKey: 'sk-assemble-never-called' });
  writeFileSync(paths(home).promptNonce, `${NONCE_FISSO}\n`, 'utf8');
  return home;
}

function boot(home: string): Runtime {
  return buildRuntime(home, WORKSPACE);
}

const OWNER: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
const MEMBER: Principal = {
  kind: 'member',
  connector: 'telegram',
  tenantId: 'group:telegram:-100',
  externalId: '77',
};

describe('which class a turn belongs to', () => {
  it('gives the host tenant to the owner class and every other tenant to the group class', () => {
    expect(tenantClass(OWNER, 'host')).toBe('owner');
    expect(tenantClass(MEMBER, 'group:telegram:-100')).toBe('group');
    expect(tenantClass(MEMBER, 'community:amici')).toBe('group');
  });

  it('sends the host work of the autonomous principals to the owner class', () => {
    // The scheduler and the observing spine run on the host, for the owner, on
    // the owner's own memory. A group prompt there would make the daily brief
    // talk to its owner as a guest in someone else's room.
    expect(tenantClass({ kind: 'system', source: 'scheduler' }, 'host')).toBe('owner');
    expect(tenantClass({ kind: 'system', source: 'consolidation' }, 'host')).toBe('owner');
    expect(tenantClass({ kind: 'agent', role: 'dev' }, 'host')).toBe('owner');
  });

  it('falls to the group class whenever either half is not host work', () => {
    // Two independent conditions, each failing towards the narrower prompt. A
    // member carrying the host tenant is not constructible through any
    // connector today; if one ever builds it, the answer must not be "here is
    // the owner's identity file".
    expect(tenantClass(MEMBER, 'host')).toBe('group');
    expect(tenantClass(OWNER, 'group:telegram:-100')).toBe('group');
    expect(tenantClass({ kind: 'system', source: 'scheduler' }, 'group:telegram:-1')).toBe('group');
  });
});

describe('stable system prompt assembly', () => {
  it('è identico a se stesso fra due processi — o la cache non prende mai', () => {
    // Misurato prima di essere riparato: il recinto delle skill prendeva un
    // nonce nuovo a ogni chiamata, e ogni `muffin run` è un processo, quindi il
    // prefisso del prompt era diverso ogni volta e la cache del provider non
    // poteva prendere per costruzione. Due boot **della stessa home**: due SHA
    // uguali. Due home diverse devono invece differire, o il nonce non è un
    // nonce — ed è la seconda metà che rende questo test una prova.
    const home = mkdtempSync(join(tmpdir(), 'muffin-assemble-'));
    runInit({ home, apiKey: 'sk-assemble-never-called' });
    const uno = boot(home);
    const primo = uno.deps.systemPrompts.owner;
    uno.close();
    const due = boot(home);
    const secondo = due.deps.systemPrompts.owner;
    due.close();
    expect(secondo).toBe(primo);

    const altra = boot(bootHome());
    try {
      expect(altra.deps.systemPrompts.owner).not.toBe(primo);
    } finally {
      altra.close();
    }
  });

  it('keeps the V2 owner and group prefixes byte-for-byte stable', () => {
    // Captured from the existing opt-in V2 on dev before D1. V1 homes
    // invalidate their cached prefixes once. Existing V2 homes keep theirs.
    const runtime = boot(bootHome());
    try {
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      expect(hash(runtime.deps.systemPrompts.owner)).toBe(
        '4580e15a477c2ddc51b304579d12d8d7239ed74633c8c114a87bb0e4217dcf9e',
      );
      expect(hash(runtime.deps.systemPrompts.group)).toBe(
        'ee5fe7f22d4c4e7464e4d76c54cbf31d0588ef9069f057963afb61b4905524bd',
      );
    } finally {
      runtime.close();
    }
  });

  it('uses the same work rules in the minimal fallback, with the safety note in safe mode', () => {
    const blocks = buildSystemPromptBlocks(bootHome(), true);
    const rules = blocks.owner.find((b) => b.name === 'work-rules')?.text ?? '';
    const safeMode = blocks.owner.find((b) => b.name === 'safe-mode')?.text ?? '';
    expect(rules).toContain('## Quando il risultato è incerto');
    expect(safeMode).toContain('Il Root of Trust è divergente');
    expect(minimalSystemPrompt(false)).toContain(rules);
    expect(minimalSystemPrompt(true)).toContain(rules);
    expect(minimalSystemPrompt(true)).toContain(safeMode);
  });

  it('uses the model name in turn context and explains discovery of authorized tools', () => {
    const runtime = boot(bootHome());
    try {
      for (const prompt of Object.values(runtime.deps.systemPrompts)) {
        expect(prompt).not.toContain('concateno `sys_inspect`');
        expect(prompt).toContain('è già in «Questo turno»');
        expect(prompt).toContain('capability_search');
        expect(prompt).toContain('autorizzata');
        expect(prompt).toContain('anche quando i tool visibili coprono altre parti');
        expect(prompt).toContain('Non invent');
        expect(prompt).not.toMatch(/I tool che (hai|ho) sono quelli che (vedi|vedo)/);
      }
    } finally {
      runtime.close();
    }
  });
});

describe('what a group turn is allowed to be told', () => {
  it("carries nothing from the owner's identity file", () => {
    // Found while fixing this suite for c090dce (2026-08-17): the injected
    // heading used to be `'## Chi sei\n'`, which does not occur in the real
    // `identity.md` — its heading is `'## Chi sei per me\n'` — so the
    // `.replace()` below was a silent no-op and the two `toContain` assertions
    // on `owner` passed anyway, because "Sei il mio secondo cervello" is *also*
    // verbatim real prose at `identity.md:11`. The test read green for the
    // wrong reason. Fixed to the real heading, with a marker string that
    // cannot coincidentally already be in the file.
    //
    // ADR-0112: editing the home copy by hand makes it the legacy pact that
    // still replaces the foundation, so the marker reaches the owner from it.
    const home = bootHome();
    const identity = join(paths(home).rot, 'identity.md');
    const edited = readFileSync(identity, 'utf8').replace(
      '## Come stai insieme\n',
      '## Come stai insieme\n\nMARCATORE-IDENTITY-SOLO-OWNER.\n',
    );
    expect(edited).toContain('MARCATORE-IDENTITY-SOLO-OWNER');
    writeFileSync(identity, edited);
    const runtime = boot(home);
    try {
      const { owner, group } = runtime.deps.systemPrompts;
      // Present on the owner side, so the absence below is a filter and not a
      // file that failed to load.
      expect(owner).toContain('MARCATORE-IDENTITY-SOLO-OWNER');
      expect(owner).toContain('Sei curioso');
      expect(group).not.toContain('MARCATORE-IDENTITY-SOLO-OWNER');
      expect(group).not.toContain('Sei curioso');
    } finally {
      runtime.close();
    }
  });

  it("never carries persona.md's owner-facing content into the group prompt", () => {
    // 2026-08-17 (`slice/identita`): this used to check for a specific section,
    // "Al primo incontro" — 1,330 characters of the *old template* persona.md
    // that instructed the agent to elicit name and occupation, one piece at a
    // time. Commit c090dce replaced persona.md with the owner's real text,
    // which does not have that section at all any more (a defensible rewrite,
    // not a regression: the historical defect this whole module exists to
    // close was never about that one section — it was `persona.md` reaching
    // the group *at all*, whatever it happens to say this month). So this now
    // asserts the general property directly: three sentences unique to the
    // current `persona.md` (verified absent from `voice.md`, `identity.md` and
    // every hardcoded block in this file) are addressed to the owner and must
    // never reach a stranger.
    const runtime = boot(bootHome());
    try {
      const { owner, group } = runtime.deps.systemPrompts;
      expect(owner).toContain('il mio compagno di pensiero e di lavoro');
      expect(owner).toContain('Se col tempo diventi bravissimo a darmi ragione, abbiamo fallito.');
      expect(owner).toContain('Sei curioso');

      expect(group).not.toContain('il mio compagno di pensiero e di lavoro');
      expect(group).not.toContain(
        'Se col tempo diventi bravissimo a darmi ragione, abbiamo fallito.',
      );
      expect(group).not.toContain('Sei curioso');
    } finally {
      runtime.close();
    }
  });

  it('states the guest posture instead of leaving the room undescribed', () => {
    const runtime = boot(bootHome());
    try {
      const { group } = runtime.deps.systemPrompts;
      expect(group).toContain('Sono Muffin');

      // Every phrase below is unique to the group persona. `/ospite/` was the
      // first assertion here and it was theatre: `voice.md` §"Quando parli in
      // gruppo" contains the word, so deleting the entire posture block from
      // the persona left this test — and the whole suite — green. Caught by
      // mutation, which is the only thing that catches this class.
      expect(group).toContain('## Dove sei adesso');
      // `\s+` across the phrases that wrap: the assertion is about the rule
      // being stated, not about where the paragraph happens to break.
      expect(group).toMatch(/non faccio domande per conoscere\s+chi c'è/);
      expect(group).toMatch(/Quello che so del mio owner non è materiale di conversazione/);
      expect(group).toMatch(/Non tratto chi scrive come il mio owner/);
    } finally {
      runtime.close();
    }
  });

  it('keeps group etiquette in the guest posture, not in a second voice file', () => {
    const home = bootHome();
    const runtime = boot(home);
    try {
      const { group } = runtime.deps.systemPrompts;
      expect(group).toContain('In gruppo occupo meno spazio che in privato');
      expect(group).toContain('🧁 è ancora più raro in gruppo');
      expect(group).toContain('Il registro segue il momento');
      const blocchi = buildSystemPromptBlocks(home, false);
      expect(blocchi.owner.find((b) => b.name === 'voice')).toBeUndefined();
      expect(blocchi.group.find((b) => b.name === 'voice')).toBeUndefined();
      expect(blocchi.group.find((b) => b.name === 'identity')).toBeUndefined();
    } finally {
      runtime.close();
    }
  });

  it('does not advertise the skills a member cannot open', () => {
    const home = bootHome();
    const skillDir = join(home, 'skills', 'brief-giornata');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: brief-giornata\ndescription: Prepara il brief della giornata.\n---\n# Brief\nTre righe.\n`,
    );
    const runtime = boot(home);
    try {
      // `skill.read` is hostOnly, so the door is shut for a member by the
      // kernel. Listing the skills anyway is the same defect as showing the
      // tool: a catalogue of things the answer will be "no" to.
      expect(runtime.deps.systemPrompts.owner).toContain('brief-giornata');
      expect(runtime.deps.systemPrompts.group).not.toContain('brief-giornata');
    } finally {
      runtime.close();
    }
  });

  it('keeps the operational rules, which are not about the owner', () => {
    const runtime = boot(bootHome());
    try {
      const { group, owner } = runtime.deps.systemPrompts;
      // `#` e non `##`: i blocchi si concatenano e i primi aprono con `#`, e
      // un `##` qui finiva annidato sotto la sezione precedente — le regole sui
      // tool lette come una sottosezione della voce.
      expect(group).toContain('# Come lavoro');
      expect(group).toContain('non da aggirare in silenzio');
      // The three rules added on 26/08 are about the turn too, so they belong
      // to both classes — `WORK_RULES_V2` is one constant in both lists, and this
      // pins that it stays that way rather than being forked per class.
      for (const rule of [
        'lo chiede il kernel',
        'mi chiedo cosa è cambiato',
        'Ok, vado a guardare',
      ]) {
        expect(group).toContain(rule);
        expect(owner).toContain(rule);
      }
      // Form rules apply everywhere: a second voice for groups is how the two
      // drift, and drift in this file is measured in emoji thresholds.
      expect(group).toContain('deve esserci evidenza');
    } finally {
      runtime.close();
    }
  });
});

/**
 * I pavimenti della stanza — la trappola scritta in `assemble.ts` e facile da
 * non vedere, resa un test.
 *
 * `voice.md` arriva a **tutte e due** le classi; `identity.md` solo all'owner.
 * Quindi una frase presente in entrambi non è un doppione: è **l'unica copia
 * che il gruppo riceve**, e cancellarla come ridondante toglie in silenzio un
 * pavimento alla stanza piena di sconosciuti mentre il prompt dell'owner
 * continua a sembrare a posto. `muffin prompt show --eco` misura la
 * sovrapposizione ma non conosce questa regola: misura, non decide.
 *
 * Nove regole, e per ognuna la sola cosa che serve sapere è dove ne vive
 * l'altra copia. Sono asserite **per versione**, così una potatura futura di
 * `defaults/v2/voice.md` che ne cancella una perché «c'è già in identity.md»
 * fallisce qui invece che nella chat di un estraneo.
 *
 * `identity.md` non ha una v2 (è sigillato), quindi la lista vale identica per
 * entrambe: è esattamente ciò che rende il confronto per versione utile.
 */
describe('i pavimenti che la stanza riceve solo da voice.md', () => {
  /**
   * `[regola, frase-o-forma nel prompt di gruppo, dove sta l'altra copia]`.
   *
   * Le forme sono regex e non stringhe intere perché il testo va a capo dove
   * capita: la proprietà è che la regola sia detta, non dove si spezza la riga.
   */
  const PAVIMENTI: readonly (readonly [string, RegExp, string])[] = [
    [
      'niente azioni simulate',
      /Se descrivo un'azione al passato,?\s+deve\s+esserci\s+evidenza/,
      'identity.md §«Cosa non fai mai»: «Non fingi di ricordare, aver visto, controllato, eseguito»',
    ],
    [
      '«non lo so» invece di una certezza falsa',
      /[«"]Non lo so[»"]\s+è\s+meglio\s+di\s+una\s+certezza\s+falsa/,
      'identity.md §«Come ti comporti quando è difficile»: «Quando non sai, dici che non sai»',
    ],
    [
      "un'inferenza si sente che è un'inferenza",
      /[«"]mi\s+sembra\s+che\.\.\.[»"]|ho\s+l'impressione\s+che/,
      'identity.md: «Non trasformi una tua inferenza su di me in un fatto»',
    ],
    [
      'niente terapeuta, coach, motivational speaker',
      /Non\s+faccio\s+[^\n]*(coach|terapeuta|motivational\s+speaker)/,
      'identity.md: «Non fai il terapeuta, il coach o il motivational speaker»',
    ],
    [
      "niente framework o piani d'azione",
      /framework[^\n]*piani d'azione|piani d'azione[^\n]*framework/i,
      "persona.md (owner) e voice.md (la stanza): «Non propongo framework, piani d'azione o «i tre passi per»»",
    ],
    [
      'ridere con, non di',
      /Rido\s+con\s+te,\s+non\s+di\s+te/,
      'persona.md (owner) e voice.md (la stanza)',
    ],
    [
      'niente linguaggio da assistente generico',
      /come\s+posso\s+aiutarti\?/,
      'persona.md, che al gruppo non arriva: «Un assistente cerca soprattutto di essere utile alla richiesta davanti a lui»',
    ],
    [
      'niente emozioni o continuità finte',
      /Non\s+fingo\s+continuità\s+emotiva/,
      'identity.md: «Non devi inventarti emozioni umane»; GROUP_PERSONA lo dice a sua volta, ed è la sola con due copie',
    ],
    [
      'la memoria non si ostenta',
      /Non\s+ostento\s+la\s+memoria/,
      'identity.md §«La relazione nel tempo»: «Non ostentare la memoria»',
    ],
  ];

  /** Floors supplied by the shared operating text. */
  const PAVIMENTI_OPERATIVI: readonly (readonly [string, RegExp])[] = [
    ['tre esiti distinti dopo un crash', /potrebbe\s+essere\s+successo/],
    ['un tool negato si dice', /non\s+da\s+aggirare\s+in\s+silenzio/],
    ['un limite non si inventa', /non\s+invento\s+una\s+policy\s+o\s+un\s+permesso/],
  ];

  it('la stanza riceve tutti i pavimenti', () => {
    const home = bootHome();
    const gruppo = renderSystemPrompts(buildSystemPromptBlocks(home, false)).group;
    for (const [regola, forma, altraCopia] of PAVIMENTI) {
      expect(gruppo, `${regola} — altrove solo in: ${altraCopia}`).toMatch(forma);
    }
    for (const [regola, forma] of PAVIMENTI_OPERATIVI) {
      expect(gruppo, regola).toMatch(forma);
    }
    // E le regole di gruppo vere e proprie, che nessun altro blocco porta.
    expect(gruppo).toMatch(/In\s+gruppo\s+occupo\s+meno\s+spazio\s+che\s+in\s+privato/);
    expect(gruppo).toMatch(/Non\s+sono\s+il\s+filo\s+principale\s+della\s+conversazione/);
    expect(gruppo).toMatch(/informazioni\s+private\s+dell'owner\s+non\s+diventano\s+materiale/);
    expect(gruppo).toMatch(/🧁 è ancora più raro/);
  });

  it("il saluto dell'owner apre uno scambio", () => {
    const home = bootHome();
    const owner = renderSystemPrompts(buildSystemPromptBlocks(home, false)).owner;
    // The character eval sends the same greeting with empty and seeded
    // context. Both consume this shared owner identity.
    expect(owner).toContain('Un saluto può già essere voglia di parlare');
    expect(owner).toContain('lascia un appiglio per continuare');
    expect(owner).toContain("Se c'è un filo concreto che qui conta, riprendilo con tatto");
    expect(owner).toMatch(/## Registro/);
    expect(owner).toMatch(/Lavoro resta lavoro/);
    expect(owner).toMatch(/Lo scherzo si risponde con lo scherzo/);
    expect(owner).toMatch(/Un momento delicato chiede sintonia/);
  });

  it("la stanza non riceve niente del patto dell'owner", () => {
    const home = bootHome();
    const blocchi = buildSystemPromptBlocks(home, false);
    const gruppo = renderSystemPrompts(blocchi).group;
    const owner = renderSystemPrompts(blocchi).owner;
    // Presente da una parte, assente dall'altra: senza la prima metà questo
    // sarebbe un test che passa perché il file non si è caricato.
    expect(owner).toContain('Sei curioso');
    expect(gruppo).not.toContain('Sei curioso');
    expect(gruppo).not.toContain('il mio compagno di pensiero e di lavoro');
    expect(blocchi.group.map((b) => b.name)).not.toContain('identity');
  });
});

describe('the tool list a principal is shown', () => {
  it('hides every host-only tool from a member', () => {
    const runtime = boot(bootHome());
    try {
      const all = runtime.deps.tools;
      const caps = runtime.deps.capabilities;
      const forMember = visibleTools(all, MEMBER, caps, undefined);

      expect(forMember.length).toBeGreaterThan(0);
      expect(forMember.length).toBeLessThan(all.length);
      for (const tool of forMember) {
        expect(caps?.get(tool.capability)?.hostOnly, tool.spec.name).toBe(false);
      }
      // And the shape of the loss is named, not just counted.
      const names = forMember.map((t) => t.spec.name);
      expect(names).toContain('memory_search');
      expect(names).not.toContain('fs_read');
      expect(names).not.toContain('fs_write');
      expect(names).not.toContain('skill_read');
    } finally {
      runtime.close();
    }
  });

  it('hides nothing from the owner, the scheduler or the dev agent', () => {
    const runtime = boot(bootHome());
    try {
      const all = runtime.deps.tools;
      const caps = runtime.deps.capabilities;
      expect(visibleTools(all, OWNER, caps, undefined)).toEqual(all);
      expect(visibleTools(all, { kind: 'system', source: 'scheduler' }, caps, undefined)).toEqual(
        all,
      );
      expect(visibleTools(all, { kind: 'agent', role: 'dev' }, caps, undefined)).toEqual(all);
    } finally {
      runtime.close();
    }
  });

  it('agrees with the kernel in both directions, without being the kernel', () => {
    // Defence in depth only means something if the two depths agree. The filter
    // is derived from the same declarations `decide.ts:132` reads, so this
    // cross-check fails the moment they diverge — and it reads the real
    // assembled `decide`, never a hand-built one.
    const runtime = boot(bootHome());
    try {
      const { tools, capabilities, decide } = runtime.deps;
      const shown = new Set(
        visibleTools(tools, MEMBER, capabilities, undefined).map((t) => t.spec.name),
      );
      let refused = 0;
      for (const tool of tools) {
        const decision = decide({
          principal: MEMBER,
          tenant: MEMBER.tenantId,
          capability: tool.capability,
          resource: { kind: 'none' },
          args: {},
          taint: 2,
        });
        const hostOnlyRefusal =
          decision.effect === 'deny' && decision.detail === 'host-only capability';
        if (hostOnlyRefusal) refused += 1;
        // Shown ⇒ not refused for being host-only; refused ⇒ not shown.
        expect(shown.has(tool.spec.name), tool.spec.name).toBe(!hostOnlyRefusal);
      }
      expect(refused).toBeGreaterThan(0);
    } finally {
      runtime.close();
    }
  });

  it('hides an undeclared capability from a member rather than betting on it', () => {
    // The kernel answers `no_capability` for everyone, so hiding it from the
    // member costs nothing and keeps the direction of the failure fail-closed.
    const runtime = boot(bootHome());
    try {
      const rogue = { ...runtime.deps.tools[0]!, capability: 'not.declared' };
      const shown = visibleTools([rogue], MEMBER, runtime.deps.capabilities, undefined);
      expect(shown).toEqual([]);
      expect(visibleTools([rogue], OWNER, runtime.deps.capabilities, undefined)).toEqual([rogue]);
    } finally {
      runtime.close();
    }
  });

  it('shows a member nothing when declarations are absent, rather than everything', () => {
    // `capabilities` is mandatory on `LoopDeps` now — no real construction site
    // can omit it, and `tsc` refuses the build if one tries (proven outside
    // this file: reverting the field to optional and dropping it from
    // `agent/runtime.ts`'s construction of `deps` is a compile error).
    //
    // This test is the second, independent line of defence for a caller that
    // reaches `visibleTools` from outside the type checker — a `.js` importer,
    // an `as any` — which is the only way `capabilities` can still be falsy
    // here. Before this slice that path filtered *nothing* and handed a member
    // every host-only tool by name; it must now fail closed. Mutating the
    // guard back to `return tools` reproduces exactly that regression and
    // turns this test red.
    const runtime = boot(bootHome());
    try {
      const senzaTipo = undefined as unknown as typeof runtime.deps.capabilities;
      expect(visibleTools(runtime.deps.tools, MEMBER, senzaTipo, undefined)).toEqual([]);
      // The owner is never filtered, absence of declarations or not.
      expect(visibleTools(runtime.deps.tools, OWNER, senzaTipo, undefined)).toEqual(
        runtime.deps.tools,
      );
    } finally {
      runtime.close();
    }
  });
});

describe('session plans remain context, independent of age', () => {
  const item = (updatedAt: string): TodoItem => ({
    seq: 1,
    text: 'Build an unrelated animation.',
    state: 'pending',
    note: null,
    tier: 0,
    dueAt: null,
    createdAt: updatedAt,
    updatedAt,
  });

  it('empty plans cost no context', () => {
    expect(todoSection([])).toBe('');
  });

  it('keeps readable plan state without defining the current Turn completion', () => {
    const out = todoSection([item('2026-09-30T09:30:00Z')]);
    expect(out).toContain('Build an unrelated animation.');
    expect(out).toContain('pending');
    expect(out).toContain('contesto');
    expect(out).not.toContain('Il lavoro è finito');
    expect(out).not.toContain('chiedi prima');
    expect(out).not.toContain('Sono aperti:');
  });

  it('age does not change which request the plan authorizes', () => {
    expect(todoSection([item('2026-09-30T09:30:00Z')])).toBe(
      todoSection([item('2020-01-01T00:00:00Z')]),
    );
  });
});
