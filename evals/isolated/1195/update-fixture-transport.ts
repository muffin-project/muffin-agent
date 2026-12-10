import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { SERVICE_NAME } from '../../../core/gateway/unit.js';
import { isUpdateRequestId } from '../../../core/maintenance/update-requests.js';
import type { FixtureProcess, FixtureWorker } from '../../acceptance/native-update-adapter.js';
import type { AttestedUpdateManager, UpdateAppSupervisor } from './update-app.js';
import type { FixtureUpdateOrigin } from './update-worker-scope.js';

type Lease = Readonly<{ id: string; root: string; manager: AttestedUpdateManager }>;
type Observation = FixtureProcess &
  Readonly<{ uid: number; leaseId: string; fragment: string; cgroup: string }>;
type HeldStart = Readonly<{
  leaseId: string;
  uid: number;
  gatewayUnit: string;
  previousInvocation: string;
  invocation_id: string;
  requestId: string;
}>;

type GatewayInput = Parameters<UpdateAppSupervisor['startGateway']>[0];

/** The reviewed runner fixture owns the lease and every effect behind this port. */
export type OwnedUpdateFixturePort = {
  start(lease: Lease, input: GatewayInput): Promise<void>;
  observe(lease: Lease, unit: string): Promise<Observation | null>;
  hold(
    lease: Lease,
    gateway: Observation,
    origin: FixtureUpdateOrigin,
  ): Promise<{
    entered(timeoutMs: number): Promise<HeldStart>;
    release(): Promise<void>;
  }>;
  /** Atomically address the scoped invocation, or refuse if its identity is no longer current. */
  interruptIfCurrent(lease: Lease, worker: Observation, barrier: HeldStart): Promise<boolean>;
  stop(lease: Lease): Promise<void>;
};

const gatewayUnit = `${SERVICE_NAME}.service`;
const invocation = /^[a-f0-9]{32}$/;
const ownedRoot = /^\/[A-Za-z0-9_./-]+$/;

export function mapOwnedUpdateFixture(
  manager: AttestedUpdateManager | null,
  lease: Lease,
  port: OwnedUpdateFixturePort,
): UpdateAppSupervisor {
  assert.ok(
    manager && Number.isSafeInteger(manager.uid) && manager.uid > 0,
    'Manager not attested',
  );
  assert.ok(Number.isSafeInteger(manager.pid) && manager.pid > 1, 'Invalid attested manager PID');
  assert.equal(manager.runtime, `/run/user/${manager.uid}`);
  assert.deepEqual(lease.manager, manager, 'Fixture manager differs from the attested manager');
  assert.match(lease.id, invocation);
  assert.match(lease.root, ownedRoot);
  assert.match(basename(lease.root), /^muffin-(?:1195-|native-fixture-)[A-Za-z0-9_-]+$/);
  assert.ok(
    lease.root !== '/' && !lease.root.split('/').some((part) => part === '.' || part === '..'),
  );
  const owned = Object.freeze({ ...lease, manager: Object.freeze({ ...manager }) });

  let startClaimed = false;
  let started = false;
  let barrierClaimed = false;
  let interruptClaimed = false;
  let held: HeldStart | undefined;

  async function observe(unit: string, kind: 'user' | 'transient') {
    assert.ok(started, 'Fixture was not started');
    const result = await port.observe(owned, unit);
    if (result === null) return null;
    assert.equal(result.uid, owned.manager.uid, 'Observed process has the wrong UID');
    assert.equal(result.leaseId, owned.id, 'Observed process belongs to a different fixture');
    assert.equal(result.unit, unit, 'Observed unit has the wrong name');
    assert.equal(result.fragment, join(owned.manager.runtime, 'systemd', kind, unit));
    assert.ok(Number.isSafeInteger(result.pid) && result.pid > 1, 'Invalid observed PID');
    assert.match(result.invocation_id, invocation, 'Invalid observed invocation');
    assert.ok(
      result.cgroup.startsWith(
        `/user.slice/user-${owned.manager.uid}.slice/user@${owned.manager.uid}.service/`,
      ) && result.cgroup.endsWith(`/${unit}`),
      'Observed process is outside its user unit',
    );
    return { ...result };
  }

  function workerUnit(id: string) {
    assert.ok(isUpdateRequestId(id), 'Invalid fixture request');
    return `muffin-update-${id}.service`;
  }

  return {
    async startGateway(input) {
      assert.ok(!startClaimed, 'Fixture has already been started');
      assert.equal(input.home, join(owned.root, 'muffin-home'));
      assert.equal(input.launcher, join(owned.root, 'bin', 'muffin'));
      assert.equal(input.env.MUFFIN_HOME, input.home);
      assert.equal(input.env.HOME, join(owned.root, 'account-home'));
      assert.equal(input.env.XDG_RUNTIME_DIR, owned.manager.runtime);
      assert.ok(!input.env.DBUS_SESSION_BUS_ADDRESS && !input.env.SYSTEMCTL_FORCE_BUS);
      startClaimed = true;
      started = true;
      await port.start(owned, input);
    },
    gateway: () => observe(gatewayUnit, 'user'),
    async worker(id) {
      const snapshot = await observe(workerUnit(id), 'transient');
      return snapshot === null ? null : { ...snapshot, requestId: id };
    },
    async holdNextGatewayStart(origin) {
      assert.ok(!barrierClaimed, 'Fixture restart barrier is already armed');
      barrierClaimed = true;
      const first = await observe(gatewayUnit, 'user');
      assert.ok(first, 'No owned gateway to hold');
      const barrier = await port.hold(owned, first, origin);
      let released = false;
      return {
        async entered(timeoutMs) {
          const witness = await barrier.entered(timeoutMs);
          assert.ok(
            started && !released && held === undefined,
            'Fixture barrier is not awaiting a witness',
          );
          assert.equal(witness.uid, owned.manager.uid);
          assert.equal(witness.leaseId, owned.id);
          assert.equal(witness.gatewayUnit, gatewayUnit);
          assert.equal(witness.previousInvocation, first.invocation_id);
          assert.match(witness.invocation_id, invocation);
          assert.notEqual(witness.invocation_id, first.invocation_id, 'Stale restart barrier');
          assert.ok(isUpdateRequestId(witness.requestId), 'Invalid barrier request');
          held = { ...witness };
          return { gatewayUnit, requestId: held.requestId, invocation_id: held.invocation_id };
        },
        async release() {
          if (released) return;
          released = true;
          held = undefined;
          await barrier.release();
        },
      };
    },
    async interruptWorkerIfCurrent(worker: FixtureWorker) {
      const barrier = held;
      if (interruptClaimed || !barrier || worker.requestId !== barrier.requestId) return false;
      const unit = workerUnit(worker.requestId);
      if (worker.unit !== unit) return false;
      const current = await observe(unit, 'transient');
      if (
        interruptClaimed ||
        held !== barrier ||
        current?.pid !== worker.pid ||
        current.invocation_id !== worker.invocation_id
      )
        return false;
      interruptClaimed = true;
      return port.interruptIfCurrent(owned, current, barrier);
    },
    async stop() {
      if (!started) return;
      started = false;
      held = undefined;
      await port.stop(owned);
    },
  };
}
