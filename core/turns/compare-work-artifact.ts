import { spawnSync } from 'node:child_process';

type BoundFile = {
  root: string;
  path: string;
  dev: string;
  ino: string;
  bytes: number;
  sha256: string;
};

export const MAX_ARTIFACT_TAIL_BYTES = 4096;

export type ArtifactComparison =
  | { status: 'matches'; tail?: Buffer }
  | { status: 'differs' | 'unavailable' };

// The installer also validates an O_PATH descriptor before opening that inode
// for reading through procfs. Here openat2 confines the entire relative lookup
// to the recorded root. Only Linux's x86-64 and AArch64 ABIs are enabled.
const compare = `
import ctypes
import hashlib
import json
import os
import stat
import sys

SYS_OPENAT2 = 437
RESOLVE_NO_XDEV = 0x01
RESOLVE_NO_SYMLINKS = 0x04
RESOLVE_BENEATH = 0x08

class OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]

def identity(entry):
    return (entry.st_dev, entry.st_ino, entry.st_nlink, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)

def check(saved):
    if os.uname().machine not in ("x86_64", "aarch64") or ctypes.sizeof(ctypes.c_long) != 8:
        return 2
    root = os.open(saved["root"], os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    workspace = os.fstat(root)
    if (str(workspace.st_dev), str(workspace.st_ino)) != (saved["dev"], saved["ino"]):
        return 2

    path = saved["path"]
    if any(part in ("", ".", "..") for part in path.split("/")):
        return 2
    how = OpenHow(os.O_PATH | os.O_CLOEXEC, 0, RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)
    syscall = ctypes.CDLL(None).syscall
    syscall.restype = ctypes.c_long
    target = syscall(ctypes.c_long(SYS_OPENAT2), ctypes.c_int(root), ctypes.c_char_p(os.fsencode(path)),
                     ctypes.byref(how), ctypes.c_size_t(ctypes.sizeof(how)))
    if target < 0:
        return 2
    entry = os.fstat(target)
    if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
        return 2

    # Reopen the already verified inode, not the original pathname.
    fd = os.open(f"/proc/self/fd/{target}", os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    before = os.fstat(fd)
    if identity(entry) != identity(before):
        return 2
    if before.st_size != saved["bytes"]:
        return 10

    digest = hashlib.sha256()
    remaining = before.st_size
    tail_bytes = saved.get("tailBytes", 0)
    tail = bytearray()
    while remaining:
        chunk = os.read(fd, min(remaining, 65536))
        if not chunk:
            return 2
        digest.update(chunk)
        remaining -= len(chunk)
        if remaining < tail_bytes:
            keep = min(tail_bytes - remaining, len(chunk))
            tail.extend(chunk[-keep:])
    if identity(os.fstat(fd)) != identity(before):
        return 2
    if digest.hexdigest() != saved["sha256"]:
        return 10
    sys.stdout.buffer.write(tail)
    return 0

sys.exit(check(json.load(sys.stdin)))
`;

export function compareBoundWorkArtifact(saved: BoundFile, tailBytes?: number): ArtifactComparison {
  if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64'))
    return { status: 'unavailable' };
  if (
    tailBytes !== undefined &&
    (!Number.isInteger(tailBytes) || tailBytes < 1 || tailBytes > MAX_ARTIFACT_TAIL_BYTES)
  )
    return { status: 'unavailable' };
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-X', 'utf8', '-c', compare], {
    cwd: '/',
    env: {},
    input: JSON.stringify({ ...saved, tailBytes }),
    stdio: ['pipe', tailBytes === undefined ? 'ignore' : 'pipe', 'ignore'],
    maxBuffer: MAX_ARTIFACT_TAIL_BYTES,
  });
  if (result.error !== undefined) return { status: 'unavailable' };
  if (result.status === 10) return { status: 'differs' };
  if (result.status !== 0) return { status: 'unavailable' };
  if (tailBytes === undefined) return { status: 'matches' };
  const tail = result.stdout;
  if (tail.length !== Math.min(tailBytes, saved.bytes)) return { status: 'unavailable' };
  return { status: 'matches', tail };
}
