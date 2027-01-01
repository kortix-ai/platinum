"""Real local HTTP/process/file oracles; not live Platinum load certification."""
import json
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import test_dynamic_cases as support


class PipelinePlatform(support.LocalPlatform):
    pipeline_fault = None

    def dispatch(self, method, url, data):
        parsed = urlsplit(url)
        body = json.loads(data) if method == "POST" and data else {}
        if (self.pipeline_fault == "stale_input" and method == "PUT" and
                parse_qs(parsed.query).get("path", [""])[0].endswith("/input.bin") and data.startswith(b"\x00next:")):
            return 200, b"", {}
        result = super().dispatch(method, url, data)
        if parsed.path.endswith("/exec") and "producer_source=" in body.get("cmd", ""):
            sid = parsed.path.split("/")[3]
            output = Path(self.disks[sid], "output.bin")
            failed_leg = "fail=True" in body["cmd"]
            if self.pipeline_fault == "partial_publish" and failed_leg:
                output.write_bytes(b"partial")
            elif self.pipeline_fault == "wrong_output" and not failed_leg:
                raw = output.read_bytes()
                output.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
            elif self.pipeline_fault == "wrong_mode" and not failed_leg:
                output.chmod(0o600)
            elif self.pipeline_fault == "staging_residue":
                Path(self.disks[sid], "staged.bin").write_bytes(b"uncommitted")
        if parsed.path.endswith("/start") and self.pipeline_fault == "cycle_loss":
            Path(self.disks[parsed.path.split("/")[3]], "output.bin").write_bytes(b"")
        return result


class PipelineWorkflows(unittest.TestCase):
    case = support.DynamicCasesTests.case
    run_one = support.DynamicCasesTests.run_one
    assert_pass = support.DynamicCasesTests.assert_pass

    def setUp(self):
        from unittest.mock import patch
        import dynamic_cases as d
        from core import Ctx, Target
        self.enterContext(patch.dict(d.RESPONSE_WINDOWS, {key: 0.5 for key in d.RESPONSE_WINDOWS}))
        self.platform = PipelinePlatform()
        self.addCleanup(self.platform.close)
        self.ctx = Ctx(Target("offline", f"http://127.0.0.1:{self.platform.server.server_port}", "not-a-credential",
                              allow=("light", "heavy"), budget_sandboxes=100,
                              meta={"file_workflow_isolated": True}), "pipeline-offline")
        self.fixture = d.OwnedFixture(self.ctx, cleanup_s=3)
        self.platform.root = self.fixture.root
        self.addCleanup(self.fixture.close)

    def test_curated_jobs_preserve_previous_artifact_then_publish_exact_recovery(self):
        import dynamic_cases as d
        for descriptor in d.catalog():
            if descriptor["family"] == "pipeline":
                with self.subTest(recipe=descriptor["params"]):
                    self.assert_pass(self.run_one(descriptor))

    def test_partial_failed_job_cannot_replace_last_good_artifact(self):
        self.platform.pipeline_fault = "partial_publish"
        row = self.run_one(self.case("pipeline"))
        self.assertEqual(row["status"], "fail", row)
        self.assertFalse(row["oracle_verified"])
        self.assertEqual(row["cleanup"]["status"], "pass")

    def test_api_acknowledgement_does_not_prove_new_input_was_committed(self):
        self.platform.pipeline_fault = "stale_input"
        row = self.run_one(self.case("pipeline"))
        self.assertEqual(row["status"], "fail", row)
        self.assertEqual(row["failure_category"], "file_bytes")

    def test_same_length_wrong_pipeline_bytes_fail_client_oracle(self):
        self.platform.pipeline_fault = "wrong_output"
        row = self.run_one(self.case("pipeline", transform="indexed_xor"))
        self.assertEqual(row["status"], "fail", row)
        self.assertEqual(row["failure_category"], "file_bytes")

    def test_success_cannot_hide_wrong_permissions_or_uncommitted_files(self):
        for fault in ("wrong_mode", "staging_residue"):
            with self.subTest(fault=fault):
                self.platform.pipeline_fault = fault
                row = self.run_one(self.case("pipeline"))
                self.assertEqual(row["status"], "fail", row)
                self.assertEqual(row["failure_category"], "metadata_or_inventory")

    def test_modeled_resume_loss_is_detected_before_recovery_overwrites_evidence(self):
        self.platform.pipeline_fault = "cycle_loss"
        row = self.run_one(self.case("pipeline", cycle=True))
        self.assertEqual(row["status"], "fail", row)
        self.assertFalse(row["oracle_verified"])


if __name__ == "__main__":
    unittest.main()
