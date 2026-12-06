"""Local tests for checks_runners.runners_cache_vsock_path's probe; they do not replace the live check.

The probe runs here the way the guest runs it, `sh -c <probe>` (POST /v1/sandboxes/:id/exec turns a
string cmd into ['sh', '-c', cmd]), with a stand-in socat and a stand-in run-job.sh."""
import os
import shutil
import signal
import subprocess
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import checks_runners as c
from core import Fail

FAKE_SOCAT = """#!/bin/sh
echo $$ > "$SOCAT_PID_FILE"
trap 'exit 0' TERM
while :; do sleep 0.1; done
"""

# ci_cache_vsock as run-job.sh has it, cut down: socat from the VM's address to vsock 18060, then
# either the relayed URL (a host that relays) or the fallback line (one that does not).
FAKE_RUN_JOB = """#!/bin/bash
ci_cache_healthy() {
  return 0
} # ci_cache_healthy
ci_cache_vsock() {
  local pid
  setsid socat "TCP-LISTEN:$2,bind=10.0.0.2,reuseaddr,fork" "VSOCK-CONNECT:2:18060" </dev/null >/dev/null 2>&1 &
  pid=$!
  while [ ! -s "$SOCAT_PID_FILE" ]; do sleep 0.05; done
  if [ "$RELAYED" = 1 ]; then
    echo "http://10.0.0.2:$2/"
    return 0
  fi
  kill "$pid" 2>/dev/null || true
  echo "run-job: no runner cache over vsock; trying the bridge" >&2
  return 1
} # ci_cache_vsock
"""


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    with open(f"/proc/{pid}/stat") as f:   # a zombie is gone for this purpose
        return f.read().rsplit(")", 1)[1].split()[0] != "Z"


class CacheVsockProbe(unittest.TestCase):
    def setUp(self):
        if not shutil.which("bash") or not shutil.which("setsid"):
            self.skipTest("needs bash and setsid")
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        os.mkdir(os.path.join(self.dir, "bin"))
        for name, body in (("bin/socat", FAKE_SOCAT), ("run-job.sh", FAKE_RUN_JOB)):
            with open(os.path.join(self.dir, name), "w") as f:
                f.write(body)
            os.chmod(os.path.join(self.dir, name), 0o755)
        self.vsock = os.path.join(self.dir, "vsock")
        open(self.vsock, "w").close()
        self.pid_file = os.path.join(self.dir, "socat.pid")

    def run_probe(self, cmd, relayed):
        """What the in-VM agent does for exec: run it, and give a signalled shell exit -1."""
        self.assertEqual(c.CACHE_VSOCK_PROBE.count("test -e /dev/vsock"), 1)
        probe = c.CACHE_VSOCK_PROBE.replace("test -e /dev/vsock", "test -e " + self.vsock)
        self.assertEqual(cmd, c.CACHE_VSOCK_PROBE)
        env = dict(os.environ, PATH=os.path.join(self.dir, "bin") + os.pathsep + os.environ.get("PATH", ""),
                   RJ=os.path.join(self.dir, "run-job.sh"), SOCAT_PID_FILE=self.pid_file, RELAYED=relayed)
        p = subprocess.run(["sh", "-c", probe], env=env, capture_output=True, text=True, timeout=30)
        self.addCleanup(self.reap)
        return p.stdout, (-1 if p.returncode < 0 else p.returncode)

    def socat_pid(self):
        with open(self.pid_file) as f:
            return int(f.read())

    def reap(self):
        try:
            os.kill(self.socat_pid(), signal.SIGKILL)
        except (OSError, ValueError):
            pass

    def socat_gone(self):
        pid = self.socat_pid()
        for _ in range(50):
            if not alive(pid):
                return True
            time.sleep(0.05)
        return False

    def ctx(self, relayed):
        ctx = Mock()
        ctx.create.return_value = ("sbx_probe", 1)

        def exec_(sid, cmd, timeout_ms=60000, check_rc=True):
            out, rc = self.run_probe(cmd, relayed)
            if check_rc and rc != 0:   # core.Ctx.exec
                raise Fail(f"exec {cmd[:60]!r} exit {rc}: stdout={out[:120]!r}")
            return out, rc, 1
        ctx.exec.side_effect = exec_
        return ctx

    def test_relayed_host_the_probe_exits_0_and_stops_its_socat(self):
        ctx = self.ctx("1")
        with patch.object(c, "_runner_template", return_value="platinum-runner-2404-2.338.0-22.23.3-dbefee58"):
            c.runners_cache_vsock_path(ctx)
        ctx.metric.assert_any_call("runner_cache_over_vsock", True)
        self.assertTrue(self.socat_gone(), "the probe left its socat running")

    def test_host_without_relay_the_probe_exits_0_with_the_fallback(self):
        ctx = self.ctx("0")
        with patch.object(c, "_runner_template", return_value="platinum-runner-2404-2.338.0-22.23.3-dbefee58"):
            c.runners_cache_vsock_path(ctx)
        ctx.metric.assert_any_call("runner_cache_over_vsock", False)
        self.assertTrue(self.socat_gone())

    def test_probe_never_kills_by_its_own_text(self):
        # pkill -f matches every command line, the `sh -c <probe>` running it included.
        self.assertNotIn("pkill -f", c.CACHE_VSOCK_PROBE)


if __name__ == "__main__":
    unittest.main()
