"""placement.gpu_hosts_last against a fake API: what fails it, and what it says without a GPU host."""
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, __import__("os").path.dirname(__file__))
import checks_gpu_hosts_last as gl  # noqa: E402
from core import Fail  # noqa: E402


class FakeCtx:
    def __init__(self, lands_on, gpu_limit=100_000, gpu_total=2, cpu_headroom=100_000):
        f = tempfile.NamedTemporaryFile("w", suffix=".key", delete=False)
        f.write("k")
        f.close()
        self.t = SimpleNamespace(meta={"admin_key_file": f.name})
        self.lands_on, self.metrics, self.notes, self.n = lands_on, {}, [], 0
        cap = {"pool": "general", "placementHealthy": True, "cpuTotal": 128, "cpuAllocated": 0, "ramTotalMb": 100_000}
        self.hosts = [{"id": "cpu", "gpu_total": 0}, {"id": "gpu", "gpu_total": gpu_total}]
        self.cap = [{**cap, "id": "cpu", "ramLimitMb": 130_000, "ramHeadroomMb": cpu_headroom},
                    {**cap, "id": "gpu", "ramLimitMb": gpu_limit, "ramHeadroomMb": gpu_limit}]

    def create_body(self, **kw):
        return {"cpu": 1, "ram_mb": 1024, **kw}

    def reserve(self):
        pass

    def adopt(self, sid):
        pass

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, m):
        self.notes.append(m)

    def req(self, method, path, body=None, **kw):
        if method == "POST":
            self.n += 1
            return 202, {"id": f"sbx_{self.n}", "host_id": self.lands_on}, 1.0
        return 200, self.hosts if path == "/v1/admin/hosts" else {"hosts": self.cap}, 1.0


class GpuHostsLast(unittest.TestCase):
    def test_creates_on_the_cpu_host_and_raw_ram_pass(self):
        ctx = FakeCtx("cpu")
        gl.gpu_hosts_last(ctx)
        self.assertEqual((ctx.metrics["creates_on_gpu_hosts"], ctx.metrics["gpu_hosts_over_raw_ram"]), (0, 0))

    def test_a_create_on_the_gpu_host_fails(self):
        with self.assertRaisesRegex(Fail, "5 of 5 plain creates landed on a GPU host"):
            gl.gpu_hosts_last(FakeCtx("gpu"))

    def test_overcommitted_ram_on_the_gpu_host_fails(self):
        with self.assertRaisesRegex(Fail, "sell more RAM than they have"):
            gl.gpu_hosts_last(FakeCtx("cpu", gpu_limit=130_000))

    def test_with_every_cpu_host_full_the_gpu_host_may_take_them(self):
        ctx = FakeCtx("gpu", cpu_headroom=1024)
        gl.gpu_hosts_last(ctx)
        self.assertIn("proves nothing", ctx.notes[0])

    def test_without_a_gpu_host_it_says_what_it_did_not_prove(self):
        ctx = FakeCtx("cpu", gpu_total=0)
        gl.gpu_hosts_last(ctx)
        self.assertEqual(ctx.metrics["gpu_hosts"], 0)
        self.assertIn("no GPU host on this target", ctx.notes[0])


if __name__ == "__main__":
    unittest.main()
