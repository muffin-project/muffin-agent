import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadConfig, saveConfig } from '../../../core/config/config.js';
import { SessionStore } from '../../../core/session/store.js';
import { install } from '../harness.js';

it('distinguishes configured summary routes from Work evidence after a history cut', async () => {
  const source = 'Fonte: catalogo AVORIO-31. Edizione scelta: ambra.';
  const correction = 'Correzione: sostituisci ambra con indaco-72.';
  const task = 'Prepara la scheda RAME-17.';
  let pause = false;
  const inst = await install({
    compiled: true,
    main: () => (pause ? {} : { text: 'Ricevuto.' }),
  });
  try {
    const run = async (text: string, code = 0) => {
      const result = await inst.muffin(['run', '--session', 'owner', text]);
      expect(result.code, result.err).toBe(code);
      return inst.provider.main().at(-1)?.transcript;
    };
    const doctor = async () => {
      const result = await inst.muffin(['doctor', '--json']);
      const checks = JSON.parse(result.out).checks as { name: string; detail: string }[];
      const route = checks.find((check) => check.name === 'auxiliary compaction');
      if (!route) throw new Error('missing auxiliary compaction check');
      return route.detail;
    };
    expect((await inst.muffin(['model', 'embed', 'off'])).code).toBe(0);
    const config = loadConfig(inst.home);
    const provider = config.provider;
    const fallback = { provider, model: 'fixture-main-backup' };
    const base = { ...config, fallbacks: { main: [fallback] } };
    saveConfig(base, inst.home);
    const defaults = await doctor();
    expect(defaults).toContain(config.models.main);
    expect(defaults).toContain(fallback.model);
    expect(defaults.indexOf(config.models.main)).toBeLessThan(defaults.indexOf(fallback.model));
    const compaction = {
      provider,
      model: 'fixture-summary',
      fallbacks: [{ provider, model: 'fixture-alternate' }],
    };
    saveConfig({ ...base, auxiliary: { compaction } }, inst.home);
    const pinned = await doctor();
    expect(pinned).toMatch(/fixture-summary.*→.*fixture-alternate/);
    expect(pinned).not.toContain(fallback.model);
    expect(pinned).not.toContain(config.models.main);
    expect(inst.provider.requests).toHaveLength(0);

    await run(source);
    await run(correction);
    pause = true;
    await run(task, 7);
    pause = false;
    const work = () =>
      inst.db(
        (db) =>
          db
            .prepare(
              'SELECT id, status, messages FROM turns WHERE session_id = ? AND input_text = ?',
            )
            .get('owner', task) as { id: string; status: string; messages: string },
      );
    const paused = work();
    expect(paused.status).toBe('continuable');
    const before = await run('Punto precedente?');
    for (const text of [source, correction, task, 'in pausa.']) expect(before).toContain(text);

    // Only the unrelated intervening exchanges are seeded. Each measured
    // request and the eventual resume use a fresh compiled CLI process.
    const sessions = new SessionStore(inst.home);
    const session = sessions.open('owner');
    const prefix = readFileSync(session.file);
    for (let i = 0; i < 20; i++) {
      for (const role of ['user', 'assistant'] as const) {
        sessions.append(session, {
          role,
          content: `Pausa neutra ${role} ${i}`,
          traceId: `fixture-${i}`,
          createdAt: new Date().toISOString(),
          surface: 'cli',
          privateHistoryScope: 'local',
          tier: 0,
        });
      }
    }
    const calls = inst.provider.requests.length;
    const after = await run('Buondì.');
    // Baseline until A5 is active. Neither a summary request nor a memory
    // flush accompanies this cut. The original episodes are still pending.
    expect(inst.provider.requests.slice(calls).map((r) => r.model)).toEqual([config.models.main]);
    const episodes = inst.db((db) =>
      db
        .prepare(
          "SELECT content, extraction_v FROM episodes WHERE role = 'user' AND content IN (?, ?, ?) ORDER BY id",
        )
        .all(source, correction, task),
    );
    expect(episodes).toEqual(
      [source, correction, task].map((content) => ({ content, extraction_v: 0 })),
    );
    expect(after).toContain('non sono nel contesto');
    expect(after).toContain('Pausa neutra assistant 19');
    for (const marker of ['AVORIO-31', 'indaco-72', 'RAME-17', 'in pausa.'])
      expect(after).not.toContain(marker);
    expect(work()).toEqual(paused);
    const result = await inst.muffin(['resume', paused.id]);
    expect(result.code, result.err).toBe(0);
    const resumed = inst.provider.main().at(-1)?.transcript ?? '';
    for (const text of [source, correction, task]) expect(resumed).toContain(text);
    expect(resumed.indexOf(source)).toBeLessThan(resumed.indexOf(correction));
    expect(resumed).not.toContain('Pausa neutra');
    expect(work()).toMatchObject({ id: paused.id, status: 'done' });
    expect(readFileSync(session.file).subarray(0, prefix.length)).toEqual(prefix);
    const models = inst.provider.requests.map((r) => r.model);
    expect(models).not.toContain(compaction.model);
    expect(models).not.toContain('fixture-alternate');
    for (const detail of [defaults, pinned])
      expect(detail).toContain('riassunto automatico non attivo');
  } finally {
    await inst.cleanup();
  }
}, 90_000);
