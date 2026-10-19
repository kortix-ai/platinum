"""Regressions for generator-owned lifecycle and tenant distribution boundaries."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import aggressors as ag
import core
import loadkit as lk
import loadmix as lm


class StopStormLifecycleTests(unittest.TestCase):
    def driver(self):
        c = SimpleNamespace(t=SimpleNamespace(meta={}))
        driver = ag.StopStorm(None, [c])
        driver.boxes = [(c, "sbx_a"), (c, "sbx_b")]
        driver.st = SimpleNamespace(
            stop_box=Mock(side_effect=lambda _c, sid: (sid, 1, 200, 123.0)),
            start_box=Mock(side_effect=lambda _c, sid: {"sid": sid, "ok": True, "code": 200}))
        return driver

    def test_failed_start_preserves_refusal_and_invalidates_before_next_dirty_exec(self):
        driver = self.driver()
        driver.st.start_box.side_effect = [
            {"sid": "sbx_a", "ok": True, "code": 200},
            {"sid": "sbx_b", "ok": False, "code": 503, "error": "host saturated"}]
        with patch.object(ag, "run", return_value=(200, 0, str(64 << 20))) as dirty:
            with self.assertRaisesRegex(core.Skip, "INVALID.*lifecycle incomplete"):
                driver.round()
        self.assertEqual(dirty.call_count, 2)
        self.assertEqual((driver.stats["ops"], driver.stats["ok"], driver.stats["shed"], driver.stats["errors"]),
                         (4, 3, 1, 0))
        evidence = driver.stats["generator_invalid"]["lifecycle_failed"]
        self.assertEqual(evidence["starts"][-1]["error"], "host saturated")
        self.assertEqual(len(evidence["stops"]), 2)

    def test_unconfirmed_stop_is_not_started_and_no_synthetic_409_is_counted(self):
        driver = self.driver()
        driver.st.stop_box.side_effect = [("sbx_a", 1, 503, 123.0), ("sbx_b", 2, 200, 123.0)]
        with patch.object(ag, "run", return_value=(200, 0, str(64 << 20))):
            with self.assertRaises(core.Skip):
                driver.round()
        driver.st.start_box.assert_called_once_with(driver.boxes[1][0], "sbx_b")
        self.assertEqual((driver.stats["ops"], driver.stats["shed"], driver.stats["errors"]), (3, 1, 0))

    def test_real_first_exec_failure_remains_product_error_alongside_invalidity(self):
        driver = self.driver()
        driver.st.start_box.side_effect = lambda _c, sid: {
            "sid": sid, "ok": False, "code": 200, "error": "first exec printed wrong bytes"}
        with patch.object(ag, "run", return_value=(200, 0, str(64 << 20))):
            with self.assertRaises(core.Skip):
                driver.round()
        self.assertEqual(driver.stats["errors"], 2)
        self.assertEqual(driver.stats["error_kinds"], {"first exec printed wrong bytes": 2})

    def test_complete_lifecycle_still_produces_full_verified_storm(self):
        driver = self.driver()
        with patch.object(ag, "run", return_value=(200, 0, str(64 << 20))):
            result = driver.round()
        self.assertEqual((result["ops"], result["ok"], result["errors"]), (4, 4, 0))
        self.assertEqual(driver.stats["dirty_memory_mb"], 128)
        self.assertNotIn("generator_invalid", driver.stats)


class PoolReplacementTests(unittest.TestCase):
    def pool(self):
        ctx = SimpleNamespace(run_id="offline", t=SimpleNamespace(meta={}))
        pool = lm.Pool(ctx, [SimpleNamespace()], remote_fraction=0, watch_snaps=False)
        old = lm.Box("sbx_old", pool.orgs[0])
        pool.boxes = [old]
        return pool, old

    def test_recreate_claims_existing_box_before_new_box_becomes_checkout_candidate(self):
        pool, old = self.pool()
        new = lm.Box("sbx_new", pool.orgs[0])

        def create():
            self.assertTrue(old.busy)
            pool.boxes.append(new)
            return {"op": "create", "ok": True, "code": 200, "ttfc_ms": 2}, new

        with patch.object(pool, "create", side_effect=create), \
             patch.object(pool, "delete", side_effect=pool.boxes.remove) as delete:
            result = lm.op_recreate(pool, 0, 0)
        delete.assert_called_once_with(old)
        self.assertEqual(pool.boxes, [new])
        self.assertTrue(result["ttfc_only"])

    def test_recreate_without_replaceable_box_is_harness_under_delivery_not_pool_growth(self):
        pool, old = self.pool()
        old.busy = True
        with patch.object(pool, "create") as create:
            result = lm.op_recreate(pool, 0, 0)
        create.assert_not_called()
        self.assertTrue(result["harness"])
        self.assertFalse(result["ok"])
        self.assertEqual(pool.boxes, [old])

    def test_failed_or_exceptional_create_releases_owned_old_box(self):
        for raises in (False, True):
            with self.subTest(raises=raises):
                pool, old = self.pool()
                with patch.object(pool, "create", side_effect=RuntimeError("driver failed") if raises else None,
                                  return_value=({"op": "create", "ok": False, "code": 503}, None)), \
                     patch.object(pool, "delete") as delete:
                    if raises:
                        with self.assertRaises(RuntimeError):
                            lm.op_recreate(pool, 0, 0)
                    else:
                        self.assertEqual(lm.op_recreate(pool, 0, 0)["code"], 503)
                self.assertFalse(old.busy)
                delete.assert_not_called()
                self.assertEqual(pool.boxes, [old])


class TenantFloodDistributionTests(unittest.TestCase):
    def test_every_fortieth_arrival_rotates_churn_without_harmonic_org_pinning(self):
        for nboxes in (2, 8, 16):
            with self.subTest(nboxes=nboxes):
                orgs = [SimpleNamespace() for _ in range(nboxes)]
                driver = ag.TenantFlood(None, orgs)
                driver.boxes = [(c, f"sbx_{i}") for i, c in enumerate(orgs)]
                churn_orgs = []

                def create(c, **_kwargs):
                    churn_orgs.append(c)
                    return None, 503, "host saturated"

                def arrivals(loop):
                    rows = []
                    for i in range(80 * nboxes):
                        result = loop.fn(i, float(i))
                        rows.append(lk._row(result, i, float(i), float(i), float(i) + 0.01))
                    return rows

                with patch.object(lk.OpenLoop, "run", arrivals), \
                     patch.object(ag, "mk", side_effect=create), \
                     patch.object(ag, "run", return_value=(200, 0, "f\n")):
                    result = driver.round()
                self.assertEqual([id(c) for c in churn_orgs], [id(c) for c in orgs] * 2)
                self.assertEqual(result["ops"], 80 * nboxes)
                self.assertEqual(result["shed"], 2 * nboxes)
                self.assertEqual(result["errors"], 0)


if __name__ == "__main__":
    unittest.main()
