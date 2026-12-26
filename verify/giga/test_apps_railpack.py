"""Offline oracles for the apps.railpack_* checks: what counts as built by Railpack, and when there is none to check.
No API, no host."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_railpack as rp
from core import Fail, Skip

RAILPACK_LOG = "clone ok\n\u2502 Railpack 0.46.2 \n#1 [internal] load build definition from railpack-plan.json\n"
NIXPACKS_LOG = "clone ok\n Nixpacks v1.41.0 \n built\n"


class Ctx:
    def __init__(self, hosts=()):
        self.hosts, self.metrics, self.t = list(hosts), {}, SimpleNamespace(meta={})

    def metric(self, k, v):
        self.metrics[k] = v

    def req(self, *_, **__):
        return 200, self.hosts, {}


class Apps:
    """An app whose release ends as told, or is live."""

    def __init__(self, ctx, answer, failed=None):
        self.ctx, self.answer, self.failed = ctx, answer, failed

    def live(self, app, deployment):
        if self.failed:
            raise Fail(f"deployment #1 ended failed: {self.failed}")

    def visit(self, app, path="/"):
        return 200, self.answer


def host(**metadata):
    return {"state": "ready", "metadata": metadata}


def built(log, answer="railpack-fixture node v22.1.0\n", failed=None):
    ctx = Ctx()
    with patch.object(rp, "_log", lambda *_: log):
        rp._built(Apps(ctx, answer, failed), {"id": "app1"}, "dep1", "node")
    return ctx


class Built(unittest.TestCase):
    def test_by_railpack_alone(self):
        self.assertEqual(built(RAILPACK_LOG).metrics, {"railpack_node_version": "v22.1.0"})

    def test_by_nixpacks_fails_although_it_answers(self):
        for log in (NIXPACKS_LOG, RAILPACK_LOG + NIXPACKS_LOG, "clone ok\nSTEP 1/2: FROM node\n"):
            with self.assertRaisesRegex(Fail, "not built by Railpack alone"):
                built(log)

    def test_a_host_that_only_says_it_can_fails(self):
        # The agent before it reaches for nixpacks, which no host has: never read as a target without Railpack.
        with self.assertRaisesRegex(Fail, "nixpacks is not installed"):
            built("clone ok\n", failed="no Dockerfile found in the repo and nixpacks is not installed on this host")


class NeedRailpack(unittest.TestCase):
    def need(self, *hosts):
        ctx = Ctx(hosts)
        with patch.object(rp, "_operator_key", lambda _: "k"):
            rp._need_railpack(ctx)
        return ctx.metrics

    def test_one_host_is_enough_while_a_fleet_is_rolled(self):
        self.assertEqual(self.need(host(), host(railpackV=1)), {"hosts_ready": 2, "hosts_with_railpack": 1})

    def test_none_skips(self):
        lost = {**host(railpackV=1), "state": "lost"}
        for hosts in ((), (host(),), (host(railpackV=0),), (host(railpackV=1, cordoned="true"),), (lost,),
                      ({**host(railpackV=1), "pool": "fast"},)):
            with self.assertRaisesRegex(Skip, "builds with Railpack"):
                self.need(*hosts)


if __name__ == "__main__":
    unittest.main()
