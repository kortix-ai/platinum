"""storage.root_disk_direct's probes, parser and verdicts, and the check run end to end against a fake control
plane and guest: an agent that keeps the disk's geometry and its flushed data passes; one that shows the guest
4 KiB sectors once direct, or loses flushed writes across the switch, fails; the flag is put back every time."""
import os
import re
import subprocess
import sys
import tempfile
import unittest

import checks_root_disk_direct as s
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
# What a Dev node:22 guest's root disk shows (2026-12-15).
GEOM = "lbs=512\nwc=write back\n"


class Probes(unittest.TestCase):
    def test_parse(self):
        d = s.parse("seq_us=250000\nsmall_us=40000\n" + GEOM + "sum_on=" + "a" * 64 + "\nnoise\n")
        self.assertEqual((d["seq_us"], d["small_us"], d["lbs"], d["wc"], d["sum_on"]),
                         (250000, 40000, 512, "write back", "a" * 64))
        self.assertEqual(s.parse("sum_off=\nlbs=\n")["sum_off"], "")
        self.assertEqual(s.parse("lbs=\n")["lbs"], "")

    def test_geometry(self):
        self.assertIsNone(s.geometry(s.parse(GEOM), "on"))
        self.assertIn("not 512", s.geometry(s.parse("lbs=4096\nwc=write back\n"), "on"))
        self.assertIn("not write back", s.geometry(s.parse("lbs=512\nwc=write through\n"), "off"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "GNU date %N, sha256sum, /dev/shm")
    def test_the_probes_print_what_the_parser_reads(self):
        # On this machine, in a temp dir instead of the guest's /root: every line parses and the digest is stable.
        d = tempfile.mkdtemp()
        saved = (s.DIR, s.SEQ_MIB)
        s.DIR, s.SEQ_MIB = d, 1
        try:
            w = s.parse(subprocess.run(["sh", "-c", s.write_probe("on")], capture_output=True, text=True,
                                       check=True).stdout)
            r = s.parse(subprocess.run(["sh", "-c", s.read_probe("on")], capture_output=True, text=True,
                                       check=True).stdout)
            gone = s.parse(subprocess.run(["sh", "-c", s.read_probe("off")], capture_output=True, text=True,
                                          check=True).stdout)
        finally:
            s.DIR, s.SEQ_MIB = saved
        self.assertIsInstance(w["seq_us"], int)
        self.assertIsInstance(w["small_us"], int)
        self.assertRegex(w["sum_on"], r"^[0-9a-f]{64}$")
        self.assertEqual(r["sum_on"], w["sum_on"])
        self.assertEqual(gone["sum_off"], "")
        self.assertIn("lbs", r)
        self.assertIn(r["dropped"], (0, 1))  # 1 as root, as in a guest


class Sources(unittest.TestCase):
    def test_registered_serial(self):
        self.assertIn("storage.root_disk_direct", REGISTRY)
        self.assertTrue(REGISTRY["storage.root_disk_direct"].serial)

    def test_flag_is_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            self.assertIn(f"'{s.FLAG}': {{ type: 'boolean', default: false", f.read())


class FakeGuest:
    """A sandbox whose root disk the host agent reopens at each start in the mode the flag says. `agent`:
    "keeps" (this change), "4kn" (direct I/O without the alignment guard on a 4 KiB-sector device: the guest sees
    4096) or "loses" (the files flushed in the last mode are gone after a switch)."""

    def __init__(self, agent, direct):
        self.agent, self.direct, self.files = agent, direct, {}

    def boot(self, direct):
        if self.agent == "loses" and direct != self.direct and self.files:
            self.files.pop(sorted(self.files)[-1])
        self.direct = direct

    def geom(self):
        lbs = 4096 if self.agent == "4kn" and self.direct else 512
        return f"lbs={lbs}\nwc=write back\n"


class FakeCtx:
    """The parts of core.Ctx the check uses: a control plane holding the flag and one guest per create."""

    def __init__(self, admin_file, agent, old=None, target=("dev", "https://api-dev.platinum.dev")):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "name": target[0], "api": target[1]})()
        self.agent, self.flag, self.old = agent, bool(old), old
        self.puts, self.metrics, self.notes, self.guests, self.sandboxes, self.deleted = [], {}, [], {}, [], []
        self.reverted = 0

    def req(self, method, path, body=None, **kw):
        if method == "PUT" and path == f"/internal/admin/config/{s.FLAG}":
            self.puts.append(body["value"])
            prev, self.flag = self.flag, body["value"]
            return 200, {"ok": True, "old": self.old if len(self.puts) == 1 else prev}, 5
        if method == "DELETE" and path == f"/internal/admin/config/{s.FLAG}":
            self.reverted += 1
            self.flag = False
            return 200, {"ok": True, "reverted_to_default": True}, 5
        if method == "POST" and path.endswith("/stop?wait_for_state=stopped") and body == {"memory": "discard"}:
            self.discarded = path.split("/")[3]
            return 200, {"state": "stopped"}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            return 200, {"state": "stopped", "memory_saved": not getattr(self, "discarded", None)}, 5
        return 404, {}, 5

    def wait_state(self, sid, states, timeout=300, step=0.25):
        return "stopped"

    def create(self, shape=None, **kw):
        sid = f"sbx_T{len(self.guests) + 1}"
        self.guests[sid] = FakeGuest(self.agent, self.flag)
        self.sandboxes.append(sid)
        return sid, 900

    def exec(self, sid, cmd, timeout_ms=60000):
        guest = self.guests[sid]
        tag = re.search(r"\.giga-root-disk-direct/(\w+)", cmd).group(1)
        if cmd.startswith("set -e"):
            guest.files[tag] = f"{len(guest.files) + 1:064x}"
            seq = "seq_us=200000\nsmall_us=50000\n" if guest.direct else "seq_us=300000\nsmall_us=50000\n"
            return seq + guest.geom() + f"sum_{tag}={guest.files[tag]}\n", "", 50.0
        return guest.geom() + f"dropped=1\nsum_{tag}={guest.files.get(tag, '')}\n", "", 20.0

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)

    def delete(self, sid):
        self.deleted.append(sid)
        self.sandboxes.remove(sid)

    def cleanup_phase(self):
        import contextlib
        return contextlib.nullcontext()


class CheckRun(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (s.SETTLE_S, s.request_pause, s.g.stop, s.g.start)
        s.SETTLE_S, s.request_pause = 0, lambda ctx, sec: None

        def stop(ctx, sid):
            ctx.stopped = sid

        def start(ctx, sid):
            ctx.guests[sid].boot(ctx.flag)  # a resume reopens the root disk in the flag's mode
        s.g.stop, s.g.start = stop, start

    def tearDown(self):
        s.SETTLE_S, s.request_pause, s.g.stop, s.g.start = self.saved

    def run_with(self, agent, old=None):
        ctx = FakeCtx(self.admin, agent, old)
        try:
            return ctx, REGISTRY["storage.root_disk_direct"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_this_agent_passes_and_puts_the_flag_back(self):
        ctx, _, err = self.run_with("keeps")
        self.assertIsNone(err)
        self.assertEqual((ctx.puts, ctx.reverted), ([True, False, True], 1))
        self.assertEqual(ctx.metrics["on_seq_write_sync_MBps"], round(64 * 1048576 / 200000, 1))
        self.assertEqual(ctx.metrics["off_seq_write_sync_MBps"], round(64 * 1048576 / 300000, 1))
        self.assertEqual(ctx.metrics["off_small_write_sync_ops"], 400.0)
        self.assertEqual(ctx.metrics["on_again_memory_saved"], "False")
        self.assertEqual(ctx.discarded, "sbx_T1")
        self.assertEqual(ctx.sandboxes, [])

    def test_the_old_value_is_put_back(self):
        ctx, _, err = self.run_with("keeps", old=True)
        self.assertIsNone(err)
        self.assertEqual((ctx.puts, ctx.reverted), ([True, False, True, True], 0))

    def test_a_guest_shown_4k_sectors_fails(self):
        ctx, _, err = self.run_with("4kn")
        self.assertIsInstance(err, s.Fail)
        self.assertIn("not 512", str(err))
        self.assertEqual((ctx.reverted, ctx.sandboxes), (1, []))

    def test_flushed_writes_lost_across_the_switch_fail(self):
        ctx, _, err = self.run_with("loses")
        self.assertIsInstance(err, s.Fail)
        self.assertIn("read back as", str(err))
        self.assertEqual((ctx.reverted, ctx.sandboxes), (1, []))

    def test_a_guest_that_cannot_drop_its_page_cache_fails(self):
        ctx = FakeCtx(self.admin, "keeps")
        orig = ctx.exec
        ctx.exec = lambda sid, cmd, timeout_ms=60000: (lambda o: (o[0].replace("dropped=1", "dropped=0"),) + o[1:])(
            orig(sid, cmd, timeout_ms))
        with self.assertRaises(s.Fail) as e:
            REGISTRY["storage.root_disk_direct"].fn(ctx)
        self.assertIn("could not drop", str(e.exception))
        self.assertEqual((ctx.reverted, ctx.sandboxes), (1, []))

    def test_a_stop_that_keeps_memory_skips_after_the_data_check(self):
        ctx = FakeCtx(self.admin, "keeps")
        orig = ctx.req

        def req(method, path, body=None, **kw):
            code, b, ms = orig(method, path, body, **kw)
            if method == "GET" and path.startswith("/v1/sandboxes/"):
                b = dict(b, memory_saved=True)
            return code, b, ms
        ctx.req = req
        with self.assertRaises(s.Skip) as e:
            REGISTRY["storage.root_disk_direct"].fn(ctx)
        self.assertIn("kept the sandbox's memory", str(e.exception))
        self.assertEqual(ctx.metrics["on_again_memory_saved"], "True")
        self.assertEqual((ctx.reverted, ctx.sandboxes), (1, []))

    def test_production_skips_untouched(self):
        for target in (("prod-us", "https://us-east.api.platinum.dev"), ("x", "https://api.platinum.dev")):
            ctx = FakeCtx(self.admin, "keeps", target=target)
            with self.assertRaises(s.Skip):
                REGISTRY["storage.root_disk_direct"].fn(ctx)
            self.assertEqual((ctx.puts, ctx.guests), ([], {}))

    def test_the_read_probe_reads_from_the_disk(self):
        self.assertTrue(s.read_probe("on").startswith("sync; if echo 3 > /proc/sys/vm/drop_caches"))

    def test_without_the_operator_key_it_skips_untouched(self):
        ctx = FakeCtx(os.path.join(tempfile.mkdtemp(), "none"), "keeps")
        with self.assertRaises(s.Skip):
            REGISTRY["storage.root_disk_direct"].fn(ctx)
        self.assertEqual(ctx.puts, [])


if __name__ == "__main__":
    unittest.main()
