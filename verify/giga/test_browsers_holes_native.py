"""Local tests for checks_browsers_holes_native; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_holes_native as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "holes_native.go")
PATCH = os.path.join(ROOT, "infra", "ch", "patches", "0013-vmm-serve-snapshot-holes-natively.patch")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SID = "sbx_01M9WS45TN4F2PTTKP9WM0AH26"
CH_LINE = ("cloud-hypervisor:   0.031s: <vmm> INFO:vmm/src/memory_manager.rs:1290 -- UFFD restore: holes served by the "
           "kernel: registered 5 data span(s), 1124073472 of 2147483648 bytes (0 region(s) whole); 21902 of 24043 "
           "wake-up pages kept")


class HolesNativeCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.holes_native", REGISTRY)
        self.assertTrue(REGISTRY["browsers.holes_native"].serial)

    def test_override_is_the_apis(self):
        with open(CONFIG_TS) as f:
            patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", f.read(), re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)

    def test_lines_are_the_agents_and_chs(self):
        with open(AGENT_GO) as f:
            agent = f.read()
        self.assertIn('log.Printf("[perf] %s holes-native %s", sandboxID, why)', agent)
        for why in re.findall(r'why = "([^"]+)"', agent):
            self.assertTrue(c.AGENT.search(f"[perf] {SID} holes-native {why}"), why)
        with open(PATCH) as f:
            patch = f.read()
        self.assertIn('+                "UFFD restore: holes served by the kernel: registered {} data span(s), {} of {} bytes '
                      '({} region(s) whole); {} of {} wake-up pages kept",', patch)

    def test_parse(self):
        self.assertEqual(c.parse_agent(f"2026/12/15 [perf] {SID} holes-native on", SID), "on")
        self.assertEqual(c.parse_agent(f"[perf] {SID} holes-native off(ch cannot)", SID), "off(ch cannot)")
        self.assertIsNone(c.parse_agent(f"[perf] {SID} holes-native on", "sbx_other"))
        self.assertIsNone(c.parse_agent("", SID))
        self.assertEqual(c.parse_ch(CH_LINE), (5, 1124073472, 2147483648, 0, 21902, 24043))
        self.assertIsNone(c.parse_ch("UFFD restore: registered 1 region(s)"))

    def test_verdict(self):
        ch = c.parse_ch(CH_LINE)
        self.assertIsNone(c.verdict("on", ch))
        self.assertIsNone(c.verdict("off(ch cannot)", None))
        self.assertIn("no holes-native line", c.verdict(None, None))
        self.assertIn("marker not writable", c.verdict("off(marker not writable)", None))
        self.assertIn("no 'holes served", c.verdict("on", None))
        self.assertIn("not left out", c.verdict("on", (1, 2147483648, 2147483648, 1, 0, 0)))
        self.assertIsNone(c.verdict("off(recording the wake-up list)", None))

    def test_integrity(self):
        h = "ab" * 32
        out = f"integrity faults=0 cache={h} disk={h}\n"
        self.assertEqual(c.parse_integrity(out), (0, h, h))
        self.assertIsNone(c.integrity_verdict(c.parse_integrity(out)))
        self.assertIn("differs", c.integrity_verdict((0, h, "cd" * 32)))
        self.assertIn("2 BUG", c.integrity_verdict((2, h, h)))
        self.assertIn("printed nothing", c.integrity_verdict(c.parse_integrity("")))
        self.assertIn("iflag=direct", c.INTEGRITY)


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane that takes the override and makes browsers."""

    def __init__(self, integrity="integrity faults=0 cache=" + "ab" * 32 + " disk=" + "ab" * 32):
        self.patches, self.timings, self.notes, self.n, self.deleted, self.execs = [], {}, [], 0, [], []
        self.integrity = integrity

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            return 200, {"ok": True, "old": {}}, 5
        if method == "POST" and path == "/v1/browsers":
            self.n += 1
            return 201, {"id": f"brw_{self.n}", "sandbox_id": f"sbx_B{self.n}", "status": "running", "cdp_url": "wss://x"}, 5
        if method == "POST" and path.endswith("/exec"):
            self.execs.append(path)
            return 200, {"result": {"stdout": self.integrity + "\n", "exit_code": 0}}, 5
        if method == "DELETE" and path.startswith("/v1/browsers/"):
            self.deleted.append(path.rsplit("/", 1)[1])
            return 200, {}, 5
        return 404, {}, 5

    def reserve(self, n=1):
        pass

    def time(self, name, ms):
        self.timings.setdefault(name, []).append(ms)

    def note(self, msg):
        self.notes.append(msg)


class HolesNativeCheckRun(unittest.TestCase):
    """The registered check, run end to end against FakeCtx and a host whose journal and CH log say what `host`
    returns: on, a CH without 0013, the setting off (no line), and no host access."""

    def setUp(self):
        import contextlib
        self.saved = (c.SETTLE_S, c.LINE_WAIT_S, c._host, c._sleep, c.browsers_on, c.failure_metric, c._operator_key, c._open)
        c.SETTLE_S, c.LINE_WAIT_S, c._sleep = 0, 0, lambda s: None
        c.browsers_on = c.failure_metric = lambda ctx: contextlib.nullcontext()
        c._operator_key = lambda ctx: "k"
        c._open = lambda url: (480, 20)

    def tearDown(self):
        (c.SETTLE_S, c.LINE_WAIT_S, c._host, c._sleep, c.browsers_on, c.failure_metric, c._operator_key, c._open) = self.saved

    def run_with(self, host, **kw):
        c._host = lambda ctx, sid: host(sid)
        ctx = FakeCtx(**kw)
        try:
            return ctx, REGISTRY["browsers.holes_native"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_on_passes_and_puts_the_override_back(self):
        ctx, out, err = self.run_with(lambda sid: ("on", c.parse_ch(CH_LINE), True))
        self.assertIsNone(err)
        self.assertEqual(len(out["restores"]), 3)
        self.assertEqual(out["on"], 3)
        self.assertEqual(ctx.execs, ["/v1/sandboxes/sbx_B1/exec", "/v1/sandboxes/sbx_B2/exec", "/v1/sandboxes/sbx_B3/exec"])
        self.assertEqual(ctx.patches, [{"set": {"restoreHolesNative": True}}, {"unset": ["restoreHolesNative"]}])
        self.assertEqual(ctx.deleted, ["brw_1", "brw_2", "brw_3"])
        self.assertEqual(ctx.timings["cdp_first_open"], [480, 480, 480])

    def test_a_ch_without_0013_passes(self):
        ctx, out, err = self.run_with(lambda sid: ("off(ch cannot)", None, True))
        self.assertIsNone(err)
        self.assertEqual({r["decision"] for r in out["restores"]}, {"off(ch cannot)"})
        self.assertEqual(out["on"], 0)
        self.assertTrue(any("no restore had its holes served natively" in n for n in ctx.notes))

    def test_corrupt_memory_fails(self):
        _, _, err = self.run_with(lambda sid: ("on", c.parse_ch(CH_LINE), True),
                                  integrity="integrity faults=0 cache=" + "ab" * 32 + " disk=" + "cd" * 32)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("restored memory differs", str(err))

    def test_a_cold_boot_is_not_counted(self):
        ctx, _, err = self.run_with(lambda sid: ("on", None, False))
        self.assertIsInstance(err, c.Skip)
        self.assertIn("no create was a restore", str(err))
        self.assertTrue(any("was not a restore" in n for n in ctx.notes))

    def test_off_fails(self):
        ctx, _, err = self.run_with(lambda sid: (None, None, True))
        self.assertIsInstance(err, c.Fail)
        self.assertIn("no holes-native line", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreHolesNative"]})

    def test_asked_but_ch_registered_everything_fails(self):
        _, _, err = self.run_with(lambda sid: ("on", (1, 2147483648, 2147483648, 1, 0, 0), True))
        self.assertIsInstance(err, c.Fail)
        self.assertIn("not left out", str(err))

    def test_no_host_skips(self):
        def no_host(sid):
            raise c.Skip("no host access")
        ctx, _, err = self.run_with(no_host)
        self.assertIsInstance(err, c.Skip)
        self.assertIn("host side was not read", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["restoreHolesNative"]})


if __name__ == "__main__":
    unittest.main()
