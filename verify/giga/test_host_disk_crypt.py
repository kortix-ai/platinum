"""hosts.data_crypt_contract (checks_host_disk_crypt.py): how it judges each host's probe, that
it registers as a light correctness check, and that it skips without host access."""
import os
import re
import subprocess
import unittest
from unittest import mock

import checks_host_disk_crypt as c
from core import REGISTRY, Ctx, Fail, Skip, Target

CHECK_OK = "MODE=crypt\n  ok   /var/platinum/data on /dev/mapper/ptdata (LUKS2)\n  ok   no plaintext disk swap\nRC=0\n"
CHECK_BAD = "MODE=crypt\n  ok   cipher aes-xts-plain64\n  FAIL /tmp is on the OS disk in the clear\n  FAIL plaintext swap: /dev/nvme0n1p2\nRC=1\n"


def ctx_with(meta):
    return Ctx(Target("offline", "http://127.0.0.1:9", "not-a-credential", meta=meta), "data-crypt")


class JudgeTests(unittest.TestCase):
    def test_an_encrypted_host_whose_contract_holds_passes(self):
        problems, notes = c.judge({"ubuntu@a": CHECK_OK})
        self.assertEqual(problems, [])
        self.assertEqual(notes, ["ubuntu@a: encrypted, contract holds"])

    def test_an_encrypted_host_whose_contract_fails_names_every_failure(self):
        problems, _ = c.judge({"ubuntu@a": CHECK_BAD})
        self.assertEqual(len(problems), 1)
        self.assertIn("/tmp is on the OS disk in the clear", problems[0])
        self.assertIn("plaintext swap: /dev/nvme0n1p2", problems[0])

    def test_an_encrypted_host_without_the_script_fails(self):
        problems, _ = c.judge({"ubuntu@a": "MODE=crypt\nRC=no-script\n"})
        self.assertIn("rc=no-script", problems[0])

    def test_a_plain_host_with_no_crypt_pieces_passes(self):
        self.assertEqual(c.judge({"ubuntu@a": "MODE=plain\nRC=0\n"}), ([], ["ubuntu@a: not encrypted, untouched"]))

    def test_a_plain_host_carrying_the_agent_guard_fails(self):
        problems, _ = c.judge({"ubuntu@a": "MODE=plain\nSTRAY=/etc/systemd/system/platinum-host-agent.service.d/10-data-crypt.conf\nRC=0\n"})
        self.assertIn("installed without PT_DATA_CRYPT yet carries", problems[0])

    def test_a_host_that_did_not_answer_is_a_problem_beside_one_that_did(self):
        problems, notes = c.judge({"ubuntu@a": "MODE=plain\nRC=0\n", "ubuntu@b": ""})
        self.assertEqual(problems, ["ubuntu@b: no answer to the probe"])
        self.assertEqual(len(notes), 1)


class ProbeTests(unittest.TestCase):
    """The probe is shell that runs on a host; it must at least parse."""

    def test_the_probe_parses(self):
        r = subprocess.run(["bash", "-n"], input=c.PROBE, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_the_probe_only_reads(self):
        # No command that writes: matched as a command word, not inside a path (tmp.mount).
        for cmd in ("rm", "mkfs", "mkfs.xfs", "cryptsetup", "wipefs", "blkdiscard", "systemctl", "mount", "umount", "dd", "tee"):
            self.assertIsNone(re.search(rf"(?<![\w./-]){re.escape(cmd)}\s", c.PROBE), cmd)
        # The one cryptsetup the probe may reach is the script's read-only check.
        self.assertIn("setup-data-crypt.sh check 2>&1", c.PROBE)
        # Only fd redirections (2>/dev/null, 2>&1): no file is written.
        self.assertNotIn(">", c.PROBE.replace("2>/dev/null", "").replace("2>&1", ""))


class CheckTests(unittest.TestCase):
    def test_registered_as_a_light_correctness_check(self):
        chk = REGISTRY["hosts.data_crypt_contract"]
        self.assertEqual((chk.kind, chk.cost, chk.category), ("correctness", "light", "hosts"))

    def test_no_host_access_is_a_skip(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(Skip):
                c.data_crypt_contract(ctx_with({}))

    def test_every_host_is_probed_and_one_failing_contract_fails_the_check(self):
        ctx = ctx_with({"hosts_ssh": [{"host": "ubuntu@a", "key": "/k/a"}, {"host": "ubuntu@b", "key": "/k/b"}]})
        answers = {"ubuntu@a": CHECK_OK, "ubuntu@b": CHECK_BAD}
        seen = []

        def fake_ssh(host, key, cmd, timeout):
            seen.append(host)
            return subprocess.CompletedProcess([], 0, stdout=answers[host], stderr="")

        with mock.patch.object(c.gutil, "_ssh", side_effect=fake_ssh):
            with self.assertRaises(Fail) as e:
                c.data_crypt_contract(ctx)
        self.assertEqual(seen, ["ubuntu@a", "ubuntu@b"])
        self.assertIn("ubuntu@b", str(e.exception))
        self.assertNotIn("ubuntu@a:", str(e.exception))

    def test_all_hosts_answering_cleanly_passes_and_counts_the_encrypted_ones(self):
        ctx = ctx_with({"hosts_ssh": [{"host": "ubuntu@a", "key": "/k/a"}, {"host": "ubuntu@b", "key": "/k/b"}]})
        answers = {"ubuntu@a": CHECK_OK, "ubuntu@b": "MODE=plain\nRC=0\n"}
        with mock.patch.object(c.gutil, "_ssh", side_effect=lambda h, k, cmd, t: subprocess.CompletedProcess([], 0, stdout=answers[h], stderr="")):
            c.data_crypt_contract(ctx)
        self.assertEqual(ctx.metrics["hosts_encrypted"], 1)

    def test_no_host_answering_is_a_skip_not_a_pass(self):
        ctx = ctx_with({"hosts_ssh": [{"host": "ubuntu@a", "key": "/k/a"}]})
        with mock.patch.object(c.gutil, "_ssh", side_effect=lambda h, k, cmd, t: subprocess.CompletedProcess([], 255, stdout="", stderr="")):
            with self.assertRaises(Skip):
                c.data_crypt_contract(ctx)


if __name__ == "__main__":
    unittest.main()
