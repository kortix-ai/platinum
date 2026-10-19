"""Real HTTP upstreams falsify evidence-source authorization and credential isolation."""
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "research_notes" / "autoeng-loop"))
import loadlab_panel as panel


class PanelSourceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.keys = {"canonical": "fixture-control-A", "campaign": "fixture-viewer--B", "baseline": "fixture-baseline-D"}
        self.resources = set()
        self.requests = []
        self.catalog = {"targets": [], "read_only": False}
        owner = self

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def respond(self, code, body):
                data = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def handle_request(self):
                source = self.path.split("/")[1]
                owner.requests.append((source, self.command))
                if self.headers.get("Authorization") != "Bearer " + owner.keys[source]:
                    return self.respond(401, {"error": "wrong source credential"})
                if self.command == "POST":
                    self.rfile.read(int(self.headers.get("Content-Length", 0)))
                    owner.resources.add(source)
                    return self.respond(201, {"id": "controlled-resource"})
                return self.respond(200, owner.catalog)

            do_GET = handle_request
            do_POST = handle_request

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        sources = {}
        self.paths = {}
        for name, secret in self.keys.items():
            path = Path(self.tmp.name, name)
            path.write_text(secret)
            path.chmod(0o600)
            os.utime(path, ns=(1000000000, 1000000000))
            self.paths[name] = path
            sources[name] = {"url": f"http://127.0.0.1:{self.server.server_port}/{name}/v1",
                             "label": name, "read_only": name != "canonical", "token_file": str(path)}
        self.sources = sources
        patched = patch.multiple(panel, SOURCES=sources, CAMPAIGN_URL=sources["campaign"]["url"],
                                 BASELINE_URL=sources["baseline"]["url"], _tok={})
        patched.start()
        self.addCleanup(patched.stop)

    def call(self, method, path, body=None):
        return panel.proxy(method, path, "", json.dumps(body).encode() if body is not None else None)

    def test_read_only_sources_cannot_mutate_or_probe_but_canonical_controls_work(self):
        self.assertEqual(self.call("POST", "source/canonical/runs", {"target": "lane"})[0], 201)
        for source in ("campaign", "baseline"):
            for route in ("runs", "runs/ll-owned/stop", "benchmark/pins", "benchmark/decisions"):
                with self.subTest(source=source, route=route):
                    self.assertEqual(self.call("POST", f"source/{source}/{route}", {"target": "lane"})[0], 403)
            self.assertEqual(self.call("GET", f"source/{source}/benchmark/runtime")[0], 403)
        self.assertEqual(self.resources, {"canonical"})
        self.assertEqual(self.requests, [("canonical", "POST")])
        code, body = self.call("GET", "source/campaign/catalog")
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(body)["read_only"])

    def test_unknown_or_traversing_source_never_falls_back_to_control_engine(self):
        for path in ("source/unknown/runs", "source/campaign/../../runs", "source/http://evil/runs"):
            with self.subTest(path=path):
                self.assertIn(self.call("POST", path, {"target": "lane"})[0], (400, 404))
        self.assertEqual(self.resources, set())
        self.assertEqual(self.requests, [])

    def test_production_is_refused_even_on_writable_source(self):
        self.assertEqual(self.call("POST", "source/canonical/runs", {"target": "prod"})[0], 400)
        self.assertEqual(self.resources, set())
        self.assertEqual(self.requests, [])

    def test_source_credentials_are_distinct_even_with_identical_file_timestamps(self):
        for name in ("canonical", "campaign", "baseline", "canonical"):
            with self.subTest(source=name):
                self.assertEqual(self.call("GET", f"source/{name}/catalog")[0], 200)

    def test_atomic_credential_rotation_is_seen_even_with_preserved_timestamp_and_size(self):
        self.assertEqual(self.call("GET", "source/canonical/catalog")[0], 200)
        path = self.paths["canonical"]
        replacement = path.with_suffix(".new")
        self.keys["canonical"] = "fixture-control-C"
        replacement.write_text(self.keys["canonical"])
        replacement.chmod(0o600)
        os.utime(replacement, ns=(1000000000, 1000000000))
        replacement.replace(path)
        self.assertEqual(self.call("GET", "source/canonical/catalog")[0], 200)

    def test_missing_viewer_credential_does_not_fall_back_to_control_credential(self):
        self.paths["campaign"].unlink()
        self.assertEqual(self.call("GET", "source/campaign/catalog")[0], 503)
        self.assertEqual(self.requests, [])

    def test_malformed_catalog_cannot_become_ready_evidence(self):
        self.catalog = []
        self.assertEqual(self.call("GET", "source/campaign/catalog")[0], 502)

    def test_browser_source_discovery_never_discloses_private_urls_or_credentials(self):
        code, body = self.call("GET", "sources")
        self.assertEqual(code, 200)
        for value in [*self.keys.values(), *(s["url"] for s in self.sources.values()),
                      *(str(p) for p in self.paths.values())]:
            self.assertNotIn(value.encode(), body)


if __name__ == "__main__":
    unittest.main()
