"""Offline false-green regressions: observed outcomes, not API field wiring."""
import copy
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import core
import loadlab
import loadlab_engine as eng
from deploy import loadlab_nightly as nightly
from test_loadlab_identity import product_fixture


def spec(**changes):
    return {"target": "lane", "duration_s": 30, "warmup_s": 0, "reps": 3,
            "workflows": ["W1"], "checks": ["files.probe"],
            "load": [{"gen": "C1", "level": "small"}], **changes}


def evidence():
    return {"grades": {"W1": "✓"}, "why": {}, "rep_grades": {"W1": ["✓"] * 3},
            "baselines": {"W1": {"_reps": 3, "create": 10}},
            "checks": {"files.probe": {"pass": 1, "fail": 0, "skip": 0,
                                      "observations": [{"status": "pass", "t": [110, 111]}]}},
            "load": {"measured_requests": 20,
                     "generators": {"C1": {"status": "started", "rounds": 3, "ops": 20}}},
            "cleanup": {"leaked": 0, "unverified": []}, "state_loss": 0,
            "evidence": {"workflows": {"W1": {"repetitions": [
                {"status": "pass", "grade": "✓", "t": [101 + 2 * i, 102 + 2 * i]}
                for i in range(3)]}}},
            "running_s": 30, "running_window": [100, 130]}


class VerdictTests(unittest.TestCase):
    def result(self, summary=None, request=None, state="done"):
        return eng.apply_verdict(summary if summary is not None else evidence(), request or spec(), state)

    def test_complete_proven_evidence_passes(self):
        self.assertEqual(self.result()["verdict"], "PASS")

    def test_untimed_counters_or_grades_cannot_qualify_stress_success(self):
        for missing in ("check_observations", "workflow_times"):
            summary = evidence()
            if missing == "check_observations":
                summary["checks"]["files.probe"].pop("observations")
            else:
                for repetition in summary["evidence"]["workflows"]["W1"]["repetitions"]:
                    repetition.pop("t")
            with self.subTest(missing=missing):
                self.assertEqual(self.result(summary)["verdict"], "INVALID")

    def test_generator_self_report_without_request_measurements_is_unproven(self):
        for count in (None, 0):
            summary = evidence()
            if count is None:
                del summary["load"]["measured_requests"]
            else:
                summary["load"]["measured_requests"] = count
            self.assertEqual(self.result(summary)["verdict"], "INVALID")

    def test_unhealthy_or_drifted_environment_cannot_prove_a_pass(self):
        summary = evidence()
        summary["suspect"] = ["host has a zombie VM", "lane build differs from the reference"]
        self.assertEqual(self.result(summary)["verdict"], "INVALID")

    def test_missing_skip_only_and_error_checks_never_pass(self):
        for checks in ({}, {"files.probe": {"pass": 0, "fail": 0, "skip": 2}},
                       {"files.probe": {"pass": 1, "fail": 0, "error": 1,
                                        "observations": [{"status": "pass", "t": [110, 111]},
                                                         {"status": "error", "t": [112, 113]}]}}):
            with self.subTest(checks=checks):
                summary = evidence()
                summary["checks"] = checks
                self.assertEqual(self.result(summary)["verdict"], "INVALID")
                self.assertIn("files.probe", summary["checks"])

    def test_one_missing_rep_or_baseline_invalidates_an_apparent_green(self):
        for key in ("rep_grades", "baselines"):
            summary = evidence()
            summary[key] = {"W1": ["✓", "✓"]} if key == "rep_grades" else {}
            self.assertEqual(self.result(summary)["verdict"], "INVALID")

    def test_any_real_failure_dominates_missing_evidence_and_stop(self):
        for key, value in (("grades", {"W1": "✗"}),
                           ("checks", {"files.probe": {"pass": 0, "fail": 1, "last_fail": "wrong file bytes"}}),
                           ("state_loss", 1)):
            summary = evidence()
            summary.update({key: value, "baselines": {}, "cleanup": {"leaked": None}})
            self.assertEqual(self.result(summary, state="stopped")["verdict"], "FAIL")

    def test_skipped_failed_missing_and_dead_generators_invalidate(self):
        for generator in ({}, {"status": "startup_failed", "error": "fixture unavailable"},
                          {"status": "started", "rounds": 2, "ops": 5, "skipped": "round skipped"},
                          {"status": "started", "rounds": 2, "ops": 5, "round_errors": ["ValueError"]},
                          {"status": "started", "rounds": 2, "ops": 5, "setup_short": {"ready": 1, "wanted": 4}},
                          {"status": "started", "rounds": 2, "ops": 5, "generator_invalid": {"dirty_failed": ["short write"]}},
                          {"status": "started", "rounds": 2, "ops": 5, "still_running_after_join": True}):
            summary = evidence()
            summary["load"]["generators"] = {"C1": generator} if generator else {}
            self.assertEqual(self.result(summary)["verdict"], "INVALID")
            self.assertIn("C1", summary["load"]["generators"])

    def test_short_stopped_partial_and_braked_runs_are_not_green(self):
        for changes, state in (({}, "stopped"), ({"running_s": 20}, "done"),
                               ({"partial": True}, "done"), ({"brake": "memory guard"}, "done"),
                               ({"worker_errors": ["thread timed out"]}, "done")):
            summary = evidence()
            summary.update(changes)
            self.assertEqual(self.result(summary, state=state)["verdict"], "INVALID")

    def test_cleanup_uncertainty_is_invalid_but_observed_leak_is_sticky_fail(self):
        for cleanup in ({}, {"leaked": None}, {"leaked": 0, "unverified": ["org-a"]}):
            summary = evidence()
            summary["cleanup"] = cleanup
            self.assertEqual(self.result(summary)["verdict"], "INVALID")
        summary = evidence()
        summary["cleanup"] = {"leaked": 2}
        summary["after_exit"] = {"leaked": 0}
        self.assertEqual(self.result(summary)["verdict"], "FAIL")
        summary["cleanup"] = {"leaked": 0}
        self.assertEqual(self.result(summary)["verdict"], "FAIL")

    def test_mix_harness_drops_and_early_exit_are_not_successful_load(self):
        for extra in ({"summary": {"harness_share": .1, "ops": {"exec": {"n": 4}}}},
                      {"summary": {"ops": {"exec": {"n": 4}}}, "finished_at": 110}):
            summary = evidence()
            summary["load"]["generators"] = {"mix": {"status": "started", **extra}}
            self.assertEqual(self.result(summary, spec(load=[{"gen": "mix"}]))["verdict"], "INVALID")


class RegisteredRuntimePinTests(unittest.TestCase):
    def bound(self):
        before = product_fixture(at=90)
        after = product_fixture(at=131)
        request = spec(expected_runtime_identity=eng.product_observer.signature(before))
        summary = evidence()
        summary["evidence"]["source"] = {
            "product_identity": before["control_plane_version"],
            "product_observation": eng.product_observer.stability(before, after),
        }
        return request, summary

    def test_registered_pass_requires_the_actual_pinned_runtime_through_measurement(self):
        request, summary = self.bound()
        self.assertEqual(eng.apply_verdict(summary, request, "done")["verdict"], "PASS")
        for mutation in ("wrong_pin", "missing_before", "changed_host", "late_before"):
            with self.subTest(mutation=mutation):
                request, summary = self.bound()
                observation = summary["evidence"]["source"]["product_observation"]
                if mutation == "wrong_pin":
                    request["expected_runtime_identity"] = "sha256:" + "0" * 64
                elif mutation == "missing_before":
                    observation.pop("before")
                elif mutation == "changed_host":
                    observation["after"]["hosts"]["host-a"]["agent_main_pid"] += 1
                else:
                    observation["before"]["completed_at"] = 101
                self.assertEqual(eng.apply_verdict(summary, request, "done")["verdict"], "INVALID")

    def test_valid_pin_never_erases_recorded_confounders_or_real_failure(self):
        request, summary = self.bound()
        summary["suspect"] = ["host was unhealthy"]
        self.assertEqual(eng.apply_verdict(summary, request, "done")["verdict"], "INVALID")
        summary["state_loss"] = 1
        self.assertEqual(eng.apply_verdict(summary, request, "done")["verdict"], "FAIL")

    def test_real_failure_stays_failed_when_runtime_evidence_is_missing(self):
        request, summary = self.bound()
        summary["evidence"]["source"]["product_observation"].pop("after")
        summary["checks"]["files.probe"]["fail"] = 1
        self.assertEqual(eng.apply_verdict(summary, request, "done")["verdict"], "FAIL")

    def test_runtime_pin_cannot_authorize_native_fixture_permissions(self):
        request = spec(checks=[], load=[], dynamic_cases={"selection": "all"},
                       expected_runtime_identity="sha256:" + "a" * 64)
        with self.assertRaises(eng.SpecError):
            eng.validate(request, planning=True)

    def test_malformed_registered_pin_is_rejected(self):
        for pin in (True, None, "sha256:not-a-digest"):
            with self.subTest(pin=pin), self.assertRaises(eng.SpecError):
                eng.validate(spec(checks=[], load=[], expected_runtime_identity=pin), planning=True)


class RunnerEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = patch.object(eng, "ROOT", self.tmp.name)
        self.root.start()
        self.run = eng.Run(spec(), "ll-fixture")

    def tearDown(self):
        self.run.rd.close()
        self.root.stop()
        self.tmp.cleanup()

    def test_stopping_one_generator_cannot_delete_another_generators_boxes(self):
        import aggressors  # registers the real C8/C11 adapters
        org = core.Ctx(core.Target("aggressor-org", "http://fixture", "fixture"), "same-run")
        read = eng.AggGen("C8", org, [org], "small")
        files = eng.AggGen("C11", org, [org], "small")
        read.cm.orgs[0].sandboxes.append("sbx_reads")
        files.cm.orgs[0].sandboxes.append("sbx_files")
        deleted = []
        with patch.object(core.Ctx, "delete", autospec=True,
                          side_effect=lambda _ctx, sid: deleted.append(sid) or 204):
            read.cm._teardown()
        self.assertEqual(deleted, ["sbx_reads"])
        self.assertEqual(files.cm.orgs[0].sandboxes, ["sbx_files"])
        self.assertEqual(org.sandboxes, [])

    def test_startup_exception_survives_to_the_verdict(self):
        generator = SimpleNamespace(orgs=[], start=Mock(side_effect=RuntimeError("pool setup failed")), stop=Mock())
        with patch.object(eng, "AggGen", return_value=generator):
            self.run._start_generator(self.run.spec["load"][0], None, [], 30, "lane")
        summary = evidence()
        summary["load"]["generators"] = self.run._stop_generators()
        self.assertEqual(eng.apply_verdict(summary, self.run.spec, "done")["verdict"], "INVALID")
        self.assertIn("pool setup failed", summary["load"]["generators"]["C1"]["error"])

    def test_aggressor_round_exceptions_retain_failure_kind(self):
        for exception, expected in ((RuntimeError("sampler broke"), "round_errors"),
                                    (core.Fail("checksum changed"), "correctness_failures")):
            cm = SimpleNamespace(a=SimpleNamespace(round=Mock(side_effect=exception), setup=Mock()),
                                 summary=Mock(return_value={"rounds": 1, "ops": 1}))
            with patch.object(eng.lk, "aggressor", return_value=cm):
                gen = eng.AggGen("C1", None, [], "small")
                with self.assertRaises(type(exception)):
                    gen.cm.a.round()
                self.assertIn(str(exception), gen.stats()[expected][0])

    def test_summary_uses_real_grading_without_diluting_missing_or_failed_reps(self):
        import checks_continuity as cc
        self.run.t_run0, self.run.t_run1 = 100, 130
        passing = {"status": "pass", "steps": {"create": 10}, "detail": ""}
        base = {"W1": {"_reps": 3, "create": 10}}
        self.run.ep_reps = {"W1": [{**copy.deepcopy(passing), "t": [101 + 2 * i, 102 + 2 * i]}
                                  for i in range(3)]}
        self.run.checks = evidence()["checks"]
        self.run.tap.scopes["load"] = {"logical": [(110.0, "get", 200, 10.0, 10.0, False)],
                                       "attempts": [], "waits": [],
                                       "observer_contexts": 0, "unobserved_contexts": 1}

        def summary(baselines):
            result = self.run._summary(cc, baselines, {}, evidence()["load"]["generators"],
                                       {"leaked": 0}, None)
            return eng.apply_verdict(result, self.run.spec, "done")

        self.assertEqual(summary(base)["verdict"], "PASS")
        self.assertEqual(summary({})["verdict"], "INVALID")
        self.run.ep_reps["W1"].pop()
        self.assertEqual(summary(base)["verdict"], "INVALID")
        self.run.ep_reps["W1"].append({"status": "fail", "detail": "file bytes changed"})
        self.assertEqual(summary({})["verdict"], "FAIL")

    def test_final_generator_loss_survives_without_a_watch_tick(self):
        import checks_continuity as cc
        self.run.spec["workflows"] = []
        self.run.spec["checks"] = []
        self.run.t_run0, self.run.t_run1 = 100, 130
        stats = {"C1": {"status": "started", "rounds": 1, "ops": 1,
                        "state_lost": ["last round checksum changed"]}}
        result = self.run._summary(cc, {}, {}, stats, {"leaked": 0}, None)
        eng.apply_verdict(result, self.run.spec, "done")
        self.assertEqual(result["state_loss"], 1)
        self.assertEqual(result["verdict"], "FAIL")
        self.assertIn("last round checksum changed", result["state_loss_detail"][0])

    def test_skipped_check_emits_skip_and_nonpassing_overall_gate(self):
        summary = evidence()
        summary["checks"]["files.probe"]["pass"] = 0
        summary["checks"]["files.probe"]["skip"] = 2
        summary["checks"]["files.probe"]["observations"] = [
            {"status": "skip", "t": [110, 111]}, {"status": "skip", "t": [112, 113]}]
        eng.apply_verdict(summary, self.run.spec, "done")
        self.run._giga_rows(summary)
        with open(self.run.rd.path("giga.jsonl")) as fh:
            rows = [json.loads(line) for line in fh]
        by_check = {row["check"]: row for row in rows if not row.get("header")}
        self.assertEqual(by_check["files.probe"]["status"], "skip")
        self.assertEqual(by_check["loadlab.run"]["status"], "fail")
        self.assertEqual(by_check["loadlab.run"]["metrics"]["verdict"], "INVALID")

    def test_mix_wrong_bytes_remain_fail_when_artifact_write_fails(self):
        import loadmix
        summary = {"harness_share": .5, "ops": {"exec": {"n": 1, "latency": {}, "errors": {}}}}
        rows = [{"op": "exec", "code": 200, "ok": False, "error": "exec answered wrong bytes"}]
        gen = eng.MixGen(SimpleNamespace(run_id="fixture"), [], 1, 30, "lane", self.run.rd)
        with patch.object(loadmix, "run_mix", return_value=(summary, rows, [])), \
             patch.object(eng.lk, "save_rows", side_effect=OSError("artifact disk full")):
            gen._run()
        recorded = evidence()
        recorded["load"]["generators"] = {"mix": {"status": "started", **gen.stats()}}
        result = eng.apply_verdict(recorded, spec(load=[{"gen": "mix"}]), "done")
        self.assertEqual(result["verdict"], "FAIL")
        self.assertIn("generator_correctness", {reason["code"] for reason in result["verdict_reasons"]})


class CacheAndConsumerTests(unittest.TestCase):
    def test_cache_rejects_changed_template_config_build_and_unknown_identity(self):
        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
            target = SimpleNamespace(api="http://fixture", template="pt-base", shape=(1, 1024, 10), meta={})
            ctx = SimpleNamespace(t=target, req=Mock(return_value=(200, [{"id": "tpl-a", "state": "ready"}], 0)))
            product = product_fixture()
            identity = eng.baseline_identity(ctx, product)
            self.assertIsNotNone(identity)
            base = {"W1": {"_reps": 3, "create": 10}}
            eng.save_baseline("lane", base, identity)
            self.assertEqual(eng.load_baseline("lane", ["W1"], identity), base)
            for field, value in (("template", "other"), ("shape", (2, 2048, 10)), ("meta", {"flag": True})):
                old = getattr(target, field)
                setattr(target, field, value)
                self.assertEqual(eng.load_baseline("lane", ["W1"], eng.baseline_identity(ctx, product)), {})
                setattr(target, field, old)
            for build, fixture in (("git:bbbbbbbbbbbb", "tpl-a"), ("git:aaaaaaaaaaaa", "tpl-b")):
                ctx.req.return_value = (200, [{"id": fixture, "state": "ready"}], 0)
                self.assertEqual(eng.load_baseline("lane", ["W1"], eng.baseline_identity(ctx, product_fixture(build))), {})
            changed_host = copy.deepcopy(product)
            changed_host["hosts"]["host-a"]["kernel_release"] = "6.9.0-fixture"
            self.assertEqual(eng.load_baseline("lane", ["W1"], eng.baseline_identity(ctx, changed_host)), {})
            self.assertIsNone(eng.baseline_identity(ctx, {"control_plane_version": "git:aaaaaaaaaaaa"}))
            self.assertEqual(eng.load_baseline("lane", ["W1"]), {})
            ctx.req.side_effect = RuntimeError("identity unreachable")
            self.assertIsNone(eng.baseline_identity(ctx, product))

    def test_baseline_rejects_changed_measurement_code(self):
        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root), \
             patch.object(eng, "__file__", os.path.join(root, "loadlab_engine.py")):
            target = SimpleNamespace(api="http://fixture", template="pt-base", shape=(1, 1024, 10), meta={})
            ctx = SimpleNamespace(t=target, req=Mock(return_value=(200, [{"id": "same-template", "state": "ready"}], 0)))
            probe = os.path.join(root, "checks_probe.py")
            with open(probe, "w") as handle:
                handle.write("measurement version one")
            identity = eng.baseline_identity(ctx, product_fixture())
            base = {"W1": {"_reps": 3, "create": 10}}
            eng.save_baseline("lane", base, identity)
            with open(probe, "w") as handle:
                handle.write("changed oracle and timing boundaries")
            self.assertEqual(eng.load_baseline("lane", ["W1"], eng.baseline_identity(ctx, product_fixture())), {})

    def test_api_cannot_reuse_green_summary_after_runner_dies(self):
        with tempfile.TemporaryDirectory() as root, patch.object(loadlab, "ROOT", root):
            directory = os.path.join(root, "ll-dead")
            os.mkdir(directory)
            for name, value in (("spec.json", spec()), ("summary.json", evidence()),
                                ("status.json", {"state": "running", "id": "ll-dead"})):
                loadlab._write(os.path.join(directory, name), value)
            with patch.object(loadlab, "_unit_active", return_value=False):
                result = loadlab.summary_of("ll-dead")
                listed = loadlab.list_runs()
            self.assertEqual(result["verdict"], "INVALID")
            self.assertEqual(listed[0]["summary"]["verdict"], "INVALID")

    def test_recorded_dynamic_failure_survives_missing_or_stale_summary(self):
        summaries = (None, {"partial": True},
                     {"dynamic_cases": {"observed_failures": 0}})
        with tempfile.TemporaryDirectory() as root, patch.object(loadlab, "ROOT", root):
            for index, saved in enumerate(summaries):
                with self.subTest(saved=saved):
                    rid = f"ll-interrupted-{index}"
                    directory = os.path.join(root, rid)
                    os.mkdir(directory)
                    loadlab._write(os.path.join(directory, "spec.json"),
                                   spec(benchmark_profile="fixture", workflows=[], checks=[], load=[]))
                    loadlab._write(os.path.join(directory, "status.json"),
                                   {"state": "failed", "dynamic_progress": {"failed": 1}})
                    if saved is not None:
                        loadlab._write(os.path.join(directory, "summary.json"), saved)
                    direct = loadlab.summary_of(rid)
                    listed = next(row for row in loadlab.list_runs() if row["id"] == rid)["summary"]
                    for result in (direct, listed):
                        self.assertEqual(result["verdict"], "FAIL")
                        self.assertTrue(any(reason["code"] == "dynamic_case_failure"
                                            and reason["outcome"] == "FAIL"
                                            for reason in result["verdict_reasons"]))

    def test_dynamic_progress_cannot_qualify_a_missing_final_summary(self):
        with tempfile.TemporaryDirectory() as root, patch.object(loadlab, "ROOT", root):
            for state in ("failed", "done"):
                with self.subTest(state=state):
                    rid = f"ll-unfinished-{state}"
                    directory = os.path.join(root, rid)
                    os.mkdir(directory)
                    loadlab._write(os.path.join(directory, "spec.json"),
                                   spec(benchmark_profile="fixture", workflows=[], checks=[], load=[]))
                    loadlab._write(os.path.join(directory, "status.json"), {
                        "state": state,
                        "dynamic_progress": {"failed": 0, "oracle_pass": 549, "complete": True},
                    })
                    result = loadlab.summary_of(rid)
                    self.assertEqual(result["verdict"], "INVALID")
                    self.assertTrue(any(reason["code"] == "partial_summary"
                                        for reason in result["verdict_reasons"]))

    def test_retrospective_environment_confounder_invalidates_a_green_report(self):
        run = {"state": "done", "spec": spec(), "summary": evidence()}
        job = {"id": "ll-fixture", "preset": "fixture", "target": "lane"}
        with patch.object(nightly, "call", return_value=run), \
             patch.object(nightly, "previous", return_value=None):
            report, _ = nightly.build_report("fixture-date", [job], {}, ["host was unhealthy"])
        self.assertEqual(report["runs"][0]["verdict"], "INVALID")
        self.assertEqual(nightly.report_verdict(report)["verdict"], "INVALID")

    def test_nightly_never_normalizes_persistent_failure_or_invalidity(self):
        run = {"state": "done", "spec": spec(), "summary": evidence()}
        run["summary"]["checks"]["files.probe"].update(fail=1, last_fail="wrong bytes")
        self.assertTrue(nightly.regressions(run, copy.deepcopy(run)))
        run["summary"] = evidence()
        run["summary"]["checks"] = {}
        self.assertTrue(nightly.regressions(run, None))
        report = nightly.report_verdict({"runs": [{"verdict": "PASS"}],
                                         "leaks": [{"target": "lane", "org": "a", "error": "cannot list"}]})
        self.assertEqual(report["verdict"], "INVALID")

    def test_rebuild_cannot_promote_a_timed_out_battery_after_its_run_finishes(self):
        date = "fixture-date"
        rid = "ll-finished-late"
        old = {"date": date, "ts": 130, "verdict": "INVALID", "unfinished": [rid],
               "runs": [{"id": rid, "preset": "fixture", "target": "lane"}]}
        completed = {"state": "done", "spec": spec(), "summary": evidence()}
        with tempfile.TemporaryDirectory() as root, patch.object(nightly, "OUT_DIR", root), \
             patch.object(nightly, "call", return_value=completed), \
             patch.object(nightly, "previous", return_value=None):
            with open(os.path.join(root, f"{date}.json"), "w") as handle:
                json.dump(old, handle)
            result = nightly.rebuild(date, [])
            with open(os.path.join(root, f"{date}.json")) as handle:
                report = json.load(handle)
            with open(os.path.join(root, "latest.json")) as handle:
                latest = json.load(handle)
        self.assertEqual(report["runs"][0]["verdict"], "PASS")
        self.assertEqual(report["verdict"], "INVALID")
        self.assertEqual(latest["verdict"], "INVALID")
        self.assertEqual(result, 1)


class CorrectnessCampaignTests(unittest.TestCase):
    def catalog(self):
        checks = [{"id": f"files.probe_{i}", "category": "files", "kind": "correctness",
                   "cost": "light", "serial": False} for i in range(5)]
        checks += [{"id": "lifecycle.disruptive", "category": "lifecycle", "kind": "correctness",
                    "cost": "heavy", "serial": True},
                   {"id": "auth.profile_avatar_roundtrip", "category": "auth", "kind": "correctness",
                    "cost": "light", "serial": False}]
        return {"checks": checks, "presets": []}

    def test_campaign_batches_every_eligible_check_and_records_exclusions(self):
        batches, selection = nightly.correctness_plan(self.catalog(), "lane")
        selected = [cid for batch in batches for cid in batch["spec"]["checks"]]
        self.assertEqual(selected, selection["selected"])
        self.assertEqual(len(selected), 5)
        self.assertEqual(len(selection["excluded"]), 2)
        self.assertEqual([len(batch["spec"]["checks"]) for batch in batches], [4, 1])
        self.assertTrue(all(batch["spec"]["target"] == "lane" and not batch["spec"]["workflows"]
                            for batch in batches))
        with self.assertRaises(ValueError):
            nightly.correctness_plan(self.catalog(), "dev")

    def test_campaign_manifest_survives_crash_during_first_submission(self):
        catalog = self.catalog()
        with tempfile.TemporaryDirectory() as root, patch.object(nightly, "OUT_DIR", root), \
             patch.object(nightly.sys, "argv", ["nightly", "--correctness-battery", "--target", "lane"]), \
             patch.object(nightly, "call", side_effect=[catalog, KeyboardInterrupt()]):
            with self.assertRaises(KeyboardInterrupt):
                nightly.main()
            manifests = [name for name in os.listdir(root) if name.endswith("-manifest.json")]
            self.assertEqual(len(manifests), 1)
            with open(os.path.join(root, manifests[0])) as fh:
                manifest = json.load(fh)
            self.assertEqual(len(manifest["jobs"]), 2)
            self.assertEqual([job["state"] for job in manifest["jobs"]], ["submitting", "planned"])
            self.assertEqual(len(manifest["selection"]["selected"]), 5)

    def test_missing_and_skipped_checks_never_count_as_proven_coverage(self):
        report = nightly.report_verdict({"selection": {"selected": ["files.a", "files.b", "files.c"]},
                    "runs": [{"verdict": "INVALID", "requested_checks": ["files.a", "files.b", "files.c"],
                              "verdict_reasons": [{"outcome": "INVALID", "code": "generator_not_started"}],
                              "checks": {"files.a": {"pass": 1}, "files.b": {"skip": 2}}}]})
        self.assertEqual(report["coverage"]["passed_under_valid_load"], [])
        self.assertEqual(report["coverage"]["unproven"], ["files.a", "files.b", "files.c"])
        self.assertEqual(report["verdict"], "INVALID")


if __name__ == "__main__":
    unittest.main()
