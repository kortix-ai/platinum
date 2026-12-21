"""sandbox.restore_net_fast_verify's parsers and verdict on the lines a Dev host-agent writes, and the check run end to
end against a fake control plane and host journal: an agent with the fast move passes, one without it fails, a target
whose creates are not warm forks (the load lane) proves it on browsers instead, one where neither is skips, and the
flag is put back."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_restore_net_fast as s
from core import REGISTRY, Fail, Skip

SID = "sbx_01MA2VQ2R71X8KBDWB139PVFYM"
TOTAL = (f"2026/12/17 20:39:50 [perf] {SID} restoreClone TOTAL=358ms ch=36ms clone=0ms warm=3ms(hot) jail=0ms "
         "tapup=3ms cfg=0ms hot=1ms launch=26ms resume=30ms ready=66ms reseed=31ms reconf=2ms identity_wait=0ms "
         "attach=3ms net=187ms env=0ms ca=0ms scope=classic netlocks=first (oldIp=10.42.220.50 newIp=10.42.31.155 "
         "tap=pt-clo-8091)")
FAST = (f"2026/12/17 20:39:50 [perf] {SID} restoreClone net-fast verify=88ms how=dial dials=1 probes=9 resends=0 "
        "settle=early(saw=true wait=7 steps=0 93ms)")
UP = "oper=up v6off=0 ll=1"


class Parse(unittest.TestCase):
    def test_host_lines(self):
        got = s.parse_host(TOTAL + "\n" + FAST + "\n", SID)
        self.assertEqual(got["restore"], (187, "10.42.31.155"))
        self.assertEqual(got["fast"], {"verify_ms": 88, "how": "dial", "dials": 1, "probes": 9, "resends": 0,
                                       "settle": "early", "saw": True, "seen": "saw=true wait=7 steps=0 93ms"})
        self.assertEqual(s.parse_host(TOTAL, "sbx_other"), {"restore": None, "fast": None})

    def test_probe(self):
        self.assertEqual(s.parse_probe(UP + "\n"), {"oper": "up", "v6off": "0", "ll": "1"})
        self.assertEqual(s.parse_probe(""), {"oper": "", "v6off": "1", "ll": "0"})

    def test_verdict(self):
        host = s.parse_host(TOTAL + "\n" + FAST, SID)
        self.assertIsNone(s.verdict(host, "10.42.31.155", s.parse_probe(UP)))
        self.assertIsNone(s.verdict(host, "10.42.31.155", s.parse_probe("oper=up v6off=1 ll=0")))
        self.assertIn("no net-fast line", s.verdict(s.parse_host(TOTAL, SID), "10.42.31.155", s.parse_probe(UP)))
        self.assertIn("host routes 10.42.31.155", s.verdict(host, "10.42.220.50", s.parse_probe(UP)))
        self.assertIn("link-local", s.verdict(host, "10.42.31.155", s.parse_probe("oper=up v6off=0 ll=0")))
        self.assertIn("was down", s.verdict(host, "10.42.31.155", s.parse_probe("oper=down v6off=0 ll=1")))
        unprobed = s.parse_host(TOTAL + "\n" + FAST.replace("probes=9", "probes=0"), SID)
        self.assertIn("without one ARP probe", s.verdict(unprobed, "10.42.31.155", s.parse_probe(UP)))
        quick = s.parse_host(TOTAL + "\n" + FAST.replace("probes=9", "probes=0").replace("verify=88ms", "verify=3ms"), SID)
        self.assertIsNone(s.verdict(quick, "10.42.31.155", s.parse_probe(UP)))

    def test_verdict_reads_every_address_the_guest_holds(self):
        # ADDR's fallback (no iproute2) lists every local address but loopback, docker's bridge included.
        host = s.parse_host(TOTAL + "\n" + FAST, SID)
        self.assertIsNone(s.verdict(host, "172.17.0.1\n10.42.31.155\n", s.parse_probe(UP)))
        self.assertIn("eth0 holds 172.17.0.1, 10.42.220.50 but the host routes 10.42.31.155",
                      s.verdict(host, ["172.17.0.1", "10.42.220.50"], s.parse_probe(UP)))
        self.assertIn("no IPv4 address", s.verdict(host, "", s.parse_probe(UP)))

    def test_journal_read_starts_at_since(self):
        got = []
        old = s.g.host_ssh
        s.g.host_ssh = lambda cmd, **kw: got.append(cmd) or s.READ_OK + "\n"
        try:
            s._host_lines(None, SID, 1766065000.7)
        finally:
            s.g.host_ssh = old
        self.assertIn("--since @1766065000 ", got[0])


ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


class Sources(unittest.TestCase):
    def test_registered_serial(self):
        self.assertIn("sandbox.restore_net_fast_verify", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.restore_net_fast_verify"].serial)

    def test_flag_and_line_are_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            self.assertIn(f"'{s.FLAG}': {{ type: 'boolean', default: false", f.read())
        with open(os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "restore_net_fast.go")) as f:
            src = f.read()
        fmt = re.search(r'"\[perf\] %s restoreClone net-fast ([^"]+)"', src)
        self.assertIsNotNone(fmt, "the agent's net-fast format string moved")
        line = f"[perf] {SID} restoreClone net-fast " + fmt.group(1) % (88, "dial", 1, 9, 0, "early(saw=true wait=7 steps=0 93ms)")
        self.assertIsNotNone(s.FAST.search(line), line)


class FakeCtx:
    """The parts of core.Ctx the check uses: a control plane holding the flag, warm forks that log the fast move
    when `agent` is "fast" (this change), "classic" (an agent without it), or "cold" (no restore at all)."""

    def __init__(self, admin_file, agent, old=None):
        """agent: "fast", "fast-after" (every settle fell back), "classic", "cold" (no restore at all) or
        "cold-sandboxes" (sandbox creates boot cold, browsers are warm forks with the fast move), or
        "cold-sandboxes-classic" (the same, but the browsers' agent has no fast move)."""
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "template": "kortix-twin"})()
        self.agent, self.old, self.flag = agent, old, bool(old)
        self.puts, self.reverted, self.sandboxes, self.deleted, self.notes, self.times = [], 0, [], [], [], {}
        self.browsers, self.browsers_deleted, self.metrics, self.cold_alive_at_browser = 0, [], {}, []

    def req(self, method, path, body=None, **kw):
        if method == "PUT" and path == f"/internal/admin/config/{s.FLAG}":
            self.puts.append(body["value"])
            self.flag = body["value"]
            return 200, {"ok": True, "old": self.old}, 5
        if method == "DELETE" and path == f"/internal/admin/config/{s.FLAG}":
            self.reverted += 1
            self.flag = False
            return 200, {"ok": True}, 5
        if method == "DELETE" and path.startswith("/v1/browsers/"):
            self.browsers_deleted.append(path.rsplit("/", 1)[1])
            return 200, {}, 5
        return 404, {}, 5

    def browser(self):
        """A browser create, as checks_browsers._create_running answers it: (id, sandbox id, cdp url)."""
        self.cold_alive_at_browser.append(sum(x.startswith("sbx_T") for x in self.sandboxes))
        self.browsers += 1
        sid = f"sbx_B{self.browsers}"
        self.sandboxes.append(sid)
        return f"brw_{self.browsers}", sid, ""

    def create(self, **kw):
        sid = f"sbx_T{len(self.sandboxes) + len(self.deleted) + 1}"
        self.sandboxes.append(sid)
        return sid, 300

    def exec(self, sid, cmd, **kw):
        if "operstate" in cmd[-1]:
            return UP + "\n", 0, 5.0
        return "10.42.31.155\n", 0, 5.0

    def journal(self, sid):
        if self.agent == "cold" or (self.agent.startswith("cold-sandboxes") and not sid.startswith("sbx_B")):
            return s.READ_OK + "\n"
        lines = [TOTAL.replace(SID, sid)]
        if (self.agent.startswith("fast") or self.agent == "cold-sandboxes") and self.flag:  # cold-sandboxes-classic: none
            line = FAST.replace(SID, sid)
            if self.agent == "fast-after":
                line = line.replace("settle=early(saw=true wait=7", "settle=after(saw=false wait=200")
            lines.append(line)
        return s.READ_OK + "\n" + "\n".join(lines) + "\n"

    def metric(self, name, v):
        self.metrics[name] = v

    def time(self, name, v):
        self.times.setdefault(name, []).append(v)

    def note(self, msg):
        self.notes.append(msg)

    def delete(self, sid):
        self.deleted.append(sid)
        self.sandboxes.remove(sid)

    def cleanup_phase(self):
        return contextlib.nullcontext()


class EndToEnd(unittest.TestCase):
    def setUp(self):
        fd, self.key = tempfile.mkstemp(prefix="giga-net-fast-")
        os.write(fd, b"k")
        os.close(fd)
        self.addCleanup(os.remove, self.key)
        for name in ("request_pause", "_host_lines", "_create_running", "browsers_on", "time"):
            self.addCleanup(setattr, s, name, getattr(s, name))
        # A clock the settle moves on by SETTLE_S, so `since` read before it would show.
        self.clock = [1766065000.0]
        s.time = type("Clock", (), {"time": staticmethod(lambda: self.clock[0])})
        self.paused_at = []

        def pause(ctx, secs):
            self.clock[0] += secs
            self.paused_at.append(self.clock[0])
        s.request_pause = pause
        s._create_running = lambda c: c.browser()
        s.browsers_on = lambda c: contextlib.nullcontext()

    def run_check(self, agent, old=None):
        ctx = self._ctx = FakeCtx(self.key, agent, old)
        self.since = []
        s._host_lines = lambda c, sid, since: self.since.append(since) or c.journal(sid)
        return ctx, s.sandbox_restore_net_fast_verify(ctx)

    def test_fast_agent_passes_and_the_flag_is_put_back(self):
        ctx, out = self.run_check("fast")
        self.assertEqual((out["restores"], out["via"], ctx.browsers), (s.ROUNDS, "sandbox", 0))
        self.assertEqual(ctx.puts, [True])
        self.assertEqual(ctx.reverted, 1)
        self.assertEqual(ctx.sandboxes, [])
        self.assertEqual(ctx.times["restore_net_verify"], [88] * s.ROUNDS)

    def test_flag_that_was_on_stays_on(self):
        ctx, _ = self.run_check("fast", old=True)
        self.assertEqual((ctx.puts, ctx.reverted), ([True, True], 0))

    def test_an_agent_without_the_fast_move_fails(self):
        with self.assertRaises(Fail) as e:
            self.run_check("classic")
        self.assertIn("no net-fast line", str(e.exception))

    def test_every_settle_falling_back_fails(self):
        with self.assertRaises(Fail) as e:
            self.run_check("fast-after")
        self.assertIn("flag changed nothing", str(e.exception))

    def test_cold_sandboxes_prove_it_on_browsers(self):
        # The load lane: its template boots cold at the lane's shape, and its warm forks are the browsers'.
        ctx, out = self.run_check("cold-sandboxes")
        self.assertEqual((out["restores"], out["via"], ctx.metrics["via"]), (s.ROUNDS, "browser", "browser"))
        self.assertEqual(ctx.browsers, s.ROUNDS)
        self.assertEqual(ctx.browsers_deleted, [f"brw_{i}" for i in range(1, s.ROUNDS + 1)])
        self.assertEqual(ctx.times["restore_net_verify"], [88] * s.ROUNDS)
        self.assertEqual((ctx.puts, ctx.reverted, ctx.sandboxes), ([True], 1, []))
        self.assertEqual(ctx.cold_alive_at_browser, [0] * s.ROUNDS)  # the cold sandboxes went before the browsers

    def test_journal_is_read_from_after_the_settle(self):
        self.run_check("cold-sandboxes")
        self.assertEqual(len(self.since), 2 * s.ROUNDS)
        self.assertTrue(all(x >= self.paused_at[0] - 2 for x in self.since), (self.since, self.paused_at))

    def test_a_browser_that_fails_is_deleted_and_the_flag_put_back(self):
        with self.assertRaises(Fail) as e:
            self.run_check("cold-sandboxes-classic")
        self.assertIn("no net-fast line", str(e.exception))
        ctx = self._ctx
        self.assertEqual((ctx.browsers_deleted, ctx.reverted, ctx.sandboxes), (["brw_1"], 1, []))

    def test_no_warm_fork_skips(self):
        with self.assertRaises(Skip):
            ctx, _ = self.run_check("cold")
        self.assertEqual(self.last_browsers(), s.ROUNDS)

    def last_browsers(self):
        return self._ctx.browsers

    def test_no_operator_key_skips(self):
        ctx = FakeCtx("/nonexistent/key", "fast")
        with self.assertRaises(Skip):
            s.sandbox_restore_net_fast_verify(ctx)
        self.assertEqual(ctx.puts, [])


if __name__ == "__main__":
    unittest.main()
