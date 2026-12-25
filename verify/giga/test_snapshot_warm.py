"""snapshot.warm_restore's verdict, and the check run end to end against a fake control plane: an agent that
restores the warm image passes, one that cold-boots (no shared boot id), leaks a later write, keeps the source's
process, leaves the filesystem frozen or skips the clone hygiene fails, and the flag is put back either way."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_snapshot_warm as s
from core import REGISTRY, Fail, Skip

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


def probe(file="m", after="no", boot="b-warm", mid="mid-1", proc="gone", write="ok"):
    return f"file={file}\nafter={after}\nboot={boot}\nmid={mid}\nproc={proc}\nwrite={write}\n"


class Verdict(unittest.TestCase):
    def ok(self, n=2):
        return [s.parse_probe(probe(mid=f"mid-{i}")) for i in range(n)]

    def test_warm_restores_pass(self):
        self.assertIsNone(s.verdict("b-src", "m", self.ok()))

    def test_each_failure_is_named(self):
        cases = {
            "the snapshot held": [s.parse_probe(probe(file="m after-m"))],
            "written after the snapshot": [s.parse_probe(probe(after="yes"))],
            "not a fresh boot": [s.parse_probe(probe(proc="alive"))],
            "took no write": [s.parse_probe(probe(write=""))],
            "booted separately": [s.parse_probe(probe(boot="b1", mid="x")), s.parse_probe(probe(boot="b2", mid="y"))],
            "shares the source's boot id": [s.parse_probe(probe(boot="b-src"))],
            "clone hygiene did not run": [s.parse_probe(probe(mid="same")), s.parse_probe(probe(mid="same"))],
        }
        for want, restores in cases.items():
            got = s.verdict("b-src", "m", restores)
            self.assertIsNotNone(got, want)
            self.assertIn(want, got)

    def test_probe_parses_its_own_fields(self):
        self.assertEqual(s.parse_probe(probe()), {"file": "m", "after": "no", "boot": "b-warm", "mid": "mid-1",
                                                  "proc": "gone", "write": "ok"})
        self.assertEqual(s.parse_probe("")["boot"], "")

    def test_the_process_probe_cannot_match_its_own_shell(self):
        # PROBE's own `sh -c` names `sleep SLEEPER` in its argv: only an argv that STARTS with it may count.
        self.assertIn(f"'^sleep.{s.SLEEPER}'", s.PROBE)
        self.assertNotIn("pgrep -f", s.PROBE)


class Sources(unittest.TestCase):
    def test_registered_serial_heavy(self):
        self.assertIn("snapshot.warm_restore", REGISTRY)
        self.assertTrue(REGISTRY["snapshot.warm_restore"].serial)
        self.assertEqual(REGISTRY["snapshot.warm_restore"].cost, "heavy")

    def test_flag_and_lines_are_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            self.assertIn(f"'{s.FLAG}': {{ type: 'boolean', default: false", f.read())
        with open(os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot_warm.go")) as f:
            src = f.read()
        fmt = re.search(r'"\[perf\] %s snapshot-warm restore from %s/%s TOTAL=%dms', src)
        self.assertIsNotNone(fmt, "the agent's warm restore line moved")
        line = "[perf] sbx_ABC snapshot-warm restore from sbx_SRC/snap_X TOTAL=131ms waited=0ms (cpu=1 ram=512MiB)"
        self.assertEqual(s.RESTORE_LINE.search(line).groups(), ("sbx_ABC", "131"))
        self.assertIn('"[perf] snapshot-warm capture %s/%s TOTAL=%dms %s"', src)
        self.assertIn("not captured", src)


class FakeCtx:
    """A control plane holding the flag and a host whose agent is `agent`: "warm" (this change), "cold" (each
    create boots the disk), "leak" (a restore sees the later write), "alive" (the source's process came along),
    "frozen" (writes never complete), "same-identity" (no clone hygiene)."""

    def __init__(self, admin_file, agent, old=None):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "template": "tpl"})()
        self.run_id = "run1"
        self.agent, self.old, self.flag = agent, old, bool(old)
        self.puts, self.reverted, self.sandboxes, self.deleted, self.notes, self.times, self.metrics = [], 0, [], [], [], {}, {}
        self.marker, self.snap_deleted, self.n = None, 0, 0

    def req(self, method, path, body=None, **kw):
        if path == f"/internal/admin/config/{s.FLAG}":
            if method == "PUT":
                self.puts.append(body["value"])
                self.flag = body["value"]
                return 200, {"ok": True, "old": self.old}, 5
            self.reverted += 1
            self.flag = False
            return 200, {"ok": True}, 5
        if method == "POST" and path.endswith("/snapshot"):
            return 200, {"id": "snap_1"}, 5
        if method == "GET" and path.endswith("/snapshots"):
            return 200, [{"id": "snap_1"}], 5
        if method == "POST" and path.startswith("/v1/sandboxes/from-snapshot"):
            self.n += 1
            return 201, {"id": f"sbx_R{self.n}", "state": "running", "snapshot_id": "snap_1"}, 5
        if method == "POST" and path == "/v1/sandboxes":
            self.created_with = body
            return 201, {"id": "sbx_SRC", "state": "running"}, 300
        if method == "DELETE" and path == "/v1/sandboxes/snapshots/snap_1":
            self.snap_deleted += 1
            return 200, {}, 5
        return 404, {}, 5

    def create(self, **kw):
        self.created_with = kw
        self.sandboxes.append("sbx_SRC")
        return "sbx_SRC", 300

    def reserve(self, n=1):
        pass

    def wait_state(self, sid, states, timeout=300):
        pass

    def adopt(self, sid):
        self.sandboxes.append(sid)

    def exec(self, sid, cmd, **kw):
        m = re.match(r"echo (\S+) > /root/warm-check.txt", cmd)
        if m:
            self.marker = m.group(1)
        if cmd != s.PROBE:
            return "started\n", 0, 5.0
        if sid == "sbx_SRC":
            return probe(file=self.marker, boot="b-src", proc="alive"), 0, 5.0
        n = int(sid[len("sbx_R"):])
        boot = f"b-cold-{n}" if self.agent == "cold" or not self.flag else "b-warm"
        # As PROBE prints the file: its newlines as spaces.
        return probe(file=self.marker + (" after-" + self.marker if self.agent == "leak" else ""),
                     boot=boot, mid="mid-same" if self.agent == "same-identity" else f"mid-{n}",
                     proc="alive" if self.agent == "alive" else "gone",
                     write="" if self.agent == "frozen" else "ok"), 0, 5.0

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
        fd, self.key = tempfile.mkstemp(prefix="giga-warm-")
        os.write(fd, b"k")
        os.close(fd)
        self.addCleanup(os.remove, self.key)
        for name in ("request_pause", "_host_journal"):
            self.addCleanup(setattr, s, name, getattr(s, name))
        self.addCleanup(setattr, s.g, "until", s.g.until)
        s.request_pause = lambda ctx, secs: None
        s.g.until = lambda fn, *a, **kw: fn()
        s._host_journal = lambda ctx, sid, since, pattern: None  # no host access: the boot id decides

    def run_check(self, agent, old=None):
        ctx = FakeCtx(self.key, agent, old)
        return ctx, s.snapshot_warm_restore(ctx)

    def test_warm_agent_passes_and_everything_is_put_back(self):
        ctx, out = self.run_check("warm")
        self.assertEqual(out["restores"], s.RESTORES)
        self.assertEqual((ctx.puts, ctx.reverted, ctx.snap_deleted), ([True], 1, 1))
        self.assertEqual(ctx.sandboxes, [])
        self.assertEqual(len(ctx.times["from_snapshot_running_ms"]), s.RESTORES)

    def test_source_fits_a_warm_builder(self):
        # The host skips the capture of a sandbox above warmCaptureMaxRamMb (4096, snapshot_warm.go), and the lane's
        # default shape has 8 GiB: a source created at the default made every gate fail "not captured".
        # And the lane's template has a minimum of 8 GiB that create_body enforces: the source is a small inline image.
        ctx, _ = self.run_check("warm")
        self.assertLessEqual(ctx.created_with["ram_mb"], 4096)
        self.assertIn("image", ctx.created_with)
        self.assertNotIn("template", ctx.created_with)

    def test_flag_that_was_on_stays_on(self):
        ctx, _ = self.run_check("warm", old=True)
        self.assertEqual((ctx.puts, ctx.reverted), ([True, True], 0))

    def test_every_broken_agent_fails_and_still_puts_the_flag_back(self):
        for agent, want in (("cold", "booted separately"), ("leak", "the snapshot held"), ("alive", "not a fresh boot"),
                            ("frozen", "took no write"), ("same-identity", "clone hygiene")):
            with self.subTest(agent=agent):
                ctx = FakeCtx(self.key, agent)
                with self.assertRaises(Fail) as e:
                    s.snapshot_warm_restore(ctx)
                self.assertIn(want, str(e.exception))
                self.assertEqual((ctx.reverted, ctx.snap_deleted, ctx.sandboxes), (1, 1, []))

    def test_host_lines_are_required_when_the_journal_is_readable(self):
        s._host_journal = lambda ctx, sid, since, pattern: (
            s.READ_OK + "\n[perf] snapshot-warm capture sbx_SRC/snap_1 TOTAL=2400ms boot=300ms\n"
            if "restore" not in pattern else s.READ_OK + "\n[perf] sbx_R1 snapshot-warm restore from sbx_SRC/snap_1 TOTAL=120ms\n")
        with self.assertRaises(Fail) as e:
            self.run_check("warm")
        self.assertIn("sbx_R2", str(e.exception))
        s._host_journal = lambda ctx, sid, since, pattern: (
            s.READ_OK + "\n[perf] snapshot-warm capture sbx_SRC/snap_1 TOTAL=2400ms boot=300ms\n"
            if "restore" not in pattern else s.READ_OK + "\n" + "".join(
                f"[perf] sbx_R{i} snapshot-warm restore from sbx_SRC/snap_1 TOTAL={100 + i}ms\n" for i in (1, 2)))
        ctx, _ = self.run_check("warm")
        self.assertEqual(ctx.times["warm_restore_host"], [101, 102])
        self.assertEqual(ctx.times["warm_capture"], [2400])

    def test_needs_the_operator_key(self):
        ctx = FakeCtx("/nonexistent/key", "warm")
        with self.assertRaises(Skip):
            s.snapshot_warm_restore(ctx)
        self.assertEqual(ctx.puts, [])


if __name__ == "__main__":
    unittest.main()
