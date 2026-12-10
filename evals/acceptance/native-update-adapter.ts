import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const attest = fileURLToPath(new URL('./native-systemd-fixture.ts', import.meta.url));
const exec = promisify(execFile);

/** Keep the driver's setup behind the same gate as the A0 native scenarios. */
export async function afterNativeAttestation(run: () => Promise<void>): Promise<0 | 2> {
  if (!existsSync(attest)) {
    console.error('BLOCKED: requires the reviewed #1255 fixture');
    return 2;
  }
  try {
    const result = await exec(process.execPath, ['--import', 'tsx', attest, 'native-attest'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      timeout: 20_000,
    });
    process.stdout.write(result.stdout);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 2 && 'stderr' in error) {
      process.stderr.write(String(error.stderr));
      return 2;
    }
    throw error;
  }
  await run();
  return 0;
}

export type FixtureProcess = Readonly<{ unit: string; pid: number; invocation_id: string }>;
export type FixtureWorker = FixtureProcess & Readonly<{ requestId: string }>;
export type FixtureScope = Readonly<{ requestId: string; gatewayUnit: string; workerUnit: string }>;

type HeldStart = {
  wait(
    signal: AbortSignal,
  ): Promise<{ gatewayUnit: string; requestId: string; invocation_id: string }>;
  release(): Promise<void>;
};

export type UpdateFixtureTransport = {
  observeGateway(): Promise<FixtureProcess | undefined>;
  observeWorker(): Promise<FixtureWorker | undefined>;
  // Own the hold until release. A rejected setup must leave no hold behind.
  holdNextStart(scope: FixtureScope, gateway: FixtureProcess): Promise<HeldStart>;
  // The driver must address the same owned worker through the effect itself.
  // A reused PID, replaced unit, or uncertain handle must leave it untouched.
  interruptWorkerIfCurrent(worker: FixtureWorker): Promise<boolean>;
};

function matchesUnit(value: FixtureProcess | undefined, unit: string): value is FixtureProcess {
  return (
    !!value &&
    value.unit === unit &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    value.invocation_id.length > 0
  );
}

/** Exercise the interruption half of the updater fixture using its owned transport. */
export async function interruptAtNextStart(scope: FixtureScope, transport: UpdateFixtureTransport) {
  assert.ok(scope.requestId && scope.gatewayUnit && scope.workerUnit);
  assert.notEqual(scope.gatewayUnit, scope.workerUnit, 'gateway and worker must be distinct units');
  const gateway = await transport.observeGateway();
  const worker = await transport.observeWorker();
  assert.ok(matchesUnit(gateway, scope.gatewayUnit), 'gateway identity unavailable');
  assert.ok(
    matchesUnit(worker, scope.workerUnit) && worker?.requestId === scope.requestId,
    'worker does not belong to the fixture request',
  );
  assert.notEqual(gateway.pid, worker.pid, 'gateway and worker must be distinct processes');

  const expected = { ...worker };
  const previousInvocation = gateway.invocation_id;
  const hold = await transport.holdNextStart(scope, { ...gateway });
  try {
    const next = await hold.wait(AbortSignal.timeout(15_000));
    assert.ok(
      next.gatewayUnit === scope.gatewayUnit &&
        next.requestId === scope.requestId &&
        next.invocation_id &&
        next.invocation_id !== previousInvocation,
      'wrong or stale start barrier',
    );

    const current = await transport.observeWorker();
    assert.ok(
      current?.unit === expected.unit &&
        current.requestId === expected.requestId &&
        current.pid === expected.pid &&
        current.invocation_id === expected.invocation_id,
      'worker identity changed at the start barrier',
    );
    assert.ok(
      await transport.interruptWorkerIfCurrent(expected),
      'worker identity lost before interruption',
    );
    return { worker: expected, nextGatewayInvocation: next.invocation_id };
  } finally {
    await hold.release();
  }
}
