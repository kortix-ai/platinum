"""Local tests for checks_lifecycle_prefault_sched_idle; they do not replace the live check."""
import contextlib
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import time
import types
import unittest

import checks_lifecycle_prefault_sched_idle as c
import gutil as g
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "prefault_sched_idle.go")
A, B = "sbx_01MA0EXC9VVANPMGWK5M4Q0YAR", "sbx_01MA0EXC9VVANPMGWK5M4Q0YAS"


class Parsing(unittest.TestCase):
    def test_registered(self):
        self.assertIn("lifecycle.prefault_sched_idle", REGISTRY)
        self.assertEqual(REGISTRY["lifecycle.prefault_sched_idle"].kind, "correctness")

    def test_lines_are_the_agents(self):
        with open(AGENT_GO) as f:
            agent = f.read()
        self.assertIn('log.Printf("[perf] %s prefault-sched-idle threads=%d window=%dms end=%s put_back=%d%s",', agent)
        self.assertIn('log.Printf("[perf] %s prefault-sched-idle off(recording the wake-up list)", sandboxID)', agent)
        ends = set(re.findall(r'w\.end = "([a-z-]+)"', agent))
        self.assertEqual(ends, {"ch-exited", "prefault-ended", "bound", "prefault-done", "not-found", "stopped"})
        for end in ends:
            self.assertEqual(c.parse_agent(f"[perf] {A} prefault-sched-idle threads=2 window=40ms end={end} put_back=0"),
                             {A: ("on", 2, end)})
        self.assertEqual(c.parse_agent(f"[perf] {A} prefault-sched-idle off(recording the wake-up list)"),
                         {A: ("off(recording the wake-up list)",)})

    def test_parse(self):
        self.assertIsNone(c.parse_flag(""))
        self.assertIsNone(c.parse_flag(f"{c.READ_OK}\n"), "no FLAG line: the agent was not read, not 'off'")
        self.assertTrue(c.parse_flag(f"{c.READ_OK}\nFLAG=1\n"))
        self.assertFalse(c.parse_flag(f"{c.READ_OK}\nFLAG=0\n"))
        self.assertEqual(c.parse_restored(f"x [perf] {A} restoreClone TOTAL=812ms\n[perf] {B} restoreCloneX"), {A})
        self.assertIsNone(c.parse_samples("PF x"))
        self.assertEqual(c.parse_samples(f"PF {A} 11 uffd-prefault 0:2,5:40\nPF {A} 12 uffd-prefault-1 5:30\n"
                                         f"PF {B} 13 uffd-prefault 0:9\nSAMPLER_DONE\n"),
                         {A: {0: 2, 5: 70}, B: {0: 9}})
        self.assertEqual(c.parse_samples(f"PF {A} 11 uffd-prefault 5:3\nXI {A} 9 vcpu0 2\nSAMPLER_DONE\n"),
                         {A: {5: 3, ("other", "vcpu0"): 2}})
        self.assertEqual(c.journal_cmd(["sbx_A1", "sbx_x;rm -rf /", "$(id)"]).count(" -e "), 1,
                         "only well-formed sandbox ids reach the root shell")
        self.assertNotIn("journalctl", c.journal_cmd(["$(id)"]))

    def test_verdict(self):
        on = ("on", 2, "prefault-ended")
        self.assertIsNone(c.verdict(True, on, {0: 1, 5: 40}))
        self.assertIsNone(c.verdict(True, on, {}), "a prefault the sampler missed is not judged")
        self.assertIn("never SCHED_IDLE", c.verdict(True, on, {0: 40}))
        self.assertIsNone(c.verdict(True, on, {0: 1}), "one sample, before the switch, is not judged")
        self.assertIn("not prefault threads", c.verdict(True, on, {5: 40, ("other", "vcpu0"): 1}))
        self.assertIn("not prefault threads", c.verdict(False, None, {0: 4, ("other", "uffd-handler"): 2}))
        self.assertIsNone(c.verdict(True, ("on", 0, "not-found"), {0: 5}))
        self.assertIn("switched none", c.verdict(True, ("on", 0, "not-found"), {5: 5}))
        self.assertIsNone(c.verdict(True, ("off(recording the wake-up list)",), {0: 5}))
        self.assertIn("switched none", c.verdict(True, ("off(recording the wake-up list)",), {5: 1}))
        self.assertIn("no prefault-sched-idle line", c.verdict(True, None, {0: 5}))
        self.assertIsNone(c.verdict(False, None, {0: 30}))
        self.assertIn("with the flag off", c.verdict(False, None, {0: 3, 5: 1}))
        self.assertIn("without the flag", c.verdict(False, on, {}))


@unittest.skipUnless(sys.platform.startswith("linux"), "reads /proc")
class SamplerOnThisKernel(unittest.TestCase):
    """The sampler itself, run here against a process named cloud-hypervisor serving sbx_T whose thread named
    uffd-prefault runs at SCHED_IDLE (its own thread may switch itself unprivileged)."""

    def test_reads_the_policy_of_a_real_thread(self):
        with tempfile.TemporaryDirectory() as d:
            exe = os.path.join(d, "cloud-hypervisor")
            os.symlink(sys.executable, exe)
            sock = os.path.join(d, "vms", "sbx_T", "api.sock")
            fake = textwrap.dedent("""
                import ctypes, os, threading, time
                libc = ctypes.CDLL(None)
                def run(name, idle):
                    libc.prctl(15, name, 0, 0, 0)  # PR_SET_NAME
                    if idle:
                        os.sched_setscheduler(0, os.SCHED_IDLE, os.sched_param(0))
                    time.sleep(60)
                for name, idle in ((b"uffd-prefault", True), (b"uffd-handler", True), (b"vcpu0", False)):
                    threading.Thread(target=run, args=(name, idle), daemon=True).start()
                print("up", flush=True)
                time.sleep(60)
            """)
            ch = subprocess.Popen([exe, "-c", fake, "--api-socket", sock], stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(ch.stdout.readline().strip(), "up")
                time.sleep(0.1)
                sampler = os.path.join(d, "s.py")
                with open(sampler, "w") as f:
                    f.write(c.SAMPLER)
                out = os.path.join(d, "s.out")
                subprocess.run([sys.executable, "-I", sampler, "0.5", out, os.path.join(d, "stop"), "cmdline"],
                               check=True, timeout=30)
                with open(out) as f:
                    got = f.read()
            finally:
                ch.kill()
                ch.wait()
                ch.stdout.close()
        pols = c.parse_samples(got)
        self.assertIsNotNone(pols, got)
        self.assertEqual(set(pols), {"sbx_T"}, got)
        self.assertEqual({k for k in pols["sbx_T"] if not isinstance(k, tuple)}, {c.SCHED_IDLE}, got)
        self.assertEqual(len([l for l in got.splitlines() if l.startswith("PF ")]), 1,
                         "only the uffd-prefault thread is sampled as a prefault thread, not uffd-handler or vcpu0")
        self.assertEqual({k for k in pols["sbx_T"] if isinstance(k, tuple)}, {("other", "uffd-handler")},
                         "the idle uffd-handler is reported, the vcpu0 at SCHED_OTHER is not")


class FakeCtx:
    """The parts of core.Ctx the check uses: browsers come back as sandboxes A, B, C, D (browsers=False: refused)."""

    def __init__(self, browsers=True):
        self.n, self.notes, self.metrics, self.deleted, self.created = 0, [], {}, [], []
        self.browsers = browsers

    def req(self, method, path, body=None, **kw):
        if method == "POST" and path == "/v1/browsers":
            if not self.browsers:
                return 503, {"code": "browser_template_unavailable"}, 5
            self.n += 1
            return 201, {"id": f"brw_{self.n}", "sandbox_id": [A, B, "sbx_C", "sbx_D"][self.n - 1], "status": "running"}, 5
        if method == "DELETE":
            self.deleted.append(path)
            return 200, {}, 5
        return 404, {}, 5

    def create(self, metadata=None, **kw):
        self.created.append(metadata)
        return [A, B, "sbx_C", "sbx_D"][len(self.created) - 1], 900

    def reserve(self, n=1):
        pass

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        self.metrics[name] = value


class CheckRun(unittest.TestCase):
    """The registered check end to end against FakeCtx and one fake host whose agent and sampler answer as given."""

    RESTORED = f"[perf] {A} restoreClone TOTAL=800ms\n[perf] {B} restoreClone TOTAL=820ms\n"
    ON_LINES = (f"[perf] {A} prefault-sched-idle threads=1 window=210ms end=prefault-ended put_back=0\n"
                f"[perf] {B} prefault-sched-idle threads=2 window=190ms end=prefault-ended put_back=0\n")

    def setUp(self):
        self.saved = (g.target_hosts, g._ssh, c._sleep, c.LINE_WAIT_S, c.browsers_on, g.parallel)
        c._sleep, c.LINE_WAIT_S = (lambda s: None), 0
        g.target_hosts = lambda ctx: [("ubuntu@host", "/k")]
        c.browsers_on = lambda ctx: contextlib.nullcontext()
        g.parallel = lambda n, fn: [fn(i) for i in range(n)]  # in order, for stable ids

    def tearDown(self):
        g.target_hosts, g._ssh, c._sleep, c.LINE_WAIT_S, c.browsers_on, g.parallel = self.saved

    def run_with(self, flag="1", journal="", samples="SAMPLER_DONE\n", sudo=True, ctx=None):
        def ssh(host, key, cmd, timeout):
            if "base64 -d" in cmd:
                out = f"{c.READ_OK}\nFLAG={flag}\n" if sudo else "sudo: a password is required"
            elif "journalctl" in cmd:
                out = f"{c.READ_OK}\n{journal}"
            else:
                out = f"{c.READ_OK}\n{samples}"
            return types.SimpleNamespace(stdout=out, returncode=0)
        g._ssh = ssh
        ctx = ctx or FakeCtx()
        try:
            return ctx, REGISTRY["lifecycle.prefault_sched_idle"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_on_and_idle_passes(self):
        ctx, out, err = self.run_with(journal=self.RESTORED + self.ON_LINES,
                                      samples=f"PF {A} 11 uffd-prefault 0:1,5:40\nPF {B} 12 uffd-prefault 5:33\nSAMPLER_DONE\n")
        self.assertIsNone(err)
        self.assertEqual(out, {"creates": 4, "restores": 2, "flag_on": 2, "threads_seen": 2, "seen_idle": 2})
        self.assertTrue(any("sbx_C was not a restore" in n for n in ctx.notes))
        self.assertEqual(ctx.deleted, [f"/v1/browsers/brw_{i}" for i in range(1, 5)], "every browser is deleted")

    def test_on_but_never_idle_fails(self):
        _, _, err = self.run_with(journal=self.RESTORED + self.ON_LINES, samples=f"PF {A} 11 uffd-prefault 0:40\nSAMPLER_DONE\n")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("never SCHED_IDLE", str(err))

    def test_on_without_a_line_fails(self):
        _, _, err = self.run_with(journal=self.RESTORED, samples=f"PF {A} 11 uffd-prefault 0:40\nSAMPLER_DONE\n")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("no prefault-sched-idle line", str(err))

    def test_off_but_idle_fails(self):
        _, _, err = self.run_with(flag="0", journal=self.RESTORED, samples=f"PF {A} 11 uffd-prefault 0:3,5:1\nSAMPLER_DONE\n")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("with the flag off", str(err))

    def test_a_line_for_a_create_that_was_no_restore_fails(self):
        _, _, err = self.run_with(flag="1", journal=f"[perf] {A} prefault-sched-idle threads=1 window=9ms end=prefault-ended put_back=0\n")
        self.assertIsInstance(err, c.Fail)
        self.assertIn("not a restore", str(err))

    def test_a_host_that_times_out_still_lets_the_others_clean_up(self):
        stops = []
        def ssh(host, key, cmd, timeout):
            if host == "ubuntu@slow":
                raise subprocess.TimeoutExpired(cmd, timeout)
            if "base64 -d" in cmd:
                out = f"{c.READ_OK}\nFLAG=1\n"
            elif "journalctl" in cmd:
                out = f"{c.READ_OK}\n{self.RESTORED}{self.ON_LINES}"
            else:
                stops.append(host)
                out = f"{c.READ_OK}\nPF {A} 11 uffd-prefault 5:9\nSAMPLER_DONE\n"
            return types.SimpleNamespace(stdout=out, returncode=0)
        g._ssh = ssh
        g.target_hosts = lambda ctx: [("ubuntu@slow", "/k"), ("ubuntu@host", "/k")]
        ctx = FakeCtx()
        out = REGISTRY["lifecycle.prefault_sched_idle"].fn(ctx)
        self.assertEqual(out["seen_idle"], 1)
        self.assertEqual(stops, ["ubuntu@host"])
        self.assertTrue(any("TimeoutExpired" in n for n in ctx.notes))

    def test_hosts_that_cannot_be_read_fail_not_skip(self):
        _, _, err = self.run_with(sudo=False)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("could be read", str(err))

    def test_no_host_access_at_all_skips(self):
        g.target_hosts = lambda ctx: []
        _, _, err = self.run_with()
        self.assertIsInstance(err, c.Skip)


class LaneOff(unittest.TestCase):
    """The load lane: hosts readable, PT_PREFAULT_SCHED_IDLE unset, browsers restored from its template, its sandbox
    template booting cold. The check must judge it and pass, never skip: a skip fails the pre-prod gate's Features."""

    def setUp(self):
        self.run = CheckRun("test_on_and_idle_passes")
        self.run.setUp()

    def tearDown(self):
        self.run.tearDown()

    def test_restores_at_sched_other_pass(self):
        ctx, out, err = self.run.run_with(flag="0", journal=CheckRun.RESTORED,
                                          samples=f"PF {A} 11 uffd-prefault 0:40\nPF {B} 12 uffd-prefault 0:30\nSAMPLER_DONE\n")
        self.assertIsNone(err)
        self.assertEqual(out, {"creates": 4, "restores": 2, "flag_on": 0, "threads_seen": 2, "seen_idle": 0})
        self.assertTrue(any("off, the default" in n for n in ctx.notes))

    def test_no_restore_passes_with_a_note(self):
        ctx, out, err = self.run.run_with(flag="0", journal="")
        self.assertIsNone(err, "no restore on the lane must not skip")
        self.assertEqual(out["restores"], 0)
        self.assertTrue(any("no prefault ran, and the agent switched nothing (flag off)" in n for n in ctx.notes))

    def test_no_prefault_thread_sampled_passes_with_a_note(self):
        ctx, out, err = self.run.run_with(flag="0", journal=CheckRun.RESTORED)
        self.assertIsNone(err, "a prefault too short to sample must not skip")
        self.assertEqual((out["restores"], out["threads_seen"]), (2, 0))
        self.assertTrue(any("caught none of their prefault threads" in n for n in ctx.notes))

    def test_browsers_unavailable_burst_of_sandboxes(self):
        ctx = FakeCtx(browsers=False)
        ctx, out, err = self.run.run_with(flag="0", journal="", ctx=ctx)
        self.assertIsNone(err)
        self.assertEqual(len(ctx.created), c.BURST, "sandboxes instead")
        self.assertEqual(out["creates"], c.BURST)
        self.assertTrue(any("a burst of sandboxes instead" in n for n in ctx.notes))

    def test_browsers_switched_off_burst_of_sandboxes(self):
        def off(ctx):
            raise c.Skip("browsers are off and no operator credential")
        c.browsers_on = off
        ctx, out, err = self.run.run_with(flag="0", journal="")
        self.assertIsNone(err)
        self.assertEqual(len(ctx.created), c.BURST)


if __name__ == "__main__":
    unittest.main()
