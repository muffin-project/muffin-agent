import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  type FixtureScope,
  interruptAtNextStart,
  type UpdateFixtureTransport,
} from './native-update-adapter.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function startChild(invocation_id: string) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    process.on('message', (message) => {
      if (message === 'stop') process.exit(0);
      if (message === 'ping') process.send('pong');
    });
    process.on('disconnect', () => process.exit(0));
    process.send('ready');
  `,
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  const ready = once(child, 'message', { signal: AbortSignal.timeout(3_000) });
  const exited = once(child, 'exit');
  return {
    child,
    ready,
    exited,
    identity: { unit: `fixture-${invocation_id}.service`, pid: child.pid ?? 0, invocation_id },
    close: async () => {
      if (child.connected) child.disconnect();
      await exited;
    },
  };
}

describe('native update fixture adapter', () => {
  it('waits at the scoped next start and interrupts only the request worker', async () => {
    const gateway = startChild('gateway');
    const worker = startChild('worker');
    const neighbour = startChild('neighbour');
    const scope = {
      requestId: 'fixture-request',
      gatewayUnit: gateway.identity.unit,
      workerUnit: worker.identity.unit,
    };
    const expected = { ...worker.identity, requestId: scope.requestId };
    const reached = deferred<{
      gatewayUnit: string;
      requestId: string;
      invocation_id: string;
    }>();
    const waiting = deferred<void>();
    const release = vi.fn(async () => {});
    const interrupt = vi.fn<UpdateFixtureTransport['interruptWorkerIfCurrent']>(
      async (identity) => {
        expect(identity).toEqual(expected);
        if (!worker.child.connected || worker.child.pid !== identity.pid) return false;
        worker.child.send('stop');
        expect(await worker.exited).toEqual([0, null]);
        return true;
      },
    );
    try {
      await Promise.all([gateway.ready, worker.ready, neighbour.ready]);
      const result = interruptAtNextStart(scope, {
        observeGateway: async () => gateway.identity,
        observeWorker: async () => expected,
        holdNextStart: async (target, original) => {
          expect(target).toEqual(scope);
          expect(original).toEqual(gateway.identity);
          return {
            wait: async () => {
              waiting.resolve();
              return reached.promise;
            },
            release,
          };
        },
        interruptWorkerIfCurrent: interrupt,
      });
      await Promise.race([waiting.promise, result]);
      expect(interrupt).not.toHaveBeenCalled();
      reached.resolve({
        gatewayUnit: scope.gatewayUnit,
        requestId: scope.requestId,
        invocation_id: 'next-gateway',
      });
      await expect(result).resolves.toEqual({
        worker: expected,
        nextGatewayInvocation: 'next-gateway',
      });
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      for (const child of [gateway.child, neighbour.child]) {
        const pong = once(child, 'message', { signal: AbortSignal.timeout(3_000) });
        child.send('ping');
        const [reply] = await pong;
        expect(reply).toBe('pong');
      }
    } finally {
      await Promise.all([gateway.close(), worker.close(), neighbour.close()]);
    }
  });

  const scope: FixtureScope = {
    requestId: 'request-a',
    gatewayUnit: 'gateway-a.service',
    workerUnit: 'worker-a.service',
  };
  const gateway = { unit: scope.gatewayUnit, pid: 10, invocation_id: 'gateway-invocation' };
  const worker = {
    unit: scope.workerUnit,
    pid: 11,
    invocation_id: 'worker-invocation',
    requestId: scope.requestId,
  };

  it.each([
    ['foreign barrier', { requestId: 'request-b' }, {}, /start barrier/],
    ['stale barrier', { invocation_id: gateway.invocation_id }, {}, /start barrier/],
    ['reused worker PID', {}, { invocation_id: 'new-worker' }, /worker identity changed/],
    ['foreign worker', {}, { requestId: 'request-b' }, /worker identity changed/],
  ] as const)(
    'refuses a %s and releases the hold',
    async (_, barrierChange, workerChange, error) => {
      const observeWorker = vi
        .fn<UpdateFixtureTransport['observeWorker']>()
        .mockResolvedValueOnce(worker)
        .mockResolvedValueOnce({ ...worker, ...workerChange });
      const release = vi.fn(async () => {});
      const interrupt = vi.fn(async () => true);
      await expect(
        interruptAtNextStart(scope, {
          observeGateway: async () => gateway,
          observeWorker,
          holdNextStart: async () => ({
            wait: async () => ({
              gatewayUnit: scope.gatewayUnit,
              requestId: scope.requestId,
              invocation_id: 'next',
              ...barrierChange,
            }),
            release,
          }),
          interruptWorkerIfCurrent: interrupt,
        }),
      ).rejects.toThrow(error);
      expect(interrupt).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it('releases the hold when the transport loses the worker identity before the effect', async () => {
    const release = vi.fn(async () => {});
    const interrupt = vi.fn(async () => false);
    await expect(
      interruptAtNextStart(scope, {
        observeGateway: async () => gateway,
        observeWorker: async () => worker,
        holdNextStart: async () => ({
          wait: async () => ({
            gatewayUnit: scope.gatewayUnit,
            requestId: scope.requestId,
            invocation_id: 'next',
          }),
          release,
        }),
        interruptWorkerIfCurrent: interrupt,
      }),
    ).rejects.toThrow(/identity lost before interruption/);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(worker);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('propagates BLOCKED before driver setup outside an Actions shard', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'muffin-update-adapter-'));
    try {
      const marker = join(tmp, 'driver-called');
      const adapter = new URL('./native-update-adapter.ts', import.meta.url).href;
      const cmd = `import { writeFileSync } from 'node:fs';
import { afterNativeAttestation } from ${JSON.stringify(adapter)};
process.exitCode = await afterNativeAttestation(async () => writeFileSync(process.argv[1], 'called'));`;
      const exec = promisify(execFile);
      const fixturePresent = existsSync(
        fileURLToPath(new URL('./native-systemd-fixture.ts', import.meta.url)),
      );
      await expect(
        exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', cmd, marker], {
          env: { ...process.env, GITHUB_ACTIONS: 'false' },
          timeout: 10_000,
        }),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining(
          fixturePresent
            ? 'requires the ordinary Ubuntu acceptance shard'
            : 'requires the reviewed #1255 fixture',
        ),
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
