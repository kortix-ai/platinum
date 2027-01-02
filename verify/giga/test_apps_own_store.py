"""Offline oracles for apps.build_own_store: which disk counts as a build's own store, and that nothing it started stays.
No API, no host."""
import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_own_store as own
from core import Fail

STEP = "STEP 2/2: RUN echo \"own-store-fixture: a step's disk is $(($(stat -f -c '%b*%S/1024' /))) KiB\"\n"


def log(gib):
    return f"{STEP}own-store-fixture: a step's disk is {int(gib * 1024 ** 2)} KiB\nCOMMIT\n"


class Ctx:
    """A target on which each build ends as told: its state and its log."""

    def __init__(self, git, folder):
        self.t = SimpleNamespace(name="dev", api="https://cp.example")
        self.ends, self.names, self.gone, self.asked, self.metrics = {"tpl_git": git, "tpl_folder": folder}, {}, [], [], {}

    def metric(self, k, v):
        self.metrics[k] = v

    def req(self, method, path, *_, **__):
        self.asked.append(f"{method} {path}")
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_1"}, {}
        if path.startswith("/v1/templates?name="):
            tid = self.names.get(path.split("=")[1])
            return 200, [{"id": tid, "state": self.ends[tid][0]}] if tid else [], {}
        return 200, {"buildLogs": self.ends.get(path.split("/")[3], ("", ""))[1]}, {}


def run(git=("ready", log(62.7)), folder=("ready", log(62.7)), refuses=None, host=()):
    ctx = Ctx(git, folder)

    def copy(_ctx, _standin, _drive, builds, **_):
        for path, body in builds:
            if path == refuses:
                raise Fail(f"the copy of the control plane: {path} answered 503 unavailable")
            ctx.names[body["name"]] = {"/from-git": "tpl_git", "/from-build": "tpl_folder"}[path]
        return {"/from-git": "tpl_git", "/from-build": "tpl_folder"}

    with patch.multiple(own, apps_on=lambda _: nullcontext(), need_hosts=lambda *_: [{"metadata": {"ownStoreV": 1, **dict(host)}}], with_copy=copy, _folder=lambda *_: {"context_s3_key": "k"},
                        wait_template=lambda c, t, _: c.ends[t][0], drop_template=lambda c, t: c.gone.append(t)):
        try:
            own.build_own_store(ctx)
        except Fail as e:
            return ctx, str(e)
    return ctx, None


class OwnStore(unittest.TestCase):
    def test_both_on_a_disk_of_the_stores_size(self):
        ctx, failed = run()
        self.assertEqual((failed, ctx.metrics, ctx.gone), (None, {"builds_in_own_store": 2}, ["tpl_git", "tpl_folder"]))

    def test_the_hosts_disk_is_not_one(self):
        for gib in (1757.4, 64.1, 40.0):
            ctx, failed = run(folder=("ready", log(gib)))
            self.assertIn(f"disks of [62.7, {gib}] GiB", failed)
            self.assertEqual((ctx.metrics, ctx.gone), ({"builds_in_own_store": 1}, ["tpl_git", "tpl_folder"]))

    def test_on_a_host_that_builds_in_vms_it_is_the_vms_disk(self):
        vm = {"vmBuildV": 1}
        self.assertIsNone(run(folder=("ready", log(251.0)), host=vm)[1])
        self.assertIn("a store of a build's own has 64 to 256", run(folder=("ready", log(1757.4)), host=vm)[1])

    def test_the_command_in_the_log_is_not_its_answer(self):
        self.assertIn("no step of the build said how large", run(git=("ready", STEP))[1])

    def test_a_failed_build_says_why(self):
        ctx, failed = run(git=("failed", "[build failed] The host that took this build has no room for it"))
        self.assertRegex(failed, "^the build ended failed: .*has no room for it")
        self.assertEqual(ctx.gone, ["tpl_git", "tpl_folder"])

    def test_nothing_stays_of_a_run_that_stops_half_way(self):
        ctx, failed = run(git=("building", ""), refuses="/from-build")
        self.assertIn("/from-build answered 503 unavailable", failed)
        self.assertEqual(ctx.gone, ["tpl_git"])
        self.assertIn("POST /v1/templates/tpl_git/cancel", ctx.asked)


if __name__ == "__main__":
    unittest.main()
