"""guest.kvm's parser and verdict on what real guests print (a Dev guest on an E5-2640 v3 host 2026-12-16, before
and after `modprobe kvm_intel`), and the registered check run end to end against a fake control plane and guest."""
import contextlib
import os
import subprocess
import sys
import tempfile
import unittest

import checks_guest_kvm as s
from core import REGISTRY

LOADED = "cpu=vmx\nuid=0\ndev=char\nopen=rw\ndevno=a:e8\nmods=kvm_intel,kvm,\n"
MISSING = "cpu=vmx\nuid=0\ndev=none\nopen=no\ndevno=\nmods=\n"
NO_VIRT = "cpu=none\nuid=0\ndev=none\nopen=no\ndevno=\nmods=\n"


class KvmProbe(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(s.parse(LOADED), {"cpu": "vmx", "uid": "0", "dev": "char", "open": "rw", "devno": "a:e8",
                                           "mods": "kvm_intel,kvm,"})
        self.assertEqual(s.parse("junk\n")["dev"], "")

    def test_verdict(self):
        self.assertIsNone(s.verdict(s.parse(LOADED)))
        self.assertIn("no /dev/kvm although the CPU has vmx (kvm modules loaded: none)", s.verdict(s.parse(MISSING)))
        unopened = LOADED.replace("open=rw", "open=no")
        self.assertIn("cannot open it read-write", s.verdict(s.parse(unopened)))

    @unittest.skipUnless(sys.platform.startswith("linux"), "/proc/cpuinfo and /proc/modules")
    def test_the_guest_probe_prints_what_the_parser_reads(self):
        out = subprocess.run(["sh", "-c", s.PROBE], capture_output=True, text=True, check=True).stdout
        d = s.parse(out)
        self.assertIn(d["cpu"], ("svm", "vmx", "none"))
        self.assertEqual(d["uid"], str(os.getuid()))
        self.assertIn(d["dev"], ("char", "none"))
        self.assertIn(d["open"], ("rw", "no"))


ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


class KvmSources(unittest.TestCase):
    def test_registered_serial_heavy(self):
        c = REGISTRY["guest.kvm"]
        self.assertTrue(c.serial)
        self.assertEqual(c.cost, "heavy")

    def test_flag_and_cpu_match_are_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            self.assertIn(f"'{s.FLAG}': {{ type: 'boolean', default: false", f.read())
        with open(os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "guest_kvm.go")) as f:
            src = f.read()
        for cpu in ("svm", "vmx"):
            pat = f"grep -Eqs '^flags[[:space:]]*:.* {cpu}( |$)'"
            self.assertIn(pat, src)
            self.assertIn(pat, s.PROBE)


class FakeGuest:
    """A guest whose kvm module the host agent's baseline loads at each create and start: `agent` is "follows" (this
    change), "ignores" (an agent without it), "novirt" (a CPU without svm or vmx) or "carried" (a template captured
    with the module loaded: every create has it, whatever the flag)."""

    def __init__(self, agent, uid="0"):
        self.agent, self.loaded, self.mark, self.uid = agent, agent == "carried", False, uid

    def baseline(self, flag):
        if self.agent == "follows" and flag:
            self.loaded = True

    def boot(self):
        self.mark, self.loaded = False, self.agent == "carried"

    def probe(self):
        out = NO_VIRT if self.agent == "novirt" else LOADED if self.loaded else MISSING
        return out.replace("uid=0", f"uid={self.uid}")


class FakeCtx:
    """The parts of core.Ctx the check uses: a control plane holding the flag and one guest per create. Every
    request and delete is logged in `calls`, in order."""

    def __init__(self, admin_file, agent, flag=False, name="lane", api="http://10.0.0.1:3000"):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "name": name, "api": api})()
        self.agent, self.flag = agent, flag
        self.calls, self.metrics, self.notes, self.guests, self.sandboxes = [], {}, [], {}, []
        self.delete_codes, self.put_answer, self.delete_raises, self.uid = [], 200, None, "0"

    def req(self, method, path, body=None, **kw):
        self.calls.append((method, path))
        if method == "GET" and path == "/internal/admin/config.json":
            return 200, {"config": [{"key": "flags.other", "value": True}, {"key": s.FLAG, "value": self.flag}]}, 5
        if method == "PUT" and path == f"/internal/admin/config/{s.FLAG}":
            old, self.flag = self.flag, body["value"]  # it commits, whatever the answer says
            if self.put_answer != 200:
                return self.put_answer, {"error": "upstream"}, 5
            return 200, {"ok": True, "old": old, "value": self.flag}, 5
        if method == "DELETE" and path == f"/internal/admin/config/{s.FLAG}":
            if self.delete_raises is not None:
                raise self.delete_raises
            code = self.delete_codes.pop(0) if self.delete_codes else 200
            if code == 200:
                self.flag = False
            return code, {"ok": code == 200}, 5
        return 404, {}, 5

    def create(self, shape=None, **kw):
        sid = f"sbx_T{len(self.guests) + 1}"
        self.guests[sid] = FakeGuest(self.agent, self.uid)
        self.guests[sid].baseline(self.flag)
        self.sandboxes.append(sid)
        return sid, 900

    def exec(self, sid, cmd, timeout_ms=60000):
        guest = self.guests[sid]
        if cmd == s.MARK:
            guest.mark = True
            return "marked\n", 0, 5.0
        if cmd == s.MARKED:
            return ("kept" if guest.mark else "gone") + "\n", 0, 5.0
        assert cmd == s.PROBE
        return guest.probe(), 0, 50.0

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)

    def delete(self, sid):
        self.calls.append(("delete", sid))
        self.sandboxes.remove(sid)

    def cleanup_phase(self):
        return contextlib.nullcontext()


FLAG_PATH = f"/internal/admin/config/{s.FLAG}"


class KvmCheckRun(unittest.TestCase):
    """guest.kvm run end to end against FakeCtx: with this agent it passes, with an agent that ignores the flag it
    fails, on a CPU without virtualization it skips, and the flag is off again every time it was off before."""

    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (s.SETTLE_S, s.BASELINE_WAIT_S, s.UNDO_PAUSE_S, s.request_pause, s.g.stop, s.g.start)
        s.SETTLE_S, s.BASELINE_WAIT_S, s.UNDO_PAUSE_S, s.request_pause = 0, 0, 0, lambda ctx, sec: None

        def stop(ctx, sid):
            ctx.stopped = sid

        def start(ctx, sid):
            guest = ctx.guests[sid]
            if getattr(ctx, "fresh_boot", False):  # a disk-only stop: the start boots afresh
                guest.boot()
            guest.baseline(ctx.flag)  # a resume or boot runs the baseline
        s.g.stop, s.g.start = stop, start

    def tearDown(self):
        s.SETTLE_S, s.BASELINE_WAIT_S, s.UNDO_PAUSE_S, s.request_pause, s.g.stop, s.g.start = self.saved

    def run_check(self, ctx):
        try:
            return REGISTRY["guest.kvm"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return None, e

    def flag_calls(self, ctx):
        return [c[0] for c in ctx.calls if c[0] in ("PUT", "DELETE")]

    def test_this_agent_passes_and_turns_the_flag_off_before_the_deletes(self):
        ctx = FakeCtx(self.admin, "follows")
        _, err = self.run_check(ctx)
        self.assertIsNone(err)
        self.assertEqual(self.flag_calls(ctx), ["PUT", "DELETE"])
        self.assertIs(ctx.flag, False)
        self.assertEqual(ctx.calls[-3:], [("DELETE", FLAG_PATH), ("delete", "sbx_T1"), ("delete", "sbx_T2")])
        self.assertEqual((ctx.metrics["flag_old"], ctx.metrics["off_dev_kvm"], ctx.metrics["create_cpu"],
                          ctx.metrics["create_dev_kvm"], ctx.metrics["start_dev_kvm"],
                          ctx.metrics["start_resumed_from_memory"]), (False, "none", "vmx", "a:e8", "a:e8", True))
        self.assertEqual((ctx.sandboxes, ctx.notes), ([], []))

    def test_a_start_that_boots_runs_the_baseline_again(self):
        ctx = FakeCtx(self.admin, "follows")
        ctx.fresh_boot = True
        _, err = self.run_check(ctx)
        self.assertIsNone(err)
        self.assertIs(ctx.metrics["start_resumed_from_memory"], False)
        self.assertEqual(ctx.metrics["start_dev_kvm"], "a:e8")

    def test_an_agent_that_ignores_the_flag_fails(self):
        ctx = FakeCtx(self.admin, "ignores")
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("create: no /dev/kvm although the CPU has vmx", str(err))
        self.assertIs(ctx.flag, False)
        self.assertEqual(ctx.sandboxes, [])

    def test_a_template_that_carries_the_module_is_noted(self):
        ctx = FakeCtx(self.admin, "carried")
        _, err = self.run_check(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics["off_dev_kvm"], "char")
        self.assertIn("does not discriminate", " ".join(ctx.notes))

    def test_a_cpu_without_virtualization_skips_before_the_flag_is_touched(self):
        ctx = FakeCtx(self.admin, "novirt")
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Skip)
        self.assertIn("neither svm nor vmx", str(err))
        self.assertEqual(self.flag_calls(ctx), [])
        self.assertIs(ctx.flag, False)
        self.assertEqual(ctx.sandboxes, [])

    def test_a_probe_that_is_not_roots_skips_before_the_flag_is_touched(self):
        ctx = FakeCtx(self.admin, "follows")
        ctx.uid = "1000"
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Skip)
        self.assertIn("not root", str(err))
        self.assertEqual(self.flag_calls(ctx), [])

    def test_a_lost_probe_output_fails(self):
        ctx = FakeCtx(self.admin, "follows")
        ctx.exec = lambda sid, cmd, timeout_ms=60000: ("", 0, 5.0)
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("no cpu= line", str(err))
        self.assertEqual(self.flag_calls(ctx), [])

    def test_a_flag_left_on_outranks_an_error_but_not_a_failure(self):
        # The sandbox made with the flag on cannot be created (an error, not a verdict): the flag left on is the Fail.
        ctx = FakeCtx(self.admin, "follows")
        ctx.delete_codes = [503, 503, 503]
        real = ctx.create

        def create(shape=None, **kw):
            if ctx.flag:
                raise RuntimeError("create: HTTP 500")
            return real(shape=shape, **kw)
        ctx.create = create
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("was not put back off", str(err))
        # The check's own Fail stays the verdict; the flag left on is a note beside it.
        ctx = FakeCtx(self.admin, "ignores")
        ctx.delete_codes = [503, 503, 503]
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("create: no /dev/kvm", str(err))
        self.assertIn("was not put back off", " ".join(ctx.notes))

    def test_a_flag_already_on_is_only_observed(self):
        ctx = FakeCtx(self.admin, "follows", flag=True)
        _, err = self.run_check(ctx)
        self.assertIsNone(err)
        self.assertEqual(self.flag_calls(ctx), [])
        self.assertIs(ctx.flag, True)
        self.assertNotIn("off_dev_kvm", ctx.metrics)

    def test_production_never_changes_the_flag(self):
        ctx = FakeCtx(self.admin, "follows", name="prod-us", api="https://api.platinum.dev")
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Skip)
        self.assertIn("never changes a production flag", str(err))
        self.assertEqual((self.flag_calls(ctx), ctx.guests), ([], {}))
        ctx = FakeCtx(self.admin, "follows", flag=True, name="prod-us", api="https://api.platinum.dev")
        _, err = self.run_check(ctx)
        self.assertIsNone(err)
        self.assertEqual(self.flag_calls(ctx), [])

    def test_no_operator_key_skips_without_a_call(self):
        ctx = FakeCtx(os.path.join(tempfile.mkdtemp(), "missing"), "follows")
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Skip)
        self.assertEqual((ctx.calls, ctx.guests), ([], {}))

    def test_a_put_whose_answer_is_lost_is_undone(self):
        ctx = FakeCtx(self.admin, "follows")
        ctx.put_answer = 503
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("PUT", str(err))
        self.assertEqual(self.flag_calls(ctx), ["PUT", "DELETE"])
        self.assertIs(ctx.flag, False)
        self.assertEqual(ctx.sandboxes, [])

    def test_a_flag_that_cannot_be_turned_off_fails_after_retries(self):
        ctx = FakeCtx(self.admin, "follows")
        ctx.delete_codes = [503, 503, 503]
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("was not put back off", str(err))
        self.assertEqual(self.flag_calls(ctx), ["PUT", "DELETE", "DELETE", "DELETE"])
        self.assertEqual(ctx.sandboxes, [])
        ctx = FakeCtx(self.admin, "follows")
        ctx.delete_codes = [503, 200]
        _, err = self.run_check(ctx)
        self.assertIsNone(err)
        self.assertIs(ctx.flag, False)

    def test_a_skip_never_hides_a_flag_left_on(self):
        ctx = FakeCtx(self.admin, "follows")
        ctx.delete_codes = [503, 503, 503]
        real = ctx.exec

        def novirt_after_flag(sid, cmd, timeout_ms=60000):  # the control passes, the sandbox made with the flag on skips
            out, rc, ms = real(sid, cmd, timeout_ms)
            return (NO_VIRT if sid != "sbx_T1" and cmd == s.PROBE else out), rc, ms
        ctx.exec = novirt_after_flag
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("was not put back off", str(err))
        self.assertEqual(ctx.sandboxes, [])

    def test_an_undo_that_raises_still_fails_the_check_and_deletes(self):
        from dynamic_cases import Incomplete
        ctx = FakeCtx(self.admin, "follows")
        ctx.delete_raises = Incomplete("deadline")
        _, err = self.run_check(ctx)
        self.assertIsInstance(err, s.Fail)
        self.assertIn("was not put back off (Incomplete", str(err))
        self.assertEqual(ctx.sandboxes, [])


if __name__ == "__main__":
    unittest.main()
