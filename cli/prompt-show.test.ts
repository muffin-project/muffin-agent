import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_IDENTITY } from '../agent/context/identity.js';
import { buildRuntime } from '../agent/runtime.js';
import { paths } from '../core/config/config.js';
import { sha256 } from '../core/rot/verify.js';
import { runInit } from './init.js';
import { cmdPromptShow, cmdPromptVersion } from './prompt-show.js';

/**
 * `muffin prompt show` has to be **truthful**, not merely functional: its one
 * job is proving what the model receives, so a test that only checks "it
 * prints something plausible" would pass on a command that quietly drifted
 * from production. Every assertion below compares the command's output
 * against the *same* `buildRuntime(...).deps.systemPrompts` the loop sends to
 * the provider (`agent/loop.ts:996`) — never a hand-written expectation of
 * what the prompt "should" contain, because that would only prove this file
 * agrees with itself.
 *
 * The end-to-end version of this same claim — a real `muffin run` against a
 * fake provider, its captured request compared against `prompt show` on the
 * same home — is the A2/A3 acceptance scenario
 * (`evals/acceptance/scenarios/a-lifecycle.accept.ts`). This file is the fast,
 * fine-grained layer underneath it.
 */

const WORKSPACE = mkdtempSync(join(tmpdir(), 'muffin-prompt-show-ws-'));

function bootHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'muffin-prompt-show-'));
  runInit({ home, apiKey: 'sk-prompt-show-never-called' });
  return home;
}

function capture(fn: () => number): { out: string; err: string; code: number } {
  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
  try {
    const code = fn();
    return { out, err, code };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

/** The real owner/group prompts for this home, through the same construction `buildRuntime` uses everywhere else. */
function realPrompts(home: string): { owner: string; group: string } {
  const runtime = buildRuntime(home, WORKSPACE);
  try {
    return { owner: runtime.deps.systemPrompts.owner, group: runtime.deps.systemPrompts.group };
  } finally {
    runtime.close();
  }
}

describe('muffin prompt show', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prints, byte for byte, the same owner prompt the loop would send', () => {
    const home = bootHome();
    const { owner } = realPrompts(home);
    const { out, code } = capture(() => cmdPromptShow(home, []));
    expect(code).toBe(0);
    // Exactly one trailing newline is the command's own convention (a text
    // stream ends with one) — normalized here rather than baked into
    // `realPrompts`, so the comparison states what it is instead of hiding it
    // in a helper.
    expect(out).toBe(`${owner}\n`);
    rmSync(home, { recursive: true, force: true });
  });

  it('--member prints the group prompt, not the owner one', () => {
    const home = bootHome();
    const { owner, group } = realPrompts(home);
    const { out, code } = capture(() => cmdPromptShow(home, ['--member']));
    expect(code).toBe(0);
    expect(out).toBe(`${group}\n`);
    expect(out).not.toBe(`${owner}\n`);
    rmSync(home, { recursive: true, force: true });
  });

  it('--surface telegram --member also resolves to the group class', () => {
    // `tenantClass` cares about the tenant and the principal kind, not the
    // surface name — this proves the flag combination lands on the same
    // class as the bare `--member`, through the real function, not an
    // assumption about what the flags are supposed to do.
    const home = bootHome();
    const { group } = realPrompts(home);
    const { out, code } = capture(() => cmdPromptShow(home, ['--surface', 'telegram', '--member']));
    expect(code).toBe(0);
    expect(out).toBe(`${group}\n`);
    rmSync(home, { recursive: true, force: true });
  });

  it('an explicit non-host --tenant forces the group class even without --member', () => {
    const home = bootHome();
    const { group } = realPrompts(home);
    const { out, code } = capture(() => cmdPromptShow(home, ['--tenant', 'group:telegram:-100']));
    expect(code).toBe(0);
    expect(out).toBe(`${group}\n`);
    rmSync(home, { recursive: true, force: true });
  });

  it('rejects an unknown --surface without touching stdout', () => {
    const home = bootHome();
    const { out, err, code } = capture(() =>
      cmdPromptShow(home, ['--surface', 'discord-bot-9000']),
    );
    expect(code).toBe(78);
    expect(out).toBe('');
    expect(err).toContain('--surface');
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps the explanation on stderr and only the prompt on stdout', () => {
    const home = bootHome();
    const { out, err, code } = capture(() => cmdPromptShow(home, []));
    expect(code).toBe(0);
    // The stderr-only vocabulary must never leak into the result stream.
    expect(out).not.toContain('caratteri stimati');
    expect(out).not.toContain('token stimati');
    expect(out).not.toContain('[memoria]');
    // And the explanation is actually there, on the other stream.
    expect(err).toContain('classe: owner');
    expect(err).toMatch(/\d+ caratteri/);
    expect(err).toContain('[memoria]');
    rmSync(home, { recursive: true, force: true });
  });

  it('redacts a secret-shaped string instead of printing it verbatim', () => {
    const home = bootHome();
    const identity = join(paths(home).rot, 'identity.md');
    const fakeKey = 'sk-ant-api03-thisIsNotARealKeyJustShapedLikeOne1234567890';
    writeFileSync(
      identity,
      `${readFileSync(identity, 'utf8')}\n\nMARCATORE-PRIMA ${fakeKey} MARCATORE-DOPO\n`,
    );
    const { out, code } = capture(() => cmdPromptShow(home, []));
    expect(code).toBe(0);
    expect(out).not.toContain(fakeKey);
    expect(out).toContain('«redacted:');
    // Only the secret itself is swallowed — the surrounding authored text survives.
    expect(out).toContain('MARCATORE-PRIMA');
    expect(out).toContain('MARCATORE-DOPO');
    rmSync(home, { recursive: true, force: true });
  });

  it('redacts a literal secret:// reference too', () => {
    const home = bootHome();
    const identity = join(paths(home).rot, 'identity.md');
    writeFileSync(
      identity,
      `${readFileSync(identity, 'utf8')}\n\nMARCATORE-REF secret://provider_api_key MARCATORE-FINE\n`,
    );
    const { out, code } = capture(() => cmdPromptShow(home, []));
    expect(code).toBe(0);
    expect(out).not.toContain('secret://provider_api_key');
    expect(out).toContain('«redacted:');
    rmSync(home, { recursive: true, force: true });
  });

  it('--blocks names the real installed file and its true sha256, per block', () => {
    const home = bootHome();
    const { out, code } = capture(() => cmdPromptShow(home, ['--blocks']));
    expect(code).toBe(0);

    // ADR-0112: a fresh home reads the foundation from the product; the hash
    // is that shipped file's, and it names the product as its source.
    const identityHash = sha256(readFileSync(SHIPPED_IDENTITY)).slice(0, 12);

    expect(out).toContain(
      `--- blocco: identity (defaults/rot/identity.md (prodotto), sha256 ${identityHash}) ---`,
    );
    expect(out).not.toContain('blocco: voice');
    expect(out).not.toContain('blocco: persona (persona.md');
    rmSync(home, { recursive: true, force: true });
  });

  it('--blocks on the group class never hashes persona.md for the code-sourced GROUP_PERSONA block', () => {
    // Regression for a real bug found while building this command: keying the
    // sha256 lookup on the block *name* ('persona') rather than its *source*
    // hashed persona.md next to text that file never produced — GROUP_PERSONA
    // is a string literal in agent/context/assemble.ts.
    const home = bootHome();
    const { out, code } = capture(() => cmdPromptShow(home, ['--member', '--blocks']));
    expect(code).toBe(0);
    expect(out).toContain('--- blocco: persona (agent/context/assemble.ts (GROUP_PERSONA)) ---');
    expect(out).not.toMatch(/blocco: persona \([^)]*persona\.md/);
    rmSync(home, { recursive: true, force: true });
  });

  it('does not enter safe mode when a rot/ file has been edited (ADR-0108)', () => {
    const home = bootHome();
    const policyPath = join(paths(home).rot, 'policy.json');
    const original = readFileSync(policyPath, 'utf8');
    writeFileSync(
      policyPath,
      JSON.stringify({ ...(JSON.parse(original) as object), _tamper: true }, null, 2),
    );

    const { out, err, code } = capture(() => cmdPromptShow(home, []));
    expect(code).toBe(0);
    expect(err).not.toMatch(/safe mode/i);
    expect(out).not.toContain('Modalità sicura');
    rmSync(home, { recursive: true, force: true });
  });
});

describe('D1 operating text', () => {
  it.each([
    { name: 'fresh installation' },
    { name: 'saved v1', version: 'v1' },
    { name: 'saved v2', version: 'v2' },
    { name: 'schema 2 with saved v1', version: 'v1', schemaVersion: 2 },
  ])('uses the same work rules for $name', ({ version, schemaVersion }) => {
    const home = bootHome();
    const configPath = paths(home).config;
    try {
      if (version !== undefined) {
        const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        config.prompt = { version };
        if (schemaVersion !== undefined) {
          config.schemaVersion = schemaVersion;
          delete config.lightProvider;
        }
        writeFileSync(configPath, JSON.stringify(config));
      }
      const configBefore = readFileSync(configPath, 'utf8');
      const runtime = buildRuntime(home, WORKSPACE);
      try {
        const owner = runtime.promptBlocks.owner.filter((block) => block.name === 'work-rules');
        const group = runtime.promptBlocks.group.filter((block) => block.name === 'work-rules');
        expect(owner).toHaveLength(1);
        expect(group).toEqual(owner);
        const [rules] = owner;
        expect(rules?.source).toBe('agent/context/assemble.ts (WORK_RULES_V2)');
        const text = rules?.text ?? '';
        // Captured on dev aabe6b69 with prompt.version set to v2.
        expect(sha256(text)).toBe(
          '97f87c303414b2f666c2f06652fe367ee1bb9cc2834322c3050c2bf13cc14e92',
        );
        expect(runtime.deps.systemPrompts.owner).toContain(text);
        expect(runtime.deps.systemPrompts.group).toContain(text);
        expect(runtime.deps.minimalPrompt).toContain(text);
        expect(readFileSync(configPath, 'utf8')).toBe(configBefore);
      } finally {
        runtime.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('muffin prompt version', () => {
  it('reports v2 and preserves the old v2 command as a read-only alias', () => {
    const home = bootHome();
    try {
      const config = paths(home).config;
      const before = readFileSync(config, 'utf8');

      for (const args of [[], ['v2']]) {
        const current = capture(() => cmdPromptVersion(home, args));
        expect(current.code).toBe(0);
        expect(current.out).toBe('v2\n');
      }

      const shown = capture(() => cmdPromptShow(home, ['--blocks']));
      expect(shown.code).toBe(0);
      expect(shown.err).toContain('versione prompt: v2');
      expect(shown.out).toContain(
        '--- blocco: work-rules (agent/context/assemble.ts (WORK_RULES_V2)) ---',
      );
      expect(readFileSync(config, 'utf8')).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['v1', 'v3'])('rejects %s without rewriting the config', (version) => {
    const home = bootHome();
    try {
      const config = paths(home).config;
      const before = readFileSync(config, 'utf8');
      const result = capture(() => cmdPromptVersion(home, [version]));
      expect(result.code).toBe(78);
      expect(result.out).toBe('');
      expect(result.err).toContain('usa solo v2');
      expect(readFileSync(config, 'utf8')).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
