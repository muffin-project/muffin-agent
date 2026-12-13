"""Attest the existing user manager on a GitHub-hosted Linux acceptance runner."""

import os
from pathlib import Path
import re
import socket
import stat
import struct
import subprocess
import sys


class Blocked(Exception):
    """The job cannot establish the required native identity."""


def show(scope, *args, runtime=None):
    # Use the same local systemctl transport as the gateway. Do not inherit
    # alternate D-Bus addresses or SYSTEMCTL_FORCE_BUS from the job environment.
    env = {"LC_ALL": "C", "PATH": "/usr/bin:/bin"}
    if runtime is not None:
        env["XDG_RUNTIME_DIR"] = str(runtime)
    try:
        return subprocess.run(
            ["/usr/bin/systemctl", scope, "--no-pager", "show", *args],
            check=True,
            capture_output=True,
            encoding="utf-8",
            env=env,
            timeout=3,
        ).stdout
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise Blocked(f"cannot query systemctl {scope}") from None


def manager_pid(uid):
    lines = show(
        "--system", "--property=ActiveState,MainPID", "--", f"user@{uid}.service"
    ).splitlines()
    if len(lines) != 2 or "ActiveState=active" not in lines:
        raise Blocked("the system manager did not report an active user manager")
    lines.remove("ActiveState=active")
    pid = re.fullmatch(r"MainPID=([1-9][0-9]{0,9})", lines[0])
    if pid is None or int(pid[1]) <= 1:
        raise Blocked("the active user manager has no valid MainPID")
    return int(pid[1])


def require_owned_path(path, uid, is_kind, description):
    try:
        metadata = path.lstat()
        canonical = path.resolve(strict=True) == path
    except (OSError, RuntimeError):
        raise Blocked(f"{description} unavailable") from None
    if not canonical or not is_kind(metadata.st_mode) or metadata.st_uid != uid:
        raise Blocked(f"{description} has unexpected ownership, type or path")
    return metadata.st_mode


def private_peer(endpoint):
    # Linux supplies struct ucred via SO_PEERCRED. The connection sends no data.
    credentials = struct.Struct("iII")
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(2)
            connection.connect(str(endpoint))
            data = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, credentials.size)
        pid, uid, _ = credentials.unpack(data)
    except (OSError, struct.error):
        raise Blocked("cannot read the private socket peer credentials") from None
    return pid, uid


def attest():
    if sys.platform != "linux" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise Blocked("requires an existing GitHub-hosted Linux runner")
    uid = os.getuid()
    if uid == 0 or uid != os.geteuid():
        raise Blocked("requires one unprivileged UID")
    if os.environ.get("SYSTEMCTL_FORCE_BUS"):
        raise Blocked("the job overrides systemctl's direct manager transport")
    try:
        init_process = Path("/proc/1/comm").read_text(encoding="ascii").strip()
    except (OSError, UnicodeError):
        raise Blocked("cannot identify the system manager process") from None
    if init_process != "systemd":
        raise Blocked("systemd is not PID 1")

    pid = manager_pid(uid)
    runtime = Path(f"/run/user/{uid}")
    if os.environ.get("XDG_RUNTIME_DIR") != str(runtime):
        raise Blocked("active user manager, but the job lacks the expected XDG_RUNTIME_DIR")
    if require_owned_path(runtime, uid, stat.S_ISDIR, "runtime directory") & 0o022:
        raise Blocked("runtime directory is writable by another identity")

    endpoint = runtime / "systemd/private"
    require_owned_path(endpoint, uid, stat.S_ISSOCK, "private manager socket")
    if private_peer(endpoint) != (pid, uid):
        raise Blocked("private socket peer PID or UID differs from the active user manager")

    version = show("--user", "--property=Version", "--value", runtime=runtime).rstrip("\n")
    if not re.fullmatch(r"[0-9][A-Za-z0-9_.()+~ -]{0,127}", version):
        raise Blocked("unexpected version from the user manager")
    if manager_pid(uid) != pid or private_peer(endpoint) != (pid, uid):
        raise Blocked("user manager identity changed during the probe")
    return uid, pid, version


def main():
    try:
        uid, pid, version = attest()
    except Blocked as error:
        print(f"BLOCKED: {error}")
        return 2
    print(f"ATTESTED: manager_uid={uid} manager_pid={pid} systemd_version={version}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
