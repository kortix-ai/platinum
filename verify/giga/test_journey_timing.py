"""The W1 journey is the PR benchmark's metric, and its steps are timed around these
helpers' waits. On pr-2070 (2026-10-28) 1.0 s of every ~3.1 s sample was serve_http's
fixed sleep, and the stop step read 512 ms for a ~340 ms stop because the state was
polled every 0.5 s. A wait's poll interval is the step's resolution."""
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import unittest

import checks_flows
import gutil as g


def kill_server(port):
    """The server runs under setsid, outside this process's group: find it by its argv."""
    needle = f"http.server {port}"
    if os.path.isdir("/proc"):
        for pid in filter(str.isdigit, os.listdir("/proc")):
            try:
                with open(f"/proc/{pid}/cmdline", "rb") as f:
                    if needle in f.read().replace(b"\0", b" ").decode(errors="replace"):
                        os.kill(int(pid), signal.SIGTERM)
            except OSError:
                pass
    elif shutil.which("pkill"):
        subprocess.run(["pkill", "-f", needle], check=False)


class FakeCtx:
    def __init__(self):
        self.steps, self.cmds = [], []

    def req(self, method, path, body=None, timeout=None):
        return 202, {}, 1

    def wait_state(self, sid, states, timeout=300, step=0.25):
        self.steps.append(step)
        return "running" if "running" in states else sorted(states)[0]

    def exec(self, sid, cmd, check_rc=True, timeout_ms=None):
        self.cmds.append(cmd)
        return "READY up", 0, None


class JourneyTimingResolution(unittest.TestCase):
    def test_stop_and_start_poll_at_journey_resolution(self):
        ctx = FakeCtx()
        g.stop(ctx, "sbx")
        g.start(ctx, "sbx")
        self.assertEqual(len(ctx.steps), 2)
        for step in ctx.steps:
            self.assertLessEqual(step, 0.05)

    def test_create_wait_polls_at_journey_resolution(self):
        ctx = FakeCtx()
        ctx.create = lambda **kw: ("sbx", 1)
        original = g.state_of
        g.state_of = lambda c, sid: "starting"
        try:
            checks_flows.make(ctx)
        finally:
            g.state_of = original
        self.assertEqual(ctx.steps, [g.JOURNEY_POLL_S])

    def test_edge_get_retries_within_a_fifth_of_a_second(self):
        seen = []
        original = g.until
        g.until = lambda fn, timeout, step=1.0, what="": seen.append(step) or b"ok"
        try:
            checks_flows.edge_get(None, "https://x.example/", want="ok")
        finally:
            g.until = original
        self.assertEqual(seen, [0.2])

    def test_python_server_start_waits_for_its_port_not_a_fixed_second(self):
        ctx = FakeCtx()
        g.serve_http(ctx, "sbx", 8780, "/root/site")
        start = ctx.cmds[0]
        python_branch = start.split("elif", 1)[0]
        self.assertIn("connect_ex", python_branch)
        self.assertNotIn("sleep 1", python_branch)

    @unittest.skipUnless(shutil.which("setsid") and shutil.which("python3"), "needs setsid and python3")
    def test_python_server_start_returns_once_serving(self):
        ctx = FakeCtx()
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        with tempfile.TemporaryDirectory() as root:
            with open(os.path.join(root, "index.html"), "w") as f:
                f.write("journey")
            g.serve_http(ctx, "sbx", port, root)
            t0 = time.monotonic()
            out = subprocess.run(["sh", "-c", ctx.cmds[0]], capture_output=True, text=True, timeout=30).stdout
            took = time.monotonic() - t0
            try:
                self.assertIn("READY", out)
                with socket.create_connection(("127.0.0.1", port), timeout=2):
                    pass
                self.assertLess(took, 0.9, "the start should end when the port accepts, not after a fixed second")
            finally:
                kill_server(port)


if __name__ == "__main__":
    unittest.main()
