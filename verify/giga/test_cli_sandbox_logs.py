"""Offline oracles for cli.sandbox_logs: the boot log the CLI prints is the API's, with or without the appended line."""
import contextlib
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_cli_sandbox_process as cp
from core import Fail


class Ctx:
    def __init__(self, append_rc, api, boot_exists_after=0):
        self.append_rc, self.api, self.metrics, self.notes = append_rc, api, {}, []
        self.boot_exists_after, self.checked_exists, self.appended_after = boot_exists_after, 0, None

    def exec(self, sid, cmd, check_rc=True, **kw):
        if cmd.startswith("test -e"):
            self.checked_exists += 1
            return "", 0 if self.checked_exists > self.boot_exists_after else 1, 5
        self.appended_after = self.checked_exists
        return "", self.append_rc, 5

    def req(self, method, path, body=None, **kw):
        return 200, self.api, 5

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, s):
        self.notes.append(s)


def run(append_rc, api, boot_out, boot_err="", boot_rc=0, boot_exists_after=0):
    ctx = Ctx(append_rc, api, boot_exists_after)

    def pt(*args, code=0):
        if args[:2] == ("logs", "sbx_1") and "--process" not in args:
            out = subprocess.CompletedProcess(args, boot_rc, boot_out, boot_err)
        elif "p_0000000000000000" in args:
            out = subprocess.CompletedProcess(args, 1, "", "not found")
        elif "--tail" in args:
            out = subprocess.CompletedProcess(args, 0, "two\n", "")
        else:
            out = subprocess.CompletedProcess(args, 0, "one\ntwo\n", "oops\n")
        if out.returncode != code:
            raise Fail(f"pt sandbox {args[0]} exited {out.returncode}, not {code}")
        return out

    with patch.object(cp.time, "sleep", lambda s: None), patch.object(cp, "_box", lambda c: "sbx_1"), patch.object(cp, "_pstart", lambda c, s, b: "p_1"), \
         patch.object(cp, "_pget", lambda c, s, h: {"running": False}), patch.object(cp, "_pt", lambda c: contextlib.nullcontext(pt)):
        cp.sandbox_logs(ctx)
    return ctx


class SandboxLogs(unittest.TestCase):
    def test_root_template_the_appended_line_is_printed(self):
        api = {"exists": True, "lines": ["boot", "from-boot"]}
        ctx = run(0, api, "boot\nfrom-boot\n")
        self.assertEqual(ctx.notes, [])

    def test_root_template_without_the_line_fails(self):
        with self.assertRaisesRegex(Fail, "lacks the line appended"):
            run(0, {"exists": True, "lines": ["boot"]}, "boot\n")

    def test_the_append_waits_for_the_init_to_open_the_boot_log(self):
        # The lane (2026-12-24): the init's `>/var/log/pt-app.log` wiped an append made right after running.
        ctx = run(0, {"exists": True, "lines": ["from-boot"]}, "from-boot\n", boot_exists_after=2)
        self.assertEqual(ctx.checked_exists, 3)

    def test_non_root_template_holds_the_cli_to_the_api_lines(self):
        # The load lane: /var/log/pt-app.log is root's, the process user has no sudo; the log is empty.
        ctx = run(1, {"exists": True, "lines": []}, "", "the app log is empty\n")
        self.assertIn("cannot write /var/log/pt-app.log", ctx.notes[0])

    def test_a_cli_that_prints_other_lines_than_the_api_fails(self):
        with self.assertRaisesRegex(Fail, "the API's boot log is"):
            run(1, {"exists": True, "lines": ["a", "b"]}, "a\n")

    def test_no_log_file_the_cli_says_missing_and_exits_1(self):
        run(1, {"exists": False, "lines": []}, "", "the app log file is missing in this sandbox (/var/log/pt-app.log)\n", boot_rc=1)

    def test_no_log_file_and_a_cli_that_exits_0_fails(self):
        with self.assertRaisesRegex(Fail, "exited 0, not 1"):
            run(1, {"exists": False, "lines": []}, "", "", boot_rc=0)


if __name__ == "__main__":
    unittest.main()
