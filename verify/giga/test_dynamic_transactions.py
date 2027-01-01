"""Real loopback/subprocess transaction-oracle falsifiers, not live certification."""
import json
import os
import shlex
import time
import unittest
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

import dynamic_cases as dynamic
import dynamic_transactions as transactions
import test_dynamic_cases as support
from core import Ctx, Target


class TransactionPlatform(support.LocalPlatform):
    """Inject real file mutations or consumer-visible HTTP corruption."""

    def __init__(self):
        super().__init__()
        self.transaction_fault = None
        self.fault_publication = 1
        self.publication_number = 0
        self.first_reads = {}

    def dispatch(self, method, url, data):
        parsed = urlsplit(url)
        parts = parsed.path.strip("/").split("/")
        query = parse_qs(parsed.query)
        if len(parts) >= 4 and parts[3] == "exec" and method == "POST":
            body = json.loads(data or b"{}")
            command = shlex.split(body["cmd"])
            source = command[2] if len(command) == 3 and command[:2] == ["python3", "-c"] else ""
            if "def transaction_reader():" in source:
                self.publication_number += 1
                if self.publication_number == self.fault_publication:
                    replacement = {
                        "missed_publication": " return None\n",
                        "foreign_publication": (
                            " with open(source,'rb') as handle: size=len(handle.read())\n"
                            " with open(source,'wb') as handle: handle.write(b'F'*size)\n"
                            " return transaction_real_replace(source,destination)\n"),
                        "truncated_publication": (
                            " with open(source,'r+b') as handle: handle.truncate(os.stat(source).st_size-1)\n"
                            " return transaction_real_replace(source,destination)\n"),
                        "bad_publication_mode": (
                            " os.chmod(source,0o777)\n"
                            " return transaction_real_replace(source,destination)\n"),
                        # The final path has entirely correct new bytes/mode.
                        # Only a reader pinned across publication sees the tear.
                        "in_place_publication": (
                            " with open(source,'rb') as handle: payload=handle.read()\n"
                            " mode=os.stat(source).st_mode & 0o777\n"
                            " with open(destination,'r+b') as handle:\n"
                            "  handle.write(payload); handle.truncate()\n"
                            " os.chmod(destination,mode)\n"
                            " os.unlink(source)\n"),
                    }.get(self.transaction_fault)
                    if replacement is not None:
                        source = ("import os\ntransaction_real_replace=os.replace\n"
                                  "def transaction_replace(source,destination):\n" + replacement +
                                  "os.replace=transaction_replace\n" + source)
            if self.transaction_fault == "missed_delete" and "'leaf_entries'" in source:
                source = "import os\nos.unlink=lambda path:None\n" + source
            if source:
                body["cmd"] = "python3 -c " + shlex.quote(source)
                data = json.dumps(body).encode()
        if len(parts) >= 4 and parts[3] == "files":
            sid, path = parts[2], query["path"][0]
            key = (sid, path)
            is_live = not path.endswith(".pending")
            if (method == "PUT" and self.transaction_fault == "wrong_recreation" and
                    self.publication_number and is_live and not self.path(sid, path).exists()):
                data = self.first_reads[key]
            code, value, headers = super().dispatch(method, url, data)
            if method == "GET" and is_live:
                if code == 200:
                    self.first_reads.setdefault(key, value)
                if self.publication_number and self.transaction_fault == "stale_api_read" and code == 200:
                    value = self.first_reads[key]
                if self.publication_number and self.transaction_fault == "bad_api_mode" and code == 200:
                    headers["x-pt-mode"] = "777"
                if (self.publication_number and self.transaction_fault == "deleted_api_resurrection" and
                        code == 404 and key in self.first_reads):
                    code, value, headers = 200, self.first_reads[key], {"x-pt-mode": "600"}
            return code, value, headers
        return super().dispatch(method, url, data)


class DynamicTransactionsTests(unittest.TestCase):
    def setUp(self):
        self.window_patch = patch.dict(dynamic.RESPONSE_WINDOWS,
                                       {key: 0.5 for key in dynamic.RESPONSE_WINDOWS})
        self.window_patch.start()
        self.addCleanup(self.window_patch.stop)
        self.platform = TransactionPlatform()
        self.addCleanup(self.platform.close)
        api = "http://127.0.0.1:" + str(self.platform.server.server_port)
        self.ctx = Ctx(Target("offline", api, "not-a-credential", allow=("light", "heavy"),
                              budget_sandboxes=100, meta={"file_workflow_isolated": True}),
                       "dynamic-transactions-offline")
        self.fixture = dynamic.OwnedFixture(self.ctx, cleanup_s=3)
        self.platform.root = self.fixture.root
        self.addCleanup(self.fixture.close)

    def execute(self, **overrides):
        params = {"encoding": "binary", "path": "plain.bin", "sequence": "publish_chain",
                  "generations": 2, **overrides}
        self.fixture.guard = dynamic.Guard(time.monotonic() + 60, request_timeout=30)
        self.fixture.preflight()
        sid = self.fixture.slot("transactions")
        self.fixture.reset(sid)
        self.fixture.metrics = {}
        self.fixture.events = []
        self.platform.publication_number = 0
        self.platform.first_reads = {}
        transactions.run(self.fixture, sid, params)
        return sid, params

    def assert_observations(self, publications):
        rows = [row for row in self.fixture.events if row["kind"] == "transaction_observation"]
        self.assertEqual(len(rows), publications)
        for row in rows:
            observed = row["observed"]
            self.assertEqual(observed["errors"], {"reader": 0, "writer": 0})
            before, pinned, after = (observed[phase][0] for phase in ("before", "pinned", "after"))
            self.assertEqual(before, pinned)
            self.assertNotEqual(before["sha256"], after["sha256"])
            self.assertNotEqual(before["mode"], after["mode"])
            self.assertEqual(sum(value["count"] for value in observed["racing"]), 16)
            self.assertTrue(all(value["sha256"] in (before["sha256"], after["sha256"])
                                for value in observed["racing"]))
            self.assertEqual(before["bytes"], 4097)
            self.assertEqual(after["bytes"], 4097)

    def test_real_publication_rollback_and_recreation_across_encodings_and_paths(self):
        for params in transactions.parameters():
            with self.subTest(**params):
                sid, _ = self.execute(**params)
                path, generations = params["path"], params["generations"]
                sequence = params["sequence"]
                final = self.platform.path(sid, self.fixture.root + "/" + path)
                self.assertTrue(final.is_file())
                self.assertFalse(self.platform.path(sid, self.fixture.root + "/" + path + ".pending").exists())
                self.assertIn(f"begin generation {generations - 1:02d}\r\n".encode(), final.read_bytes())
                self.assertEqual(os.stat(final).st_mode & 0o777,
                                 (0o600, 0o640, 0o700, 0o644)[generations - 1])
                publications = (generations - 1) * (3 if sequence == "rollback_chain" else 1)
                self.assert_observations(publications)
                self.assertLessEqual(sum(path.stat().st_size for path in
                                         self.platform.disks[sid].rglob("*") if path.is_file()), 8194)
                if sequence == "delete_recreate_chain":
                    self.assertTrue(any(row.get("operation") == "read_all" and row.get("status") == 404
                                        for row in self.fixture.events))

    def test_missing_replacement_does_not_get_old_generation_credit(self):
        self.platform.transaction_fault = "missed_publication"
        with self.assertRaises(dynamic.Mismatch) as caught:
            self.execute()
        self.assertEqual(caught.exception.category, "transaction_observation")
        self.assertEqual(caught.exception.evidence["operation"], "publish")

    def test_pinned_reader_rejects_in_place_torn_publication_even_with_correct_final_file(self):
        self.platform.transaction_fault = "in_place_publication"
        with self.assertRaises(dynamic.Mismatch) as caught:
            self.execute(path=transactions.PUBLICATION_PATHS[1], encoding="zeros")
        self.assertEqual(caught.exception.category, "transaction_observation")
        sid = self.fixture.slots["transactions"]
        final = self.platform.path(sid, self.fixture.root + "/" + transactions.PUBLICATION_PATHS[1])
        self.assertTrue(final.read_bytes().startswith(b"begin generation 01\r\n"))
        self.assertTrue(final.read_bytes().endswith(b"\r\nend generation 01"))
        self.assertEqual(final.stat().st_mode & 0o777, 0o640)
        self.assertFalse(self.platform.path(sid, self.fixture.root + "/" + transactions.PUBLICATION_PATHS[1] + ".pending").exists())

    def test_foreign_truncated_and_wrong_mode_publications_fail_observation(self):
        for fault in ("foreign_publication", "truncated_publication", "bad_publication_mode"):
            with self.subTest(fault=fault):
                self.platform.transaction_fault = fault
                with self.assertRaises(dynamic.Mismatch) as caught:
                    self.execute(encoding="utf8")
                self.assertEqual(caught.exception.category, "transaction_observation")
                self.assertEqual(caught.exception.evidence["operation"], "publish")
                self.assertEqual(set(caught.exception.evidence["observed"]), {"bytes", "sha256"})

    def test_stale_full_api_bytes_and_wrong_api_modes_fail_after_valid_guest_publication(self):
        for fault, category in (("stale_api_read", "file_bytes"), ("bad_api_mode", "file_headers")):
            with self.subTest(fault=fault):
                self.platform.transaction_fault = fault
                with self.assertRaises(dynamic.Mismatch) as caught:
                    self.execute()
                self.assertEqual(caught.exception.category, category)
                self.assert_observations(1)

    def test_rollback_must_restore_the_prior_generation_not_acknowledge_the_new_head(self):
        self.platform.transaction_fault = "missed_publication"
        self.platform.fault_publication = 2
        with self.assertRaises(dynamic.Mismatch) as caught:
            self.execute(sequence="rollback_chain", generations=4, encoding="lines")
        self.assertEqual(caught.exception.category, "transaction_observation")
        self.assertEqual(caught.exception.evidence["operation"], "rollback")
        self.assertEqual(self.platform.publication_number, 2)
        self.assert_observations(1)

    def test_delete_and_recreate_require_real_absence_and_exact_recreated_bytes(self):
        for fault, category in (("missed_delete", "transaction_delete_inventory"),
                                ("deleted_api_resurrection", "transaction_deleted_path"),
                                ("wrong_recreation", "file_bytes")):
            with self.subTest(fault=fault):
                self.platform.transaction_fault = fault
                with self.assertRaises(dynamic.Mismatch) as caught:
                    self.execute(sequence="delete_recreate_chain", path=transactions.PUBLICATION_PATHS[1])
                self.assertEqual(caught.exception.category, category)
                self.assert_observations(1)


if __name__ == "__main__":
    unittest.main()
