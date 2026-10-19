"""Catalog selection and CLI safety detectors; these never certify live journeys."""
import contextlib
from dataclasses import replace
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import benchmark_catalog as catalog
import core
import giga
from loadlab_scenarios import scenario_presets


class CatalogTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.checks = giga.load_checks()
        cls.scenarios = scenario_presets()

    def resolve(self, features=(), source=None, checks=None, scenarios=None):
        return catalog.resolve(features, checks=self.checks if checks is None else checks,
                               scenarios=self.scenarios if scenarios is None else scenarios, catalog=source)

    def modified(self, mutate):
        source = catalog.describe()
        source.pop("catalog_sha256")
        mutate(source)
        # A real file provides provenance even for deliberately malformed fixtures.
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "catalog.json"
            path.write_text(json.dumps(source))
            return catalog.describe(path)

    def test_baseline_is_inherited_once_with_actual_prefix_expansion(self):
        baseline = self.resolve()
        resolved = self.resolve(["files", "snapshots", "files"])
        self.assertEqual(resolved["check_ids"][0], "exec.rtt")
        self.assertEqual(resolved["check_ids"].count("wf.files.snapshot_clone"), 1)
        self.assertEqual(resolved["feature_ids"], ["files", "snapshots"])
        self.assertEqual(resolved["scenario_ids"].count("resume-burst"), 1)
        for key in ("flow_refs", "eval_profiles", "eval_suite_refs", "scenario_ids", "check_ids"):
            self.assertTrue(set(baseline[key]).issubset(resolved[key]))
        actual_files = {cid for cid in self.checks if cid.startswith(("files.", "wf.files.", "toolbox.files.", "parity.files."))}
        self.assertTrue(actual_files)
        self.assertTrue(actual_files.issubset(resolved["check_ids"]))
        self.assertEqual(len(resolved["check_ids"]), len(set(resolved["check_ids"])))
        self.assertEqual(self.resolve(["baseline"]), baseline)

    def test_prefixes_follow_new_actual_registrations_without_catalog_copy(self):
        cid = "files.catalog_regression_probe"
        before = self.resolve(["files"])
        try:
            @core.check(cid, "files")
            def detector(_ctx):
                raise AssertionError("resolution must not execute check bodies")
            after = self.resolve(["files"])
            self.assertIn(cid, after["check_ids"])
            self.assertNotEqual(before["selection_signature"], after["selection_signature"])
            self.assertNotIn(cid, self.resolve(["snapshots"])["check_ids"])
        finally:
            core.REGISTRY.pop(cid, None)

    def test_selected_order_and_signature_are_semantic_not_raw_bytes(self):
        left = self.resolve(["files", "snapshots"])
        right = self.resolve(["snapshots", "files"])
        self.assertNotEqual(left["selection_signature"], right["selection_signature"])
        changed = self.modified(lambda data: data["features"][0].update(description="Changed display wording"))
        selected = self.resolve(["files", "snapshots"], changed)
        self.assertNotEqual(left["catalog_sha256"], selected["catalog_sha256"])
        self.assertEqual(left["selection_signature"], selected["selection_signature"])
        self.assertEqual(left["catalog_sha256"], hashlib.sha256(catalog.CATALOG_PATH.read_bytes()).hexdigest())

    def test_once_loaded_catalog_is_not_mutable_by_callers(self):
        described = catalog.describe()
        described["baseline"]["check_ids"].clear()
        self.assertIn("exec.rtt", self.resolve()["check_ids"])

    def test_unknown_or_ambiguous_feature_selection_fails(self):
        for features in (["filse"], ["baseline", "files"], [""], [1]):
            with self.subTest(features=features), self.assertRaises(ValueError):
                self.resolve(features)

    def test_unknown_refs_fail_even_in_unselected_features(self):
        mutations = (
            lambda data: data["features"][-1]["check_ids"].append("missing.check"),
            lambda data: data["features"][-1]["check_prefixes"].append("missing.prefix."),
            lambda data: data["features"][-1]["scenario_ids"].append("missing-scenario"),
            lambda data: data["decision"]["required_load_ids"].append("missing-scenario"),
        )
        for mutate in mutations:
            with self.subTest(mutate=mutate), self.assertRaises(ValueError):
                self.resolve(source=self.modified(mutate))

    def test_missing_actual_registry_definitions_do_not_fall_back(self):
        checks = {cid: check for cid, check in self.checks.items() if cid != "exec.rtt"}
        with self.assertRaises(ValueError):
            self.resolve(["files"], checks=checks)
        with self.assertRaises(ValueError):
            self.resolve(["snapshots"], scenarios=self.scenarios[:-1])

    def test_duplicate_and_malformed_schema_rejected(self):
        mutations = (
            lambda data: data["features"].append(data["features"][0]),
            lambda data: data["features"][0]["flow_refs"].append(data["features"][0]["flow_refs"][0]),
            lambda data: data["features"][0].update(suite_tiers=["manual"]),
            lambda data: data["baseline"].update(suite_tiers=["development"]),
            lambda data: data["baseline"].update(eval_profiles=["unknown"]),
            lambda data: data["features"][0].update(check_ids="exec.rtt"),
            lambda data: data["load_space"].update(minimum_payloads=True),
            lambda data: data["dynamic_case_sets"][0].update(minimum_cases=499),
            lambda data: data["decision"].update(required_load_ids=[]),
            lambda data: data["decision"].update(required_case_set=[]),
            lambda data: data["baseline"].update(check_ids=[]),
            lambda data: data["baseline"].update(eval_profiles=[]),
            lambda data: data.update(commands=["echo fake-pass"]),
        )
        for mutate in mutations:
            with self.subTest(mutate=mutate), self.assertRaises(ValueError):
                self.modified(mutate)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "duplicate.json"
            path.write_text('{"schema_version":1,"schema_version":1}')
            with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
                catalog.describe(path)

    def cli(self, *args):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch("sys.argv", ["giga.py", *args]), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = giga.main()
        return code, stdout.getvalue(), stderr.getvalue()

    def test_real_cli_plans_without_target_credentials_and_exposes_exclusions(self):
        with patch.object(core.Target, "load", side_effect=AssertionError("must not resolve credentials")):
            code, out, _ = self.cli("catalog", "plan", "snapshots", "--cost", "light")
            self.assertEqual(code, 0)
            plan = json.loads(out)
            self.assertTrue(plan["excluded_checks"])
            self.assertNotIn("snapshot.restore_rolls_disk_back", plan["selected_check_ids"])
            self.assertIn("exec.rtt", plan["selected_check_ids"])
            code, out, _ = self.cli("catalog", "resolve", "files", "snapshots")
            self.assertEqual(code, 0)
            self.assertIn("wf.files.snapshot_clone", json.loads(out)["check_ids"])
            code, _, _ = self.cli("run", "--target", "never-load", "--feature", "files", "--check", "exec.rtt")
            self.assertEqual(code, 2)
            code, _, _ = self.cli("run", "--target", "never-load", "--feature", "typo")
            self.assertEqual(code, 2)

    def test_cost_or_kind_filters_cannot_silently_certify_feature(self):
        target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=("light",))
        with patch.object(core.Target, "load", return_value=target), patch.object(core, "run_check") as run:
            code, _, err = self.cli("run", "--target", "fixture", "--feature", "snapshots", "--sha", "fixture")
            self.assertEqual(code, 2)
            self.assertIn("excluded_checks", err)
            run.assert_not_called()
            code, _, _ = self.cli("run", "--target", "fixture", "--feature", "files", "--only", "perf", "--sha", "fixture")
            self.assertEqual(code, 2)
            run.assert_not_called()

    def test_run_header_retains_real_selection_and_skip_is_unproven(self):
        # Exercise the real runner/result writer with offline detector functions;
        # no platform check bodies or external resources are executed here.
        def passing(ctx):
            ctx.metric("detector", 1)
        def unavailable(_ctx):
            raise core.Skip("fixture absent")
        resolved = self.resolve(["files"])
        reg = {cid: replace(check, fn=unavailable if cid == "wf.files.atomic_visibility" else passing)
               for cid, check in self.checks.items()}
        target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=("light", "heavy", "destructive"))
        with tempfile.TemporaryDirectory() as tmp, patch.object(giga, "load_checks", return_value=reg), \
                patch.object(core.Target, "load", return_value=target):
            path = Path(tmp) / "results.jsonl"
            code, _, _ = self.cli("run", "--target", "fixture", "--feature", "files", "--sha", "fixture", "--out", str(path), "--parallel", "1", "--max-sandboxes", "7")
            self.assertEqual(code, 2)
            rows = [json.loads(line) for line in path.read_text().splitlines()]
            self.assertEqual(rows[0]["benchmark_catalog"], resolved)
            self.assertEqual(rows[0]["checks"], resolved["check_ids"])
            self.assertEqual(target.run_budget, 7)
            self.assertEqual(next(row for row in rows[1:] if row["check"] == "wf.files.atomic_visibility")["status"], "skip")


if __name__ == "__main__":
    unittest.main()
