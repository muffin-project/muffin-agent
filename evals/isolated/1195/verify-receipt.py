"""Validate and print only the synthetic native experiment's receipt fields."""

import json
import re
import sys
from pathlib import Path


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def positive(value):
    return type(value) is int and value > 0


def validate(receipt, expected_sha, expected_tree):
    require(receipt["mode"] == "linux-user-systemd", "wrong proof mode")
    candidate = receipt["candidate"]
    require(candidate["sha"] == expected_sha and candidate["tree"] == expected_tree,
            "candidate SHA/tree mismatch")
    request = receipt["request_id"]
    require(re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", request),
            "invalid request ID")
    target = receipt["target_sha"]
    require(re.fullmatch(r"[a-f0-9]{40}", target) and target != expected_sha, "wrong target SHA")
    require(re.fullmatch(r"[a-f0-9]{40}", receipt["target_tree"]), "invalid target tree")

    old_gateway, new_gateway = receipt["gateway_before"], receipt["gateway_after"]
    old_worker, new_worker = receipt["worker_before"], receipt["worker_after"]
    for process in (old_gateway, new_gateway, old_worker, new_worker):
        require(positive(process["pid"]), "missing process PID")
        require(re.fullmatch(r"[a-f0-9]{32}", process["invocation_id"]), "invalid invocation ID")
        require(positive(process["observed_us"]), "invalid monotonic observation timestamp")
    require(old_gateway["pid"] != new_gateway["pid"], "gateway PID did not change")
    require(old_gateway["invocation_id"] != new_gateway["invocation_id"],
            "gateway invocation did not change")
    require(old_gateway["cgroup"] == new_gateway["cgroup"] and
            new_gateway["cgroup"].endswith("/muffin-gateway.service"), "wrong gateway cgroup")
    for process in (old_worker, new_worker):
        require(process["unit"] == f"muffin-update-{request}.service", "wrong worker unit")
    require(old_worker["pid"] == new_worker["pid"], "worker PID changed")
    require(old_worker["pid"] not in (old_gateway["pid"], new_gateway["pid"]), "worker shares a gateway PID")
    require(old_worker["invocation_id"] == new_worker["invocation_id"], "worker invocation changed")
    require(old_worker["cgroup"] == new_worker["cgroup"] and
            old_worker["cgroup"].endswith(f"/muffin-update-{request}.service"),
            "worker lacks a stable independent cgroup")
    require(old_worker["invocation_id"] not in (
        old_gateway["invocation_id"], new_gateway["invocation_id"]), "worker shares a gateway invocation")
    require(old_gateway["observed_us"] <= old_worker["observed_us"] <
            new_gateway["observed_us"] <= new_worker["observed_us"],
            "worker observations do not bracket the new gateway")
    require(old_gateway["code_sha"] == expected_sha, "wrong starting gateway SHA")
    require(new_gateway["ready"] is True and new_gateway["verified_build"] is True and
            new_gateway["fixture_home_matches"] is True and new_gateway["readback_pid"] == new_gateway["pid"] and
            new_gateway["code_sha"] == target and new_gateway["launcher_sha"] == target and
            new_gateway["launcher_tree"] == receipt["target_tree"],
            "new gateway has no matching ready, verified build and launcher")

    delivery = receipt["delivery"]
    require(delivery["transport"] == "loopback-fixture" and
            delivery["persisted_state"] == "sent" and delivery["request_state"] == "succeeded",
            "missing persisted loopback delivery")
    require(delivery["request_id"] == request and delivery["same_origin"] is True,
            "delivery does not match the request origin")
    require(type(delivery["count_after_repeat"]) is int and delivery["count_after_repeat"] == 1,
            "expected one result including after a repeated polling cycle")
    return {
        "mode": "linux-user-systemd",
        "request_id": request,
        "candidate_sha": expected_sha,
        "candidate_tree": expected_tree,
        "target_sha": target,
        "target_tree": receipt["target_tree"],
        "gateway_pids": [old_gateway["pid"], new_gateway["pid"]],
        "gateway_invocations": [old_gateway["invocation_id"], new_gateway["invocation_id"]],
        "worker_pid": old_worker["pid"],
        "worker_invocation_id": old_worker["invocation_id"],
        "observation_times_us": [
            old_gateway["observed_us"], old_worker["observed_us"],
            new_gateway["observed_us"], new_worker["observed_us"],
        ],
        "durable_request_state": "succeeded",
        "durable_notice_state": "sent",
        "loopback_deliveries_after_repeat": 1,
    }


if __name__ == "__main__":
    try:
        path, sha, tree = sys.argv[1:]
        summary = validate(json.loads(Path(path).read_text()), sha, tree)
    except (KeyError, OSError, TypeError, ValueError) as error:
        print(f"Receipt rejected: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
    print("Receipt is internally consistent. Native provenance still depends on the runner observations.")
    print(json.dumps(summary, sort_keys=True))
