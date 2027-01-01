"""snapshot.warm_restore_burst_ram run end to end against a fake control plane: an agent that captures the warm image
at the RAM the creates boot at passes; one that captures at the snapshot's burst RAM (every create cold-boots), one
whose restores' page cache disagrees with their disk, one that leaks a write made after the snapshot and one that
boots the copy at the burst RAM fail, as do restores whose inode cache disagrees with their disk or whose kernel logged
an ext4 error. The flag, the grant (as read before the check, also when the PATCH's answer is lost) and the template are
put back or removed either way; hosts that predate diskCloneRamV and a default-template-only grant Skip untouched."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_snapshot_warm as w
import checks_snapshot_warm_burst as s
from core import REGISTRY, Fail, Skip

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
SHA = "a" * 64


def probe(file, boot, mid, proc="gone"):
    return f"file={file}\nafter=no\nboot={boot}\nmid={mid}\nproc={proc}\nwrite=ok\n"


class FakeCtx:
    """A control plane, and a host whose agent is `agent`: "ask" (this change: the image captured at the RAM its
    creates boot at), "burst" (captured at the snapshot's burst RAM: every create misses and cold-boots), "stale"
    (a restore's page cache is not its disk's), "leak" (a restore reads the file as changed after the snapshot),
    "fat" (the copy boots at the burst RAM), "meta" (its inode cache is not its disk's), "ext4" (its kernel logged
    an ext4 error). `entry`: the org's overrides before the check; `copies_at_ask`: every host has diskCloneRamV;
    `lose_grant_answer`: the grant's PATCH commits but its answer is lost."""

    def __init__(self, admin_file, agent, journal=False, entry=None, copies_at_ask=True, lose_grant_answer=False):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "api": "https://api-dev.example", "name": "dev",
                                "budget_sandboxes": 40})()
        self.run_id = "RUN1"
        self.agent, self.journal = agent, journal
        self.created, self.sandboxes, self.n = 0, [], 0
        self.entry = dict(entry or {})
        self.grant = self.entry.get(s.FIELD)
        self.copies_at_ask, self.lose_grant_answer = copies_at_ask, lose_grant_answer
        self.flag, self.template = None, None
        self.calls, self.notes, self.metrics, self.times = [], [], {}, {}
        self.marker = None

    def req(self, method, path, body=None, **kw):
        self.calls.append((method, path, body))
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_X"}, 5
        if path == "/v1/templates/from-spec":
            self.template = "tpl_T"
            self.spec = body
            return 202, {"id": "tpl_T"}, 5
        if method == "GET" and path == "/v1/templates/tpl_T":
            return 200, {"state": "ready"}, 5
        if method == "DELETE" and path == "/v1/templates/tpl_T":
            self.template = None
            return 200, {}, 5
        if path == "/internal/admin/config.json":
            return 200, {"config": [{"key": "limits.org_overrides", "value": {"org_X": {**self.entry, s.FIELD: self.grant}}}]}, 5
        if path == "/v1/admin/hosts":
            meta = {"diskCloneRamV": 1} if self.copies_at_ask else {}
            return 200, [{"state": "ready", "metadata": meta}], 5
        if path == "/internal/admin/org-overrides/org_X":
            if s.FIELD in (body.get("set") or {}):
                self.grant = body["set"][s.FIELD]
            if s.FIELD in (body.get("unset") or []):
                self.grant = None
            if self.lose_grant_answer and self.grant == s.BURST_MB:
                return 0, None, 5
            return 200, {"ok": True}, 5
        if path == f"/internal/admin/config/{w.FLAG}":
            if method == "PUT":
                self.flag = body["value"]
                return 200, {"old": None}, 5
            self.flag = None
            return 200, {}, 5
        if method == "POST" and path == "/v1/sandboxes":
            return 202, {"id": "sbx_SRC", "state": "starting", "wait_timed_out": True}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/sbx_"):
            sid = path.rsplit("/", 1)[1]
            burst = s.BURST_MB if sid == "sbx_SRC" or (sid.startswith("sbx_R") and self.agent == "fat") else None
            return 200, {"id": sid, "ram_mb": s.ASK_MB, "burst_ram_mb": burst}, 5
        if method == "POST" and path.endswith("/snapshot"):
            return 200, {"id": "snap_1"}, 5
        if method == "GET" and path.endswith("/snapshots"):
            return 200, [{"id": "snap_1"}], 5
        if method == "POST" and path.startswith("/v1/sandboxes/from-snapshot"):
            self.n += 1
            return 201, {"id": f"sbx_R{self.n}", "state": "running"}, 5
        if method == "DELETE" and path == "/v1/sandboxes/snapshots/snap_1":
            return 200, {}, 5
        return 404, {}, 5

    def exec(self, sid, cmd, **kw):
        m = re.match(r"echo (\S+) > /root/warm-check.txt", cmd)
        if m:
            self.marker = m.group(1)
        warm = self.agent != "burst" and self.flag
        if cmd == w.PROBE:
            if sid == "sbx_SRC":
                return probe(self.marker, "b-src", "mid-src", proc="alive"), 0, 5.0
            n = int(sid[len("sbx_R"):])
            return probe(self.marker, "b-warm" if warm else f"b-cold-{n}", f"mid-{n}"), 0, 5.0
        if cmd.startswith("sha256sum"):
            return SHA + "\n", 0, 5.0
        if cmd == s.COHERENCE:
            disk = "d" * 64 if self.agent == "stale" else "c" * 64
            metad = "f" * 64 if self.agent == "meta" else "e" * 64
            big = "b" * 64 if self.agent == "leak" else SHA
            mem = 1990 if self.agent == "fat" else 459
            err = 2 if self.agent == "ext4" else 0
            return (f"cached={'c' * 64}\nmetac={'e' * 64}\nbigc={big}\ndisk={disk}\nmetad={metad}\nbigd={big}\n"
                    f"ext4err={err}\nmem={mem}\n"), 0, 5.0
        return "started\n", 0, 5.0

    def reserve(self, n=1):
        pass

    def wait_state(self, sid, states, timeout=300):
        self.waited = getattr(self, "waited", []) + [sid]

    def adopt(self, sid):
        self.sandboxes.append(sid)

    def delete(self, sid):
        if sid in self.sandboxes:
            self.sandboxes.remove(sid)

    def metric(self, name, v):
        self.metrics[name] = v

    def time(self, name, v):
        self.times.setdefault(name, []).append(v)

    def note(self, msg):
        self.notes.append(msg)

    def cleanup_phase(self, timeout=None):
        return contextlib.nullcontext()


class EndToEnd(unittest.TestCase):
    def setUp(self):
        fd, self.key = tempfile.mkstemp(prefix="giga-warmburst-")
        os.write(fd, b"k")
        os.close(fd)
        self.addCleanup(os.remove, self.key)
        for mod, name in ((s, "request_pause"), (s, "_sleep"), (w, "request_pause"), (w, "_host_journal")):
            self.addCleanup(setattr, mod, name, getattr(mod, name))
        self.addCleanup(setattr, s.g, "until", s.g.until)
        s.request_pause = w.request_pause = lambda ctx, secs: None
        s._sleep = lambda secs: None
        s.g.until = lambda fn, *a, **kw: fn()
        w._host_journal = lambda ctx, sid, since, pattern: None

    def assert_put_back(self, ctx, grant=None):
        self.assertIsNone(ctx.flag, "the flag stayed on")
        self.assertEqual(ctx.grant, grant, "the burst RAM grant is not what the org had")
        self.assertIsNone(ctx.template, "the template was not removed")
        self.assertEqual(ctx.sandboxes, [])

    def test_an_image_captured_at_the_ask_passes(self):
        ctx = FakeCtx(self.key, "ask")
        out = s.snapshot_warm_restore_burst_ram(ctx)
        self.assertEqual(out["restores"], w.RESTORES)
        self.assertEqual((ctx.spec["default_ram_mb"], ctx.spec["capture"]), (s.ASK_MB, "stateful"))
        self.assertEqual(ctx.waited, ["sbx_SRC"], "a create answered before running was used without its wait")
        self.assert_put_back(ctx)

    def test_a_grant_the_org_had_is_put_back_even_when_the_patch_answer_is_lost(self):
        ctx = FakeCtx(self.key, "ask", entry={s.FIELD: 4096}, lose_grant_answer=True)
        with self.assertRaises(Fail):
            s.snapshot_warm_restore_burst_ram(ctx)
        self.assert_put_back(ctx, grant=4096)
        ctx = FakeCtx(self.key, "ask", lose_grant_answer=True)
        with self.assertRaises(Fail):
            s.snapshot_warm_restore_burst_ram(ctx)
        self.assert_put_back(ctx)

    def test_skips_where_no_copy_boots_at_the_ask_or_the_grant_never_reaches_its_template(self):
        for kw in ({"copies_at_ask": False}, {"entry": {s.SCOPE: True}}):
            with self.subTest(**{k: str(v) for k, v in kw.items()}):
                ctx = FakeCtx(self.key, "ask", **kw)
                with self.assertRaises(Skip):
                    s.snapshot_warm_restore_burst_ram(ctx)
                self.assertEqual([c for c in ctx.calls if c[0] not in ("GET",)], [], "a Skip changed something")

    def test_every_broken_agent_fails_and_everything_is_put_back(self):
        for agent, want in (("burst", "booted separately"), ("stale", "page cache"), ("leak", "the snapshot held"),
                            ("fat", "MemTotal"), ("meta", "inode cache"), ("ext4", "ext4 error")):
            with self.subTest(agent=agent):
                ctx = FakeCtx(self.key, agent)
                with self.assertRaises(Fail) as e:
                    s.snapshot_warm_restore_burst_ram(ctx)
                self.assertIn(want, str(e.exception))
                self.assert_put_back(ctx)

    def test_the_capture_line_must_name_the_ask(self):
        for ram, ok in ((s.ASK_MB, True), (s.BURST_MB, False)):
            with self.subTest(ram=ram):
                w._host_journal = lambda ctx, sid, since, pattern, ram=ram: w.READ_OK + "\n" + (
                    f"[perf] snapshot-warm capture sbx_SRC/snap_1 TOTAL=900ms queue=0ms boot=180ms mem=90MiB cpu=1 ram={ram}MiB\n"
                    if "restore" not in pattern else "".join(
                        f"[perf] sbx_R{i} snapshot-warm restore from sbx_SRC/snap_1 TOTAL={100 + i}ms\n" for i in (1, 2)))
                ctx = FakeCtx(self.key, "ask")
                if ok:
                    s.snapshot_warm_restore_burst_ram(ctx)
                    self.assertEqual(ctx.metrics["warm_capture_ram_mb"], s.ASK_MB)
                else:
                    with self.assertRaises(Fail) as e:
                        s.snapshot_warm_restore_burst_ram(ctx)
                    self.assertIn(f"captured at {s.BURST_MB} MiB", str(e.exception))
                self.assert_put_back(ctx)

    def test_needs_the_operator_key_and_never_runs_on_production(self):
        ctx = FakeCtx("/nonexistent/key", "ask")
        with self.assertRaises(Skip):
            s.snapshot_warm_restore_burst_ram(ctx)
        ctx = FakeCtx(self.key, "ask")
        ctx.t.api = "https://api.platinum.dev"
        with self.assertRaises(Skip):
            s.snapshot_warm_restore_burst_ram(ctx)
        self.assertEqual([c for c in ctx.calls if c[0] != "GET"], [])


class Sources(unittest.TestCase):
    def test_registered_serial_heavy(self):
        c = REGISTRY["snapshot.warm_restore_burst_ram"]
        self.assertTrue(c.serial)
        self.assertEqual(c.cost, "heavy")

    def test_shapes_are_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            src = f.read()
        self.assertEqual(int(re.search(r"SANDBOX_BURST_RAM_MB_MIN = (\d+);", src).group(1)), s.BURST_MB)
        with open(os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot_warm.go")) as f:
            go = f.read()
        # Under the builder's cap: without the change the image is captured at the burst RAM and refused.
        self.assertLess(s.BURST_MB, int(re.search(r"warmCaptureMaxRamMb = (\d+)", go).group(1)))
        line = "[perf] snapshot-warm capture sbx_A/snap_B TOTAL=900ms queue=0ms boot=180ms freeze+pause=3ms mem=90MiB cpu=1 ram=512MiB"
        self.assertEqual(s.CAPTURE_RAM.search(line).group(1), "512")
        self.assertIn('cpu=%d ram=%dMiB",', go)

    def test_coherence_probe_reads_the_cache_before_dropping_it(self):
        c = s.COHERENCE
        self.assertLess(c.index("cached="), c.index("drop_caches"))
        self.assertLess(c.index("sync"), c.index("drop_caches"))
        self.assertLess(c.index("drop_caches"), c.index("disk="))
        self.assertLess(c.index("metac="), c.index("drop_caches"))
        self.assertLess(c.index("drop_caches"), c.index("metad="))
        for f in s.BOOT_READ + s.META_DIRS:
            self.assertIn(f, c)


if __name__ == "__main__":
    unittest.main()
