"""Local tests for checks_sandbox_defer_chores; they do not replace the live check."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_sandbox_defer_chores as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "guest_chores.go")
SNAPSHOT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SID = "sbx_01M9ZKSNDV9KMPV6111WZK3PMG"
RESTORE = (f"2026/12/16 14:23:43 [perf] {SID} restoreClone TOTAL=204ms ch=38ms clone=0ms warm=1ms(hot) jail=0ms "
           "tapup=15ms cfg=0ms hot=0ms launch=21ms resume=38ms ready=6ms reseed=23ms reconf=2ms identity_wait=0ms")
DEFERRED = f"2026/12/16 14:23:43 [perf] {SID} guest-chores deferred=1000ms"
STARTED = f"2026/12/16 14:23:44 [perf] {SID} guest-chores started after=1001ms"
DROPPED = f"2026/12/16 14:23:43 [perf] {SID} guest-chores dropped after=410ms (teardown)"


class DeferChoresCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("sandbox.restore_defers_guest_chores", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.restore_defers_guest_chores"].serial)

    def test_override_is_the_apis(self):
        """The override the check sets is one the admin PATCH takes."""
        with open(CONFIG_TS) as f:
            patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", f.read(), re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)

    def test_lines_are_the_agents(self):
        """The regexes read the lines guest_chores.go writes, and the delay is the agent's."""
        with open(AGENT_GO) as f:
            src = f.read()
        fmts = re.findall(r'log\.Printf\("\[perf\] %s (guest-chores [^"]*)"', src)
        self.assertEqual(sorted(fmts), sorted(["guest-chores started after=%dms", "guest-chores deferred=%dms",
                                               "guest-chores dropped after=%dms (teardown)",
                                               "guest-chores dropped after=0ms (vm gone)",
                                               "guest-chores dropped after=%dms (vm gone)"]))
        for fmt in fmts:  # every line the agent writes about an end is one the check reads
            if "deferred" not in fmt:
                line = f"[perf] {SID} " + fmt.replace("%d", "1200")
                self.assertEqual(len(c.parse_host(line, SID)[2]), 1, fmt)
        self.assertEqual(re.search(r"var guestChoresDelay = (\d+) \* time\.Second", src).group(1), str(c.DELAY_MS // 1000))
        with open(SNAPSHOT_GO) as f:
            self.assertIn('log.Printf("[perf] %s restoreClone TOTAL=%dms ', f.read())
        self.assertEqual(c.parse_host("\n".join([RESTORE, DEFERRED, STARTED]), SID), (True, [1000], [("started", 1001)]))
        self.assertEqual(c.parse_host(DROPPED, SID), (False, [], [("dropped", 410)]))
        self.assertEqual(c.parse_host(DEFERRED, "sbx_other"), (False, [], []))
        self.assertEqual(c.parse_host("", SID), (False, [], []))

    def test_chores_verdict(self):
        self.assertIsNone(c.chores_verdict([1000], [("started", 1001)]))
        self.assertIn("dropped while the sandbox was running", c.chores_verdict([1000], [("dropped", 410)]))
        self.assertIn("no guest-chores line", c.chores_verdict([], []))
        self.assertIn("deferred [500] ms", c.chores_verdict([500], [("started", 501)]))
        self.assertIn("had not started", c.chores_verdict([1000], []))
        self.assertIn("before the 1000 ms delay", c.chores_verdict([1000], [("started", 20)]))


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


class DeferChoresCheckRun(unittest.TestCase):
    """The registered check, run end to end against FakeCtx: what it says with the agent's lines, without them (the
    setting off, or an agent without guest_chores.go), with no restore and with no host access."""

    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (c.SETTLE_S, c.LINE_WAIT_S, c._host_lines, c._sleep, c.browsers_on)
        c.SETTLE_S, c.LINE_WAIT_S, c._sleep = 0, 0, lambda s: None
        c.browsers_on = lambda ctx: contextlib.nullcontext()

    def tearDown(self):
        c.SETTLE_S, c.LINE_WAIT_S, c._host_lines, c._sleep, c.browsers_on = self.saved

    def run_with(self, lines):
        c._host_lines = lambda ctx, sid: c.READ_OK + "\n" + lines(sid)
        ctx = FakeCtx(self.admin)
        try:
            return ctx, REGISTRY["sandbox.restore_defers_guest_chores"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_on_passes_and_puts_the_override_back(self):
        ctx, out, err = self.run_with(lambda sid: f"[perf] {sid} restoreClone TOTAL=183ms\n"
                                                  f"[perf] {sid} guest-chores deferred=1000ms\n"
                                                  f"[perf] {sid} guest-chores started after=1002ms")
        self.assertIsNone(err)
        self.assertEqual(out["restores"], 3)
        self.assertEqual(ctx.patches, [{"set": {"restoreDeferGuestChores": True}}, {"unset": ["restoreDeferGuestChores"]}])
        self.assertEqual(len(ctx.timings["first_exec"]), 3)
        self.assertEqual(ctx.timings["guest_chores_started_after"], [1002, 1002, 1002])

    def test_off_fails(self):
        ctx, _, err = self.run_with(lambda sid: f"[perf] {sid} restoreClone TOTAL=183ms")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("no guest-chores line", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreDeferGuestChores"]})

    def test_started_early_fails(self):
        _, _, err = self.run_with(lambda sid: f"[perf] {sid} restoreClone TOTAL=183ms\n"
                                              f"[perf] {sid} guest-chores deferred=1000ms\n"
                                              f"[perf] {sid} guest-chores started after=3ms")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("before the 1000 ms delay", str(err))

    def test_a_late_deferred_line_is_waited_for(self):
        """The deferred line can land after the TOTAL line (the agent writes it after the clock sync): the check reads
        again until the chores have started, instead of failing on the first read."""
        reads = {}

        def lines(sid):
            reads[sid] = reads.get(sid, 0) + 1
            out = f"[perf] {sid} restoreClone TOTAL=183ms"
            if reads[sid] > 1:
                out += f"\n[perf] {sid} guest-chores deferred=1000ms\n[perf] {sid} guest-chores started after=1001ms"
            return out
        c.LINE_WAIT_S = 30
        ctx, out, err = self.run_with(lines)
        self.assertIsNone(err)
        self.assertEqual(out["restores"], 3)
        self.assertTrue(all(n == 2 for n in reads.values()), reads)

    def test_a_cold_template_falls_back_to_browsers(self):
        restored = lambda sid: (f"[perf] {sid} restoreClone TOTAL=183ms\n[perf] {sid} guest-chores deferred=1000ms\n"
                                f"[perf] {sid} guest-chores started after=1000ms")
        ctx, out, err = self.run_with(lambda sid: restored(sid) if sid.startswith("sbx_B") else "")
        self.assertIsNone(err)
        self.assertEqual(out["restores"], 3)
        self.assertEqual({x["via"] for x in out["chores"]}, {"browser"})
        self.assertEqual(ctx.deleted, ["brw_2", "brw_3", "brw_4"])
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreDeferGuestChores"]})

    def test_no_restore_or_no_host_skips(self):
        _, _, err = self.run_with(lambda sid: "")
        self.assertIsInstance(err, c.Skip)
        self.assertIn("none of the 4 creates was a restore", str(err))

        def no_host(sid):
            raise c.Skip("no host access")
        ctx, _, err = self.run_with(no_host)
        self.assertIsInstance(err, c.Skip)
        self.assertIn("host side was not read", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreDeferGuestChores"]})


if __name__ == "__main__":
    unittest.main()
