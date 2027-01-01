"""Offline oracles for apps.vms_on_different_hosts: what fails it, and where there is nothing to hold it to. No API, no host."""
import contextlib
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_vms as av
from core import Fail, Skip

ROOM = {"placementHealthy": True, "pool": "general", "gpuTotal": 0, "ramHeadroomMb": 64_000.0, "cpuTotal": 40, "cpuAllocated": 8,
        "diskTotalGb": 1000, "diskAllocatedGb": 100}
# Each is one thing that placement may refuse a host for, or comes close to it.
NO_ROOM = ({"placementHealthy": False}, {"pool": "fast"}, {"gpuTotal": 1}, {"ramHeadroomMb": 4096.0}, {"cpuAllocated": 38}, {"diskAllocatedGb": 600})


class Target:
    """A control plane that puts the VMs of an app on the hosts `placed`, one after the other. `then`: what the hosts are like once it did."""

    def __init__(self, *placed, hosts=None, then=None, kernels=None, failed=()):
        self.placed, self.hosts, self.then = list(placed), hosts or {"a": {}, "b": {}}, then or {}
        self.kernels, self.failed = kernels or {}, failed
        self.t, self.metrics, self.made, self.vms, self.n = SimpleNamespace(meta={}), {}, [], {}, 0

    def metric(self, k, v):
        self.metrics[k] = v

    def _boot(self):
        self.n += 1
        self.vms[f"sbx_{self.n}"] = self.placed.pop(0)

    def create(self, source, **with_):
        self.made.append(with_)
        for _ in range(with_["replicas"]):
            self._boot()
        return {"id": "app_1", "deployment": {"id": "dep_1"}}

    def live(self, app, deployment):
        pass

    def req(self, method, path, body=None, **_):
        if (method, path) == ("GET", "/internal/admin/capacity.json"):
            return 200, {"hosts": [{"id": h, **ROOM, **over, **(self.then.get(h, {}) if self.made else {})} for h, over in self.hosts.items()]}, 0
        del self.vms[path.removeprefix("/v1/sandboxes/")]
        self._boot()
        return 200, {}, 0

    def sql(self, _, q):
        if q.startswith("SELECT sandbox_id, state"):
            return [[vm, "serving"] for vm in self.vms]
        if q.startswith("SELECT s.host_id FROM app_vms"):
            return [[h] for h in self.vms.values()]
        if q.startswith("SELECT o.id FROM hosts"):
            mine = self.kernels.get(q.split("'")[1])
            return [[h] for h in self.hosts if self.kernels.get(h) == mine]
        return [list(f) for f in self.failed]

    def run(self):
        with patch.object(av, "_sql", self.sql), patch.object(av, "admin_token", lambda _: "k"), \
                patch.object(av, "apps_on", lambda _: contextlib.nullcontext(self)):
            av.vms_on_different_hosts(self)
        return self


class VmsApart(unittest.TestCase):
    def test_on_two_hosts_passes_also_after_one_is_lost(self):
        t = Target("a", "b", "a").run()
        self.assertEqual((t.made, sorted(t.vms), t.metrics), ([{"ram_mb": 512, "replicas": 2}], ["sbx_2", "sbx_3"], {"apps_hosts_with_room": 2}))

    def test_on_one_host_fails_and_names_the_one_that_had_room(self):
        with self.assertRaisesRegex(Fail, r"^after its first deploy its 2 VMs were on \['a'\], though \['b'\] had room$"):
            Target("a", "a").run()
        with self.assertRaisesRegex(Fail, r"^after one of them was lost its 2 VMs were on \['b'\], though \['a'\] had room$"):
            Target("a", "b", "b").run()

    def test_says_why_one_did_not_come_up_elsewhere(self):
        with self.assertRaisesRegex(Fail, r"\['b'\] had room; one on b did not come up: no such image$"):
            Target("a", "a", failed=[("b", "no such image")]).run()

    def test_skips_where_no_other_surely_had_room(self):
        for full in NO_ROOM:
            with self.subTest(full), self.assertRaisesRegex(Skip, "no other surely had room"):
                Target("a", "a", then={"b": full}).run()
        # Before and after: one that has room only now is not blamed for then.
        with self.assertRaisesRegex(Skip, "no other surely had room"):
            Target("a", "a", hosts={"a": {}, "b": {}, "c": NO_ROOM[0]}, then={"b": NO_ROOM[0], "c": ROOM}).run()

    def test_skips_where_the_image_cannot_run_on_the_other(self):
        with self.assertRaisesRegex(Skip, "no other surely had room"):
            Target("a", "a", kernels={"a": "6.8.0-88", "b": "6.8.0-90"}).run()

    def test_one_host_skips_before_anything_is_made(self):
        for hosts in ({"a": {}}, *({"a": {}, "b": full} for full in NO_ROOM)):
            t = Target(hosts=hosts)
            with self.subTest(hosts), self.assertRaisesRegex(Skip, r"^1 host\(s\) here surely have room"):
                t.run()
            self.assertEqual(t.made, [])


if __name__ == "__main__":
    unittest.main()
