"""Local tests for checks_restore_one_trip; they do not replace the live check."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_restore_one_trip as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
ONE_TRIP_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "restore_one_trip.go")
SNAPSHOT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SID = "sbx_01MAQKXC4ZEYWT9VRWT6KE0FM9"
TOTAL = (f"2026/12/25 22:30:01 [perf] {SID} restoreClone TOTAL=212ms ch=36ms clone=0ms warm=3ms(hot) jail=0ms "
         "tapup=3ms cfg=0ms hot=1ms launch=26ms resume=30ms ready=16ms reseed=9ms reconf=0ms identity_wait=0ms "
         "attach=3ms net=4ms env=6ms ca=0ms scope=classic netlocks=first (oldIp=10.42.220.50 newIp=10.42.215.15 "
         "tap=pt-clo-8091)")
ONE = (f"2026/12/25 22:30:01 [perf] {SID} restoreClone one-trip first=9ms guest_reseed=40us guest_move=675us "
       "steps=mac:139,ll:145,v4flush:156,up:43,ip6:0,v4:44,route:54,garp:91 live=true bounced=false settled=true "
       "ip6_notified=true link_local=swapped "
       "garp=true moved=true verify=1ms how=garp dials=0 probes=0 resends=0 second=15ms")
# A Dev guest's eth0 (sbx_01MAQKXC4ZEYWT9VRWT6KE0FM9, 2026-12-25), as PROBE prints it.
PROBE_OUT = ("down=0 oper=up mac=02:42:00:00:d7:0f\nll=fe80000000000000004200fffe00d70f\nv4=10.42.215.15\n"
             "env=PT_GIGA_ONE_TRIP=a1b2c3\n")


class OneTripCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("sandbox.restore_one_trip", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.restore_one_trip"].serial)

    def test_override_is_the_apis(self):
        with open(CONFIG_TS) as f:
            src = f.read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)
        self.assertIn("'flags.restore_one_trip': { type: 'boolean', default: false", src)

    def test_lines_are_the_agents(self):
        """ONE reads the line logRestoreOneTrip writes, and OLD the old agent's note restoreCloneFrom writes."""
        with open(ONE_TRIP_GO) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("\[perf\] %s (restoreClone one-trip [^"]*)"', src).group(1)
        self.assertEqual(fmt, re.sub(r"\d+(?=ms|us)", "%d", ONE.split(f"{SID} ", 1)[1])
                         .replace("steps=mac:139,ll:145,v4flush:156,up:43,ip6:0,v4:44,route:54,garp:91", "steps=%s")
                         .replace("live=true bounced=false settled=true ip6_notified=true link_local=swapped garp=true moved=true",
                                  "live=%t bounced=%t settled=%t ip6_notified=%t link_local=%s garp=%t moved=%t")
                         .replace("how=garp dials=0 probes=0 resends=0", "how=%s dials=%d probes=%d resends=%d"))
        self.assertIn("errRestoreInitOld = errors.New(\"the guest's agent predates restore_init\")", src)
        with open(SNAPSHOT_GO) as f:
            self.assertIn('log.Printf("[host-agent] %s one-trip: %v (the capture\'s agent); the old way", sandboxID, err)', f.read())
        self.assertTrue(c.OLD.search(f"[host-agent] {SID} one-trip: the guest's agent predates restore_init (the "
                                     "capture's agent); the old way"))

    def test_parse_host(self):
        h = c.parse_host(TOTAL + "\n" + ONE + "\n", SID)
        self.assertEqual(h["total"], (9, 4, "10.42.215.15"))
        self.assertEqual(h["one"], {"first_ms": 9, "live": True, "bounced": False, "settled": True, "ip6_notified": True,
                                    "link_local": "swapped", "garp": True, "moved": True, "verify_ms": 1, "how": "garp",
                                    "second_ms": 15})
        self.assertFalse(h["old"])
        self.assertEqual(c.parse_host(TOTAL, "sbx_other"), {"total": None, "one": None, "old": False})

    def test_probe_and_eui64(self):
        p = c.parse_probe(PROBE_OUT)
        self.assertEqual(p, {"down": 0, "oper": "up", "mac": "02:42:00:00:d7:0f", "ll": ["fe80000000000000004200fffe00d70f"],
                             "v4": ["10.42.215.15"], "env": ["PT_GIGA_ONE_TRIP=a1b2c3"], "v4src": "fib"})
        self.assertEqual(c.parse_probe("v4src=ip\n" + PROBE_OUT)["v4src"], "ip")
        self.assertEqual(c.eui64("02:42:00:00:d7:0f"), "fe80000000000000004200fffe00d70f")

    def test_guest_verdict(self):
        p = c.parse_probe(PROBE_OUT)
        self.assertIsNone(c.guest_verdict(p, "PT_GIGA_ONE_TRIP", "a1b2c3"))
        self.assertIsNone(c.guest_verdict(p, "PT_GIGA_ONE_TRIP", None))
        self.assertIn("/etc/pt-env has no", c.guest_verdict(p, "PT_GIGA_ONE_TRIP", "zzz"))
        self.assertIn("want only its own MAC's", c.guest_verdict({**p, "ll": ["fe80000000000000004200fffe00aaaa"]}, "PT_GIGA_ONE_TRIP", None))
        self.assertIn("none on the guest network", c.guest_verdict({**p, "v4": []}, "PT_GIGA_ONE_TRIP", None))
        self.assertIsNone(c.guest_verdict({**p, "v4": ["172.17.0.1", "10.42.215.15"]}, "PT_GIGA_ONE_TRIP", None))
        self.assertIn("eth0 is down", c.guest_verdict({**p, "oper": "down"}, "PT_GIGA_ONE_TRIP", None))

    def test_host_verdict(self):
        p = c.parse_probe(PROBE_OUT)
        h = c.parse_host(TOTAL + "\n" + ONE, SID)
        self.assertIsNone(c.host_verdict(h, p))
        self.assertIn("no one-trip line", c.host_verdict(c.parse_host(TOTAL, SID), p))
        self.assertIn("did not move", c.host_verdict(c.parse_host(TOTAL + "\n" + ONE.replace("moved=true", "moved=false"), SID), p))
        self.assertIn("bounced the link", c.host_verdict(c.parse_host(TOTAL + "\n" + ONE.replace("bounced=false", "bounced=true"), SID), p))
        self.assertIn("announced after", c.host_verdict(c.parse_host(TOTAL + "\n" + ONE.replace("ip6_notified=true", "ip6_notified=false"), SID), p))
        self.assertIn("host routes 10.42.215.15", c.host_verdict(h, {**p, "v4": ["10.42.0.9"]}))
        self.assertIsNone(c.host_verdict(h, p, control=2))
        both = {**p, "v4src": "ip", "v4": ["10.42.215.15", "10.42.220.50"]}
        self.assertIn("want only 10.42.215.15", c.host_verdict(h, both))
        self.assertIsNone(c.host_verdict(h, {**p, "v4src": "ip"}))
        self.assertIn("the link was bounced", c.host_verdict(h, {**p, "down": 2}, control=2))


class FakeCtx:
    """The parts of core.Ctx the check uses. down(n) is the carrier_down_count the n-th guest shows (0: the control)."""

    def __init__(self, admin_file, down):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}})()
        self.patches, self.timings, self.notes, self.metrics, self.n, self.down, self.env = [], {}, [], {}, 0, down, {}

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            return 200, {"ok": True, "old": {}}, 5
        if method == "POST" and path == "/v1/browsers":
            self.n += 1
            return 201, {"id": f"brw_{self.n}", "sandbox_id": f"sbx_B{self.n}", "status": "running"}, 5
        return 200, {}, 5

    def reserve(self, n=1):
        pass

    def create(self, envVars=None):
        sid = f"sbx_T{self.n}"
        self.env[sid] = envVars or {}
        self.n += 1
        return sid, 900

    def delete(self, sid):
        pass

    def exec(self, sid, cmd):
        n = int(sid[5:])
        env = "".join(f"env={k}={v}\n" for k, v in self.env.get(sid, {}).items())
        return f"down={self.down(n)} oper=up mac=02:42:00:00:d7:0f\nll=fe80000000000000004200fffe00d70f\nv4=10.42.215.15\n{env}", 0, 50.0

    def time(self, name, ms):
        self.timings.setdefault(name, []).append(ms)

    def metric(self, name, v):
        self.metrics[name] = v

    def note(self, msg):
        self.notes.append(msg)


class OneTripCheckRun(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (c.SETTLE_S, c._host_lines, c._sleep, c.browsers_on)
        c.SETTLE_S, c._sleep = 0, lambda s: None
        c.browsers_on = lambda ctx: contextlib.nullcontext()

    def tearDown(self):
        c.SETTLE_S, c._host_lines, c._sleep, c.browsers_on = self.saved

    def run_with(self, down, lines=None):
        def no_host(ctx, sid):
            raise c.Skip("no host access")
        c._host_lines = (lambda ctx, sid: c.READ_OK + "\n" + lines(sid)) if lines else no_host
        ctx = FakeCtx(self.admin, down)
        try:
            return ctx, REGISTRY["sandbox.restore_one_trip"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_without_host_access_it_skips_after_judging_the_guests(self):
        ctx, _, err = self.run_with(lambda n: 2 if n == 0 else 1)
        self.assertIsInstance(err, c.Skip)
        self.assertIn("the guests passed", str(err))
        self.assertEqual(ctx.patches, [{"set": {"restoreOneTrip": True}}, {"unset": ["restoreOneTrip"]}])

    def test_with_host_access_the_line_judges(self):
        line = lambda sid: (TOTAL + "\n" + ONE).replace(SID, sid)
        ctx, out, err = self.run_with(lambda n: 2 if n == 0 else 1, line)
        self.assertIsNone(err)
        self.assertEqual(ctx.timings["restore_net_verify"], [1, 1, 1])
        _, _, err = self.run_with(lambda n: 2 if n == 0 else 1, lambda sid: TOTAL.replace(SID, sid))
        self.assertIsInstance(err, c.Fail)
        self.assertIn("no one-trip line", str(err))
        # A round that came up cold (a refused restore falls back to a cold boot) fails.
        cold = lambda sid: "" if sid != "sbx_T0" else TOTAL.replace(SID, sid)
        _, _, err = self.run_with(lambda n: 2 if n == 0 else 0, cold)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("came up without a warm restore", str(err))
        # A round whose carrier went down as often as the control's bounced.
        _, _, err = self.run_with(lambda n: 2, line)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("the link was bounced", str(err))

    def test_an_old_capture_is_judged_on_the_old_way_not_skipped(self):
        # The load lane's templates are not re-captured by a roll: a Skip there failed the release gate (2026-12-25).
        old = lambda sid: (TOTAL.replace(SID, sid) + f"\n[host-agent] {sid} one-trip: the guest's agent predates "
                           "restore_init (the capture's agent); the old way")
        ctx, out, err = self.run_with(lambda n: 2, old)
        self.assertIsNone(err, err)
        self.assertEqual(len(out["old_captures"]), 3)
        self.assertTrue(any("predates restore_init" in n for n in ctx.notes), ctx.notes)
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreOneTrip"]})
        # An old capture that came up cold still fails.
        cold_old = lambda sid: "" if sid != "sbx_T0" else TOTAL.replace(SID, sid)
        _, _, err = self.run_with(lambda n: 2 if n == 0 else 0, cold_old)
        self.assertIsInstance(err, c.Fail)

    def test_a_cold_control_moves_to_browsers_or_skips(self):
        # The template's control was a cold boot (no TOTAL line); the browser's control and rounds are warm forks.
        warm = lambda sid: "" if sid == "sbx_T0" else (TOTAL + "\n" + ONE).replace(SID, sid)
        ctx, out, err = self.run_with(lambda n: 0 if n == 0 else (2 if n == 2 else 1), warm)  # sbx_B2: browser control
        self.assertIsNone(err, err)
        self.assertEqual(out["via"], "browser")
        _, _, err = self.run_with(lambda n: 0, lambda sid: "")
        self.assertIsInstance(err, c.Skip)


if __name__ == "__main__":
    unittest.main()
