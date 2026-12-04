#!/usr/bin/env python3
"""Check S2 build inputs and exercise synthetic activation/rollback readback."""

from dataclasses import dataclass, replace
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[2]
REVISION_LABEL = "org.opencontainers.image.revision"
MOUNTS = (
    ("s2-fixture-home", "/muffin/home"),
    ("s2-fixture-config", "/muffin/config"),
    ("s2-fixture-workspace", "/muffin/workspace"),
)
SENTINEL = "owner-state-fixture"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def verify_build_inputs(scratch):
    # Only the capture stub can be resolved as docker by build.sh.
    tools = scratch / "bin"
    tools.mkdir()
    for command in ("cat", "dirname", "git", "mktemp", "rm"):
        executable = shutil.which(command)
        require(executable is not None, f"missing fixture tool: {command}")
        (tools / command).symlink_to(executable)
    capture = tools / "docker"
    capture.write_text(
        '#!/bin/sh\nset -eu\nprintf "%s\\n" "$@" > "$CAPTURE_ARGS"\n'
        'cat > "$CAPTURE_TAR"\n'
    )
    capture.chmod(0o700)

    checkout = scratch / "checkout"
    checkout.mkdir()
    env = {
        "PATH": str(tools),
        "HOME": str(scratch),
        "TMPDIR": str(scratch),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Docker S2 fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "Docker S2 fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z",
        "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
        "LC_ALL": "C",
    }

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=checkout, env=env)

    git("init", "--quiet", "--object-format=sha1", "--initial-branch=fixture")
    docker_dir = checkout / "contrib/docker"
    docker_dir.mkdir(parents=True)
    for filename in ("build.sh", "Dockerfile"):
        shutil.copyfile(ROOT / "contrib/docker" / filename, docker_dir / filename)

    payload = checkout / "payload.txt"
    revisions = []
    for version in ("A", "B"):
        payload.write_text(f"committed {version}\n")
        git("add", "contrib/docker", "payload.txt")
        git("commit", "--quiet", "-m", f"Fixture {version}")
        revision = git("rev-parse", "HEAD").decode().strip()
        revisions.append(revision)
        tag = f"muffin-gateway:{revision}"

        # Neither the dirty tracked copy nor the untracked file may enter stdin.
        payload.write_text("dirty tracked payload\n")
        (checkout / "untracked-sentinel").write_text("synthetic only\n")
        captured_args = scratch / f"{version}.args"
        captured_tar = scratch / f"{version}.tar"
        subprocess.run(
            ["/bin/sh", str(docker_dir / "build.sh")],
            cwd=checkout,
            env={
                **env,
                "MUFFIN_IMAGE": tag,
                "CAPTURE_ARGS": str(captured_args),
                "CAPTURE_TAR": str(captured_tar),
            },
            check=True,
        )
        require(
            captured_args.read_text().splitlines() == [
                "build", "-f", "contrib/docker/Dockerfile", "-t", tag,
                "--label", f"{REVISION_LABEL}={revision}", "-",
            ],
            f"{version}: build must pass the pinned tag and exact revision label",
        )
        expected = {
            name: git("show", f"{revision}:{name}")
            for name in ("contrib/docker/build.sh", "contrib/docker/Dockerfile", "payload.txt")
        }
        expected[".muffin-build-commit"] = git("cat-file", "commit", revision)
        with tarfile.open(captured_tar, "r:") as archive:
            members = archive.getmembers()
            directories = [member.name for member in members if member.isdir()]
            files = [member for member in members if not member.isdir()]
            require(sorted(directories) == ["contrib", "contrib/docker"],
                    f"{version}: unexpected or missing archive directories")
            require(
                sorted(member.name for member in files) == sorted(expected),
                f"{version}: unexpected or missing archive inputs",
            )
            for member in files:
                require(member.isfile(), f"{version}: unexpected archive member type")
                require(
                    archive.extractfile(member).read() == expected[member.name],
                    f"{version}: {member.name} differs from the exact commit",
                )
        print(f"PASS build inputs {version}: {revision}")
    require(revisions[0] != revisions[1], "fixture must use two distinct commits")
    return revisions


@dataclass(frozen=True)
class Image:
    revision: str
    image_id: str


@dataclass(frozen=True)
class Gateway:
    container_id: str
    image_id: str
    serving_revision: str
    ready: bool = True
    mounts: tuple = MOUNTS
    sentinel: str = SENTINEL


def verify_candidate(expected, resolved):
    require(resolved.revision == expected.revision, "candidate revision mismatch")
    require(resolved.image_id == expected.image_id, "candidate image ID mismatch")


def verify_gateway(target, observed, previous=None):
    require(observed.ready, "gateway is not ready")
    require(observed.image_id == target.image_id, "active image ID mismatch")
    require(observed.serving_revision == target.revision, "serving revision mismatch")
    if previous is not None:
        require(observed.container_id != previous.container_id, "container was not replaced")
    require(observed.mounts == MOUNTS, "unexpected mounts")
    require(observed.sentinel == SENTINEL, "persistent state changed")


def rejects(label, reason, operation, *args):
    try:
        operation(*args)
    except ValueError as error:
        require(str(error) == reason, f"{label}: wrong rejection: {error}")
        print(f"PASS synthetic negative control: {label}")
        return
    raise ValueError(f"{label}: accepted invalid readback")


def exercise_readback(revision_a, revision_b):
    image_a = Image(revision_a, "sha256:" + "a" * 64)
    image_b = Image(revision_b, "sha256:" + "b" * 64)
    gateway_a = Gateway("fixture-a", image_a.image_id, image_a.revision)
    gateway_b = Gateway("fixture-b", image_b.image_id, image_b.revision)
    rolled_back = replace(gateway_a, container_id="fixture-rollback")

    rejects("wrong candidate revision", "candidate revision mismatch", verify_candidate,
            image_b, replace(image_b, revision=image_a.revision))
    rejects("candidate tag resolves to other image", "candidate image ID mismatch",
            verify_candidate, image_b, replace(image_b, image_id=image_a.image_id))
    verify_gateway(image_a, gateway_a)
    verify_gateway(image_b, gateway_b, gateway_a)
    verify_gateway(image_a, rolled_back, gateway_b)
    print("PASS synthetic readback: A active, B activated, A restored")

    rejects("old image still active", "active image ID mismatch", verify_gateway,
            image_b, replace(gateway_b, image_id=image_a.image_id), gateway_a)
    rejects("image is correct but serving revision is wrong", "serving revision mismatch",
            verify_gateway, image_b, replace(gateway_b, serving_revision=image_a.revision), gateway_a)
    rejects("container reused", "container was not replaced", verify_gateway,
            image_b, replace(gateway_b, container_id=gateway_a.container_id), gateway_a)
    rejects("gateway never ready", "gateway is not ready", verify_gateway,
            image_b, replace(gateway_b, ready=False), gateway_a)
    recreated_home = (("s2-fixture-new-home", "/muffin/home"), *MOUNTS[1:])
    rejects("rollback volume was recreated", "unexpected mounts", verify_gateway,
            image_a, replace(rolled_back, mounts=recreated_home), gateway_b)
    rejects("rollback lost persistent sentinel", "persistent state changed", verify_gateway,
            image_a, replace(rolled_back, sentinel=""), gateway_b)
    rejects("unexpected Docker socket mount", "unexpected mounts", verify_gateway, image_b,
            replace(gateway_b, mounts=(*MOUNTS, ("/var/run/docker.sock", "/var/run/docker.sock"))),
            gateway_a)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="muffin-docker-s2-") as directory:
        exercise_readback(*verify_build_inputs(Path(directory).resolve()))
    print("NOT_RUN native Docker activation and rollback")
