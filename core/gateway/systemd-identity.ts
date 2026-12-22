import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { PRIVATE_FILE_MODE } from '../config/private-fs.js';
import { planUnit, SERVICE_NAME, type UnitOptions, type UnitPlan } from './unit.js';

const REGISTRATION = 'gateway-service.json';
const ID = /^[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{64}$/;

export type LegacySystemdBinding =
  | { kind: 'missing' | 'unverified' }
  | { kind: 'verified'; home: string };

type Identity = { kind: 'legacy' | 'registered'; home: string; serviceName: string };
type Pending = { kind: 'pending'; home: string; serviceName: string };
export type SystemdIdentity = Identity | Pending | { kind: 'new' | 'unverified'; home: string };
type Registration = {
  version: 2;
  home: string;
  id: string;
  phase: 'pending' | 'committed';
  unitPath: string;
  digest: string;
};
type PlannedUnit = Pick<UnitPlan, 'path' | 'text'>;

function ownedDirectory(path: string): string {
  if (!isAbsolute(path)) throw new Error('Gateway directory must be absolute');
  const canonical = realpathSync(path);
  const directory = statSync(canonical);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o022) {
    throw new Error('Gateway directory must be owned and have no shared write access');
  }
  return canonical;
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readOwned(path: string, forbiddenMode: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.uid !== process.getuid?.() ||
      file.mode & forbiddenMode ||
      file.size > 65_536
    ) {
      throw new Error(`Unverifiable gateway installation file: ${path}`);
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function unitName(id: string): string {
  return `${SERVICE_NAME}-${id}.service`;
}

/** Use the same ownership and no-symlink checks for publication and readback. */
export function readSystemdUnit(path: string): string | undefined {
  return readOwned(path, 0o022);
}

function readRegistration(home: string): Registration | undefined {
  const content = readOwned(join(home, REGISTRATION), 0o077);
  if (content === undefined) return undefined;
  const record = JSON.parse(content) as Partial<Registration> | null;
  if (
    record?.version !== 2 ||
    record.home !== home ||
    typeof record.id !== 'string' ||
    !ID.test(record.id) ||
    (record.phase !== 'pending' && record.phase !== 'committed') ||
    typeof record.unitPath !== 'string' ||
    !isAbsolute(record.unitPath) ||
    basename(record.unitPath) !== unitName(record.id) ||
    typeof record.digest !== 'string' ||
    !HASH.test(record.digest)
  ) {
    throw new Error('Invalid gateway registration for this Home');
  }
  return record as Registration;
}

function registered(record: Registration): Identity {
  return { kind: 'registered', home: record.home, serviceName: unitName(record.id) };
}

function refuseUnattributedStage(home: string): void {
  if (!lstatSync(home, { throwIfNoEntry: false })) return;
  if (
    readdirSync(home).some(
      (name) =>
        name.startsWith('.gateway-registration-') ||
        name.startsWith(`.${REGISTRATION}.reserve-`) ||
        name.startsWith(`.${REGISTRATION}.commit-`),
    )
  )
    throw new Error('Unverifiable previous gateway registration attempt');
}

/** Read-only entry point shared by any caller that needs to select a service. */
export function resolveSystemdIdentity(
  home: string,
  legacy: LegacySystemdBinding,
): SystemdIdentity {
  const canonical = ownedDirectory(home);
  const record = readRegistration(canonical);
  if (legacy.kind === 'verified' && ownedDirectory(legacy.home) === canonical) {
    if (record) throw new Error('Gateway Home has both a legacy binding and a registration');
    return { kind: 'legacy', home: canonical, serviceName: `${SERVICE_NAME}.service` };
  }
  if (record?.phase === 'pending') {
    return { kind: 'pending', home: canonical, serviceName: unitName(record.id) };
  }
  if (record) return registered(record);
  return { kind: legacy.kind === 'unverified' ? 'unverified' : 'new', home: canonical };
}

export function systemdRegistrationPending(home: string): boolean {
  return (
    !!lstatSync(join(home, REGISTRATION), { throwIfNoEntry: false }) &&
    readRegistration(ownedDirectory(home))?.phase === 'pending'
  );
}

/** Apply the persisted choice while retaining the existing legacy plan by default. */
export function withSystemdIdentity(options: UnitOptions): UnitOptions {
  if (options.platform !== 'linux') return options;
  if (!lstatSync(join(options.home, REGISTRATION), { throwIfNoEntry: false })) {
    refuseUnattributedStage(options.home);
    return options;
  }
  const record = readRegistration(ownedDirectory(options.home));
  if (!record) throw new Error('Gateway registration disappeared');
  if (record.phase === 'pending')
    throw new Error('Gateway registration pending; retry gateway install --write');

  // The service name alone cannot identify the registered unit across config roots.
  const bound = { ...options, home: record.home, systemdServiceName: unitName(record.id) };
  const path = planUnit(bound).path;
  let directory: string;
  try {
    directory = ownedDirectory(dirname(path));
  } catch {
    throw new Error('Cannot verify the registered unit directory. Check XDG_CONFIG_HOME.');
  }
  if (join(directory, basename(path)) !== record.unitPath)
    throw new Error('Gateway unit path changed. Restore the original XDG_CONFIG_HOME.');
  return bound;
}

function stageExact(path: string, contents: string, mode = PRIVATE_FILE_MODE): void {
  try {
    writeFileSync(path, contents, { flag: 'wx', mode, flush: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (readOwned(path, mode === PRIVATE_FILE_MODE ? 0o077 : 0o022) !== contents)
      throw new Error(`Conflicting gateway staging file: ${path}`);
  }
}

function removeStage(path: string, contents: string, forbiddenMode = 0o077): void {
  const current = readOwned(path, forbiddenMode);
  if (current === undefined) return;
  if (current !== contents) throw new Error(`Conflicting gateway staging file: ${path}`);
  rmSync(path, { force: true });
}

function reservationStage(record: Registration): string {
  return join(record.home, `.${REGISTRATION}.reserve-${record.id}`);
}

function reserve(record: Registration): Registration {
  const staged = reservationStage(record);
  const contents = JSON.stringify(record);
  stageExact(staged, contents);
  try {
    try {
      linkSync(staged, join(record.home, REGISTRATION));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readRegistration(record.home);
      if (!winner) throw error;
      return winner;
    }
  } finally {
    removeStage(staged, contents);
  }
  return record;
}

function publishUnit(path: string, text: string): void {
  const staged = `${path}.pending`;
  const current = readSystemdUnit(path);
  if (current !== undefined && current !== text)
    throw new Error('Gateway unit binding conflicts with pending registration');
  if (current === undefined) {
    stageExact(staged, text, 0o644);
    try {
      linkSync(staged, path);
    } catch (error) {
      if (
        !['EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '') ||
        readSystemdUnit(path) !== text
      ) {
        throw error;
      }
    }
  }
  removeStage(staged, text, 0o022);
  syncDirectory(dirname(path));
}

function commitRegistration(record: Registration): Identity {
  const ready: Registration = { ...record, phase: 'committed' };
  const staged = join(record.home, `.${REGISTRATION}.commit-${record.id}`);
  const contents = JSON.stringify(ready);
  stageExact(staged, contents);
  try {
    renameSync(staged, join(record.home, REGISTRATION));
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
      JSON.stringify(readRegistration(record.home)) !== contents
    ) {
      throw error;
    }
  }
  syncDirectory(record.home);
  return registered(ready);
}

/** Reserve before exposing a unit. Only the exact reserved unit can complete a retry. */
export function registerSystemdIdentity(
  home: string,
  legacy: LegacySystemdBinding,
  planUnit: (candidate: Pending) => PlannedUnit,
): Identity {
  const current = resolveSystemdIdentity(home, legacy);
  if (current.kind === 'legacy' || current.kind === 'registered') return current;
  if (current.kind === 'unverified') throw new Error('Legacy gateway binding is unverified');

  const planned = (id: string) => {
    const serviceName = unitName(id);
    const unit = planUnit({ kind: 'pending', home: current.home, serviceName });
    if (basename(unit.path) !== serviceName)
      throw new Error('Gateway plan does not match the reserved name');
    return {
      unitPath: join(ownedDirectory(dirname(unit.path)), serviceName),
      digest: createHash('sha256').update(unit.text).digest('hex'),
      text: unit.text,
    };
  };
  let record = readRegistration(current.home);
  if (!record) {
    if (current.kind === 'pending') throw new Error('Pending gateway registration disappeared');
    refuseUnattributedStage(current.home);
    const id = randomUUID().replaceAll('-', '');
    const { unitPath, digest } = planned(id);
    if (lstatSync(unitPath, { throwIfNoEntry: false }))
      throw new Error('New gateway unit path is already occupied');
    record = reserve({ version: 2, home: current.home, phase: 'pending', id, unitPath, digest });
  }

  const { unitPath, digest, text } = planned(record.id);
  if (unitPath !== record.unitPath || digest !== record.digest) {
    throw new Error('Gateway unit plan changed during pending registration');
  }
  if (record.phase === 'committed') return registered(record);
  removeStage(reservationStage(record), JSON.stringify(record));
  syncDirectory(record.home);
  publishUnit(unitPath, text);
  return commitRegistration(record);
}
