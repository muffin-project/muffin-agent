import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { MemoryStore } from '../../../core/memory/store.js';
import { SessionStore } from '../../../core/session/store.js';
import { install } from '../harness.js';

it('uses the admitted exchange to rank local recall without expanding the embedder query', async () => {
  const previous = 'quaderno faggio';
  const reply = 'campione muschio';
  const followup = 'rifinitura';
  const relevant = 'rifinitura campione muschio applicazione satinata';
  const calls: string[] = [];
  const embedder = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks).toString()) as { prompt: string };
    calls.push(call.prompt);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ embedding: [1, 0, 0, 0, 0, 0, 0, 0] }));
  });
  await new Promise<void>((resolve) => embedder.listen(0, '127.0.0.1', resolve));
  try {
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '0' },
      main: [
        { text: reply },
        { text: 'altro filo' },
        { text: 'risposta' },
        { text: reply },
        { text: 'correzione ricevuta' },
        { text: 'salve' },
      ],
    });
    try {
      const configPath = join(inst.home, 'config.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const endpoint = `http://127.0.0.1:${(embedder.address() as AddressInfo).port}`;
      config.embedder = { kind: 'ollama', baseUrl: endpoint, enabled: false };
      writeFileSync(configPath, JSON.stringify(config));
      const selection = await inst.muffin(['model', 'embed', 'fixture-a4']);
      expect(selection.code, selection.err).toBe(0);
      expect(calls).toContain('muffin');

      const db = new Database(join(inst.home, 'muffin.db'));
      try {
        const store = new MemoryStore(db);
        const at = '2025-06-01T12:00:00.000Z';
        const add = (content: string, tenantId = 'host') =>
          store.addEpisode({
            tenantId,
            content,
            connector: 'cli',
            threadKey: 'synthetic-archive',
            role: 'user',
            kind: 'message',
            trustTier: 0,
            createdAt: at,
          });
        for (let i = 0; i < 10; i++) add(`rifinitura nota${i}`);
        add(relevant);
        add('quaderno faggio soltanto contesto');
        add('rifinitura campione muschio marcatore estraneo', 'tg:fixture-other');
        const corrected = add('rifinitura campione muschio riga ritirata');
        store.supersedeEpisodes('host', [corrected], at);
      } finally {
        db.close();
      }

      const gw = await inst.gateway();
      try {
        await gw.waitFor(/muffin gateway · pid/);
        const turn = async (session: string, text: string) => {
          const before = calls.length;
          const result = await inst.muffin(['run', '--session', session, '--timeout', '25', text]);
          expect(result.code, result.err).toBe(0);
          expect(calls.slice(before)).toEqual([text]);
          return inst.provider.main().at(-1)?.transcript ?? '';
        };
        await turn('owner', previous);
        const separate = await turn('a4-separate', followup);
        expect(separate).toContain('rifinitura nota');
        expect(separate).not.toContain(relevant);
        const continued = await turn('owner', followup);
        expect(continued).toContain(previous);
        expect(continued).toContain(reply);
        expect(continued).toContain(`[tu via cli, 2025-06-01] ${relevant}`);
        expect(continued.match(/^- \[tu via cli, /gm)).toHaveLength(8);
        expect(continued).not.toContain('soltanto contesto');
        expect(continued).not.toContain('riga ritirata');
        expect(continued).not.toContain('marcatore estraneo');

        await turn('owner', previous);
        const sessions = new SessionStore(inst.home);
        const ownerSession = sessions.open('owner');
        const final = sessions.read(ownerSession).at(-1);
        expect(final).toMatchObject({ role: 'assistant', content: reply });
        if (final?.traceId === undefined) throw new Error('missing final reply lineage');
        // A correction can be appended after the reply while retaining the same turn ID.
        sessions.append(ownerSession, {
          role: 'user',
          content: 'correzione sintetica ancora senza risposta',
          createdAt: new Date().toISOString(),
          surface: 'cli',
          traceId: final.traceId,
          tier: 0,
        });
        const afterCorrection = await turn('owner', followup);
        expect(afterCorrection).toContain('correzione sintetica ancora senza risposta');
        expect(afterCorrection).toContain('rifinitura nota');
        expect(afterCorrection).not.toContain(relevant);

        const greeting = await turn('owner', 'buongiorno');
        expect(greeting).not.toContain(relevant);
        expect(greeting).not.toContain('soltanto contesto');
      } finally {
        await gw.stop();
      }
    } finally {
      await inst.cleanup();
    }
  } finally {
    await new Promise<void>((resolve) => embedder.close(() => resolve()));
  }
}, 60_000);
