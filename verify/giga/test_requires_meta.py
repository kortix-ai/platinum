"""Check.requires_meta: db.global_breaker_recovers cuts a control plane's link to its global database, which only a
target set up for it has (a second address for the same database). Without meta.global_db_second_host the check is
not selected at all, so a release gate's destructive pass neither runs nor Skips it; with it, it is selected like
any other destructive check. Asking for it by name without the key is no valid run."""
import argparse
import unittest

import checks_db_global_breaker_recovers  # noqa: F401 — registers the check under test
import core
import giga
from core import REGISTRY, Target

CHECK = "db.global_breaker_recovers"
PLAIN = "test.requires_meta_plain_destructive"
# A local registry: the real one plus a destructive check that names no meta key (selected either way),
# so no other test in the process sees a fake check.
REG = {**REGISTRY, PLAIN: core.Check(id=PLAIN, fn=lambda ctx: None, category="meta", kind="correctness", cost="destructive")}


def _args(**kw):
    base = dict(only=None, category=None, check=None, exclude=None, match=None, cost=None)
    base.update(kw)
    return argparse.Namespace(**base)


def _target(meta):
    return Target(name="lane", api="http://127.0.0.1:9", key="k", allow=("light", "heavy", "destructive"), meta=meta)


class RequiresMeta(unittest.TestCase):
    def test_registered_destructive_serial(self):
        c = REGISTRY[CHECK]
        self.assertEqual(c.cost, "destructive")
        self.assertTrue(c.serial)
        self.assertEqual(c.requires_meta, ("global_db_second_host",))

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

    def test_every_other_check_declares_no_meta(self):
        self.assertEqual([c.id for c in REGISTRY.values() if c.requires_meta and c.id != CHECK], [])


if __name__ == "__main__":
    unittest.main()
