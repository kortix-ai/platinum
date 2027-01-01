"""Regressions for generator-owned lifecycle and tenant distribution boundaries."""
from contextlib import ExitStack
from pathlib import Path
import shlex
import sqlite3
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import aggressors as ag
import chaos
import checks_load_storms as storms
import core
import loadkit as lk
import loadmix as lm


class ResumeStormLifecycleTests(unittest.TestCase):
    def driver(self, remote=False):
        c = SimpleNamespace(t=SimpleNamespace(meta={}))
        driver = ag.ResumeStorm(c, [c])
        driver.armed = {sid: (c, "a" * 64, "123") for sid in ("sbx_a", "sbx_b")}
        driver.k, driver.remote_ok = int(remote), remote
        driver.st = SimpleNamespace(
            stop_box=Mock(side_effect=lambda _c, sid: (sid, 1, 200, 123.0)),
            start_box=Mock(side_effect=lambda _c, sid: {"sid": sid, "ok": True, "code": 200}),
            published=Mock(return_value=({"sbx_a": (124.0, 1), "sbx_b": (124.0, 1)}, set())),
            evict=Mock())
        return driver

    def test_failed_or_unconfirmed_stop_invalidates_the_entire_resume_burst(self):
        for code in (500, -1, 429, 503):
            with self.subTest(code=code):
                driver = self.driver(remote=True)
                driver.st.stop_box.side_effect = lambda _c, sid: (
                    sid, 1, code if sid == "sbx_a" else 200, 123.0)
                with patch.object(lk, "host_now", return_value="fixture"), \
                     patch.object(lk, "verify_state") as verify:
                    with self.assertRaises(core.Skip):
                        driver.round()
                self.assertEqual(driver.stats["ok"], 0)
                self.assertEqual(driver.stats["errors"], int(code not in (429, 503)))
                self.assertEqual(driver.stats["shed"], int(code in (429, 503)))
                self.assertTrue(driver.stats["generator_invalid"])
                driver.st.published.assert_not_called()
                driver.st.evict.assert_not_called()
                driver.st.start_box.assert_not_called()
                verify.assert_not_called()

    def test_partial_or_failed_publication_cannot_become_a_local_remote_success(self):
        for done, failed in (
            ({"sbx_a": (124.0, 1)}, set()),
            ({"sbx_a": (124.0, 1), "sbx_b": (124.0, 1)}, {"sbx_a"}),
        ):
            with self.subTest(done=done, failed=failed):
                driver = self.driver(remote=True)
                driver.st.published.return_value = done, failed
                with patch.object(lk, "host_now", return_value="fixture"), \
                     patch.object(lk, "verify_state") as verify:
                    with self.assertRaises(core.Skip):
                        driver.round()
                self.assertEqual((driver.stats["ok"], driver.stats["errors"]), (0, 0))
                self.assertTrue(driver.stats["generator_invalid"])
                self.assertFalse(driver.stats.get("state_lost"))
                driver.st.evict.assert_not_called()
                driver.st.start_box.assert_not_called()
                verify.assert_not_called()

    def test_complete_local_and_remote_bursts_keep_the_full_resume_workload(self):
        for remote in (False, True):
            with self.subTest(remote=remote):
                driver = self.driver(remote=remote)
                driver.st.stop_box.side_effect = lambda _c, sid: (
                    sid, 1, 202 if sid == "sbx_a" else 200, 123.0)
                with patch.object(lk, "host_now", return_value="fixture"), \
                     patch.object(lk, "verify_state", return_value=0):
                    result = driver.round()
                self.assertEqual((result["ops"], result["ok"], result["errors"]), (2, 2, 0))
                self.assertEqual(result["remote"], remote)
                self.assertEqual(result["unpublished"], 0)
                self.assertNotIn("generator_invalid", driver.stats)


class PublicationAuthorityTests(unittest.TestCase):
    def test_partial_or_failed_upload_is_terminal_for_this_observation_window(self):
        complete = "snap → S3 elapsed=1ms rootfs=1KiB mem=1KiB"
        for failure in ("snap→S3 partial", "snap→S3 failed",
                        "snap → S3 elapsed=1ms rootfs=1KiB mem=0B"):
            for messages in ((failure, complete), (complete, failure)):
                with self.subTest(messages=messages):
                    journal = "\n".join(
                        f"2026-10-26T12:00:0{i}.000000+00:00 sandbox sbx_a {message}"
                        for i, message in enumerate(messages))
                    with patch.object(lk, "host_run_all", return_value=journal):
                        done, failed = storms.published(None, ["sbx_a"], "fixture", timeout=1)
                    self.assertEqual(done, {})
                    self.assertEqual(failed, {"sbx_a"})

    def test_complete_nonempty_upload_remains_available_as_eviction_evidence(self):
        journal = ("2026-10-26T12:00:01.000000+00:00 sandbox sbx_a "
                   "snap → S3 elapsed=1ms rootfs=1KiB mem=1KiB")
        with patch.object(lk, "host_run_all", return_value=journal):
            done, failed = storms.published(None, ["sbx_a"], "fixture", timeout=1)
        self.assertEqual(set(done), {"sbx_a"})
        self.assertEqual(failed, set())


class EvictionAcknowledgementTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="offline-eviction-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.vms, self.uploads = self.root / "vms", self.root / "snap-upload"
        self.sids = ["sbx_a", "sbx_b", "sbx_c", "sbx_d"]
        self.copies = []
        for sid in self.sids:
            for directory in (self.vms / sid / "stop-snap", self.uploads / sid):
                directory.mkdir(parents=True)
                copy = directory / "memory"
                copy.write_bytes(b"last local snapshot copy")
                self.copies.append(copy)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE sandboxes (id TEXT PRIMARY KEY, stopped_at TEXT, "
                        "snap_refs_uploaded_at TEXT, snap_capture_token TEXT, snap_refs_capture_token TEXT)")
        self.db.executemany("INSERT INTO sandboxes (id, stopped_at, snap_refs_uploaded_at) VALUES (?, ?, ?)", [
            (sid, "2026-10-27T01:00:00Z", "2026-10-27T01:00:01Z") for sid in self.sids])
        self.ctx = SimpleNamespace(
            t=core.Target(name="offline", api="https://unit.invalid", key="unused"), note=lambda message: None)

    def evict(self, db_access=True):
        def query(context, sql, timeout=30):
            # Execute the actual aggregate predicate; only the psql boolean
            # encoding is adapted. PostgreSQL is exercised by the real smoke.
            return [["t" if row[0] else "f"] for row in self.db.execute(sql).fetchall()]

        def remove(context, command, timeout=120):
            args = shlex.split(command)
            self.assertEqual(args[:4], ["sudo", "-n", "rm", "-rf"])
            paths = []
            for raw in args[4:]:
                prefix = "/var/platinum/data/snap-upload/"
                path = self.uploads / raw[len(prefix):] if raw.startswith(prefix) else Path(raw)
                self.assertTrue(path.resolve().is_relative_to(self.root.resolve()), "nonfixture deletion")
                paths.append(str(path))
            subprocess.run(["rm", "-rf", *paths], check=True, timeout=10)
            return ""

        clock = iter(range(0, 100000, 100))
        with ExitStack() as stack:
            stack.enter_context(patch.object(storms, "VMS", str(self.vms)))
            stack.enter_context(patch.object(lk, "host_run_all", side_effect=remove))
            stack.enter_context(patch.object(lm.time, "time", side_effect=lambda: next(clock)))
            stack.enter_context(patch.object(lm.time, "sleep", return_value=None))
            if db_access:
                stack.enter_context(patch.object(chaos, "db", side_effect=query))
            storms.evict(self.ctx, self.sids, proven={sid: (1, 1) for sid in self.sids})

    def assert_local_copies_untouched(self):
        self.assertEqual([p.read_bytes() for p in self.copies], [b"last local snapshot copy"] * len(self.copies))

    def test_one_unacknowledged_box_prevents_any_batch_eviction(self):
        self.db.execute("UPDATE sandboxes SET snap_refs_uploaded_at = NULL, "
                        "snap_capture_token = 'current', snap_refs_capture_token = 'current' WHERE id = 'sbx_d'")
        with self.assertRaises(core.Skip):
            self.evict()
        self.assert_local_copies_untouched()

    def test_empty_capture_tokens_cannot_authorize_stale_reference_eviction(self):
        self.db.execute("UPDATE sandboxes SET snap_refs_uploaded_at = '2026-10-27T00:59:59Z', "
                        "snap_capture_token = '', snap_refs_capture_token = '' WHERE id = 'sbx_d'")
        with self.assertRaises(core.Skip):
            self.evict()
        self.assert_local_copies_untouched()

    def test_missing_requested_box_cannot_be_hidden_by_other_fresh_rows(self):
        self.db.execute("DELETE FROM sandboxes WHERE id = 'sbx_d'")
        with self.assertRaises(core.Skip):
            self.evict()
        self.assert_local_copies_untouched()

    def test_unknown_stop_timestamp_cannot_authorize_eviction(self):
        self.db.execute("UPDATE sandboxes SET stopped_at = NULL, "
                        "snap_capture_token = 'current', snap_refs_capture_token = 'current' WHERE id = 'sbx_d'")
        with self.assertRaises(core.Skip):
            self.evict()
        self.assert_local_copies_untouched()

    def test_unavailable_cp_is_not_a_publication_receipt(self):
        with self.assertRaises(core.Skip):
            self.evict(db_access=False)
        self.assert_local_copies_untouched()

    def restamp(self, capture, refs):
        """sbx_d's stop was restamped after its refs landed (the #2030 resume-burst boxes)."""
        self.db.execute("UPDATE sandboxes SET stopped_at = '2026-10-27T01:15:00Z', snap_capture_token = ?, "
                        "snap_refs_capture_token = ? WHERE id = 'sbx_d'", (capture, refs))

    def test_restamped_stop_whose_refs_carry_its_capture_token_is_acknowledged(self):
        self.restamp("cmd_stop1", "cmd_stop1")
        self.evict()
        self.assertEqual([p.exists() for p in self.copies], [False] * len(self.copies))

    def test_refs_from_before_the_guest_ran_again_cannot_authorize_eviction(self):
        for capture, refs in (("ran:cmd_stop1", "cmd_stop1"), ("cmd_stop2", "cmd_stop1"), (None, None)):
            with self.subTest(capture=capture, refs=refs):
                self.restamp(capture, refs)
                with self.assertRaises(core.Skip):
                    self.evict()
                self.assert_local_copies_untouched()

    def test_every_fresh_row_authorizes_actual_snapshot_cache_eviction(self):
        self.evict()
        self.assertEqual([p.exists() for p in self.copies], [False] * len(self.copies))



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
            with self.assertRaises(core.Skip):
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


class PoolDeleteVisibilityTests(unittest.TestCase):
    """mixed-arrivals-read-file in the #1977 cohort failed on two `get: HTTP 404`: op_get had picked a
    box that a concurrent recreate was deleting, because the pool marked it deleted only after the
    DELETE returned."""

    def pool(self, org):
        ctx = SimpleNamespace(run_id="offline", t=SimpleNamespace(meta={}))
        pool = lm.Pool(ctx, [org], remote_fraction=0, watch_snaps=False)
        box = lm.Box("sbx_old", org)
        pool.boxes = [box]
        org.sandboxes = [box.sid]
        return pool, box

    def test_box_is_hidden_from_get_and_checkout_before_its_delete_is_sent(self):
        seen = []
        org = SimpleNamespace()
        pool, box = self.pool(org)

        def req(method, path, **_):
            seen.append((method, pool.any_box(), pool.checkout("running")))
            return 204, None, None

        org.req = req
        pool.delete(box)
        self.assertEqual(seen, [("DELETE", None, None)])
        self.assertEqual(pool.boxes, [])
        self.assertEqual(box.state, "deleted")

    def test_get_404_racing_the_pools_own_delete_is_harness_not_platform(self):
        org = SimpleNamespace()
        pool, box = self.pool(org)

        def req(method, path, **_):
            box.state = "deleting"      # the recreate's DELETE lands while this GET is in flight
            return 404, {"error": "not found"}, None

        org.req = req
        row = lm.op_get(pool, 0, 0)
        self.assertTrue(row["harness"])
        self.assertFalse(row["ok"])
        self.assertEqual(lm.finish_rows([{**row, "end": 1, "ms": 1, "service_ms": 1}])[0], [])

    def test_get_404_for_a_box_the_pool_never_deleted_stays_a_platform_failure(self):
        for state in ("running", "stopped"):
            with self.subTest(state=state):
                org = SimpleNamespace(req=lambda method, path, **_: (404, {"error": "not found"}, None))
                pool, box = self.pool(org)
                box.state = state
                row = lm.op_get(pool, 0, 0)
                self.assertEqual(row, {"op": "get", "code": 404, "ok": False})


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
