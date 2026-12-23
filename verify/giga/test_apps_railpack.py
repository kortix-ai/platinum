"""Offline oracles for apps.railpack_not_enrolled: which build branch a not-enrolled app took, read from its
deployment and build log, with and without nixpacks on the host. No API, no host."""
import contextlib
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_railpack as rp
from core import Fail

NIXPACKS_LOG = "clone ok\n Nixpacks v1.41.0 \n built\n"
RAILPACK_LOG = "clone ok\n│ Railpack 0.9 \nload build definition from railpack-plan.json\n"
NO_NIXPACKS_ERR = {"code": "build_failed", "step": "build",
                   "message": "no Dockerfile found in the repo and nixpacks is not installed on this host"}


class Apps:
    def __init__(self, end):
        self.end = end

    def create(self, source, **extra):
        return {"id": "app1", "url": "http://app1.localhost/", "deployment": {"id": "dep1"}}

    def ended(self, app, deployment):
        return dict(self.end, id=deployment, seq=1)


class Ctx:
    def __init__(self):
        self.metrics, self.notes = {}, []

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, s):
        self.notes.append(s)


def run(end, log, serves="1.0.0"):
    ctx, apps = Ctx(), Apps(end)
    with patch.object(rp, "apps_on", lambda c: contextlib.nullcontext(apps)), \
         patch.object(rp, "_log", lambda a, app, d: log), \
         patch.object(rp, "_serves", lambda a, app, name: serves):
        rp.railpack_not_enrolled(ctx)
    return ctx


class NotEnrolled(unittest.TestCase):
    def test_built_with_nixpacks_and_live_passes(self):
        ctx = run({"status": "live"}, NIXPACKS_LOG)
        self.assertEqual(ctx.metrics["nixpacks_on_host"], 1)

    def test_host_without_nixpacks_passes_on_the_branch_own_error(self):
        # The load lane (and prod hosts today): the nixpacks branch stops at its own error, Railpack never ran.
        ctx = run({"status": "failed", "error": NO_NIXPACKS_ERR}, "clone ok\n")
        self.assertEqual(ctx.metrics["nixpacks_on_host"], 0)
        self.assertIn("has no nixpacks", ctx.notes[0])

    def test_railpack_in_the_log_fails_even_when_live(self):
        with self.assertRaisesRegex(Fail, "reached Railpack"):
            run({"status": "live"}, RAILPACK_LOG)

    def test_railpack_in_the_log_fails_when_the_deploy_failed_too(self):
        with self.assertRaisesRegex(Fail, "reached Railpack"):
            run({"status": "failed", "error": NO_NIXPACKS_ERR}, RAILPACK_LOG)

    def test_live_without_nixpacks_in_its_log_fails(self):
        with self.assertRaisesRegex(Fail, "not built with nixpacks alone"):
            run({"status": "live"}, "clone ok\nsome other builder\n")

    def test_an_earlier_attempt_without_nixpacks_does_not_excuse_another_final_error(self):
        # A deploy retries: the log may hold attempt 1's "not installed" while the last attempt failed otherwise.
        with self.assertRaisesRegex(Fail, "ended failed: .*disk full"):
            run({"status": "failed", "error": {"code": "build_failed", "message": "disk full"}},
                "attempt 1: " + NO_NIXPACKS_ERR["message"] + "\n")

    def test_any_other_failure_fails(self):
        with self.assertRaisesRegex(Fail, "ended failed: .*disk full"):
            run({"status": "failed", "error": {"code": "build_failed", "message": "disk full"}}, "clone ok\n")


if __name__ == "__main__":
    unittest.main()
