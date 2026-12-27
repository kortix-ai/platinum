"""install.host_serves_drives against a fake API: what it asserts, and that the token is revoked."""
import os
import sys
import tempfile
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import checks_install_drives as di  # noqa: E402
from core import Fail  # noqa: E402

GOOD = (f'install -m 0755 "$INSTALL_DIR/bin/pt-sharedfs" {di.STAGED}\n{di.PLACED}\n'
        'echo "WARNING: this host will not serve Drives"\nPT_SHAREDFS_METAD=10.0.0.2:7600\n')


class InstallDrives(unittest.TestCase):
    def run_check(self, script):
        with tempfile.NamedTemporaryFile("w", suffix=".key") as f:
            f.write("k")
            f.flush()
            calls = []

            def req(method, path, body=None, headers=None):
                calls.append(method)
                return (201, {"id": "htok_1", "token_returned_once": "s"}, 1.0) if method == "POST" else (200, {}, 1.0)
            ctx = SimpleNamespace(t=SimpleNamespace(api="http://api", meta={"admin_key_file": f.name}), req=req,
                                  metric=lambda k, v: None, cleanup_phase=nullcontext)
            try:
                with mock.patch.object(di, "_installer", return_value=(200, script)):
                    di.host_serves_drives(ctx)
            finally:
                self.assertEqual(calls, ["POST", "DELETE"])

    def test_passes_with_and_without_a_metadata_address(self):
        self.run_check(GOOD)
        self.run_check(GOOD.replace("PT_SHAREDFS_METAD=10.0.0.2:7600\n", ""))

    def test_an_installer_without_the_drive_client_fails(self):
        with self.assertRaisesRegex(Fail, "cannot serve Drives"):
            self.run_check("echo installed\n")

    def test_two_metadata_addresses_fail(self):
        with self.assertRaisesRegex(Fail, "2 times"):
            self.run_check(GOOD + "PT_SHAREDFS_METAD=10.0.0.3:7600\n")


if __name__ == "__main__":
    unittest.main()
