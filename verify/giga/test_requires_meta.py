"""Check.requires_meta: a check that only a target set up for it can run names the target meta keys it needs. Without
them the check is not selected at all, so a release gate's pass neither runs nor Skips it; with them, it is selected
like any other check. No registered check uses it today: db.global_breaker_recovers, its first user, now brings
what it needs (a copy of the control plane with a global database of its own, cp_copy.py) and runs on every target
with a CP shell. A check that is never selected proves nothing on a release gate, so a new user must be a deliberate
choice: the last test says so."""
import argparse
import unittest

import checks_db_global_breaker_recovers  # noqa: F401 — registers it, so the last test sees it
import core
import giga
from core import REGISTRY, Target

CHECK = "test.requires_meta_needs_second_host"
PLAIN = "test.requires_meta_plain_destructive"
# A local registry: the real one plus a destructive check that needs a meta key and one that names none (selected
# either way), so no other test in the process sees a fake check.
REG = {**REGISTRY,
       CHECK: core.Check(id=CHECK, fn=lambda ctx: None, category="integrity", kind="correctness", cost="destructive",
                         serial=True, requires_meta=("global_db_second_host",)),
       PLAIN: core.Check(id=PLAIN, fn=lambda ctx: None, category="meta", kind="correctness", cost="destructive")}


def _args(**kw):
    base = dict(only=None, category=None, check=None, exclude=None, match=None, cost=None)
    base.update(kw)
    return argparse.Namespace(**base)


def _target(meta):
    return Target(name="lane", api="http://127.0.0.1:9", key="k", allow=("light", "heavy", "destructive"), meta=meta)


class RequiresMeta(unittest.TestCase):
    def test_breaker_check_needs_no_meta(self):
        c = REGISTRY["db.global_breaker_recovers"]
        self.assertEqual((c.cost, c.serial, c.requires_meta), ("heavy", True, ()))
        ids = {c.id for c in giga.select(REG, _args(cost="heavy"), _target({"cp_ssh": {"host": "root@x"}}))}
        self.assertIn("db.global_breaker_recovers", ids)

    def test_not_selected_without_the_meta_key(self):
        ids = {c.id for c in giga.select(REG, _args(cost="destructive"), _target({"cp_ssh": {"host": "root@x"}}))}
        self.assertNotIn(CHECK, ids)
        self.assertIn(PLAIN, ids)   # other destructive checks are still selected

    def test_selected_with_the_meta_key(self):
        ids = {c.id for c in giga.select(REG, _args(cost="destructive"),
                                         _target({"global_db_second_host": "127.0.0.2"}))}
        self.assertIn(CHECK, ids)
        self.assertIn(PLAIN, ids)

    def test_a_catalog_plan_without_meta_does_not_crash(self):
        plan = type("CatalogPlan", (), {"allow": ("light", "heavy", "destructive")})()
        ids = {c.id for c in giga.select(REG, _args(), plan)}
        self.assertNotIn(CHECK, ids)

    def test_no_registered_check_declares_meta(self):
        self.assertEqual([c.id for c in REGISTRY.values() if c.requires_meta], [])


if __name__ == "__main__":
    unittest.main()
