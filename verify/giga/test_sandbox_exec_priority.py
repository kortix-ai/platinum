"""Local tests for checks_sandbox_exec_priority; they do not replace the live check."""
import os
import re
import unittest

import checks_sandbox_exec_priority as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "exec_priority.go")
SNAPSHOT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SID = "sbx_01M9TZ0000000000000000AAAA"
GOOD = f"2026/12/14 19:04:42 [perf] {SID} exec-priority weight=100->1000 held=96ms end=answered restored=yes"
RESTORE = (f"2026/12/14 19:04:41 [perf] {SID} restoreClone TOTAL=183ms ch=45ms clone=2ms warm=4ms(hot) jail=0ms tapup=2ms "
           "cfg=0ms hot=0ms launch=35ms resume=31ms ready=0ms reseed=22ms reconf=1ms identity_wait=0ms attach=5ms net=64ms")


class ExecPriorityCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("sandbox.first_exec_priority", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.first_exec_priority"].serial)

    def test_override_is_the_apis(self):
        """The override the check sets is one the admin PATCH takes."""
        with open(CONFIG_TS) as f:
            patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", f.read(), re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)

    def test_line_is_the_agents(self):
        """The regex reads the line exec_priority.go writes, and the factor and ceiling are the agent's."""
        with open(AGENT_GO) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("\[perf\] %s (exec-priority [^"]*)"', src).group(1)
        self.assertEqual(fmt, "exec-priority weight=%d->%d held=%dms end=%s restored=%s")
        self.assertEqual(int(re.search(r"execPriorityFactor = (\d+)", src).group(1)), c.FACTOR)
        self.assertEqual(int(re.search(r"cgroupWeightMax = (\d+)", src).group(1)), c.WEIGHT_MAX)
        with open(SNAPSHOT_GO) as f:
            self.assertIn('log.Printf("[perf] %s restoreClone TOTAL=%dms ', f.read())
        self.assertEqual(c.parse_host(RESTORE + "\n" + GOOD, SID), (True, [(100, 1000, 96, "answered", "yes")], []))
        self.assertEqual(c.parse_host(GOOD, "sbx_other"), (False, [], []))
        self.assertEqual(c.parse_host("", SID), (False, [], []))
        for fmt in re.findall(r'log\.Printf\("\[host-agent\] %s (exec-priority not [a-z]+): ', src):
            line = f"[host-agent] {SID} {fmt}: why"
            self.assertEqual(c.parse_host(line, SID)[2], ["why"], fmt)

    def test_boost_verdict(self):
        self.assertIsNone(c.boost_verdict([(100, 1000, 96, "answered", "yes")]))
        self.assertIsNone(c.boost_verdict([(2000, 10000, 5, "window", "yes")]))
        self.assertIn("no exec-priority line", c.boost_verdict([]))
        self.assertIn("not in a pt-vms.slice scope", c.boost_verdict([], ["not in a pt-vms.slice scope (launched uncapped)"]))
        self.assertIn("100->500", c.boost_verdict([(100, 500, 9, "answered", "yes")]))
        self.assertIn("changed-meanwhile", c.boost_verdict([(100, 1000, 9, "answered", "changed-meanwhile")]))
        self.assertIn("resize", c.boost_verdict([(100, 1000, 9, "resize", "yes")]))


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane that takes the override and a host whose
    journal says what `lines` returns."""

    def __init__(self, admin_file):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}})()
        self.patches, self.timings, self.notes, self.n, self.deleted = [], {}, [], 0, []

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            return 200, {"ok": True, "old": {}}, 5
        if method == "POST" and path == "/v1/browsers":
            self.n += 1
            return 201, {"id": f"brw_{self.n}", "sandbox_id": f"sbx_B{self.n}", "status": "running"}, 5
        if method == "DELETE" and path.startswith("/v1/browsers/"):
            self.deleted.append(path.rsplit("/", 1)[1])
            return 200, {}, 5
        return 404, {}, 5

    def reserve(self, n=1):
        pass

    def create(self):
        self.n += 1
        return f"sbx_T{self.n}", 900

    def exec(self, sid, cmd):
        return "", 0, 120.0

    def time(self, name, ms):
        self.timings.setdefault(name, []).append(ms)

    def note(self, msg):
        self.notes.append(msg)


class ExecPriorityCheckRun(unittest.TestCase):
    """The registered check, run end to end against FakeCtx: what it says with the agent's line, without it (the
    setting off, or an agent without exec_priority.go), with no restore and with no host access."""

    def setUp(self):
        import tempfile
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        import contextlib
        self.saved = (c.SETTLE_S, c.LINE_WAIT_S, c._host_lines, c._sleep, c.browsers_on)
        c.SETTLE_S, c.LINE_WAIT_S, c._sleep = 0, 0, lambda s: None
        c.browsers_on = lambda ctx: contextlib.nullcontext()

    def tearDown(self):
        c.SETTLE_S, c.LINE_WAIT_S, c._host_lines, c._sleep, c.browsers_on = self.saved

    def run_with(self, lines):
        c._host_lines = lambda ctx, sid: c.READ_OK + "\n" + lines(sid)
        ctx = FakeCtx(self.admin)
        try:
            return ctx, REGISTRY["sandbox.first_exec_priority"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_on_passes_and_puts_the_override_back(self):
        ctx, out, err = self.run_with(lambda sid: f"[perf] {sid} restoreClone TOTAL=183ms\n"
                                                  f"[perf] {sid} exec-priority weight=100->1000 held=96ms end=answered restored=yes")
        self.assertIsNone(err)
        self.assertEqual(out["restores"], 3)
        self.assertEqual(ctx.patches, [{"set": {"restoreExecPriority": True}}, {"unset": ["restoreExecPriority"]}])
        self.assertEqual(len(ctx.timings["first_exec"]), 3)

    def test_off_fails(self):
        ctx, _, err = self.run_with(lambda sid: f"[perf] {sid} restoreClone TOTAL=183ms")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("no exec-priority line", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreExecPriority"]})

    def test_a_cold_template_falls_back_to_browsers(self):
        restored = lambda sid: (f"[perf] {sid} restoreClone TOTAL=183ms\n"
                                f"[perf] {sid} exec-priority weight=100->1000 held=96ms end=answered restored=yes")
        ctx, out, err = self.run_with(lambda sid: restored(sid) if sid.startswith("sbx_B") else "")
        self.assertIsNone(err)
        self.assertEqual(out["restores"], 3)
        self.assertEqual({b["via"] for b in out["boosts"]}, {"browser"})
        self.assertEqual(ctx.deleted, ["brw_2", "brw_3", "brw_4"])
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreExecPriority"]})

    def test_no_restore_or_no_host_skips(self):
        _, _, err = self.run_with(lambda sid: "")
        self.assertIsInstance(err, c.Skip)
        self.assertIn("none of the 4 creates was a restore", str(err))

        def no_host(sid):
            raise c.Skip("no host access")
        ctx, _, err = self.run_with(no_host)
        self.assertIsInstance(err, c.Skip)
        self.assertIn("host side was not read", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreExecPriority"]})


if __name__ == "__main__":
    unittest.main()
