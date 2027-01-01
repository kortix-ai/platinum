"""storage.flush_datasync's probes, parser and verdicts, and the check run end to end with its probes executed on this
machine (a temp dir for the guest's disk): a disk that keeps every flushed write passes; one where a flushed overwrite
did not land, or that loses a file across the stop and start, fails; with a host view, CH's log and the agent's probe
must agree with the VM's mode. The probe literal is the one CH 0018 carries and the host agent looks for."""
import contextlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import checks_storage_flush_datasync as s
from core import REGISTRY, Fail, Skip

REPO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


class Local:
    """A sandbox whose shell is this machine's sh, with its disk in a temp dir. `mangle` rewrites a probe first."""

    def __init__(self, mangle=lambda cmd: cmd, lose_on_restart=None):
        self.mangle, self.lose, self.metrics, self.deleted, self.restarted = mangle, lose_on_restart, {}, [], False

    def create(self, shape=None, **kw):
        self.shape = shape
        return "sbx_1", 100

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        r = subprocess.run(["sh", "-c", self.mangle(cmd)], capture_output=True, text=True)
        if check_rc and r.returncode != 0:
            raise Fail(f"exit {r.returncode}: {r.stderr[-200:]}")
        return r.stdout, r.returncode, 5

    def restart(self):
        self.restarted = True
        if self.lose:
            os.remove(os.path.join(s.DIR, self.lose))

    def metric(self, k, v):
        self.metrics[k] = v

    @contextlib.contextmanager
    def cleanup_phase(self, **kw):
        yield

    def delete(self, sid):
        self.deleted.append(sid)


@unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("dd"), "GNU coreutils, /dev/urandom")
class EndToEnd(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        saved = {k: getattr(s, k) for k in ("DIR", "SHM", "DROP", "DIRECT", "OPS_4K", "OPS_64K")}
        # No O_DIRECT here: a temp dir may sit on tmpfs. The probe is otherwise the guest's.
        s.DIR, s.SHM, s.DROP, s.DIRECT, s.OPS_4K, s.OPS_64K = f"{d}/disk", f"{d}/shm", "true", "", 16, 4
        self.addCleanup(lambda: [setattr(s, k, v) for k, v in saved.items()])

    def run_check(self, ctx, hosts=None):
        """hosts: what the host probe prints, one answer per call (None: no host access)."""
        answers = list(hosts or [])

        def host_ssh(cmd, ctx=None, sid=None, **kw):
            if hosts is None:
                raise Skip("no host access")
            return answers.pop(0)
        with patch.object(s.g, "stop", lambda c, sid: None), patch.object(s.g, "start", lambda c, sid: ctx.restart()), \
                patch.object(s.g, "host_ssh", host_ssh):
            REGISTRY["storage.flush_datasync"].fn(ctx)

    def test_a_disk_that_keeps_every_flushed_write_passes(self):
        ctx = Local()
        self.run_check(ctx)
        self.assertEqual(ctx.metrics["host_view"], "none", "no host access: data judged, never a skip")
        self.assertTrue(ctx.restarted)
        self.assertEqual(ctx.deleted, ["sbx_1"])
        self.assertEqual(ctx.shape, (1, 512, 4))
        self.assertGreater(ctx.metrics["odirect_dsync_4k_us_per_op"], 0)
        self.assertGreater(ctx.metrics["osync_64k_us_per_op"], 0)

    def test_a_flushed_overwrite_that_did_not_land_fails(self):
        # The O_DSYNC overwrite of DIR/a never happens: the zeroes it was preallocated with stay.
        ctx = Local(mangle=lambda cmd: cmd.replace(f"dd if={s.SHM}/a", "true dd"))
        with self.assertRaisesRegex(Fail, "4 KiB O_DIRECT\\|O_DSYNC writes read back"):
            self.run_check(ctx)
        self.assertEqual(ctx.deleted, ["sbx_1"])

    def test_a_file_lost_across_the_stop_and_start_fails(self):
        with self.assertRaisesRegex(Fail, "after a stop and start: the file of 64 KiB O_SYNC writes read back"):
            self.run_check(Local(lose_on_restart="b"))

    def test_with_host_access_the_mode_and_chs_log_must_agree(self):
        ctx = Local()
        self.run_check(ctx, hosts=["patched=1\nenv=1\nopened=0\nsaid=0\n",
                                   "patched=1\nenv=1\nopened=1\nsaid=1\n[host-agent] flush-datasync on\n"])
        self.assertEqual(ctx.metrics["flush_datasync_mode"], "on")
        ctx = Local()
        self.run_check(ctx, hosts=["patched=0\nenv=1\nopened=0\nsaid=0\n", "patched=0\nenv=1\nopened=1\nsaid=0\n"])
        self.assertEqual(ctx.metrics["flush_datasync_mode"], "off")
        with self.assertRaisesRegex(Fail, "after a stop and start: the host asked .* without saying so"):
            self.run_check(Local(), hosts=["patched=1\nenv=1\n", "patched=1\nenv=1\nopened=1\nsaid=0\n"])
        with self.assertRaisesRegex(Fail, "after boot: CH logged fdatasync flushes although"):
            self.run_check(Local(), hosts=["patched=1\nenv=0\nopened=1\nsaid=1\n"])


class HostVerdict(unittest.TestCase):
    def test_verdicts(self):
        self.assertEqual(s.host_verdict({"patched": 1, "env": 1, "opened": 1, "said": 1}), ("on", None))
        self.assertEqual(s.host_verdict({"patched": 1, "env": 1}), ("on", None), "a cold boot logs no info lines")
        self.assertEqual(s.host_verdict({"patched": 1, "env": 0, "opened": 1, "said": 0}), ("off", None))
        self.assertEqual(s.host_verdict({"patched": 0, "env": 1, "opened": 1, "said": 0}), ("off", None))
        broken = {"patched": 1, "env": 1, "agent": "off(ch cannot)", "agent_after_ch": 1}
        self.assertIn("probe is broken", s.host_verdict(broken)[1])
        self.assertIsNone(s.host_verdict(dict(broken, agent_after_ch=0))[1], "a CH installed after the agent started")
        self.assertIsNone(s.host_verdict({"patched": 1, "env": 1, "agent": "off(ch cannot)"})[1], "start time unknown")
        self.assertIsNone(s.host_verdict({"patched": 0, "env": 1, "agent": "off(ch cannot)"})[1])
        self.assertIn("did not ask", s.host_verdict({"patched": 1, "env": 0, "said": 1})[1])
        self.assertIn("without saying so", s.host_verdict({"patched": 1, "env": 1, "opened": 2, "said": 0})[1])
        self.assertIn("did not say", s.host_verdict({})[1])

    def test_parse_host(self):
        got = s.parse_host("patched=1\nenv=0\nopened=3\nsaid=0\nagent_after_ch=1\n"
                           "[host-agent] flush-datasync off(ch cannot)\nnoise=1\n")
        self.assertEqual(got, {"patched": 1, "env": 0, "opened": 3, "said": 0, "agent_after_ch": 1, "agent": "off(ch cannot)"})

    @unittest.skipUnless(sys.platform.startswith("linux"), "ps, /proc")
    def test_the_host_probe_reads_chs_log(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        os.makedirs(f"{d}/sbx_T")
        with open(f"{d}/sbx_T/ch.log", "w") as f:
            f.write(f"INFO {s.OPENED} io_uring backend\nINFO {s.PROBE}\n")
        with patch.object(s, "VM_DIR", d), patch.object(s, "SUDO", ""):
            out = subprocess.run(["sh", "-c", s.host_probe("sbx_T")], capture_output=True, text=True).stdout
        got = s.parse_host(out)
        self.assertEqual((got["patched"], got["env"], got["opened"], got["said"]), (0, 0, 1, 1), out)
        with patch.object(s, "VM_DIR", d + "/none"), patch.object(s, "SUDO", ""):
            out = subprocess.run(["sh", "-c", s.host_probe("sbx_T")], capture_output=True, text=True).stdout
        self.assertEqual((s.parse_host(out)["opened"], s.parse_host(out)["said"]), (0, 0), out)


class Probe(unittest.TestCase):
    def test_the_probe_is_chs_whole_literal_and_the_agents(self):
        with open(os.path.join(REPO, "hosts", "host-agent", "cmd", "host-agent", "flush_datasync.go")) as f:
            m = re.search(r'const chFlushDatasyncProbe = "([^"]+)"', f.read())
        self.assertIsNotNone(m)
        self.assertEqual(m.group(1), s.PROBE, "the check and the agent look for the same literal")
        patches = [p for p in os.listdir(os.path.join(REPO, "infra", "ch", "patches")) if p.startswith("0018-")]
        self.assertEqual(len(patches), 1, patches)
        with open(os.path.join(REPO, "infra", "ch", "patches", patches[0])) as f:
            added = [ln for ln in f.read().splitlines() if ln.startswith("+") and not ln.startswith("+++")]
        self.assertTrue(any(f'"{s.PROBE}"' in ln for ln in added), "0018 logs the probe as one whole literal")
        self.assertFalse(set("{}") & set(s.PROBE))


class HostProbeIsBounded(unittest.TestCase):
    # The 2026-12-25 pre-prod gate: `journalctl -u platinum-host-agent -b` read a whole boot's agent journal on a lane
    # host and the ssh timed out at 120 s (an ERR that fails the gate's light proof). The probe reads only since the
    # agent's own start, under a timeout.
    def test_the_agent_journal_is_read_since_the_agent_started_and_under_a_timeout(self):
        cmd = s.host_probe("sbx_X")
        self.assertNotIn("platinum-host-agent -b ", cmd)
        self.assertIn("--since", cmd)
        self.assertRegex(cmd, r"timeout \d+ .*journalctl")
        self.assertIn("s=@$(( $(date +%s) - up - 5 ))", cmd)


if __name__ == "__main__":
    unittest.main()
