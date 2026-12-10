import { describe, expect, it, vi } from 'vitest';
import type { OwnedUpdateFixturePort } from './update-fixture-transport.js';
import { mapOwnedUpdateFixture } from './update-fixture-transport.js';

const manager = { uid: 1001, pid: 123, runtime: '/run/user/1001' };
const lease = { id: 'a'.repeat(32), root: '/tmp/muffin-1195-case', manager };
const gatewayUnit = 'muffin-gateway.service';
const origin = { ownerId: '999', eventId: '42:999:10' };
const requestId = '11111111-2222-3333-4444-555555555555';
const otherRequest = '33333333-4444-5555-6666-777777777777';
const workerUnit = `muffin-update-${requestId}.service`;
const cgroup = `/user.slice/user-${manager.uid}.slice/user@${manager.uid}.service/app.slice`;
const gateway = {
  uid: manager.uid,
  leaseId: lease.id,
  unit: gatewayUnit,
  pid: 345,
  invocation_id: 'b'.repeat(32),
  fragment: `${manager.runtime}/systemd/user/${gatewayUnit}`,
  cgroup: `${cgroup}/${gatewayUnit}`,
};
const worker = {
  ...gateway,
  unit: workerUnit,
  pid: 456,
  invocation_id: 'c'.repeat(32),
  fragment: `${manager.runtime}/systemd/transient/${workerUnit}`,
  cgroup: `${cgroup}/${workerUnit}`,
};
const witness = {
  uid: manager.uid,
  leaseId: lease.id,
  gatewayUnit,
  previousInvocation: gateway.invocation_id,
  invocation_id: 'd'.repeat(32),
  requestId,
};
const start = {
  launcher: `${lease.root}/bin/muffin`,
  home: `${lease.root}/muffin-home`,
  env: {
    HOME: `${lease.root}/account-home`,
    MUFFIN_HOME: `${lease.root}/muffin-home`,
    XDG_RUNTIME_DIR: manager.runtime,
  },
};

function record() {
  const fake = {
    start: vi.fn<OwnedUpdateFixturePort['start']>().mockResolvedValue(undefined),
    observe: vi.fn<OwnedUpdateFixturePort['observe']>().mockImplementation(async (_, unit) => {
      if (unit === gatewayUnit) return gateway;
      if (unit === workerUnit) return worker;
      throw new Error('Unexpected unit reached the port');
    }),
    entered: vi.fn().mockResolvedValue(witness),
    release: vi.fn().mockResolvedValue(undefined),
    hold: vi.fn<OwnedUpdateFixturePort['hold']>(),
    interruptIfCurrent: vi
      .fn<OwnedUpdateFixturePort['interruptIfCurrent']>()
      .mockResolvedValue(true),
    stop: vi.fn<OwnedUpdateFixturePort['stop']>().mockResolvedValue(undefined),
  };
  fake.hold.mockResolvedValue({ entered: fake.entered, release: fake.release });
  return fake;
}

describe('request-scoped A0 update fixture transport', () => {
  it('makes no port calls without the attested manager and exact UID', () => {
    const fake = record();
    expect(() => mapOwnedUpdateFixture(null, lease, fake)).toThrow(/not attested/);
    expect(() =>
      mapOwnedUpdateFixture(manager, { ...lease, manager: { ...manager, uid: 1002 } }, fake),
    ).toThrow(/differs from the attested manager/);
    expect(() =>
      mapOwnedUpdateFixture(manager, { ...lease, manager: { ...manager, pid: 124 } }, fake),
    ).toThrow(/differs from the attested manager/);
    for (const fn of Object.values(fake)) expect(fn).not.toHaveBeenCalled();
  });

  it('calls the recorded port only for the owned runtime slot and request worker', async () => {
    const fake = record();
    const transport = mapOwnedUpdateFixture(manager, lease, fake);
    await transport.startGateway(start);
    expect(await transport.gateway()).toEqual(gateway);
    const barrier = await transport.holdNextGatewayStart(origin);
    expect(await barrier.entered(10)).toEqual({
      gatewayUnit,
      requestId,
      invocation_id: witness.invocation_id,
    });
    const expected = await transport.worker(requestId);
    if (!expected) throw new Error('Fixture worker missing');
    expect(await transport.interruptWorkerIfCurrent(expected)).toBe(true);
    expect(fake.interruptIfCurrent).toHaveBeenCalledExactlyOnceWith(lease, worker, witness);
    expect(await transport.interruptWorkerIfCurrent(expected)).toBe(false);
    await barrier.release();
    await barrier.release();
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(await transport.interruptWorkerIfCurrent(expected)).toBe(false);
    await transport.stop();
    expect(fake.start).toHaveBeenCalledExactlyOnceWith(lease, start);
    expect(fake.hold).toHaveBeenCalledExactlyOnceWith(lease, gateway, origin);
    expect(fake.stop).toHaveBeenCalledExactlyOnceWith(lease);
    expect(fake.observe.mock.calls.map(([, unit]) => unit)).toEqual([
      gatewayUnit,
      gatewayUnit,
      workerUnit,
      workerUnit,
    ]);
  });

  it.each([
    { uid: 1002 },
    { leaseId: 'e'.repeat(32) },
    { unit: 'other.service' },
    { fragment: '/tmp/unowned-fixture/.config/systemd/user/muffin-gateway.service' },
    { pid: 1 },
    { invocation_id: 'unknown' },
  ])('rejects unowned process evidence %j before arming a barrier', async (change) => {
    const fake = record();
    fake.observe.mockResolvedValue({ ...gateway, ...change });
    const transport = mapOwnedUpdateFixture(manager, lease, fake);
    await transport.startGateway(start);
    await expect(transport.holdNextGatewayStart(origin)).rejects.toThrow();
    expect(fake.observe).toHaveBeenCalledExactlyOnceWith(lease, gatewayUnit);
    expect(fake.hold).not.toHaveBeenCalled();
    expect(fake.interruptIfCurrent).not.toHaveBeenCalled();
  });

  it.each([
    { uid: 1002 },
    { leaseId: 'e'.repeat(32) },
    { gatewayUnit: 'other.service' },
    { previousInvocation: 'e'.repeat(32) },
    { invocation_id: gateway.invocation_id },
    { requestId: 'invalid' },
  ])('rejects mismatched barrier evidence %j before interrupting', async (change) => {
    const fake = record();
    fake.entered.mockResolvedValue({ ...witness, ...change });
    const transport = mapOwnedUpdateFixture(manager, lease, fake);
    await transport.startGateway(start);
    const barrier = await transport.holdNextGatewayStart(origin);
    await expect(barrier.entered(10)).rejects.toThrow();
    expect(await transport.interruptWorkerIfCurrent({ ...worker, requestId })).toBe(false);
    expect(fake.interruptIfCurrent).not.toHaveBeenCalled();
    await barrier.release();
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('refuses a different request, unit, PID or invocation at the effect boundary', async () => {
    const fake = record();
    const transport = mapOwnedUpdateFixture(manager, lease, fake);
    await transport.startGateway(start);
    const barrier = await transport.holdNextGatewayStart(origin);
    await barrier.entered(10);
    await expect(transport.worker('../../unowned.service')).rejects.toThrow(
      /Invalid fixture request/,
    );
    const expected = { ...worker, requestId };
    for (const changed of [
      { requestId: otherRequest },
      { unit: 'other.service' },
      { pid: 789 },
      { invocation_id: 'e'.repeat(32) },
    ]) {
      expect(await transport.interruptWorkerIfCurrent({ ...expected, ...changed })).toBe(false);
    }
    expect(fake.observe.mock.calls.map(([, unit]) => unit)).toEqual([
      gatewayUnit,
      workerUnit,
      workerUnit,
    ]);
    expect(fake.interruptIfCurrent).not.toHaveBeenCalled();
    await barrier.release();
  });

  it('rejects a different launcher, Home or manager transport before starting', async () => {
    const fake = record();
    const transport = mapOwnedUpdateFixture(manager, lease, fake);
    await expect(
      transport.startGateway({ ...start, launcher: '/usr/bin/muffin' }),
    ).rejects.toThrow();
    await expect(
      transport.startGateway({ ...start, home: '/tmp/another-fixture' }),
    ).rejects.toThrow();
    await expect(
      transport.startGateway({
        ...start,
        env: { ...start.env, SYSTEMCTL_FORCE_BUS: '1' },
      }),
    ).rejects.toThrow();
    expect(fake.start).not.toHaveBeenCalled();
  });
});
