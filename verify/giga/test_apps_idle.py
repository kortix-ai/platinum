"""Offline oracles for the live Apps idle check, not physical guest proof."""
import copy
import sys
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_idle as idle
from core import Fail, Skip


class Rig:
    def __init__(self, defect=None, api="http://127.0.0.1:8000"):
        self.t = SimpleNamespace(api=api, name="rig")
        self.run_id = "offline123456"
        self.now = 1000.0
        self.defect = defect
        self.rows = {}
        self.calls = []
        self.metrics = {}
        self.witness = {}

    def reserve(self, count):
        self.reserved = count

    def sleep(self, seconds):
        self.now += seconds

    def metric(self, key, value):
        self.metrics[key] = value

    def req(self, method, path, body=None, **kwargs):
        self.calls.append((self.now, method, path, copy.deepcopy(body), kwargs))
        if path == "/v1/apps" and method == "GET":
            return (404 if self.defect == "disabled" else 200), [], {}
        if path == "/v1/apps" and method == "POST":
            aid = str(len(self.rows))
            self.rows[aid] = {"id": aid, "url": f"http://{aid}.localhost/", "currentSandboxId": "vm" + aid,
                              "currentDeploymentId": "d" + aid, "sleep_after_minutes": body["sleep_after_minutes"],
                              "deployment": {"id": "d" + aid}, "state": "running"}
            return 201, self.rows[aid].copy(), {}
        if path.startswith("/v1/templates/"):
            aid = path.rsplit("tpl", 1)[-1]
            return 200, {"state": "ready" if self.defect == "template_leak" else "deprecated" if self.rows[aid].get("deleted") else "ready"}, {}
        if path.startswith("/v1/sandboxes/"):
            aid = path.rsplit("vm", 1)[-1]
            row = self.rows[aid]
            state = "deleted" if row.get("deleted") else "stopped" if row["state"] == "sleeping" else "running"
            started = "restarted" if self.defect == "restart" and self.now > 1050 and aid == "0" else "original"
            policy = 1 if self.defect == "policy_drift" and aid == "0" and self.now > 1020 else row["sleep_after_minutes"] or 0
            return 200, {"state": state, "startedAt": started, "autoStopMinutes": policy}, {}
        if path == "/":
            if self.defect == "wake":
                return 503, b"unavailable", {}
            self.rows["1"]["state"] = "running"
            self.witness["1"] = ("control", self.now)
            return 200, b"nginx", {}
        aid = path.split("/")[3]
        row = self.rows[aid]
        if method == "DELETE":
            if self.defect == "cleanup" and aid == "0":
                return 500, {}, {}
            row["deleted"] = True
            return 200, {"state": "deleted"}, {}
        if method == "PATCH":
            if body["sleep_after_minutes"] == 0:
                return 200, {"sleep_after_minutes": None}, {}
            return (200 if self.defect == "invalid" else 400), {}, {}
        if path.endswith("/deployments"):
            return 200, [{"id": "d" + aid, "seq": 1, "status": "live", "templateId": "tpl" + aid}], {}
        if path.endswith("/exec"):
            script = body["cmd"][-1]
            if script == "true":
                self.witness[aid] = ("control", self.now)
                return 200, {"exit_code": 0, "stdout": ""}, {}
            if "setsid" in script:
                nonce = script.split("nonce=", 1)[1].split(";", 1)[0]
                self.witness[aid] = (nonce, self.now)
                return 200, {"exit_code": 0, "stdout": f"{nonce} boot 42\n{int(self.now)}\n"}, {}
            nonce, began = self.witness[aid]
            end = began + 2 if self.defect == "frozen" else self.now
            ticks = list(range(int(began), int(end) + 1, 2))
            if self.defect == "gap":
                ticks = [t for t in ticks if not began + 20 < t < began + 50]
            identity = "other" if self.defect == "identity" else f"{nonce} boot 42"
            return 200, {"exit_code": 0, "stdout": identity + "\n" + "\n".join(map(str, ticks)) + "\n"}, {}
        if row.get("deleted"):
            return 404, {}, {}
        if "0" in self.witness and "1" in self.witness:
            if aid == "1" and self.now - self.witness["1"][1] >= (0 if self.defect == "early_stop" else 65) and self.defect != "never_sleeps":
                row["state"] = "sleeping"
                if self.defect == "unsolicited_wake" and self.now > self.witness["1"][1] + 80:
                    row["state"] = "running"
            if aid == "0" and self.defect == "replacement" and self.now > 1050:
                row["currentSandboxId"] = "other-vm"
        return 200, row.copy(), {}


class AppsIdleTests(unittest.TestCase):
    def run_rig(self, rig):
        clock = SimpleNamespace(monotonic=lambda: rig.now, time=lambda: rig.now, sleep=rig.sleep)
        with patch.object(idle, "time", clock), patch("checks_apps.time", clock):
            idle.idle_guest_continuity(rig)

    def test_registered_runner_exercises_distinct_idle_policies_without_visits(self):
        rig = Rig()
        self.run_rig(rig)
        creates = [c[3] for c in rig.calls if c[1:3] == ("POST", "/v1/apps")]
        self.assertEqual([b["sleep_after_minutes"] for b in creates], [None, 1])
        self.assertTrue(all(b["slug"].startswith("pdev-") for b in creates))
        self.assertTrue(all(b["cpu"] == 1 and b["ram_mb"] == 512 for b in creates))
        visits = [c for c in rig.calls if c[2] == "/"]
        self.assertEqual(len(visits), 1)
        self.assertEqual(visits[0][4]["headers"]["Host"], "1.localhost")
        self.assertGreaterEqual(rig.metrics["apps_idle_observed_s"], 90)
        self.assertTrue(all(r["deleted"] for r in rig.rows.values()))
        self.assertFalse(any("admin" in c[2] for c in rig.calls))
        launches = [c for c in rig.calls if c[2].endswith("/exec") and "setsid" in c[3]["cmd"][-1]]
        syntax = subprocess.run(["sh", "-n"], input=launches[0][3]["cmd"][-1], text=True, capture_output=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)
        read = next(c for c in rig.calls if c[2].endswith("/exec") and c[3]["cmd"][-1].startswith("cat "))
        quiet = [c for c in rig.calls if launches[-1][0] < c[0] < read[0]]
        self.assertTrue(quiet)
        self.assertTrue(all(c[1] == "GET" and (c[2].startswith("/v1/apps/") or c[2].startswith("/v1/sandboxes/")) for c in quiet))

    def test_disabled_dev_only_reads_and_skips(self):
        rig = Rig("disabled", "https://api-dev.platinum.dev")
        with self.assertRaises(Skip):
            self.run_rig(rig)
        self.assertEqual([(c[1], c[2]) for c in rig.calls], [("GET", "/v1/apps")])

    def test_nonlocal_and_production_targets_never_receive_requests(self):
        for api in ("https://api.platinum.dev", "https://us-east.api.platinum.dev", "https://api-staging.platinum.dev", "http://api-dev.platinum.dev", "https://example.com", "http://127.0.0.1.example.com"):
            with self.subTest(api=api):
                rig = Rig(api=api)
                with self.assertRaises(Skip):
                    self.run_rig(rig)
                self.assertEqual(rig.calls, [])

    def test_bad_runtime_witness_or_policy_never_passes_and_always_cleans(self):
        for defect in ("frozen", "gap", "identity", "replacement", "restart", "never_sleeps", "wake", "invalid", "early_stop", "unsolicited_wake", "policy_drift", "template_leak"):
            with self.subTest(defect=defect):
                rig = Rig(defect)
                with self.assertRaises(Fail):
                    self.run_rig(rig)
                self.assertTrue(rig.rows)
                self.assertTrue(all(r.get("deleted") for r in rig.rows.values()))

    def test_cleanup_refusal_is_failure_and_other_resources_are_attempted(self):
        rig = Rig("cleanup")
        with self.assertRaisesRegex(Fail, "cleanup"):
            self.run_rig(rig)
        self.assertTrue(rig.rows["1"]["deleted"])


if __name__ == "__main__":
    unittest.main()
