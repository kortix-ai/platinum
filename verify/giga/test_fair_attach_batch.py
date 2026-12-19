"""network.fair_share_burst_boots end to end against a fake control plane, guests and host journal: a burst that
boots and reaches the network passes with or without host access, a failed create or a guest with no network
fails, a guest that answers on its retry passes with a note, and the journal parse counts fair sharing and its
fallbacks."""
import os
import threading
import unittest

import checks_fair_attach_batch as s
from core import REGISTRY, Fail, Skip


class FakeCtx:
    def __init__(self, fail_create=(), reach=None, host=None):
        self.fail_create, self.reach, self.host = set(fail_create), reach or {}, host
        self.metrics, self.notes, self.execs, self.n = {}, [], {}, 0
        self.lock = threading.Lock()

    def create(self, metadata=None, **_):
        i = int(metadata["giga_fair_burst"])
        if i in self.fail_create:
            raise Fail(f"create kortix-twin -> HTTP 503: spawn_busy {i}")
        return f"sbx_{i:02d}", 10 + i

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert cmd == ["sh", "-c", s.REACH], cmd
        with self.lock:
            k = self.execs[sid] = self.execs.get(sid, 0) + 1
        outs = self.reach.get(sid, ["REACH 1.1.1.1"])
        return outs[min(k, len(outs)) - 1] + "\n", "", 0

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, m):
        self.notes.append(m)


class Run(unittest.TestCase):
    def setUp(self):
        self.old = s.g.host_ssh, s.g.sandbox_host
        self.addCleanup(self.restore)

    def restore(self):
        s.g.host_ssh, s.g.sandbox_host = self.old

    def host(self, answer=None, by_sid=lambda sid: "root@h1"):
        self.cmds = []

        def host_ssh(cmd, timeout=60, ctx=None, sid=None):
            if answer is None:
                raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): host-side check")
            self.cmds.append(cmd)
            return answer

        def sandbox_host(ctx, sid):
            if answer is None:
                raise Skip("no host access")
            return by_sid(sid), "key"
        s.g.host_ssh, s.g.sandbox_host = host_ssh, sandbox_host

    def test_registered(self):
        self.assertIn("network.fair_share_burst_boots", REGISTRY)

    def test_burst_passes_and_reads_fair_sharing(self):
        self.host(s.HOST_OK + "\nFAIR_ON\nBATCH_ON\nFALLBACKS=1\n",
                  by_sid=lambda sid: "root@h1" if sid < "sbx_04" else "root@h2")
        ctx = FakeCtx()
        s.fair_share_burst_boots(ctx)
        self.assertEqual(ctx.metrics["fair_burst_reached"], s.BURST)
        self.assertEqual(ctx.metrics["fair_burst_hosts"], 2)
        self.assertEqual(ctx.metrics["fair_burst_hosts_fair_on"], 2)
        self.assertEqual(ctx.metrics["fair_burst_hosts_batch_on"], 2)
        self.assertEqual(ctx.metrics["fair_batch_fallbacks"], 2)
        self.assertEqual(len(self.cmds), 2)  # one read per host, not per sandbox
        self.assertIn("--since @", self.cmds[0])
        self.assertEqual(ctx.metrics["fair_burst_create_max_ms"] >= ctx.metrics["fair_burst_create_p50_ms"], True)

    def test_no_host_access_still_judges_the_burst(self):
        self.host(None)
        ctx = FakeCtx()
        s.fair_share_burst_boots(ctx)  # never Skip: the lane must be able to pass it
        self.assertEqual(ctx.metrics["fair_batch_fallbacks"], "unread")
        self.assertEqual(ctx.metrics["fair_burst_reached"], s.BURST)

    def test_a_failed_create_fails(self):
        self.host(None)
        with self.assertRaisesRegex(Fail, "1 of 8 creates at once failed"):
            s.fair_share_burst_boots(FakeCtx(fail_create={3}))

    def test_a_guest_without_network_fails(self):
        self.host(None)
        with self.assertRaisesRegex(Fail, r"1 of 8 guests .* cannot reach the internet: \['sbx_05'\]"):
            s.fair_share_burst_boots(FakeCtx(reach={"sbx_05": ["NONE", "NONE"]}))

    def test_a_guest_that_answers_on_its_retry_passes_noted(self):
        self.host(None)
        ctx = FakeCtx(reach={"sbx_02": ["NONE", "REACH 8.8.8.8"]})
        s.fair_share_burst_boots(ctx)
        self.assertEqual(ctx.execs["sbx_02"], 2)
        self.assertTrue(any("sbx_02" in n and "once more" in n for n in ctx.notes), ctx.notes)

    def test_a_guest_without_tools_is_noted_not_failed(self):
        self.host(None)
        ctx = FakeCtx(reach={"sbx_01": ["NOTOOL"]})
        s.fair_share_burst_boots(ctx)
        self.assertEqual(ctx.metrics["fair_burst_reached"], s.BURST - 1)
        self.assertTrue(any("neither bash nor python3" in n for n in ctx.notes), ctx.notes)


class Parse(unittest.TestCase):
    def test_reach_verdict(self):
        self.assertEqual(s.reach_verdict("REACH 9.9.9.9\n"), "ok")
        self.assertEqual(s.reach_verdict("NOTOOL\n"), "untested")
        self.assertEqual(s.reach_verdict("NONE\n"), "none")
        self.assertEqual(s.reach_verdict(""), "none")

    def test_fair_state(self):
        self.assertIsNone(s.fair_state(""))
        self.assertIsNone(s.fair_state("sudo: a password is required"))
        self.assertEqual(s.fair_state(s.HOST_OK + "\nFALLBACKS=0\n"), {"on": False, "batch": False, "fallbacks": 0})
        # The answer pt-us-east-fast-1 gave, 2026-12-19 (fair sharing on, this agent not batching yet).
        self.assertEqual(s.fair_state(s.HOST_OK + "\nFAIR_ON\nFALLBACKS=0\n"), {"on": True, "batch": False, "fallbacks": 0})
        self.assertEqual(s.fair_state(s.HOST_OK + "\nFAIR_ON\nBATCH_ON\nFALLBACKS=3\n"),
                         {"on": True, "batch": True, "fallbacks": 3})

    def test_fallback_line_is_the_one_the_agent_logs(self):
        src = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "hosts", "host-agent", "cmd",
                           "host-agent", "vm_fairshare.go")
        go = open(src).read()
        self.assertIn('"[host-agent] ' + s.FALLBACK_LINE + ' %d attaches failed', go)
        self.assertIn(f"grep -cF '{s.FALLBACK_LINE}'", s.host_cmd(0))
        self.assertIn('envNetFairBatch = "PT_NET_FAIR_BATCH"', go)
        self.assertIn("grep -qx 'PT_NET_FAIR_BATCH=1'", s.host_cmd(0))


if __name__ == "__main__":
    unittest.main()
