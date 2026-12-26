"""hosts.gpu_install_command against a fake API: what it asserts, and that every token is revoked."""
import sys
import tempfile
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, __import__("os").path.dirname(__file__))
import checks_gpu_install as gi  # noqa: E402
from core import Fail  # noqa: E402

SCRIPT = f'if [ "$PT_ARG" = --gpu ]; then PT_GPU_PREP=1; fi\n{gi.PREP}\n{gi.SCRUB}\n'


class FakeCtx:
    def __init__(self, knows_gpu=True, refuses=True):
        with tempfile.NamedTemporaryFile("w", suffix=".key", delete=False) as f:
            f.write("k")
        self.t = SimpleNamespace(api="http://api", meta={"admin_key_file": f.name})
        self.knows_gpu, self.refuses, self.metrics, self.live, self.n = knows_gpu, refuses, {}, set(), 0
        self.cleanup_phase = nullcontext

    def metric(self, k, v):
        self.metrics[k] = v

    def req(self, method, path, body=None, headers=None):
        if method == "DELETE":
            self.live.discard(path.rsplit("/", 1)[1])
            return 200, {}, 1.0
        if self.refuses and any(all(body.get(k) == v for k, v in bad.items()) for bad in gi.REFUSED):
            return 400, {"error": "region"}, 1.0
        self.n += 1
        self.live.add(f"htok_{self.n}")
        opt = " --gpu" if self.knows_gpu and body.get("gpu") else ""
        zone = "" if "'" in str(body) and "zone" not in body else f" {body.get('zone', body['region'])}"
        cmd = f"curl -fsSL -H 'Authorization: Bearer s' http://api/install.sh | sudo bash -s -- s http://api eu-west{zone}{opt}"
        return 201, {"id": f"htok_{self.n}", "token_returned_once": "s", "install_command": cmd}, 1.0


class GpuInstall(unittest.TestCase):
    def run_check(self, ctx, script=SCRIPT):
        with mock.patch.object(gi, "_installer", return_value=(200, script)):
            gi.gpu_install_command(ctx)

    def test_passes_and_revokes_every_token(self):
        ctx = FakeCtx()
        self.run_check(ctx)
        self.assertEqual((ctx.n, ctx.live), (2, set()))
        self.assertEqual((ctx.metrics["installer_runs_gpu_prep"], ctx.metrics["installer_builds_gpu_scrub_image"]), (1, 1))

    def test_an_installer_that_builds_no_scrub_image_fails(self):
        with self.assertRaisesRegex(Fail, "would quarantine every GPU"):
            self.run_check(FakeCtx(), SCRIPT.replace(gi.SCRUB, ""))

    def test_an_api_that_ignores_gpu_fails_and_still_revokes(self):
        ctx = FakeCtx(knows_gpu=False)
        with self.assertRaisesRegex(Fail, "wanted region, zone and --gpu"):
            self.run_check(ctx)
        self.assertEqual(ctx.live, set())

    def test_an_option_as_a_zone_fails(self):
        ctx = FakeCtx(refuses=False)
        with self.assertRaisesRegex(Fail, "5 of 5 region or zone values"):
            self.run_check(ctx)
        self.assertEqual(ctx.live, set())

    def test_an_installer_without_the_prep_fails_without_quoting_it(self):
        with self.assertRaises(Fail) as e:
            self.run_check(FakeCtx(), "SECRET=hunter2")
        self.assertIn("does not run the GPU prep", str(e.exception))
        self.assertNotIn("hunter2", str(e.exception))


if __name__ == "__main__":
    unittest.main()
