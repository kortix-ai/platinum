"""Direct creation recipe budgets; real loopback resources, not live certification."""
import json
import threading
import unittest

import checks_concurrency as concurrency
import checks_lifecycle as lifecycle
import checks_load as load
from core import Ctx, Skip, Target
from test_dynamic_cases import LocalPlatform


class DirectCreationBudgetTests(unittest.TestCase):
    def setUp(self):
        self.platform = LocalPlatform()
        self.platform.root = "/root/raw-recipe-budget"
        self.addCleanup(self.platform.close)
        self.backend = threading.Lock()
        self.dispatch = self.platform.dispatch

        def dispatch(method, url, data):
            with self.backend:
                return self.dispatch(method, url, data)

        self.platform.dispatch = dispatch
        self.contexts = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for ctx in self.contexts:
            for sid in list(ctx.sandboxes):
                self.assertIn(ctx.delete(sid), (204, 404))
            ctx.sandboxes.clear()
        self.assertFalse(self.platform.disks)
        self.assertFalse(self.platform.snaps)

    def context(self, *, cap=40, run_cap=None, target=None):
        target = target or Target("offline", f"http://127.0.0.1:{self.platform.server.server_port}",
                                  "not-a-credential", budget_sandboxes=cap, run_budget=run_cap)
        ctx = Ctx(target, f"raw-recipe-{len(self.contexts)}")
        self.contexts.append(ctx)
        return ctx

    def call(self, recipe, ctx):
        if recipe == "load":
            return load.create_ttfc(ctx, self.backend, shape=ctx.t.shape, template=ctx.t.template)
        if recipe == "wait":
            return lifecycle.create_wait_running(ctx)
        return concurrency.burst_20(ctx)

    def assert_budget_blocked(self, recipe, ctx):
        if recipe == "load":
            result = self.call(recipe, ctx)
            self.assertEqual(result["outcome"], "budget")
            self.assertIsNone(result["sid"])
        else:
            with self.assertRaises(Skip):
                self.call(recipe, ctx)

    def test_explicit_zero_run_budget_prevents_every_direct_recipe_from_allocating(self):
        for recipe in ("load", "wait", "burst"):
            with self.subTest(recipe=recipe):
                ctx = self.context(run_cap=0)
                before = len(self.platform.traces)
                try:
                    self.assert_budget_blocked(recipe, ctx)
                    self.assertEqual(self.platform.traces[before:], [])
                    self.assertFalse(self.platform.disks)
                    self.assertEqual(ctx.t.run_created, 0)
                finally:
                    self.cleanup()

    def test_twenty_create_burst_is_not_silently_shortened_to_remaining_budget(self):
        ctx = self.context(cap=19)
        self.assert_budget_blocked("burst", ctx)
        self.assertFalse(self.platform.traces)
        self.assertFalse(self.platform.disks)
        self.assertEqual(ctx.t.run_created, 0)

    def test_load_contexts_share_cumulative_run_budget_even_after_owned_delete(self):
        first = self.context(run_cap=1)
        created = self.call("load", first)
        self.assertEqual(created["outcome"], "ok")
        self.assertEqual(set(self.platform.disks), {created["sid"]})
        self.assertEqual(first.delete(created["sid"]), 204)
        second = self.context(target=first.t)
        before = len(self.platform.traces)
        self.assert_budget_blocked("load", second)
        self.assertEqual(self.platform.traces[before:], [])
        self.assertFalse(self.platform.disks)
        self.assertEqual(first.t.run_created, 1)

    def test_admitted_recipes_keep_their_complete_allocation_and_owned_cleanup(self):
        for recipe, expected in (("load", 1), ("wait", 1), ("burst", 20)):
            with self.subTest(recipe=recipe):
                ctx = self.context(cap=expected, run_cap=expected)
                try:
                    result = self.call(recipe, ctx)
                    if recipe == "load":
                        self.assertEqual(result["outcome"], "ok")
                    self.assertEqual(len(self.platform.disks), expected)
                    self.assertEqual(set(ctx.sandboxes), set(self.platform.disks))
                    self.assertEqual(ctx.created, expected)
                    self.assertEqual(ctx.t.run_created, expected)
                finally:
                    self.cleanup()

    def test_full_burst_retains_real_admissions_and_terminal_rate_refusals(self):
        ctx = self.context(cap=20, run_cap=20)
        attempts = []

        def dispatch(method, url, data):
            with self.backend:
                if method == "POST" and url == "/v1/sandboxes":
                    attempts.append(json.loads(data))
                    if len(attempts) > 8:
                        return 429, {"code": "rate_limited"}, {}
                return self.dispatch(method, url, data)

        self.platform.dispatch = dispatch
        self.call("burst", ctx)
        self.assertEqual(len(attempts), 20)
        self.assertEqual(ctx.metrics["admitted"], 8)
        self.assertEqual(ctx.metrics["refused"], 12)
        self.assertEqual(len(self.platform.disks), 8)
        self.assertEqual(set(ctx.sandboxes), set(self.platform.disks))
        self.assertEqual(ctx.created, 8)
        self.assertEqual(ctx.t.run_created, 20)


if __name__ == "__main__":
    unittest.main()
