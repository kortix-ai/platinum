"""Deterministic deployment detectors; real backend HTTP/load proof is a separate tier."""
import copy
import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import Mock, patch

import core
import checks_workers as workers
import loadlab_engine as engine


class WorkerDetectorTests(unittest.TestCase):
    def setUp(self):
        self.ctx = core.Ctx(core.Target("fixture", "http://127.0.0.1:1", "bearer-not-storage"), "ll-worker-fixture")
        self.ctx.stop = threading.Event()
        with patch.object(workers, "owned_name", return_value="owned-worker"):
            self.probe = workers.WorkerLifecycle(self.ctx)
        p = self.probe
        self.fresh_credential = {"worker": p.name, "endpoint": "http://127.0.0.1:1/v1/worker-storage",
                                 "access_key_id": "PTW1FRESH", "secret_access_key": "s", "region": "platinum"}
        self.version = workers.version_of(workers.bundle(p.name, "A"))
        entry = {"data": workers.bundle(p.name, "A"), "manifest": workers.manifest(p.name, "A"),
                 "prefix": f"deploy/{p.name}/{self.version}"}
        p.uploads[self.version] = entry
        self.index = {"script_name": p.name, "bytes": len(entry["data"]), "uploaded_at": "2026-10-23T01:02:03.123Z"}
        self.objects = {entry["prefix"] + "/index.js": entry["data"],
            entry["prefix"] + "/manifest.json": json.dumps({"schema_version": 1, "version": self.version,
                **entry["manifest"], "modules": [{"name": "index.js", "bytes": len(entry["data"]), "sha256": self.version}]}).encode(),
            f"versions/{self.version}.json": json.dumps(self.index).encode()}
        p.storage = Mock(side_effect=lambda key, **_kw: (200, self.objects[key], 1))

    def test_bundle_and_manifest_are_verified_independently_of_upload_ack(self):
        self.probe.verify_upload(self.version)
        self.assertEqual(self.ctx.metrics["worker_verified_bundle_bytes"], len(workers.bundle(self.probe.name, "A")))
        self.objects[self.probe.uploads[self.version]["prefix"] + "/index.js"] += b"changed"
        with self.assertRaisesRegex(core.Fail, "stored bundle mismatch"):
            self.probe.verify_upload(self.version)

    def test_manifest_digest_module_bindings_and_schema_are_exact_oracles(self):
        key = self.probe.uploads[self.version]["prefix"] + "/manifest.json"
        original = json.loads(self.objects[key])
        changes = [lambda m: m.update(schema_version=2), lambda m: m.update(schema_version=True), lambda m: m.update(version="0" * 16),
                   lambda m: m["modules"][0].update(bytes=0), lambda m: m["modules"][0].update(sha256="f" * 16),
                   lambda m: m["raw_metadata"].update(variant="B"), lambda m: m.update(main_module="other.js")]
        for change in changes:
            with self.subTest(change=change):
                value = copy.deepcopy(original)
                change(value)
                self.objects[key] = json.dumps(value).encode()
                with self.assertRaisesRegex(core.Fail, "stored JSON mismatch"):
                    self.probe.verify_upload(self.version)

    def test_index_bytes_identity_timestamp_and_immutability_are_independent(self):
        key = f"versions/{self.version}.json"
        for change in ({"bytes": 0}, {"script_name": "foreign"}, {"uploaded_at": "not-a-time"}):
            with self.subTest(change=change):
                self.objects[key] = json.dumps({**self.index, **change}).encode()
                with self.assertRaises(core.Fail):
                    self.probe.verify_upload(self.version)
        self.objects[key] = json.dumps(self.index).encode()
        self.probe.verify_upload(self.version)
        self.objects[key] = json.dumps({**self.index, "uploaded_at": "2026-10-23T01:02:04.123Z"}).encode()
        with self.assertRaisesRegex(core.Fail, "index changed"):
            self.probe.verify_upload(self.version)

    def test_upload_rejects_valid_looking_but_not_content_derived_version(self):
        p = self.probe
        p.api = Mock(return_value={"name": p.name, "script_name": p.name, "version": "0" * 16,
                                  "prefix": f"deploy/{p.name}/{'0' * 16}", "bytes": len(workers.bundle(p.name, "A"))})
        with self.assertRaisesRegex(core.Fail, "content-derived"):
            p.upload("A")

    def test_false_activation_is_not_proved_by_success_response(self):
        p = self.probe
        p.api = Mock(return_value={"name": p.name, "script_name": p.name, "version": self.version,
                                   "cells": [], "restart_required": False})
        p.storage = Mock(return_value=(200, b'{"version":"0000000000000000"}', 1))
        with self.assertRaisesRegex(core.Fail, "stored JSON mismatch"):
            p.activate(self.version)

    def test_wrong_bytes_received_during_cancellation_remain_known_failure(self):
        def receive(_key, **_kw):
            self.ctx.stop.set()
            return 200, b"wrong", 1
        self.probe.storage = Mock(side_effect=receive)
        with self.assertRaisesRegex(core.Fail, "stored bundle mismatch"):
            self.probe.verify_upload(self.version)

    def test_cleanup_cannot_erase_prior_failure_or_authorize_completion(self):
        p = self.probe
        p.acquire = Mock(side_effect=lambda: setattr(p, "owned", True))
        p.upload = Mock(side_effect=core.Fail("wrong content"))
        p.cleanup = Mock(side_effect=lambda: self.ctx.metric("worker_cleanup_verified", True))
        with self.assertRaisesRegex(core.Fail, "wrong content"):
            p.run()
        self.assertNotIn("worker_lifecycle_verified", self.ctx.metrics)

    def test_deadline_and_cancelled_work_cannot_pass_after_cleanup(self):
        for cancellation in (False, True):
            with self.subTest(cancellation=cancellation):
                p = self.probe
                self.ctx.stop.clear()
                p.deadline = time.time() + 60
                if cancellation:
                    self.ctx.stop.set()
                else:
                    p.deadline = time.time() - 1
                with self.assertRaises(core.StateProbeIncomplete):
                    p.guard()
                self.assertNotIn("worker_lifecycle_verified", self.ctx.metrics)

    def test_existing_namespace_collision_is_never_deleted(self):
        p = self.probe
        credential = {"worker": p.name, "bucket": f"s3://{p.name}", "region": "platinum",
                      "endpoint": "http://127.0.0.1:1/v1/worker-storage", "access_key_id": "scoped", "secret_access_key": "secret"}
        p.api = Mock(side_effect=[credential, {"code": "not_found"}, {"code": "not_found"}])
        p.objects = Mock(return_value={"existing-state"})
        p.cleanup = Mock()
        with self.assertRaisesRegex(core.Fail, "pre-existing storage"):
            p.run()
        self.assertFalse(p.owned)
        p.cleanup.assert_not_called()

    def test_lost_ack_without_commit_barrier_cannot_claim_absence(self):
        p = self.probe
        p.pending_upload = self.version
        p.storage = Mock(return_value=(404, b"missing", 1))
        p.request = Mock(return_value=(200, {"name": p.name, "deleted_objects": 1}, 1))
        p.api = Mock(side_effect=[{"code": "not_found"}, {"code": "not_found"}, {"workers": []}, self.fresh_credential])
        p.objects = Mock(return_value=set())
        with self.assertRaisesRegex(core.Fail, "late storage writes unproven"):
            p.cleanup()
        self.assertFalse(self.ctx.metrics["worker_cleanup_verified"])

    def test_lost_ack_with_final_storage_write_can_prove_owned_cleanup(self):
        p = self.probe
        p.pending_upload = self.version
        p.request = Mock(return_value=(200, {"name": p.name, "deleted_objects": 3}, 1))
        p.api = Mock(side_effect=[{"code": "not_found"}, {"code": "not_found"}, {"workers": []}, self.fresh_credential])
        p.objects = Mock(return_value=set())
        p.cleanup()
        self.assertTrue(self.ctx.metrics["worker_cleanup_verified"])
        self.assertNotIn("worker_lifecycle_verified", self.ctx.metrics)
        # The delete revoked the credential minted before it: the residue LIST uses one minted after.
        self.assertEqual(p.api.call_args_list[-1].args[:3], ("POST", p.path + "/storage-credentials", 201))
        self.assertIs(p.credential, self.fresh_credential)

    def test_cleanup_requests_retry_a_refusal_for_now_and_measured_ones_never_do(self):
        p = self.probe
        seen = []
        self.ctx.req = Mock(side_effect=lambda *a, **kw: seen.append((kw["retry_429"], kw["retry_503"])) or (200, {}, 1))
        p.guard = Mock()
        p.deadline = p.cleanup_deadline = time.time() + 60
        p.request("GET", p.path)
        p.request("DELETE", p.path, cleanup=True)
        self.assertEqual(seen, [(False, False), (True, True)])

    def test_cleanup_refusal_or_independent_residue_is_not_verified(self):
        p = self.probe
        p.request = Mock(return_value=(409, {"code": "worker_has_cells"}, 1))
        p.api = Mock(side_effect=[{"code": "not_found"}, {"code": "not_found"}, {"workers": []}, self.fresh_credential])
        p.objects = Mock(return_value={"deploy/current.json"})
        with self.assertRaisesRegex(core.Fail, "delete HTTP 409.*storage remains"):
            p.cleanup()
        self.assertFalse(self.ctx.metrics["worker_cleanup_verified"])

    def test_activation_requires_json_boolean_not_numeric_false(self):
        p = self.probe
        p.api = Mock(return_value={"name": p.name, "script_name": p.name, "version": self.version,
                                   "cells": [], "restart_required": 0})
        with self.assertRaisesRegex(core.Fail, "activation acknowledgement mismatch"):
            p.activate(self.version)

    def test_storage_listing_error_or_truncation_never_means_empty(self):
        for answer in ((503, b"unavailable", 1), (200, b"not XML", 1),
                       (200, b"<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>", 1)):
            self.probe.storage = Mock(return_value=answer)
            with self.assertRaises(core.Fail):
                self.probe.objects()


class ObservedMultipartTests(unittest.TestCase):
    def test_multipart_and_signed_reads_share_attempt_observer_without_bearer_leak(self):
        seen = []
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                data = self.rfile.read(int(self.headers["Content-Length"]))
                seen.append((self.headers["Content-Type"], self.headers["Authorization"], data))
                self.send_response(201)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
            def do_GET(self):
                seen.append((None, self.headers["Authorization"], None))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"exact-storage-bytes")
            def log_message(self, *_args):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            tap = engine.Tap()
            ctx = tap.wrap(core.Ctx(core.Target("fixture", url, "bearer-secret"), "ll-observed-workers"), "case")
            data, content_type = workers.multipart([("bundle", "index.js", "application/javascript", b"deterministic bundle")])
            ctx.req("POST", "/v1/workers/owned/versions", data=data, headers={"Content-Type": content_type}, retry_429=False, retry_503=False)
            code, body, _ = ctx.req("GET", "/v1/worker-storage/owned/index.js", base_url=url,
                                    headers={"Authorization": "AWS4-HMAC-SHA256 scoped-signature"}, raw=True)
            self.assertEqual((code, body), (200, b"exact-storage-bytes"))
            self.assertEqual(seen[0], (content_type, "Bearer bearer-secret", data))
            self.assertEqual(seen[1][1], "AWS4-HMAC-SHA256 scoped-signature")
            self.assertEqual(len(tap.scopes["case"]["attempts"]), 2)
            self.assertEqual(len(tap.scopes["case"]["logical"]), 2)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
