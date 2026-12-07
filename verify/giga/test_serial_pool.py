"""giga.py --serial-pool: which serial checks may share a pool, and how the pool runs them (local, no target)."""
import re
import threading
import time
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch

import giga
from core import REGISTRY, Skip

giga.load_checks()

# Global switches other than flags.browsers_enabled: a check that turns one changes every browser on the target.
OTHER_FLAGS = re.compile(r"DISPLAY_FLAG|TARGETING_FLAG|FORK_FLAG|flags\.(?!browsers_enabled)[a-z_]+|residential\.[a-z_]+")


class Allowlist(unittest.TestCase):
    def test_every_listed_check_is_a_registered_serial_browser_check(self):
        for cid in giga.SERIAL_POOL_SAFE:
            c = REGISTRY.get(cid)
            self.assertIsNotNone(c, f"{cid} is listed in SERIAL_POOL_SAFE but no check has that id (renamed?)")
            self.assertTrue(c.serial and c.cost != "destructive" and c.category == "browsers", cid)

    def test_no_listed_check_turns_another_global_flag_or_counts_the_org(self):
        import inspect
        for cid in sorted(giga.SERIAL_POOL_SAFE):
            src = inspect.getsource(REGISTRY[cid].fn)
            self.assertIsNone(OTHER_FLAGS.search(src), f"{cid} turns another global flag: it must stay serial")
            self.assertNotIn("X-Total-Running", src, cid)
        for cid in ("browsers.cost_contract", "browsers.cost_guardrails", "browsers.memory_pressure",
                    "browsers.pause_keeps_tabs", "browsers.resume_twice", "browsers.live_display"):
            self.assertNotIn(cid, giga.SERIAL_POOL_SAFE)

    def test_no_switch_check_is_listed(self):
        # A *_switch check flips an org-wide switch (an org override or a global config key) and reads it back: every
        # neighbour's browser would see it.
        self.assertEqual(sorted(c for c in giga.SERIAL_POOL_SAFE if c.endswith("_switch")), [])


def fake_check(cid, module, log, ms=0.05):
    def fn(ctx):
        pass
    fn.__module__ = module
    return SimpleNamespace(id=cid, fn=fn, serial=True, cost="heavy", category="browsers", kind="correctness"), ms


class Pool(unittest.TestCase):
    def run_pool(self, specs, width, hold_raises=None):
        log, lock, live, peak = [], threading.Lock(), [0], [0]
        holds = []

        @contextmanager
        def browsers_on(ctx, template=True):
            if hold_raises:
                raise hold_raises
            holds.append("on")
            yield
            holds.append("off")

        checks, delay = [], {}
        for cid, module in specs:
            c, ms = fake_check(cid, module, log)
            checks.append(c)
            delay[cid] = ms

        def run_check(c, target, run_id):
            with lock:
                live[0] += 1
                peak[0] = max(peak[0], live[0])
                log.append(("start", c.id, holds[-1] if holds else None))
            time.sleep(delay[c.id])
            with lock:
                live[0] -= 1
                log.append(("end", c.id))
            return {"check": c.id, "status": "pass"}

        cb = SimpleNamespace(browsers_on=browsers_on)
        with patch.object(giga.importlib, "import_module", return_value=cb), patch.object(giga.core, "run_check", run_check):
            out = list(giga.serial_pool(checks, SimpleNamespace(req=None), "r1", width))
        return out, log, peak[0], holds

    def test_modules_run_side_by_side_and_one_modules_checks_in_order(self):
        specs = [("a.1", "checks_a"), ("a.2", "checks_a"), ("b.1", "checks_b"), ("c.1", "checks_c")]
        out, log, peak, holds = self.run_pool(specs, 3)
        self.assertEqual(sorted(r["check"] for r in out), ["a.1", "a.2", "b.1", "c.1"])
        self.assertEqual(peak, 3)                              # three chains at once
        starts = [e[1] for e in log if e[0] == "start"]
        self.assertLess(starts.index("a.1"), starts.index("a.2"))
        a1_end = log.index(("end", "a.1"))
        self.assertGreater(log.index(("start", "a.2", "on")), a1_end)   # a.2 waits for a.1: same module
        self.assertEqual(holds, ["on", "off"])                 # browsers held once, for the whole pool
        self.assertTrue(all(e[2] == "on" for e in log if e[0] == "start"))

    def test_width_bounds_the_pool(self):
        specs = [(f"m{i}.1", f"checks_m{i}") for i in range(5)]
        _, _, peak, _ = self.run_pool(specs, 2)
        self.assertEqual(peak, 2)

    def test_without_a_hold_every_check_runs_alone(self):
        specs = [("a.1", "checks_a"), ("b.1", "checks_b"), ("c.1", "checks_c")]
        out, _, peak, holds = self.run_pool(specs, 3, hold_raises=Skip("no operator credential"))
        self.assertEqual([r["check"] for r in out], ["a.1", "b.1", "c.1"])
        self.assertEqual(peak, 1)
        self.assertEqual(holds, [])

    def test_the_default_is_no_pool(self):
        # giga.py run without --serial-pool keeps every serial check alone (the gate opts in by flag).
        with patch.object(giga.sys, "argv", ["giga.py", "run", "--target", "x"]), \
                patch.object(giga, "cmd_run", side_effect=lambda a: setattr(self, "args", a) or 0):
            try:
                giga.main()
            except SystemExit:
                pass
        self.assertEqual(self.args.serial_pool, 1)

class RealHold(unittest.TestCase):
    """serial_pool through the real core.Ctx and checks_browsers.browsers_on, against a local HTTP stand-in for
    the API (browsers already on, a ready browser template). The first gate with the pool died on
    `'Target' object has no attribute 'req'`: a fake target hid it."""

    def test_the_pool_holds_browsers_through_a_real_context(self):
        import http.server
        import json as _json
        import threading as _t

        seen = []

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                seen.append(self.path)
                if self.path.startswith("/v1/browsers"):
                    body = {"rows": [], "total": 0}
                elif self.path.startswith("/v1/templates"):
                    body = {"rows": [{"name": "browser-x", "state": "ready"}]}
                else:
                    body = {}
                b = _json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        _t.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            target = giga.core.Target(name="local", api=f"http://127.0.0.1:{srv.server_address[1]}", key="k")
            checks = [fake_check("a.1", "checks_a", [])[0], fake_check("b.1", "checks_b", [])[0]]
            ran = []
            with patch.object(giga.core, "run_check", lambda c, t, r: ran.append(c.id) or {"check": c.id, "status": "pass"}):
                out = list(giga.serial_pool(checks, target, "r1", 2))
            self.assertEqual(sorted(r["check"] for r in out), ["a.1", "b.1"])
            self.assertEqual(sorted(ran), ["a.1", "b.1"])
            self.assertTrue(any(p.startswith("/v1/browsers") for p in seen))   # the hold asked the target
        finally:
            srv.shutdown()


if __name__ == "__main__":
    unittest.main()
