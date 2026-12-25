"""Offline oracles for the CLI checks on a target whose API is plain http (the load lane) or has no Runners."""
import contextlib
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_cli_login as login
import checks_cli_runner_size as size
from core import Fail


def ctx_for(api):
    return SimpleNamespace(t=SimpleNamespace(api=api))


class WebStandIn(unittest.TestCase):
    def test_an_https_api_keeps_its_own_web_link(self):
        self.assertEqual(login.web_stand_in(ctx_for("https://api-dev.platinum.dev")), {})

    def test_a_plain_http_api_gets_an_https_web_url(self):
        # The lane's API: the CLI prints http links instead of opening them (browser.ts browserLink).
        for api in ("http://78.232.61.154:3000", "http://127.0.0.1:3000"):
            self.assertEqual(login.web_stand_in(ctx_for(api)), {"PLATINUM_WEB_URL": login.WEB_STAND_IN})
        self.assertTrue(login.WEB_STAND_IN.startswith("https://"))


OFF = (503, {"error": "Runners is not configured on this deployment", "code": "runners_unconfigured"}, 5)
SAYS = "✗ (503) Runners is not configured on this deployment [runners_unconfigured]\n"


class Ctx:
    def __init__(self, answer):
        self.answer, self.metrics, self.notes = answer, {}, []

    def req(self, method, path, body=None, **kw):
        return self.answer

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, s):
        self.notes.append(s)


def rightsize(answer, rc=1, stdout="", stderr=SAYS):
    ctx, calls = Ctx(answer), []

    def pt(*args, codes=(0,)):
        calls.append(args)
        if rc not in codes:
            raise Fail(f"pt runner {' '.join(args)} exited {rc}, not {codes}")
        return subprocess.CompletedProcess(args, rc, stdout, stderr)

    with patch.object(size, "pt_runner", lambda c: contextlib.nullcontext(pt)):
        size.runner_rightsize(ctx)
    return ctx, calls


class RightsizeRunnersOff(unittest.TestCase):
    def test_the_cli_names_the_reason_and_the_check_passes(self):
        ctx, calls = rightsize(OFF)
        self.assertEqual(calls, [("rightsize", "--days", "14")])
        self.assertEqual(ctx.metrics["cli_runner_rightsize_jobs"], 0)

    def test_a_cli_without_the_api_code_fails(self):
        with self.assertRaisesRegex(Fail, "does not say so"):
            rightsize(OFF, stderr="✗ something went wrong\n")

    def test_a_cli_that_exits_0_fails(self):
        with self.assertRaisesRegex(Fail, "exited 0"):
            rightsize(OFF, rc=0, stdout="JOB  CPU\n", stderr="")


if __name__ == "__main__":
    unittest.main()
