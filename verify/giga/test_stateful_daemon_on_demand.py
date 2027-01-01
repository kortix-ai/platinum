"""Local tests for template.stateful_daemon_on_demand (checks_stateful_template); they do not replace the live check.
They run the check's own probe against pt-on-demand and the stand-in daemon on this machine, so a probe that could
not see a waiting activator, or would pass a daemon started at boot, fails here first."""
import base64
import os
import subprocess
import tempfile
import time
import unittest

import checks_stateful_template as c
from core import REGISTRY


def _probe(root, start_client=False):
    """Run OD_PROBE with every guest path moved under root; with start_client, a client connects first."""
    probe = (c.OD_PROBE.replace(c.OD_SOCK, f"{root}/giga-od.sock").replace(c.OD_STARTED, f"{root}/giga-od.started")
             .replace("/usr/local/bin/pt-on-demand", f"{root}/pt-on-demand"))
    if start_client:
        probe = (f"perl -MSocket -e 'socket(my $s, PF_UNIX, SOCK_STREAM, 0); connect($s, pack_sockaddr_un($ARGV[0])); "
                 f"<$s>' {root}/giga-od.sock; sleep 0.3; " + probe)
    return subprocess.run(["sh", "-c", probe], capture_output=True, text=True, timeout=30).stdout


class DaemonOnDemandCheck(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        spec = c._od_spec("giga-od-test")
        for step in spec["steps"]:
            dst = os.path.join(self.root, os.path.basename(step["dst"]))
            data = base64.b64decode(step["content_b64"])
            if dst.endswith("giga-od-daemon"):
                data = data.replace(c.OD_STARTED.encode(), f"{self.root}/giga-od.started".encode())
            with open(dst, "wb") as f:
                f.write(data)
            os.chmod(dst, 0o755)
        # Started as the entrypoint starts it: the shebang makes argv[1] the script's path.
        self.proc = subprocess.Popen([f"{self.root}/pt-on-demand", "--socket", f"{self.root}/giga-od.sock", "--",
                                      f"{self.root}/giga-od-daemon"], stderr=subprocess.DEVNULL)
        for _ in range(50):
            if os.path.exists(f"{self.root}/giga-od.sock"):
                break
            time.sleep(0.1)

    def tearDown(self):
        self.proc.kill()
        self.proc.wait()
        subprocess.run(["rm", "-rf", self.root])

    def test_registered(self):
        self.assertIn("template.stateful_daemon_on_demand", REGISTRY)

    def test_spec_ships_the_repo_activator(self):
        spec = c._od_spec("giga-od-test")
        with open(c.OD_ACTIVATOR, "rb") as f:
            self.assertEqual(base64.b64decode(spec["steps"][0]["content_b64"]), f.read())
        self.assertEqual(spec["capture_condition"]["cmd"], f"test -S {c.OD_SOCK}")
        self.assertEqual(spec["capture"], "stateful")

    def test_probe_passes_a_lazy_daemon(self):
        out = _probe(self.root)
        kv = c._od_read(out)
        self.assertEqual(kv.get("sock"), "yes", out)
        self.assertEqual(kv.get("before"), "none", out)
        self.assertEqual(kv.get("waiter"), str(self.proc.pid), out)
        m = c.OD_FIRST.search(out)
        self.assertIsNotNone(m, out)
        self.assertEqual(m.group(1), str(self.proc.pid))
        self.assertEqual(kv.get("second"), f"[pid={self.proc.pid} fds=1 n=2]", out)
        self.assertEqual(kv.get("after"), str(self.proc.pid), out)

    def test_probe_sees_a_daemon_already_started(self):
        """A capture that held a running daemon (a client before the snapshot) reads before=<pid>, which fails."""
        out = _probe(self.root, start_client=True)
        kv = c._od_read(out)
        self.assertEqual(kv.get("before"), str(self.proc.pid), out)
        self.assertIsNone(kv.get("waiter"), out)


if __name__ == "__main__":
    unittest.main()
