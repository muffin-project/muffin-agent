"""Hold the next fixture gateway and interrupt only the worker named by its receipt."""

import os
import re
import signal
import socket
import sqlite3
import stat
import struct
import sys
import time
from pathlib import Path


def require(condition):
    if not condition:
        raise RuntimeError("update fixture identity or lifecycle guard rejected")


def checked_root(raw):
    root = Path(raw)
    require(root.is_absolute() and root.resolve(strict=True) == root)
    require(re.fullmatch(r"muffin-1195-[A-Za-z0-9_-]+", root.name))
    metadata = root.lstat()
    require(stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == os.getuid())
    require(stat.S_IMODE(metadata.st_mode) == 0o700)
    require(os.getuid() > 0 and os.getuid() == os.geteuid())
    return root


def hold(root):
    arm = root / "restart-armed"
    if not arm.exists():
        return
    require(re.fullmatch(r"[0-9a-f]{32}", os.environ.get("MUFFIN_1195_LEASE", "")))
    previous = arm.read_text(encoding="ascii")
    invocation = os.environ.get("INVOCATION_ID", "")
    require(re.fullmatch(r"[0-9a-f]{32}", previous))
    require(re.fullmatch(r"[0-9a-f]{32}", invocation) and invocation != previous)
    temporary = root / "restart-entered.tmp"
    with temporary.open("x", encoding="ascii") as stream:
        stream.write(invocation)
    temporary.rename(root / "restart-entered")
    deadline = time.monotonic() + 20.0
    while time.monotonic() < deadline:
        if (root / "restart-released").is_file():
            return
        time.sleep(0.05)
    raise RuntimeError("fixture restart barrier was not released")


def interrupt(root, lease, manager_pid, request, raw_pid, invocation, cgroup, gateway_invocation):
    require(re.fullmatch(r"[0-9a-f]{32}", lease))
    require(re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", request))
    require(re.fullmatch(r"[0-9a-f]{32}", invocation))
    require(re.fullmatch(r"[0-9a-f]{32}", gateway_invocation))
    require(re.fullmatch(r"[1-9][0-9]{0,8}", raw_pid) and int(raw_pid) > 1)
    uid = os.getuid()
    require(os.environ.get("XDG_RUNTIME_DIR") == f"/run/user/{uid}")
    require(re.fullmatch(r"[1-9][0-9]{0,8}", manager_pid))
    credentials = struct.Struct("iII")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(2)
        connection.connect(f"/run/user/{uid}/systemd/private")
        peer_pid, peer_uid, _ = credentials.unpack(
            connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, credentials.size)
        )
    require(peer_uid == uid and peer_pid == int(manager_pid))
    require(cgroup.startswith(f"/user.slice/user-{uid}.slice/user@{uid}.service/"))
    require(cgroup.endswith(f"/muffin-update-{request}.service"))
    require((root / "restart-entered").read_text(encoding="ascii") == gateway_invocation)
    require(not (root / "restart-released").exists())
    db_file = root / "muffin-home/maintenance/update-requests.sqlite"
    with sqlite3.connect(db_file.as_uri() + "?mode=ro", uri=True) as db:
        require(db.execute("SELECT id,state,restart_requested FROM update_requests").fetchall()
                == [(request, "pending_restart", 1)])

    # Keep a reference to this exact process while checking the scope. The signal
    # cannot fall through to a new process if the numeric PID is recycled.
    fd = os.pidfd_open(int(raw_pid))
    try:
        proc = Path(f"/proc/{raw_pid}")
        require(proc.stat().st_uid == uid)
        environ = (proc / "environ").read_bytes().split(b"\0")
        require(f"MUFFIN_1195_LEASE={lease}".encode() in environ)
        require(f"INVOCATION_ID={invocation}".encode() in environ)
        require(f"0::{cgroup}" in (proc / "cgroup").read_text().splitlines())
        argv = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
        require(len(argv) == 3 and argv[1:] == [
            os.fsencode(root / "installed/dist/cli/managed-update-entry.js"), request.encode(),
        ])
        require(not (root / "restart-released").exists())
        signal.pidfd_send_signal(fd, signal.SIGKILL)
    finally:
        os.close(fd)


def main():
    os.umask(0o077)
    mode, raw_root, *args = sys.argv[1:]
    root = checked_root(raw_root)
    if mode == "hold" and not args:
        hold(root)
    elif mode == "interrupt" and len(args) == 7:
        interrupt(root, *args)
    else:
        raise RuntimeError("invalid update fixture operation")


if __name__ == "__main__":
    main()
