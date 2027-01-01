"""Local tests for checks_browsers_prefault_threads; they do not replace the live check."""
import contextlib
import os
import re
import unittest

import checks_browsers_prefault_threads as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "prefault_threads.go")
PATCH = os.path.join(ROOT, "infra", "ch", "patches", "0014-vmm-prefault-on-several-threads.patch")
SID = "sbx_01MA0EXC9VVANPMGWK5M4Q0YAR"
WHOLE = "integrity faults=0 cache=" + "ab" * 32 + " disk=" + "ab" * 32


class PrefaultThreadsCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.prefault_threads", REGISTRY)
        self.assertEqual(REGISTRY["browsers.prefault_threads"].kind, "correctness")

    def test_lines_are_the_agents_and_chs(self):
        with open(AGENT_GO) as f:
            agent = f.read()
        self.assertIn('log.Printf("[perf] %s prefault-threads %s", sandboxID, why)', agent)
        for why in re.findall(r'why = "([^"]+)"', agent):
            self.assertTrue(c.AGENT.search(f"[perf] {SID} prefault-threads {why}"), why)
        self.assertTrue(c.AGENT.search(f"[perf] {SID} prefault-threads 4"))
        with open(PATCH) as f:
            patch = f.read()
        # The probe greps CH's log for the thread count 0014 adds, and counts the "prefault done" line, which 0014
        # leaves exactly as 0007/0008 print it (the host parses it).
        self.assertIn('+            info!("UFFD restore: the prefault runs on {prefault_threads} threads ({PREFAULT_THREADS_FILENAME})");',
                      patch)
        diff = patch[patch.index("\n---\n"):]
        self.assertFalse([l for l in diff.splitlines() if l[:1] in "+-" and "prefault done in" in l],
                         "0014 must not change the 'prefault done' line")

    def test_parse(self):
        self.assertEqual(c.parse_agent(f"2026/12/23 [perf] {SID} prefault-threads 4", SID), "4")
        self.assertEqual(c.parse_agent(f"[perf] {SID} prefault-threads off(ch cannot)", SID), "off(ch cannot)")
        self.assertIsNone(c.parse_agent(f"[perf] {SID} prefault-threads 4", "sbx_other"))
        self.assertIsNone(c.parse_agent("", SID))
        self.assertEqual(c.parse_ch("chlog threads=4 done=1"), (4, 1))
        self.assertEqual(c.parse_ch("chlog threads= done=1"), (0, 1))
        self.assertEqual(c.parse_ch("chlog threads= done=0"), (0, 0))
        self.assertIsNone(c.parse_ch("chlog threads= done="))
        self.assertIsNone(c.parse_ch(""))

    def test_verdict(self):
        self.assertIsNone(c.verdict("4", (4, 1)))
        self.assertIsNone(c.verdict(None, (0, 1)), "off: one thread, as before")
        self.assertIsNone(c.verdict("off(ch cannot)", (0, 1)))
        self.assertIsNone(c.verdict("off(recording the wake-up list)", (0, 1)))
        self.assertIn("CH ran 4", c.verdict(None, (4, 1)))
        self.assertIn("asked for 4 threads, CH said nothing", c.verdict("4", (0, 1)))
        self.assertIn("asked for 4 threads, CH said 2", c.verdict("4", (2, 1)))
        self.assertIn("exactly one", c.verdict("4", (4, 2)))
        self.assertIn("no 'prefault done'", c.verdict(None, (0, 0)))
        self.assertIn("did not ask CH", c.verdict("off(marker not writable)", (0, 1)))
        self.assertIn("not read", c.verdict("4", None))


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane that makes browsers."""

    def __init__(self, integrity=WHOLE):
        self.timings, self.notes, self.n, self.deleted, self.execs = {}, [], 0, [], []
        self.integrity = integrity

    def req(self, method, path, body=None, **kw):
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


class PrefaultThreadsCheckRun(unittest.TestCase):
    """The registered check, run end to end against FakeCtx and a host whose journal and CH log say what `host`
    returns: on, off (the default), a CH that ran threads nobody asked for, and no host access."""

    def setUp(self):
        self.saved = (c.LINE_WAIT_S, c._host, c._sleep, c.browsers_on, c.failure_metric, c._open)
        c.LINE_WAIT_S, c._sleep = 0, lambda s: None
        c.browsers_on = c.failure_metric = lambda ctx: contextlib.nullcontext()
        c._open = lambda url: (380, 20)

    def tearDown(self):
        (c.LINE_WAIT_S, c._host, c._sleep, c.browsers_on, c.failure_metric, c._open) = self.saved

    def run_with(self, host, **kw):
        c._host = lambda ctx, sid: host(sid)
        ctx = FakeCtx(**kw)
        try:
            return ctx, REGISTRY["browsers.prefault_threads"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_on_passes_with_whole_memory(self):
        ctx, out, err = self.run_with(lambda sid: ("4", (4, 1), True))
        self.assertIsNone(err)
        self.assertEqual(out["on"], 2)
        self.assertEqual([r["threads"] for r in out["restores"]], [4, 4])
        self.assertEqual(ctx.execs, ["/v1/sandboxes/sbx_B1/exec", "/v1/sandboxes/sbx_B2/exec"])
        self.assertEqual(ctx.deleted, ["brw_1", "brw_2"])
        self.assertEqual(ctx.timings["cdp_first_open"], [380, 380])

    def test_off_passes_as_before(self):
        ctx, out, err = self.run_with(lambda sid: (None, (0, 1), True))
        self.assertIsNone(err)
        self.assertEqual(out["on"], 0)
        self.assertEqual({r["decision"] for r in out["restores"]}, {"off"})
        self.assertEqual(ctx.execs, [], "off has nothing new to probe")
        self.assertTrue(any("one thread, as before" in n for n in ctx.notes))

    def test_a_ch_without_0014_passes(self):
        _, out, err = self.run_with(lambda sid: ("off(ch cannot)", (0, 1), True))
        self.assertIsNone(err)
        self.assertEqual(out["on"], 0)

    def test_threads_nobody_asked_for_fail(self):
        _, _, err = self.run_with(lambda sid: (None, (4, 1), True))
        self.assertIsInstance(err, c.Fail)
        self.assertIn("CH ran 4", str(err))

    def test_two_done_lines_fail(self):
        _, _, err = self.run_with(lambda sid: ("4", (4, 2), True))
        self.assertIsInstance(err, c.Fail)
        self.assertIn("exactly one", str(err))

    def test_corrupt_memory_fails(self):
        _, _, err = self.run_with(lambda sid: ("4", (4, 1), True),
                                  integrity="integrity faults=0 cache=" + "ab" * 32 + " disk=" + "cd" * 32)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("restored memory differs", str(err))

    def test_a_cold_boot_is_not_counted(self):
        ctx, _, err = self.run_with(lambda sid: (None, (0, 1), False))
        self.assertIsInstance(err, c.Skip)
        self.assertIn("no create was a restore", str(err))
        self.assertTrue(any("was not a restore" in n for n in ctx.notes))

    def test_no_host_skips(self):
        def no_host(sid):
            raise c.Skip("no host access")
        ctx, _, err = self.run_with(no_host)
        self.assertIsInstance(err, c.Skip)
        self.assertIn("host side was not read", str(err))
        self.assertEqual(ctx.deleted, ["brw_1", "brw_2"])


if __name__ == "__main__":
    unittest.main()
