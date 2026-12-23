"""Offline oracles for create.template_lookup_burst: what a cold burst's creates ran on, and the flag put back."""
import itertools
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_template_lookup as tl
from core import Fail, Skip


class Ctx:
    def __init__(self, keyfile, ran_on=("tpl_A",) * tl.BURST, name="kortix-twin", flag_old=None):
        self.t = SimpleNamespace(template="kortix-twin", meta={"admin_key_file": keyfile})
        self.ran_on, self.name, self.flag_old = list(ran_on), name, flag_old
        self.ids = itertools.count(1)
        self.flag, self.metrics, self.config_calls = flag_old, {}, []

    def create(self):
        return f"sbx_{next(self.ids)}", 100

    def metric(self, k, v):
        self.metrics[k] = v

    def req(self, method, path, body=None, **kw):
        if path.startswith("/internal/admin/config/"):
            self.config_calls.append((method, body))
            old, self.flag = self.flag, (body or {}).get("value") if method == "PUT" else None
            return 200, {"ok": True, "old": old}, 5
        if path.startswith("/v1/sandboxes/"):
            i = int(path.rsplit("_", 1)[1]) - 1
            return 200, {"id": path.rsplit("/", 1)[1], "template_id": self.ran_on[i]}, 5
        if path.startswith("/v1/templates/"):
            tid = path.rsplit("/", 1)[1]
            return 200, {"id": tid, "name": self.name if tid == "tpl_A" else "something-else"}, 5
        return 404, {}, 5


class Burst(unittest.TestCase):
    def setUp(self):
        self.key = tempfile.NamedTemporaryFile("w", delete=False)
        self.key.write("pt_admin_test"); self.key.close()
        patcher = patch.object(tl, "request_pause", lambda ctx, s: None)
        patcher.start(); self.addCleanup(patcher.stop)

    def test_every_create_on_the_named_template_passes_and_the_flag_goes_back_off(self):
        ctx = Ctx(self.key.name)
        tl.template_lookup_burst(ctx)
        self.assertEqual(ctx.metrics["template_lookup_burst_creates"], tl.BURST)
        self.assertEqual(ctx.config_calls[0], ("PUT", {"value": True}))
        self.assertEqual(ctx.config_calls[-1], ("DELETE", None))
        self.assertIsNone(ctx.flag)

    def test_a_flag_that_was_on_stays_on(self):
        ctx = Ctx(self.key.name, flag_old=True)
        tl.template_lookup_burst(ctx)
        self.assertEqual(ctx.config_calls[-1], ("PUT", {"value": True}))

    def test_a_create_on_another_template_fails_and_still_puts_the_flag_back(self):
        ctx = Ctx(self.key.name, ran_on=["tpl_A"] * (tl.BURST - 1) + ["tpl_B"])
        with self.assertRaisesRegex(Fail, "not one template"):
            tl.template_lookup_burst(ctx)
        self.assertIsNone(ctx.flag)

    def test_a_burst_on_a_template_with_another_name_fails(self):
        ctx = Ctx(self.key.name, name="not-the-one-asked")
        with self.assertRaisesRegex(Fail, "ran on 'not-the-one-asked'"):
            tl.template_lookup_burst(ctx)

    def test_a_create_without_a_template_fails(self):
        ctx = Ctx(self.key.name, ran_on=[None] * tl.BURST)
        with self.assertRaisesRegex(Fail, "not one template"):
            tl.template_lookup_burst(ctx)

    def test_no_operator_key_skips(self):
        with self.assertRaises(Skip):
            tl.template_lookup_burst(Ctx("/nonexistent/key"))


if __name__ == "__main__":
    unittest.main()
