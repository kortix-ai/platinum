"""Observer export/cache boundaries; these fixtures assert no live journey passes."""
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import journey_inventory as journeys


class JourneyInventoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / "tests").mkdir()
        self.source = self.root / "tests/test.ts"
        self.source.write_text("fixture registry revision one")
        self.dependency = self.root / "tests/catalog.ts"
        self.dependency.write_text("fixture static import")
        self.bun = self.root / "bun"
        self.bun.write_text("fixture executable identity")
        journeys._CACHE.clear()
        self.addCleanup(journeys._CACHE.clear)
        self.start_patch = patch.object(journeys.shutil, "which", return_value=str(self.bun))
        self.start_patch.start()
        self.addCleanup(self.start_patch.stop)
        run_patch = patch.object(journeys.subprocess, "run", side_effect=self.export)
        self.run = run_patch.start()
        self.addCleanup(run_patch.stop)

    def payload(self):
        return {
            "schema_version": 1, "availability": "available",
            "source": {"path": "tests/test.ts", "sha256": hashlib.sha256(self.source.read_bytes()).hexdigest()},
            "scope": "Canonical fixture definitions, not execution evidence.",
            "rows": [{"id": "fixture-journey", "journey": "Describe the fixture boundary",
                      "surfaces": ["rest"], "suites": ["fixture-suite"],
                      "edge_cases": ["missing fixture", "wrong identity", "missing receipt"],
                      "gap": "Live fixture is unavailable.", "recorder_available": False,
                      "recorder_steps": [], "status": "UNPROVEN",
                      "evidence": {"availability": "unavailable", "reason": "No live receipts loaded."}}],
            "suites": [{"id": "fixture-suite", "tier": "offline", "description": "Fixture detector",
                        "command": ["bun", "test", "fixture.test.ts"], "cwd": None}],
        }

    def export(self, *_args, **_kwargs):
        return SimpleNamespace(returncode=0, stdout=json.dumps(self.payload()).encode())

    def load(self):
        return journeys.inventory(self.root)

    def test_real_export_is_cached_by_source_identity_and_callers_own_results(self):
        with patch.dict(os.environ, {"PT_QA_API_KEY": "must-not-be-inherited", "BUN_OPTIONS": "--preload secret"}):
            first = self.load()
        self.assertEqual(first["availability"], "available")
        self.assertEqual(first["rows"][0]["status"], "UNPROVEN")
        self.assertEqual(first["source"]["sha256"], hashlib.sha256(self.source.read_bytes()).hexdigest())
        command = self.run.call_args.args[0]
        self.assertEqual(command, [str(self.bun), "--no-env-file", "tests/test.ts", "inventory"])
        self.assertNotIn("PT_QA_API_KEY", self.run.call_args.kwargs["env"])
        self.assertNotIn("BUN_OPTIONS", self.run.call_args.kwargs["env"])
        self.assertNotIn("HOME", self.run.call_args.kwargs["env"])
        self.assertEqual(self.run.call_args.kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(self.run.call_args.kwargs["stderr"], subprocess.DEVNULL)
        first["rows"].clear()
        self.assertEqual(len(self.load()["rows"]), 1)
        self.assertEqual(self.run.call_count, 1)
        self.source.write_text("fixture registry revision two with a real identity change")
        self.assertEqual(self.load()["availability"], "available")
        self.assertEqual(self.run.call_count, 2)
        self.dependency.write_text("changed static import identity")
        self.assertEqual(self.load()["availability"], "available")
        self.assertEqual(self.run.call_count, 3)
        # Another size as well: a same-size rewrite within one kernel timestamp
        # tick keeps (ino, size, mtime_ns, ctime_ns), and the cache rightly hit
        # (deploy-cp 41794384777, 2026-11-04).
        self.bun.write_text("changed executable identity, revision two")
        self.assertEqual(self.load()["availability"], "available")
        self.assertEqual(self.run.call_count, 4)

    def test_actual_recorder_metadata_is_preserved_without_claiming_recording(self):
        value = self.payload()
        steps = [{"action": "login", "caption": "Sign in"},
                 {"action": "goto", "path": "/dashboard", "caption": "Open dashboard"},
                 {"action": "click", "selector": "text=Templates", "caption": "Select templates"},
                 {"action": "expect", "selector": "text=Templates", "caption": "Wait for templates"}]
        value["rows"][0].update(surfaces=["rest", "web"], recorder_available=True, recorder_steps=steps)
        self.run.side_effect = None
        self.run.return_value = SimpleNamespace(returncode=0, stdout=json.dumps(value).encode())
        row = self.load()["rows"][0]
        self.assertEqual(row["recorder_steps"], steps)
        self.assertEqual(row["status"], "UNPROVEN")
        self.assertEqual(row["evidence"]["availability"], "unavailable")

    def test_missing_bun_is_unavailable_and_recovered_tool_identity_rediscoveries(self):
        with patch.object(journeys.shutil, "which", return_value=None):
            for _ in range(2):
                value = self.load()
                self.assertEqual(value["availability"], "unavailable")
                self.assertIn("Bun", value["reason"])
                self.assertEqual(value["rows"], [])
        self.run.assert_not_called()
        self.assertEqual(self.load()["availability"], "available")
        self.assertEqual(self.run.call_count, 1)

    def test_missing_source_or_static_import_never_becomes_available_empty_registry(self):
        self.dependency.unlink()
        self.assertEqual(self.load()["availability"], "unavailable")
        self.source.unlink()
        value = self.load()
        self.assertEqual(value["availability"], "unavailable")
        self.assertEqual(value["source"]["sha256"], "")
        self.run.assert_not_called()

    def test_malformed_or_passing_exports_are_unavailable_not_sanitized_into_definitions(self):
        original = self.payload()
        invalid = []
        for mutate in (
            lambda value: value["rows"][0].update(status="PASS"),
            lambda value: value["rows"][0]["evidence"].update(availability="available"),
            lambda value: value["rows"][0].update(suites=["unregistered-suite"]),
            lambda value: value["rows"][0].update(recorder_available=True),
            lambda value: value["rows"][0].update(recorder_steps=[{"action": "exec", "caption": "Not a recorder action"}]),
            lambda value: value["source"].update(sha256="0" * 64),
            lambda value: value.update(rows=[]),
            lambda value: value.update(suites=[]),
            lambda value: value["rows"].append(copy.deepcopy(value["rows"][0])),
            lambda value: value.update(secret="must-not-leak"),
        ):
            value = copy.deepcopy(original)
            mutate(value)
            invalid.append(json.dumps(value).encode())
        invalid.extend([b"not JSON must-not-leak", b'{"schema_version":1,"schema_version":1}',
                        b'{"schema_version":NaN}', b"\xff"])
        self.run.side_effect = None
        for raw in invalid:
            with self.subTest(raw=raw):
                journeys._CACHE.clear()
                self.run.return_value = SimpleNamespace(returncode=0, stdout=raw)
                value = self.load()
                self.assertEqual(value["availability"], "unavailable")
                self.assertEqual(value["rows"], [])
                self.assertNotIn("must-not-leak", json.dumps(value))

    def test_failed_export_is_cached_without_exposing_process_output(self):
        self.run.side_effect = None
        self.run.return_value = SimpleNamespace(returncode=1, stdout=b"must-not-leak")
        for _ in range(2):
            value = self.load()
            self.assertEqual(value["availability"], "unavailable")
            self.assertNotIn("must-not-leak", json.dumps(value))
        self.assertEqual(self.run.call_count, 1)

    def test_timeout_and_execution_error_are_explicitly_unavailable(self):
        for error in (subprocess.TimeoutExpired("bun", 15), OSError("must-not-leak")):
            with self.subTest(error=type(error).__name__):
                journeys._CACHE.clear()
                self.run.side_effect = error
                value = self.load()
                self.assertEqual(value["availability"], "unavailable")
                self.assertNotIn("must-not-leak", json.dumps(value))

    def test_source_change_during_export_is_unavailable_and_retried_on_new_identity(self):
        def changed_source(*_args, **_kwargs):
            result = self.export()
            self.source.write_text("new registry source while export was in flight")
            return result

        self.run.side_effect = changed_source
        self.assertEqual(self.load()["availability"], "unavailable")
        self.run.side_effect = self.export
        self.assertEqual(self.load()["availability"], "available")
        self.assertEqual(self.run.call_count, 2)


if __name__ == "__main__":
    unittest.main()
