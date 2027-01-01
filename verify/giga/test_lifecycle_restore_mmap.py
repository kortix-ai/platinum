"""lifecycle.restore_mmap's parser and verdict, and the check run against a fake control plane and host."""
import contextlib
import subprocess
import sys
import unittest
from unittest.mock import patch

import checks_lifecycle_restore_mmap as s
from core import REGISTRY, Fail, Skip


class Ctx:
    def __init__(self, guest="ram=same disk=same\n"):
        self.guest, self.metrics, self.deleted = guest, {}, []

    def create(self, shape=None, **kw):
        return "sbx_7", 100

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        return self.guest, 0, 5

    def metric(self, k, v):
        self.metrics[k] = v

    @contextlib.contextmanager
    def cleanup_phase(self, **kw):
        yield

    def delete(self, sid):
        self.deleted.append(sid)

    me = {"userId": "u_1", "orgId": "org_A", "activeOrgId": "org_A", "activeOrg": {"id": "org_A", "name": "A"}}

    def req(self, method, path, body=None, **kw):
        assert (method, path) == ("GET", "/v1/me"), (method, path)
        return 200, self.me, 5


def run(ctx, host):
    def host_ssh(cmd, ctx=None, sid=None, **kw):
        if host is None:
            raise Skip("no host access")
        return host
    with patch.object(s.g, "host_ssh", host_ssh):
        REGISTRY["lifecycle.restore_mmap"].fn(ctx)


class Check(unittest.TestCase):
    def test_on_and_mapped_passes(self):
        ctx = Ctx()
        run(ctx, "[perf] sbx_7 restore-mmap on\nprivate=1\nfellback=0\nimage=/d/tpl/memory-ranges.org-org_A\nhas0017=1\n")
        self.assertEqual((ctx.metrics["restore_mmap_decision"], ctx.metrics["restore_mmap_mapped"]), ("on", 1))
        self.assertEqual(ctx.deleted, ["sbx_7"])

    def test_on_with_a_logged_fallback_passes(self):
        run(Ctx(), "[perf] sbx_7 restore-mmap on(populate)\nprivate=0\nfellback=1\n")

    def test_on_but_silent_fails(self):
        with self.assertRaisesRegex(Fail, "neither mapped"):
            run(Ctx(), "[perf] sbx_7 restore-mmap on\nprivate=0\nfellback=0\n")

    def test_off_or_no_line_must_not_map(self):
        run(Ctx(), "private=0\nfellback=0\n")
        run(Ctx(), "[perf] sbx_7 restore-mmap off(ch cannot)\nprivate=0\nfellback=0\n")
        with self.assertRaisesRegex(Fail, "did not ask"):
            run(Ctx(), "[perf] sbx_7 restore-mmap off(recording the wake-up list)\nprivate=1\nfellback=0\n")

    def test_no_host_access_judges_the_data_only(self):
        ctx = Ctx()
        run(ctx, None)
        self.assertEqual(ctx.metrics["host_view"], "none")

    def test_a_mapping_of_another_orgs_or_the_shared_image_fails(self):
        with self.assertRaisesRegex(Fail, "not the org's own image"):
            run(Ctx(), "[perf] sbx_7 restore-mmap on\nprivate=1\nfellback=0\nimage=/d/tpl/memory-ranges\nhas0017=1\n")
        with self.assertRaisesRegex(Fail, "not the org's own image"):
            run(Ctx(), "[perf] sbx_7 restore-mmap on\nprivate=1\nfellback=0\nimage=/d/tpl/memory-ranges.org-org_B\nhas0017=1\n")

    def test_a_mapping_with_no_org_from_v1_me_fails(self):
        ctx = Ctx()
        ctx.me = {"userId": "u_1"}
        with self.assertRaisesRegex(Fail, "named no org"):
            run(ctx, "[perf] sbx_7 restore-mmap on\nprivate=1\nfellback=0\nimage=/d/tpl/memory-ranges.org-org_A\nhas0017=1\n")

    def test_ch_cannot_while_ch_has_0017_fails(self):
        with self.assertRaisesRegex(Fail, "probe is broken"):
            run(Ctx(), "[perf] sbx_7 restore-mmap off(ch cannot)\nprivate=0\nfellback=0\nimage=\nhas0017=1\n")
        run(Ctx(), "[perf] sbx_7 restore-mmap off(ch cannot)\nprivate=0\nfellback=0\nimage=\nhas0017=0\n")

    def test_bad_guest_data_fails(self):
        with self.assertRaisesRegex(Fail, "did not read back"):
            run(Ctx(guest="ram=differ disk=same\n"), "private=0\nfellback=0\n")

    @unittest.skipUnless(sys.platform.startswith("linux"), "sha256sum, /dev/urandom")
    def test_the_guest_probe_prints_what_the_check_reads(self):
        cmd = s.guest_probe().replace("/dev/shm/.giga-rmmap", "/tmp/.giga-rmmap-t").replace("/root/.giga-rmmap", "/tmp/.giga-rmmap-u")
        out = subprocess.run(["sh", "-c", cmd], capture_output=True, text=True).stdout
        self.assertIn("ram=same disk=same", out)


if __name__ == "__main__":
    unittest.main()
