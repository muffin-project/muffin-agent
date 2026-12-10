import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { PRIVATE_FILE_MODE } from '../config/private-fs.js';
import { SERVICE_NAME } from './unit.js';

const REGISTRATION = 'gateway-service.json';
const ID = /^[0-9a-f]{32}$/;

// A verified Home comes from the caller's unit binding check, never the label alone.
export type LegacySystemdBinding =
  | { kind: 'missing' | 'unverified' }
  | { kind: 'verified'; home: string };

type Identity = { kind: 'legacy' | 'registered'; home: string; serviceName: string };
export type SystemdIdentity = Identity | { kind: 'new' | 'unverified'; home: string };

function canonicalHome(home: string): string {
  if (!isAbsolute(home)) throw new Error('Gateway Home must be absolute');
  const canonical = realpathSync(home);
  const directory = statSync(canonical);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o022) {
    throw new Error('Gateway Home must be an owned directory without shared write access');
  }
  return canonical;
}

function readRegistration(home: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      join(home, REGISTRATION),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.uid !== process.getuid?.() ||
      file.mode & 0o077 ||
      file.size > 16_384
    ) {
      throw new Error('Gateway registration must be a private file owned by the current user');
    }
    const value = JSON.parse(readFileSync(fd, 'utf8')) as {
      version?: unknown;
      home?: unknown;
      id?: unknown;
    } | null;
    if (
      value?.version !== 1 ||
      value.home !== home ||
      typeof value.id !== 'string' ||
      !ID.test(value.id)
    ) {
      throw new Error('Invalid gateway registration for this Home');
    }
    return value.id;
  } finally {
    closeSync(fd);
  }
}

function registered(home: string, id: string): Identity {
  return { kind: 'registered', home, serviceName: `${SERVICE_NAME}-${id}.service` };
}

/** Read-only entry point shared by any caller that needs to select a service. */
export function resolveSystemdIdentity(
  home: string,
  legacy: LegacySystemdBinding,
): SystemdIdentity {
  const canonical = canonicalHome(home);
  const id = readRegistration(canonical);
  if (legacy.kind === 'verified' && canonicalHome(legacy.home) === canonical) {
    if (id !== undefined)
      throw new Error('Gateway Home has both a legacy binding and a registration');
    return { kind: 'legacy', home: canonical, serviceName: `${SERVICE_NAME}.service` };
  }
  if (id !== undefined) return registered(canonical, id);
  return { kind: legacy.kind === 'unverified' ? 'unverified' : 'new', home: canonical };
}

/** Publish just the registration. The candidate check must be read-only. */
export function registerSystemdIdentity(
  home: string,
  legacy: LegacySystemdBinding,
  checkCandidate: (identity: Identity) => void,
): Identity {
  const current = resolveSystemdIdentity(home, legacy);
  if (current.kind === 'legacy' || current.kind === 'registered') return current;
  if (current.kind === 'unverified') throw new Error('Legacy gateway binding is unverified');

  const id = randomUUID().replaceAll('-', '');
  const candidate = registered(current.home, id);
  const staging = mkdtempSync(join(current.home, '.gateway-registration-'));
  const staged = join(staging, REGISTRATION);
  try {
    writeFileSync(staged, JSON.stringify({ version: 1, home: current.home, id }), {
      flag: 'wx',
      mode: PRIVATE_FILE_MODE,
    });
    checkCandidate(candidate);
    try {
      linkSync(staged, join(current.home, REGISTRATION));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readRegistration(current.home);
      if (winner === undefined) throw error;
      return registered(current.home, winner);
    }
    return candidate;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
