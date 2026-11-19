"""Real-local historical byte/isolation detector tests, not live lifecycle proof.

HTTP, subprocesses and disk mutations are real. Snapshot copies and stop/start
state labels belong to LocalPlatform's model; success cannot certify Platinum
snapshot generations, guest shutdown, persistence or restart behavior.
"""
import json
import shutil
import threading
import time
import unittest
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

import dynamic_cases as dynamic
import dynamic_history as history
import test_dynamic_cases as support


class HistoryPlatform(support.LocalPlatform):
    def __init__(self):
        super().__init__()
        self.history_fault = None
        self.history_cancel = None
        self.parent = self.child = None
        self.clone_requests = []
        self.restore_requests = []
        self.cycle_requests = []
        self.peak_guests = self.peak_snapshots = self.peak_entries = self.peak_logical_bytes = 0

    @staticmethod
    def replace_disk(source, destination):
        shutil.rmtree(destination)
        shutil.copytree(source, destination)

    def observe_resources(self):
        self.peak_guests = max(self.peak_guests, len(self.disks))
        self.peak_snapshots = max(self.peak_snapshots, len(self.snaps))
        logical_bytes = 0
        for root in [*self.disks.values(), *self.snaps.values()]:
            paths = [root, *root.rglob("*")]
            self.peak_entries = max(self.peak_entries, len(paths))
            logical_bytes += sum(path.stat().st_size for path in paths if path.is_file())
        self.peak_logical_bytes = max(self.peak_logical_bytes, logical_bytes)

    def dispatch(self, method, url, data):
        parsed = urlsplit(url)
        parts = parsed.path.strip("/").split("/")
        query = parse_qs(parsed.query)
        operation = parts[3] if len(parts) > 3 else None
        sid = parts[2] if len(parts) > 2 else None
        body = json.loads(data) if data and method == "POST" else {}
        saved_record = None
        if operation == "restore" and self.history_fault == "restore_keeps_new_record":
            path = next(self.disks[sid].glob("*.record"))
            saved_record = (path.name, path.read_bytes(), path.stat().st_mode & 0o777)
        result = super().dispatch(method, url, data)
        if method == "POST" and operation == "clone" and result[0] in (200, 201, 202):
            self.parent, self.child = sid, result[1]["id"]
            self.clone_requests.append((sid, body["snapshot_id"], self.child))
            child_disk = self.disks[self.child]
            if self.history_fault == "wrong_clone_generation":
                latest = next(reversed(self.snaps.values()))
                self.replace_disk(latest, child_disk)
            elif self.history_fault == "clone_missing_payload":
                (child_disk / "published.bin").unlink()
            elif self.history_fault == "clone_missing_record":
                next(child_disk.glob("*.record")).unlink()
            elif self.history_fault == "clone_keeps_head_record":
                record = next(self.disks[sid].glob("*.record"))
                shutil.copy2(record, child_disk / record.name)
            if self.history_cancel is not None:
                self.cancel_on_read = self.history_cancel
        elif method == "POST" and operation == "restore" and result[0] in (200, 202):
            self.restore_requests.append((sid, body["snapshot_id"]))
            if self.history_fault == "wrong_restore_generation":
                wrong = next(path for (source, snap), path in self.snaps.items()
                             if source == sid and snap != body["snapshot_id"])
                self.replace_disk(wrong, self.disks[sid])
            elif self.history_fault == "restore_missing_old_record":
                next(self.disks[sid].glob("*.record")).unlink()
            elif saved_record is not None:
                name, value, mode = saved_record
                path = self.disks[sid] / name
                path.write_bytes(value)
                path.chmod(mode)
            elif self.history_fault == "restore_leaks_into_child":
                self.replace_disk(self.disks[sid], self.disks[self.child])
        elif method == "PUT" and operation == "files" and self.child is not None:
            # Separate real directories start with the correct historical bytes.
            # Mirror only post-clone publication bytes to model a broken CoW layer,
            # independently in each direction, without poisoning the clone oracle.
            if query["path"][0].endswith(".record"):
                destination = None
                if self.history_fault == "parent_write_leaks" and sid == self.parent:
                    destination = self.child
                elif self.history_fault == "child_write_leaks" and sid == self.child:
                    destination = self.parent
                if destination is not None:
                    shutil.copy2(self.disks[sid] / "published.bin",
                                 self.disks[destination] / "published.bin")
        elif method == "POST" and operation in ("stop", "start"):
            self.cycle_requests.append((sid, operation))
            lossy_target = (self.parent if self.history_fault == "parent_cycle_loses_state" else
                            self.child if self.history_fault == "child_cycle_loses_state" else None)
            if operation == "start" and sid == lossy_target:
                (self.disks[sid] / "published.bin").unlink()
        self.observe_resources()
        return result


class DynamicHistoryTests(unittest.TestCase):
    run_one = support.DynamicCasesTests.run_one
    assert_pass = support.DynamicCasesTests.assert_pass

    def setUp(self):
        # Reuse the loopback fixture setup, not its TestCase inheritance (which
        # would collect every shared suite test a second time).
        with patch.object(support, "LocalPlatform", HistoryPlatform):
            support.DynamicCasesTests.setUp(self)

    def case(self, **params):
        return next(row for row in dynamic.catalog()
                    if row["family"] == "history" and
                    all(row["params"].get(key) == value for key, value in params.items()))

    def assert_clean_case(self, row):
        self.assertEqual(row["cleanup"]["status"], "pass", row)
        self.assertEqual(self.fixture.snapshots, [])
        self.assertEqual(self.platform.snaps, {})
        self.assertEqual(set(self.fixture.owned), set(self.fixture.slots.values()))
        self.assertEqual(set(self.platform.disks), set(self.fixture.slots.values()))
        for disk in self.platform.disks.values():
            self.assertFalse(disk.exists(), "the owned workflow root must be removed, not merely empty")

    def assert_detected(self, fault, category, **params):
        self.platform.history_fault = fault
        row = self.run_one(self.case(**params))
        self.assertEqual(row["status"], "fail", row)
        self.assertEqual(row["oracle_outcome"], "fail", row)
        self.assertFalse(row["oracle_verified"], row)
        self.assertEqual(row["failure_category"], category, row)
        self.assertTrue(self.platform.clone_requests)
        self.assert_clean_case(row)
        return row

    def test_named_history_selection_publication_isolation_and_modeled_cycles(self):
        for params in history.parameters():
            with self.subTest(**params):
                before_snapshots = self.platform.snapshot_serial
                before_traces = len(self.platform.traces)
                before_cycles = len(self.platform.cycle_requests)
                before_deletes = len(self.platform.deleted)
                row = self.run_one(self.case(**params))
                self.assert_pass(row)
                self.assert_clean_case(row)
                clone_source, clone_snapshot, child = self.platform.clone_requests[-1]
                self.assertEqual(clone_snapshot, "snap_local_" +
                                 str(before_snapshots + params["clone_index"] + 1))
                restore_index = (params["clone_index"] + 1) % params["checkpoints"]
                self.assertEqual(self.platform.restore_requests[-1],
                                 (clone_source, "snap_local_" + str(before_snapshots + restore_index + 1)))
                self.assertNotEqual(clone_snapshot, self.platform.restore_requests[-1][1])
                targets = ([clone_source, child] if params["cycle"] == "both" else
                           [clone_source if params["cycle"] == "parent" else child])
                self.assertEqual(self.platform.cycle_requests[before_cycles:],
                                 [(target, operation) for target in targets for operation in ("stop", "start")])
                self.assertEqual(self.platform.deleted[before_deletes:], [child])
                self.assertEqual(self.platform.snapshot_serial - before_snapshots, params["checkpoints"])
                puts = [query for method, path, query, _ in self.platform.traces[before_traces:]
                        if method == "PUT" and path.endswith("/files")]
                staging = [query for query in puts
                           if parse_qs(query)["path"][0].endswith("/.history-pending.bin")]
                self.assertEqual(len(staging), params["checkpoints"] + 2
                                 if params["publish"] == "rename" else 0)
                checkpoints = params["checkpoints"] + 9 + 2 * len(targets)
                self.assertEqual(row["metrics"]["verified_checkpoints"], checkpoints)
                self.assertEqual(row["metrics"]["verified_bytes"], checkpoints * 660)
                self.assertLessEqual(self.platform.peak_guests, 2)
                self.assertLessEqual(self.platform.peak_snapshots, 3)
                self.assertLessEqual(self.platform.peak_entries, 4)
                self.assertLessEqual(self.platform.peak_logical_bytes, 3850)

    def test_clone_cannot_copy_live_head_or_different_named_snapshot(self):
        for clone_index in (0, 1):
            with self.subTest(clone_index=clone_index):
                self.assert_detected("wrong_clone_generation", "metadata_or_inventory", clone_index=clone_index)
        self.platform.fault = "clone_live_head"
        self.assert_detected(None, "metadata_or_inventory")

    def test_clone_requires_every_old_file_and_rejects_new_head_residue(self):
        for fault in ("clone_missing_payload", "clone_missing_record", "clone_keeps_head_record"):
            with self.subTest(fault=fault):
                self.assert_detected(fault, "metadata_or_inventory")

    def test_parent_publication_bytes_cannot_alias_the_historical_child(self):
        self.assert_detected("parent_write_leaks", "file_bytes", publish="rename")

    def test_child_publication_bytes_cannot_alias_the_live_parent(self):
        self.assert_detected("child_write_leaks", "file_bytes", publish="delete_recreate")

    def test_restore_selects_another_generation_and_requires_all_old_files(self):
        for fault in ("wrong_restore_generation", "restore_missing_old_record", "restore_keeps_new_record"):
            with self.subTest(fault=fault):
                self.assert_detected(fault, "metadata_or_inventory")
                self.assertTrue(self.platform.restore_requests)

    def test_restore_must_not_change_the_alive_divergent_child(self):
        self.assert_detected("restore_leaks_into_child", "metadata_or_inventory")
        self.assertTrue(self.platform.restore_requests)

    def test_modeled_stop_start_state_loss_is_detected_on_either_guest(self):
        for target in ("parent", "child"):
            with self.subTest(target=target):
                self.assert_detected(target + "_cycle_loses_state", "metadata_or_inventory", cycle=target)
                self.assertEqual(self.platform.cycle_requests[-1],
                                 (getattr(self.platform, target), "start"))

    def test_cancellation_after_clone_still_cleans_all_owned_history(self):
        cancelled = threading.Event()
        self.platform.history_cancel = cancelled
        row = dynamic.run_case(self.ctx, self.case(), self.fixture,
                               deadline=time.monotonic() + 15, cancel=cancelled, cleanup_s=3)
        self.assertTrue(cancelled.is_set())
        self.assertTrue(self.platform.clone_requests)
        self.assertEqual(row["status"], "error", row)
        self.assertEqual(row["failure_category"], "cancelled", row)
        self.assertFalse(row["oracle_verified"], row)
        self.assert_clean_case(row)

    def test_cleanup_failure_never_credits_an_otherwise_verified_history(self):
        self.platform.fault = "cleanup"
        row = self.run_one(self.case())
        self.assertEqual(row["oracle_outcome"], "pass", row)
        self.assertEqual(row["status"], "error", row)
        self.assertFalse(row["oracle_verified"], row)
        self.assertEqual(row["failure_category"], "cleanup", row)
        self.assertEqual(row["cleanup"]["status"], "error", row)
        self.assertEqual(len(self.fixture.owned), 2)
        self.platform.fault = None


if __name__ == "__main__":
    unittest.main()
