"""Read-only cache-policy evidence through the real Giga HTTP adapter."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import sys
import threading
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import checks_meta
from core import REGISTRY, Target, run_check


class PrivateResponseCacheTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        owner = cls

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                credential = self.headers.get("Authorization")
                owner.calls.append((self.path, credential))
                if self.path == "/":
                    code, headers = 200, {}
                    body = json.dumps({"sourceVersion": owner.version}).encode()
                elif self.path == "/openapi.json":
                    code, headers = owner.public_status, owner.public_headers
                    body = b'{}'
                else:
                    variant = "valid" if credential == "Bearer synthetic-eval-key" else (
                        "invalid" if credential else "anonymous")
                    code = owner.statuses[variant]
                    headers = owner.policies[variant]
                    body = b'private-body-never-recorded'
                self.send_response(code)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        type(self).calls = []
        type(self).version = "git:0123456789ab"
        type(self).public_status = 200
        type(self).public_headers = {"Cache-Control": "public, max-age=300"}
        type(self).statuses = {"anonymous": 401, "invalid": 401, "valid": 200}
        type(self).policies = {name: {
            "Cache-Control": "private, no-store", "Vary": "Accept-Encoding, Authorization",
        } for name in self.statuses}

    def run_probe(self):
        # The registry is the real runner entry point, not a direct helper-only test.
        target = Target("local", f"http://127.0.0.1:{self.server.server_port}", "synthetic-eval-key",
                        meta={"private_response_cache": True})
        return run_check(REGISTRY["meta.private_response_cache"], target, "fixture")

    def test_release_targets_skip_without_requests_unless_opted_in(self):
        for meta in ({}, {"private_response_cache": False}, {"private_response_cache": "true"}):
            target = Target("local", f"http://127.0.0.1:{self.server.server_port}", "synthetic-eval-key", meta=meta)
            result = run_check(REGISTRY["meta.private_response_cache"], target, "fixture")
            self.assertEqual(result["status"], "skip")
            self.assertEqual(self.calls, [])

    def test_registered_runner_preserves_caller_boundaries_and_public_cache(self):
        result = self.run_probe()
        self.assertEqual(result["status"], "pass", result)
        self.assertEqual(self.calls, [
            ("/", None), ("/v1/me", None),
            ("/v1/me", "Bearer giga-invalid-cache-key"),
            ("/v1/me", "Bearer synthetic-eval-key"), ("/openapi.json", None),
        ])
        self.assertEqual(result["metrics"]["source_version"], "git:0123456789ab")
        self.assertEqual(result["metrics"]["missing_cache_directives"], 0)
        self.assertEqual(result["sandboxes"], 0)
        for private in ("synthetic-eval-key", "private-body-never-recorded", "giga-invalid-cache-key"):
            self.assertNotIn(private, json.dumps(result))

    def test_each_auth_variant_records_missing_policy_before_failing(self):
        for variant in self.statuses:
            with self.subTest(variant=variant):
                original = self.policies[variant]
                self.policies[variant] = {"CF-Cache-Status": "DYNAMIC"}
                result = self.run_probe()
                self.policies[variant] = original
                self.assertEqual(result["status"], "fail")
                self.assertEqual(result["metrics"]["missing_cache_directives"], 1)
                self.assertEqual(result["metrics"][variant + "_edge_dynamic"], 1)
                self.assertEqual(result["metrics"]["valid_status"], 200)
                self.assertEqual(result["metrics"]["public_status"], 200)

    def test_private_no_store_and_authorization_vary_are_independently_required(self):
        for header, value in (("Cache-Control", "no-store"), ("Cache-Control", "private"),
                              ("Cache-Control", "public, private, no-store"),
                              ("Cache-Control", "private, no-store-extra"),
                              ("Vary", "Accept-Encoding"), ("Vary", "X-Authorization")):
            with self.subTest(header=header, value=value):
                original = self.policies["valid"][header]
                self.policies["valid"][header] = value
                self.assertEqual(self.run_probe()["status"], "fail")
                self.policies["valid"][header] = original

    def test_build_identity_is_required_and_untrusted_value_is_not_recorded(self):
        for version in (None, "boot:2026-12-21T2238", "credential-shaped-untrusted-build"):
            with self.subTest(version=version):
                type(self).version = version
                result = self.run_probe()
                self.assertEqual(result["status"], "fail")
                self.assertNotIn("source_version", result["metrics"])
                self.assertNotIn("credential-shaped", json.dumps(result))

    def test_public_policy_regression_is_detected(self):
        for status, headers in ((503, {}), (200, {"Cache-Control": "private, no-store"})):
            with self.subTest(status=status):
                type(self).public_status, type(self).public_headers = status, headers
                result = self.run_probe()
                self.assertEqual(result["status"], "fail")
                self.assertEqual(result["metrics"]["public_status"], status)

    def test_tokens_are_case_insensitive(self):
        self.policies["valid"] = {"Cache-Control": "  PRIVATE, NO-STORE ", "Vary": "authorization"}
        self.assertEqual(self.run_probe()["status"], "pass")

    def test_status_errors_are_not_reported_as_successful_policy(self):
        for variant, status in (("anonymous", 200), ("invalid", 403), ("valid", 503), ("valid", 302)):
            with self.subTest(variant=variant, status=status):
                original = self.statuses[variant]
                self.statuses[variant] = status
                result = self.run_probe()
                self.statuses[variant] = original
                self.assertEqual(result["status"], "fail")
                self.assertEqual(result["metrics"][variant + "_status"], status)
                self.assertEqual(result["metrics"]["public_status"], 200)


if __name__ == "__main__":
    unittest.main()
