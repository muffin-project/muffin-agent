# Docker S2 image identity and rollback evidence

[Issue #765](https://github.com/muffin-project/muffin-agent/issues/765), after
[S1 #826](https://github.com/muffin-project/muffin-agent/pull/826).
Observed against `dev` at `6665c9cbd6341b54b64dcca231c20292c59d4f6f`.
This FAST evidence slice covers the existing build inputs and an offline readback
fixture. The lifecycle itself still needs CRITICAL verification.

| Evidence | Result |
| --- | --- |
| Existing S1 Docker job at `484373fbd676355978d7ec775dcbb0d69cf3ff16` | **PASS**. The [Docker eval step](https://github.com/muffin-project/muffin-agent/actions/runs/37115403763/job/111181153060) ran on that PR. It covers the build substrate and in-container refusal. |
| Build inputs at the Docker CLI boundary | **PASS**. Two disposable Git commits passed through the real `build.sh`. The captured argument list selected the requested SHA tag and carried the exact OCI revision label. The tar stream contained the committed bytes and matching raw commit object. Dirty tracked bytes, the untracked sentinel and `.git` were absent. |
| Activation and rollback readback fixture | **PASS**. Synthetic A → B → A observations satisfy the exact image ID, serving revision, container replacement, readiness, mount and state checks. The nine negative controls below were rejected. |
| Native Docker S2 activation and rollback | **NOT_RUN**. This slice had no authorized disposable Docker backend for the S2 scenario. The existing eval runs a single selected revision and supplies no two-image rollback evidence. |

From the repository root, run `python3 evals/install/docker-s2-fixture.py`
with Python 3, Git and standard POSIX tools. The script creates its own short-lived
Git repository. A local `docker` stub captures `build.sh` arguments and stdin.
All runtime observations, image IDs, volume names and state readbacks are synthetic.

The captured build revisions were A `6318eb126ed09c3a486556f4712c984ddc8e63ed`
and B `de6f99dd12694b38c33023cf9dcf666bc153ea1c`. On two disposable copies
of `build.sh`, changing the revision label and adding the untracked sentinel to
the tar stream each caused the fixture to fail at the expected check.

The fixture rejects a candidate with the wrong revision label or the wrong image
ID, a replacement still running the old image, a mismatched serving revision,
a reused container, an unready gateway, a recreated Home volume, a missing
state sentinel and an extra Docker socket mount.

## Native acceptance scenario

Use two controlled revisions A and B in a disposable Compose project with fresh
named Home, config and workspace volumes. Use a fixture-only gateway configuration
and a harmless sentinel in persistent Home. Keep both images locally reachable
for the entire scenario. [`build.sh`](../../contrib/docker/build.sh) supplies the
commit context and OCI revision label. [`compose.yaml`](../../contrib/docker/compose.yaml)
selects one local reference through `MUFFIN_IMAGE` with `pull_policy: never`.

| Step | Required observation |
| --- | --- |
| Establish A | Record full Git SHA, revision label, local image ID, running container ID, serving-build readback after readiness, volume names/destinations and sentinel content. |
| Reject an invalid B selection | Present an otherwise usable local selection whose image ID or revision disagrees with the approved B identity. Capture the rejection before replacement and re-read A's same container ID, image and state. |
| Activate verified B | Verify both B identifiers before replacement. Read the replacement container's actual `.Image` after startup and verify it equals B's previously recorded image ID. Independently verify the live gateway is ready on B. Compare volume identities and the sentinel with A. |
| Restore retained A | Select A by its recorded identity without rebuilding it. Read a replacement container on A's original image ID and the live gateway serving A after readiness. Compare the same volumes and sentinel again. |

In each running stage the mount list must contain only the three disposable
volumes. Readiness and live serving identity must come from the gateway under
test. A requested tag, image label, new container ID or separate process reading
Git HEAD is insufficient alone. The Docker local image ID is distinct from a
registry manifest digest. This scenario leaves the storage format for image
selection and retention open. Backup, schema compatibility and the shared CLI
remain part of the wider lifecycle contract. The shared CLI follows
[#1195](https://github.com/muffin-project/muffin-agent/pull/1195).
