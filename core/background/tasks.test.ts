import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { DELIVERED, type DeliveryOutcome, notDelivered } from '../surface/types.js';
import { deliverPendingNotices, startBackgroundNotices } from './notify.js';
import { BackgroundTaskStore, noticeFor } from './tasks.js';

/**
 * ADR-0118 U3: the ledger and the one-time completion notice, on a real
 * SQLite file (a reopen is the "restart" that the whole table exists for).
 */

const T0 = new Date('2026-12-01T20:00:00.000Z');
const spec = { kind: 'process', label: 'npm test', originChannel: 'telegram:42' };

function fileDb(): { open: () => DatabaseCtor.Database; file: string } {
  const file = join(mkdtempSync(join(tmpdir(), 'muffin-bg-')), 'muffin.db');
  return { file, open: () => new DatabaseCtor(file) };
}

describe('il registro', () => {
  it('queued → running → succeeded, e uno stato terminale non si riscrive', () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const t = store.register(spec);
    expect(t).toMatchObject({ state: 'queued', notify: 'done_only', notice: 'pending' });
    expect(store.start(t.id)).toBe(true);
    expect(store.start(t.id)).toBe(false);
    expect(store.finish(t.id, 'cancelled', "fermato dall'owner")).toBe(true);
    // un successo in ritardo non fa tornare «riuscito» un lavoro fermato
    expect(store.finish(t.id, 'succeeded')).toBe(false);
    expect(store.get(t.id)?.state).toBe('cancelled');
  });

  it('active/recent: i vivi e i finiti, ciascuno dove deve stare', () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const a = store.register(spec);
    const b = store.register({ ...spec, label: 'build' });
    store.start(a.id);
    store.finish(b.id, 'failed', 'exit 1');
    expect(store.active().map((x) => x.id)).toEqual([a.id]);
    expect(store.recent().map((x) => x.id)).toEqual([b.id]);
  });

  it('sweep: chi non vive più è `lost`, chi vive resta', () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const vivo = store.register({ ...spec, label: 'vivo' });
    const morto = store.register({ ...spec, label: 'morto' });
    store.start(morto.id);
    expect(store.sweep((t) => t.id === vivo.id)).toEqual([morto.id]);
    expect(store.get(morto.id)?.state).toBe('lost');
    expect(store.get(vivo.id)?.state).toBe('queued');
  });
});

describe('noticeFor: cosa si dice, e quando si tace', () => {
  const task = (over: Partial<ReturnType<BackgroundTaskStore['get']> & object>) =>
    ({
      ...new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0).register(spec),
      ...over,
    }) as never;
  it('un lavoro silent che riesce tace; che fallisce o si perde, no', () => {
    expect(noticeFor(task({ state: 'succeeded', notify: 'silent' }))).toBeNull();
    expect(noticeFor(task({ state: 'failed', notify: 'silent', summary: 'exit 2' }))).toContain(
      'exit 2',
    );
    expect(noticeFor(task({ state: 'lost', notify: 'silent' }))).toContain('Perso');
    expect(noticeFor(task({ state: 'succeeded', summary: '245 test' }))).toBe(
      '✅ Finito: npm test: 245 test',
    );
    expect(noticeFor(task({ state: 'running' }))).toBeNull();
  });
});

describe('l’avviso di fine lavoro', () => {
  const sent = () => {
    const calls: { channel: string; text: string }[] = [];
    const deliver = async (channel: string, text: string): Promise<DeliveryOutcome> => {
      calls.push({ channel, text });
      return DELIVERED;
    };
    return { calls, deliver };
  };

  it('arriva una volta sola alla chat di origine, anche dopo un riavvio', async () => {
    const { open } = fileDb();
    const first = new BackgroundTaskStore(open(), () => T0);
    const t = first.register(spec);
    first.start(t.id);
    first.finish(t.id, 'succeeded', '245 test passati');
    // «riavvio»: un'altra connessione, un altro store, stessa riga
    const second = new BackgroundTaskStore(open(), () => T0);
    const out = sent();
    expect(await deliverPendingNotices(second, out.deliver)).toEqual({
      sent: 1,
      failed: 0,
      skipped: 0,
    });
    expect(out.calls).toEqual([
      { channel: 'telegram:42', text: '✅ Finito: npm test: 245 test passati' },
    ]);
    // due passate, due processi: la seconda non rimanda
    expect(await deliverPendingNotices(second, out.deliver)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 0,
    });
    expect(
      await deliverPendingNotices(new BackgroundTaskStore(open(), () => T0), out.deliver),
    ).toMatchObject({
      sent: 0,
    });
    expect(out.calls).toHaveLength(1);
    expect(second.get(t.id)?.notice).toBe('sent');
  });

  it('un lavoro ancora in corso non avvisa; uno silent riuscito non avvisa e non è «fallito»', async () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const run = store.register(spec);
    store.start(run.id);
    const quiet = store.register({ ...spec, label: 'routine', notify: 'silent' });
    store.finish(quiet.id, 'succeeded');
    const out = sent();
    expect(await deliverPendingNotices(store, out.deliver)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 1,
    });
    expect(out.calls).toEqual([]);
    expect(store.get(quiet.id)?.notice).toBe('none');
    expect(store.get(run.id)?.notice).toBe('pending');
  });

  it('se la consegna fallisce il lavoro resta `succeeded` e l’avviso `failed:`', async () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const t = store.register(spec);
    store.finish(t.id, 'succeeded');
    const log = vi.fn();
    const out = await deliverPendingNotices(
      store,
      async () => notDelivered('canale non raggiungibile'),
      log,
    );
    expect(out.failed).toBe(1);
    expect(store.get(t.id)).toMatchObject({
      state: 'succeeded',
      notice: 'failed:canale non raggiungibile',
    });
  });

  it('un avviso `possibly_sent` non si rimanda; uno `deferred` riparte alla passata dopo', async () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const dubbio = store.register({ ...spec, label: 'dubbio' });
    const presto = store.register({ ...spec, label: 'presto' });
    store.finish(dubbio.id, 'succeeded');
    store.finish(presto.id, 'succeeded');
    await deliverPendingNotices(store, async (_c, text) =>
      text.includes('dubbio')
        ? { delivered: false, why: 'timeout', status: 'possibly_sent' }
        : { delivered: false, why: 'non ancora', status: 'deferred' },
    );
    expect(store.get(dubbio.id)?.notice).toBe('attempting');
    expect(store.get(presto.id)?.notice).toBe('pending');
    const out = sent();
    await deliverPendingNotices(store, out.deliver);
    expect(out.calls.map((c) => c.text)).toEqual(['✅ Finito: presto']);
  });

  it('la passata periodica non si sovrappone e non fa cadere il processo', async () => {
    const store = new BackgroundTaskStore(new DatabaseCtor(':memory:'), () => T0);
    const t = store.register(spec);
    store.finish(t.id, 'failed', 'exit 1');
    let chiamate = 0;
    let sblocca: () => void = () => {};
    const lenta = new Promise<void>((r) => (sblocca = r));
    const loop = startBackgroundNotices(
      store,
      async () => {
        chiamate += 1;
        await lenta;
        return DELIVERED;
      },
      () => {},
      1_000_000,
    );
    const prima = loop.pass();
    await loop.pass(); // sovrapposta: ritorna subito
    expect(chiamate).toBe(1);
    sblocca();
    await prima;
    loop.stop();
    expect(store.get(t.id)?.notice).toBe('sent');
  });
});

describe('cablaggio sul gateway', () => {
  it('il gateway spazza i lavori di un avvio precedente e avvia la passata degli avvisi', () => {
    const src = readFileSync(join(__dirname, '../../cli/gateway.ts'), 'utf8');
    expect(src).toContain('runtime.background.sweep(');
    expect(src).toContain('startBackgroundNotices(runtime.background, deliver');
    expect(src).toContain('stopNotices?.()');
  });
});
