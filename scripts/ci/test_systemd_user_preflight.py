from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import stat
import struct
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import systemd_user_preflight as preflight


ACTIVE = "MainPID=275\nActiveState=active\n"
VERSION = "259.9 (259.9-0ubuntu1)\n"
RUNTIME = Path("/run/user/1001")
ENDPOINT = RUNTIME / "systemd/private"


class PreflightTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(preflight.sys, "platform", "linux"))
        self.enterContext(patch.object(preflight.os, "getuid", return_value=1001))
        self.enterContext(patch.object(preflight.os, "geteuid", return_value=1001))
        self.enterContext(patch.dict(
            preflight.os.environ,
            {
                "RUNNER_ENVIRONMENT": "github-hosted",
                "XDG_RUNTIME_DIR": str(RUNTIME),
                "DBUS_SESSION_BUS_ADDRESS": "unix:path=/synthetic/other-bus",
            },
            clear=True,
        ))
        self.enterContext(patch.object(Path, "read_text", return_value="systemd\n"))
        self.enterContext(patch.object(Path, "resolve", autospec=True, side_effect=lambda path, **_: path))
        self.metadata = self.enterContext(patch.object(Path, "lstat", autospec=True))
        self.metadata.side_effect = self.file_metadata
        self.query = self.enterContext(patch.object(preflight.subprocess, "run"))
        self.query.side_effect = [
            SimpleNamespace(stdout=ACTIVE),
            SimpleNamespace(stdout=VERSION),
            SimpleNamespace(stdout=ACTIVE),
        ]
        self.socket = self.enterContext(patch.object(preflight.socket, "socket"))
        self.connection = self.socket.return_value.__enter__.return_value
        self.connection.getsockopt.return_value = struct.pack("iII", 275, 1001, 1001)

    @staticmethod
    def file_metadata(path):
        if path == RUNTIME:
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1001)
        if path == ENDPOINT:
            return SimpleNamespace(st_mode=stat.S_IFSOCK | 0o600, st_uid=1001)
        raise AssertionError(f"unexpected probe path {path}")

    def run_preflight(self):
        output = StringIO()
        with redirect_stdout(output):
            status = preflight.main()
        return status, output.getvalue()

    def assert_blocked(self, reason):
        status, output = self.run_preflight()
        self.assertEqual(status, 2)
        self.assertIn(f"BLOCKED: {reason}", output)
        self.assertNotIn("ATTESTED", output)

    def test_matching_private_peer_is_attested_with_read_only_commands(self):
        self.assertEqual(self.run_preflight(), (
            0, f"ATTESTED: manager_uid=1001 manager_pid=275 systemd_version={VERSION}"
        ))
        self.assertEqual(self.connection.connect.call_count, 2)
        self.connection.connect.assert_called_with(str(ENDPOINT))
        system = ["/usr/bin/systemctl", "--system", "--no-pager", "show",
                  "--property=ActiveState,MainPID", "--", "user@1001.service"]
        user = ["/usr/bin/systemctl", "--user", "--no-pager", "show", "--property=Version", "--value"]
        self.assertEqual([call.args[0] for call in self.query.call_args_list], [system, user, system])
        self.assertEqual(self.query.call_args_list[1].kwargs["env"], {
            "LC_ALL": "C", "PATH": "/usr/bin:/bin", "XDG_RUNTIME_DIR": str(RUNTIME),
        })

    def test_wrong_private_peer_pid_or_uid_is_blocked(self):
        for pid, uid in [(276, 1001), (275, 1002)]:
            with self.subTest(pid=pid, uid=uid):
                self.query.reset_mock(side_effect=True)
                self.query.return_value = SimpleNamespace(stdout=ACTIVE)
                self.connection.getsockopt.return_value = struct.pack("iII", pid, uid, 1001)
                self.assert_blocked("private socket peer PID or UID differs")
                self.assertEqual(self.query.call_count, 1)

    def test_absent_manager_is_blocked_before_connecting(self):
        self.query.side_effect = [SimpleNamespace(stdout="ActiveState=inactive\nMainPID=0\n")]
        self.assert_blocked("the system manager did not report an active user manager")
        self.socket.assert_not_called()

    def test_missing_private_socket_is_blocked_before_connecting(self):
        self.metadata.side_effect = [self.file_metadata(RUNTIME), FileNotFoundError()]
        self.assert_blocked("private manager socket unavailable")
        self.socket.assert_not_called()

    def test_active_manager_without_matching_runtime_is_blocked(self):
        del preflight.os.environ["XDG_RUNTIME_DIR"]
        self.assert_blocked("active user manager, but the job lacks the expected XDG_RUNTIME_DIR")
        self.query.assert_called_once()
        self.socket.assert_not_called()

    def test_forced_full_bus_is_blocked_without_querying_systemd(self):
        preflight.os.environ["SYSTEMCTL_FORCE_BUS"] = "1"
        self.assert_blocked("the job overrides systemctl's direct manager transport")
        self.query.assert_not_called()
        self.socket.assert_not_called()

    def test_manager_replaced_during_the_probe_is_blocked(self):
        self.query.side_effect = [SimpleNamespace(stdout=output) for output in (
            ACTIVE, VERSION, ACTIVE.replace("275", "291")
        )]
        self.assert_blocked("user manager identity changed during the probe")

    def test_user_query_timeout_is_blocked(self):
        self.query.side_effect = [
            SimpleNamespace(stdout=ACTIVE), preflight.subprocess.TimeoutExpired("systemctl", 3),
        ]
        self.assert_blocked("cannot query systemctl --user")


if __name__ == "__main__":
    unittest.main()
