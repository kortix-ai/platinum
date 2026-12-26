"""Tests for evidence/pr_report.py: test counts parsed from the runners' real summary lines,
the verdict a report states, and the one comment it keeps up to date."""
import copy, io, json, os, re, sys, unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pr_report  # noqa: E402

T = "2026-11-02T16:35:11.1234567Z "  # GitHub's log line prefix


def log(*lines):
    return "\n".join(T + l for l in lines) + "\n"


class ParseLogTests(unittest.TestCase):
    def test_bun_blocks_are_summed_across_one_job(self):
        # api-int runs one bun process per file: every block counts.
        r = pr_report.parse_log(log(" 4 pass", " 0 fail", "Ran 4 tests across 1 file. [3.1s]", " 7 pass", " 2 skip", " 1 fail"))
        self.assertEqual((r["pass"], r["fail"], r["skip"]), (11, 1, 2))

    def test_unittest_ok_and_failed(self):
        r = pr_report.parse_log(log("Ran 686 tests in 300.537s", "", "OK (skipped=5)", "Ran 15 tests in 0.08s", "FAILED (failures=2, errors=1)"))
        self.assertEqual((r["pass"], r["fail"], r["skip"]), (681 + 12, 3, 5))

    def test_bun_ran_line_is_not_unittest(self):
        r = pr_report.parse_log(log("Ran 127 tests across 13 files. [7.65s]", "OK"))
        self.assertEqual((r["pass"], r["fail"]), (0, 0))

    def test_pytest_summary(self):
        r = pr_report.parse_log(log("======================= 225 passed, 1 skipped in 13.14s ========================"))
        self.assertEqual((r["pass"], r["skip"]), (225, 1))

    def test_shell_suites_tally_counts_files_not_tests(self):
        # infra-sh prints each suite's cases, then "infra shell suites: N passed" over FILES.
        r = pr_report.parse_log(log("render-edge-env: 27 passed, 0 failed", "secret-gate: 10 passed, 0 failed, 1 skipped",
                                    "infra shell suites: 66 passed, 0 failed"))
        self.assertEqual((r["pass"], r["fail"], r["skip"]), (37, 0, 1))
        self.assertIn("66 shell suites ok", r["notes"])

    def test_go_json_counts_tests_not_packages(self):
        ev = lambda a, test=None: json.dumps({"Time": "2026-11-02T16:34:44Z", "Action": a, "Package": "p", **({"Test": test} if test else {})})
        r = pr_report.parse_log(log(ev("run", "TestA"), ev("pass", "TestA"), ev("pass", "TestB"), ev("skip", "TestC"), ev("fail", "TestD"), ev("pass")))
        self.assertEqual((r["pass"], r["fail"], r["skip"]), (2, 1, 1))

    def test_go_package_without_tests_and_plain_go_output(self):
        none = pr_report.parse_log(log(json.dumps({"Action": "skip", "Package": "pt-ka", "Time": "x"})))
        self.assertEqual(none["notes"], ["no Go tests in the package"])
        plain = pr_report.parse_log(log("ok  \tgithub.com/x/vold\t78.289s", "FAIL\tgithub.com/x/volgw\t2.1s"))
        self.assertEqual((plain["fail"], plain["notes"]), (1, ["1 Go package(s) ok, 1 FAIL"]))

    def test_notes_for_runs_without_test_counts(self):
        self.assertEqual(pr_report.parse_log(log('{"kind":"native-http-calibration","verdict":"PASS","workers":[]}'))["notes"],
                         ["runtime calibration PASS"])
        # The validator's own CLI tests print the same line first: the job's last one is check.py's.
        self.assertEqual(pr_report.parse_log(log("evidence: 1 file(s), 1 problem(s)", "evidence: 4 file(s), 0 problem(s)"))["notes"],
                         ["4 evidence file(s), 0 problem(s)"])
        self.assertEqual(pr_report.parse_log(log("compiling…", "done"))["notes"], ["no test summary in the log"])


def job(name, conclusion="success", status="completed", tests=None):
    return {"id": hash(name) % 10**6, "name": name, "status": status, "conclusion": conclusion, "html_url": f"https://x/{name}",
            "started_at": "2026-11-02T16:34:02Z", "completed_at": "2026-11-02T16:40:19Z",
            "tests": tests if tests is not None else {"pass": 10, "fail": 0, "skip": 1, "notes": []}}


PR = {"number": 2487, "head": {"sha": "e5419d1af" + "0" * 31}, "labels": [{"name": "feature"}, {"name": "ready-for-test"}]}
RUN = {"id": 41482555948, "html_url": "https://github.com/x/runs/1", "head_sha": PR["head"]["sha"]}
DOC = {"feature": "db-econnreset-transient", "claim": "A socket reset answers 503; 2 prod 500s in 24 h.",
       "metrics": [{"name": "unhandled 500s", "unit": "requests", "before": 2, "after": None, "n": 2, "where": "prod", "source": "journalctl | grep x|y"}],
       "tests": [{"id": "apiOnError.socketreset", "fails_without_change": True, "without_change": "500 instead of 503"}],
       "eval": [{"kind": "preprod-gate", "verdict": "PASS", "run_id": "e5419d1af000-20261102T170000Z", "reference": "r", "giga": "g", "commit": "e5419d1af000",
                 "tests": {"pass": 213, "total": 214, "not_run": 0, "fail": 0, "tiers": {"light": {"checks": 142, "pass": 142, "fail": 0, "skip": 0}}},
                 "latency_p50_ms": {"client.start": {"candidate": 115, "reference": 113, "state": "steady"}}}],
       "rollback": "git revert"}


class RenderTests(unittest.TestCase):
    def render(self, jobs, evidence=None, pr=PR, pr_dyn_status=("success", "✅ create_named PASS (keyed_create 900) · light 153/153 · lane e5419d1af")):
        return pr_report.render(pr, RUN, jobs, [("evidence/2487-db-econnreset-transient.json", DOC, [])] if evidence is None else evidence,
                                generated="2026-11-02 17:00 UTC", pr_dyn_status=pr_dyn_status)

    def test_a_cancelled_run_is_no_result_not_green(self):
        # #2583: a push superseded the first Tests run; its 15 cancelled jobs read "✅ 0/15 CI jobs".
        md = self.render([job("api-int", "cancelled", tests={}), job("api-unit", "cancelled", tests={}), job("edge", "skipped", tests={})])
        head = md.splitlines()[1]
        self.assertTrue(head.startswith("## ⚠️ Incomplete — 2 CI jobs cancelled (superseded or stopped: no result); 0/2 passed"), head)
        self.assertNotIn("✅ 0", md)
        # One cancelled beside a failure: the failure is the headline.
        md = self.render([job("api-int", "failure"), job("api-unit", "cancelled", tests={})])
        self.assertTrue(md.splitlines()[1].startswith("## ❌ Blocked — CI: 1 job failing (api-int)"), md.splitlines()[1])

    def test_all_green_fits_one_screen(self):
        md = self.render([job("api-int"), job("api-unit"), job("edge", "skipped", tests={})])
        self.assertTrue(md.startswith(pr_report.MARKER))
        self.assertIn("## ✅ Ready — CI, evidence and pre-prod gate passed\n", md)
        self.assertIn("> A socket reset answers 503; 2 prod 500s in 24 h.", md)
        for row in ("| CI | ✅ 2/2 jobs · 20 pass · 0 fail · 2 skip |", "| Evidence | ✅ 1 metric · 1 test fails without the change |",
                    "| Pre-prod gate | ✅ PASS · 213/214 dynamic · latency 1/1 steady |"):
            self.assertIn(row, md.split("<details>")[0])   # one table, one row per stage, on the screen
        visible = md.split("<details>")[0]
        self.assertLessEqual(len([l for l in visible.splitlines() if l and not l.startswith(("%%", "  ", "x", "```"))]), 12)
        self.assertIn("without the change, 500 instead of 503", md)   # folded, still there

    def test_a_gate_that_never_reached_the_lane_says_latency_not_measured(self):
        # 9d65f2c63 (2026-11-05): the roll proof failed, so the gate measured no candidate.
        # The report drew six 0 ms bars against the reference and said "latency 0/6 steady".
        gate = dict(DOC["eval"][0], verdict="FAIL", latency_p50_ms={
            "client.create": {"candidate": None, "reference": 597, "state": None},
            "client.start": {"candidate": 0, "reference": 108}})
        md = self.render([job("api-int")], evidence=[("evidence/2487-db-econnreset-transient.json", dict(DOC, eval=[gate]), [])])
        self.assertIn("❌ FAIL · 213/214 dynamic · latency not measured", md)
        self.assertNotIn("0/2 steady", md)
        self.assertNotIn("latency p50 ms", md)   # no chart of zeros
        # One measured row: only it is counted and drawn.
        gate["latency_p50_ms"]["client.stop"] = {"candidate": 341, "reference": 361, "state": "steady"}
        md = self.render([job("api-int")], evidence=[("evidence/2487-db-econnreset-transient.json", dict(DOC, eval=[gate]), [])])
        self.assertIn("latency 1/1 steady", md)
        self.assertIn('x-axis ["stop"]', md)

    def test_a_failing_job_fails_the_report(self):
        md = self.render([job("api-int", "failure", tests={"pass": 9, "fail": 1, "skip": 0, "notes": []}), job("go (hosts/host-agent)")])
        self.assertIn("## ❌ Blocked — CI: 1 job failing (api-int)\n", md)
        self.assertIn("| CI | ❌ 1/2 jobs · 19 pass · 1 fail · 1 skip · failing: api-int |", md)
        self.assertIn("**1 fail**", md)

    def test_running_jobs_say_so(self):
        md = self.render([job("api-int"), job("go", None, "in_progress", tests={})])
        self.assertIn("## ⏳ Waiting — CI running: 1/2 jobs done\n", md)
        self.assertIn("| CI | ⏳ 1/2 jobs · 10 pass · 0 fail · 1 skip · 1 running |", md)

    def test_a_feature_pr_without_evidence_fails(self):
        md = self.render([job("api-int")], evidence=[])
        self.assertIn("## ❌ Blocked — evidence missing (`feature` label)\n", md)
        self.assertIn("| Evidence | ❌ missing (`feature` label) |", md)
        plain = dict(PR, labels=[{"name": "ready-for-test"}])
        md = self.render([job("api-int")], evidence=[], pr=plain)
        self.assertIn("## ✅ Ready — CI passed\n", md)
        self.assertNotIn("| Evidence |", md)          # not a feature and no evidence: no row to read
        self.assertIn("| Release gate | — not run yet |", md)

    def test_invalid_evidence_and_a_review_gate_fail_with_the_problems_listed(self):
        bad = copy.deepcopy(DOC)
        bad["eval"][0]["verdict"] = "REVIEW"
        md = self.render([job("api-int")], evidence=[("evidence/2487-x.json", bad, ["evidence/2487-x.json: claim: hedges ('should work')"])])
        self.assertIn("## ❌ Blocked — evidence invalid (1 problem); pre-prod gate REVIEW\n", md)
        self.assertIn("❌ 1 problem: claim: hedges ('should work')", md)
        self.assertIn("- evidence/2487-x.json: claim: hedges ('should work')", md.split("<details>")[0])   # problems stay visible

    def test_the_panel_draws_jobs_and_gate_latency_like_the_benchmaxxer(self):
        md = self.render([job("api-unit", tests={"pass": 5927, "fail": 0, "skip": 27, "notes": []}), job("go (hosts/host-agent)", tests={"pass": 4072, "fail": 0, "skip": 115, "notes": []})])
        self.assertEqual(md.count("```mermaid"), 3)                        # tests per job, gate tiers, gate latency
        self.assertIn('x-axis ["api-unit", "go host-agent"]', md)          # most tests first, short names
        self.assertIn("  bar [5927, 4072]", md)
        self.assertIn('x-axis ["start"]', md)                              # client.start, shortened
        self.assertIn("  bar [115]\n  line [113]", md)
        self.assertIn('"plotColorPalette":"#f4a261, #af8de8"', md)          # the Benchmaxxer theme

    def test_the_gate_panel_draws_its_dynamic_tests_per_tier(self):
        d = copy.deepcopy(DOC)
        d["eval"][0]["tests"]["tiers"] = {"light": {"checks": 142, "pass": 142, "fail": 0, "skip": 0},
                                          "heavy": {"checks": 68, "pass": 67, "fail": 0, "skip": 1},
                                          "destructive": {"checks": 4, "pass": 4, "fail": 0, "skip": 0}}
        md = self.render([job("api-int")], evidence=[("evidence/2487-x.json", d, [])])
        self.assertIn('title "Pre-prod gate dynamic tests per tier (213/214 pass; 1 skip; bars pass, line checks)"', md)
        self.assertIn('x-axis ["light", "heavy", "destructive"]', md)
        self.assertIn("  bar [142, 67, 4]\n  line [142, 68, 4]", md)
        self.assertLess(md.index("dynamic tests per tier"), md.index("latency p50 ms"))   # what passed, then how fast

    def test_a_gate_without_tiers_draws_no_tier_panel(self):
        self.assertEqual(pr_report.tiers_chart({"tests": {"pass": 1, "total": 1}}), "")
        self.assertEqual(pr_report.tiers_chart({"tests": {"tiers": {"light": {"checks": 0, "pass": 0}}}}), "")
        failing = pr_report.tiers_chart({"tests": {"pass": 140, "total": 142, "tiers": {"light": {"checks": 142, "pass": 140, "fail": 2, "skip": 0}}}})
        self.assertIn("(140/142 pass; 2 fail;", failing)

    def test_the_effect_panel_draws_before_and_after_in_the_most_common_unit(self):
        d = copy.deepcopy(DOC)
        d["metrics"] = [
            {"name": "clients still waiting at the end of the silent phase", "unit": "clients", "before": 16, "after": 0, "n": 16, "where": "lane", "source": "s"},
            {"name": "answers in the silent phase", "unit": "requests", "before": 1585, "after": 3000, "n": 1, "where": "lane", "source": "s"},
            {"name": "answers over 10 s", "unit": "requests", "before": 160, "after": 0, "n": 1, "where": "lane", "source": "s"},
            {"name": "start of a full-source box", "unit": "HTTP status", "before": 503, "after": 200, "n": 1, "where": "local", "source": "s"},
            {"name": "prod 500s", "unit": "requests", "before": 2, "after": None, "n": 2, "where": "prod", "source": "s"},
        ]
        md = self.render([job("api-int")], evidence=[("evidence/2487-x.json", d, [])])
        self.assertEqual(md.count("```mermaid"), 4)                        # jobs, effect, gate tiers, gate latency
        self.assertIn('title "Effect: db-econnreset-transient in requests (bars after, line before)"', md)
        self.assertIn('x-axis ["answers in the silent…", "answers over 10 s"]', md)   # 2 in requests beat 1 in clients; no after: left out
        self.assertIn("  bar [3000, 0]\n  line [1585, 160]", md)
        self.assertNotIn("HTTP status (bars", md)                          # a status is not an amount

    def test_one_metric_per_unit_draws_after_as_a_percentage_of_before(self):
        d = {"feature": "db-hedge-silent-connection", "metrics": [
            {"name": "reads answered in the silent phase", "unit": "requests", "before": 9320, "after": 33842},
            {"name": "clients hung", "unit": "clients", "before": 16, "after": 0},
            {"name": "p50 with no fault", "unit": "ms", "before": 14, "after": 14},
            {"name": "prod slow GETs", "unit": "requests", "before": 96, "after": None},   # no after: left out
            {"name": "was zero", "unit": "errors", "before": 0, "after": 3},              # no ratio from 0: left out
        ]}
        c = pr_report.effect_chart(d)
        self.assertIn('title "Effect: db-hedge-silent-connection, after as % of before (line 100 %)"', c)
        self.assertIn('x-axis ["reads answered in the…", "clients hung", "p50 with no fault"]', c)
        self.assertIn("  bar [363.1, 0.0, 100.0]\n  line [100, 100, 100]", c)

    def test_one_unit_too_far_apart_for_one_axis_draws_relative(self):
        # #2797: 18,573 -> 0 pages beside 1 -> 0 sandboxes on one count axis; the second pair
        # drew as nothing, and the ms metric (the headline) was not drawn at all.
        d = {"feature": "alert-stale-backup-root-volume", "metrics": [
            {"name": "staleBackupDetail execution time", "unit": "ms", "before": 3869, "after": 2.95},
            {"name": "staleBackupDetail pages read", "unit": "count", "before": 18573, "after": 0},
            {"name": "sandboxes counted stale", "unit": "count", "before": 1, "after": 0},
        ]}
        c = pr_report.effect_chart(d)
        self.assertIn('title "Effect: alert-stale-backup-root-volume, after as % of before (line 100 %)"', c)
        self.assertIn("  bar [0.1, 0.0, 0.0]\n  line [100, 100, 100]", c)
        # Within 20x of each other they still share an absolute axis.
        near = {"feature": "f", "metrics": [
            {"name": "a", "unit": "ms", "before": 400, "after": 300}, {"name": "b", "unit": "ms", "before": 40, "after": 30}]}
        self.assertIn('title "Effect: f in ms (bars after, line before)"', pr_report.effect_chart(near))

    def test_a_rate_draws_as_time_per_unit_beside_a_latency(self):
        # #3048: a cold restore 6,100 -> 2,012 ms beside 888 -> 13,489 chunks/s drew the rate as a
        # capped 400 % bar, which read as the change making it four times worse.
        d = {"feature": "cas-zstd-decoder", "metrics": [
            {"name": "cold restore", "unit": "ms", "before": 6100, "after": 2012},
            {"name": "chunks decoded", "unit": "chunks/s", "before": 888, "after": 13489},
            {"name": "restore rate", "unit": "MB per second", "before": 392, "after": 620},
        ]}
        c = pr_report.effect_chart(d)
        self.assertIn('title "Effect: cas-zstd-decoder, after as % of before (line 100 %; rates drawn as time per unit)"', c)
        self.assertIn("  bar [33.0, 6.6, 63.2]\n  line [100, 100, 100]", c)
        # A count is not a rate, so it keeps after over before.
        self.assertFalse(pr_report._is_rate({"unit": "requests"}))
        self.assertTrue(pr_report._is_rate({"unit": "req/s"}))

    def test_axis_labels_drop_the_shared_lead_and_never_repeat(self):
        # #2578: three metrics named "cp-roundtrips ..." drew as "cp-roundtrips…" twice.
        d = {"feature": "f", "metrics": [
            {"name": "cp-roundtrips create_mounts_opt (Kortix's shape): sequential DB round trips", "unit": "round trips", "before": 27, "after": 21},
            {"name": "cp-roundtrips create_mounts (two plain mounts): sequential DB round trips", "unit": "round trips", "before": 21, "after": 18},
            {"name": "cp-roundtrips create (no mounts) and start: sequential DB round trips", "unit": "round trips", "before": 8, "after": 8},
        ]}
        c = pr_report.effect_chart(d)
        self.assertIn('x-axis ["create_mounts_opt…", "create_mounts (two…", "create (no mounts) and…"]', c)
        # Labels already apart keep every word; names alike past the limit stay apart.
        self.assertEqual(pr_report._axis_labels(["answers in the silent phase", "answers over 10 s"], 24), ["answers in the silent…", "answers over 10 s"])
        self.assertEqual(pr_report._axis_labels(["same long words here a", "same long words here b"], 10), ["a", "b"])
        self.assertEqual(pr_report._axis_labels(["x aaaaaaaaaaaa 1", "y aaaaaaaaaaaa 2"], 6), ["x…", "y…"])
        self.assertEqual(pr_report._axis_labels(["aaaaaaaaaa 1", "aaaaaaaaaa 2"], 6), ["1", "2"])
        self.assertEqual(pr_report._axis_labels(["zzzzzzzz 1 q", "zzzzzzzz 2 q", "zzzzzzzz 1 q"], 6), ["1 q", "2 q", "1 q #2"])
        self.assertEqual(pr_report._axis_labels(["only one"], 24), ["only one"])

    def test_a_huge_ratio_is_capped_and_says_so(self):
        d = {"metrics": [{"name": "a", "unit": "x", "before": 1, "after": 50}, {"name": "b", "unit": "y", "before": 10, "after": 5}]}
        c = pr_report.effect_chart(d)
        self.assertIn("bars capped at 400 %", c)
        self.assertIn("  bar [400, 50.0]", c)

    def test_no_before_and_after_pair_no_effect_panel(self):
        self.assertEqual(pr_report.effect_chart(DOC), "")                  # only a before
        only_status = dict(DOC, metrics=[{"name": "s", "unit": "HTTP status", "before": 503, "after": 200}])
        self.assertEqual(pr_report.effect_chart(only_status), "")
        self.assertEqual(pr_report.effect_chart({"metrics": [{"name": "flag", "unit": "x", "before": True, "after": False}]}), "")

    def test_no_numbers_no_chart(self):
        self.assertEqual(pr_report.chart("t", [], []), "")
        self.assertEqual(pr_report.chart("t", ["a"], [None]), "")
        self.assertIn("title \"say 'hi'\"", pr_report.chart('say "hi"', ["a"], [1]))   # a quote cannot break the block
        md = self.render([job("api-int")], evidence=[("evidence/2487-x.json", dict(DOC, metrics=[dict(DOC["metrics"][0], name="a|b")]), [])])
        self.assertIn("| a\\|b |", md)                                    # a pipe cannot break the table


class LiveTests(unittest.TestCase):
    """A giga run against live staging: only failures new against the staging baseline count."""
    def rows(self, **status):
        return [{"run": "r", "header": True, "checks": list(status)}] + [
            {"check": c, "status": s, "detail": f"{c} said no"} for c, s in status.items()]

    def test_known_failures_are_counted_apart_from_new_ones(self):
        base = self.rows(**{"auth.me": "fail", "files.read": "pass", "tpl.list": "fail"})
        cur = self.rows(**{"auth.me": "fail", "files.read": "fail", "tpl.list": "fail", "box.create": "skip"})
        lv = pr_report.live_summary(cur, base, "442a78d25cf5")
        self.assertEqual((lv["pass"], lv["fail"], lv["known"], lv["new"], lv["skip"]), (0, 3, 2, ["files.read"], 1))

    def test_without_a_baseline_every_failure_is_new(self):
        lv = pr_report.live_summary(self.rows(**{"a.x": "fail", "b.y": "pass"}))
        self.assertEqual(lv["new"], ["a.x"])

    def test_live_staging_is_information_and_never_turns_the_headline_red(self):
        # #3268 read ❌ with CI, its lane run and the release gate green: staging, which has no hosts, failed 6
        # checks. Live staging is the last row, ⚠️ at most, and the headline counts only blocking stages.
        plain = dict(PR, labels=[{"name": "ready-for-test"}])
        lane = ("success", "✅ light 163/163 · lane 2f18bdbad")
        ok = pr_report.live_summary(self.rows(**{"a.x": "pass", "b.y": "fail"}), self.rows(**{"a.x": "pass", "b.y": "fail"}), "442a78d25cf5")
        md = pr_report.render(plain, RUN, [job("api-int")], [], live=ok, pr_dyn_status=lane)
        self.assertIn("| Live staging (informational) | ✅ 1 pass · 0 new fail · 1 known · 0 skip · `442a78d25` |", md)
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI passed")
        self.assertIn('title "Live staging dynamic tests (1 pass, 0 new fail)"', md)
        bad = pr_report.live_summary(self.rows(**{"a.x": "fail"}), self.rows(**{"a.x": "pass"}), "442a78d25cf5")
        md2 = pr_report.render(plain, RUN, [job("api-int")], [], live=bad, pr_dyn_status=lane)
        self.assertEqual(md2.splitlines()[1], "## ✅ Ready — CI passed")
        self.assertIn("| Live staging (informational) | ⚠️ 0 pass · 1 new fail: `a.x` · 0 skip · `442a78d25` |", md2)
        self.assertNotIn("❌", md2.split("<details>")[0])
        # Below the blocking stages: a reader stops at the last row that decides the merge.
        rows = [l.split(" | ")[0] for l in md2.split("<details>")[0].splitlines() if l.startswith("| ") and not l.startswith("| Stage")]
        self.assertEqual(rows[-1], "| Live staging (informational)")

    def test_a_cut_list_of_new_failures_says_how_many_it_left_out(self):
        # #3268: "6 new fail" named 3 and read as if 3 failed.
        names = [f"volume.deep.c{i}" for i in range(6)]
        lv = pr_report.live_summary(self.rows(**{n: "fail" for n in names}), self.rows(**{n: "pass" for n in names}))
        md = pr_report.render(dict(PR, labels=[]), RUN, [job("api-int")], [], live=lv, pr_dyn_status=("success", "✅"))
        self.assertIn("6 new fail: `volume.deep.c0`, `volume.deep.c1`, `volume.deep.c2` … +3 more · 0 skip |", md)
        self.assertEqual(pr_report._more(["a", "b"], 3), "a, b")


class FakeGitHub(pr_report.GitHub):
    def __init__(self, jobs):
        super().__init__("o/r", token="t")
        self.comments, self.calls, self._jobs = [], [], jobs

    def _req(self, method, path, body=None, raw=False):
        self.calls.append((method, path.split("?")[0]))
        if path.startswith("/repos/o/r/pulls/"):
            return copy.deepcopy(PR)
        if "/actions/workflows/" in path:
            return {"workflow_runs": [dict(RUN, status="completed", conclusion="success")]}
        if path.endswith("/jobs") or "/jobs?" in path:
            return {"jobs": copy.deepcopy(self._jobs)}
        if path.endswith("/logs"):
            return log(" 3 pass", " 0 fail")
        if "/contents/evidence" in path:
            raise RuntimeError("HTTP 404")
        if "/statuses" in path and method == "GET":
            return []
        if "/issues/2487/comments" in path and method == "GET":
            return copy.deepcopy(self.comments)
        if method == "POST":
            self.comments.append({"id": len(self.comments) + 1, "body": body["body"], "html_url": "u"})
            return self.comments[-1]
        if method == "PATCH":
            cid = int(path.rsplit("/", 1)[1])
            next(c for c in self.comments if c["id"] == cid)["body"] = body["body"]
            return {}
        raise AssertionError(path)


class CommentTests(unittest.TestCase):
    def run_main(self, gh):
        orig = pr_report.GitHub
        pr_report.GitHub = lambda repo: gh
        try:
            with redirect_stdout(io.StringIO()) as out:
                pr_report.main(["--repo", "o/r", "--pr", "2487", "--post"])
            return out.getvalue()
        finally:
            pr_report.GitHub = orig

    def test_one_comment_kept_up_to_date(self):
        gh = FakeGitHub([dict(job("api-int"), tests=None)])
        gh.comments.append({"id": 9, "body": "someone else's comment", "html_url": "x"})
        self.assertIn("created", self.run_main(gh))
        self.assertIn("updated", self.run_main(gh))
        mine = [c for c in gh.comments if pr_report.MARKER in c["body"]]
        self.assertEqual(len(mine), 1)
        self.assertIn("| CI | ✅ 1/1 jobs · 3 pass · 0 fail · 0 skip |", mine[0]["body"])   # counted from the job's own log
        self.assertEqual(gh.comments[0]["body"], "someone else's comment")

    def test_a_run_that_skipped_everything_leaves_the_comment_alone(self):
        gh = FakeGitHub([job("api-int", "skipped", tests={}), job("edge", "skipped", tests={})])
        self.assertIn("left as it is", self.run_main(gh))
        self.assertEqual(gh.comments, [])
        self.assertNotIn(("POST", "/repos/o/r/issues/2487/comments"), gh.calls)


GATE_METRICS ={"verdict": "PASS",
                "meta": {"sha": "6758f8861c25e3fa9aa205891bc81db019ef1fd9", "sha12": "6758f8861c25", "run_id": "6758f8861c25-20261103T224242Z", "giga": "5a7f32487f34"},
                "ref_meta": {"run_id": "cd2379a780d7-20261103T221036Z"},
                "tiers": {"light": {"checks": 142, "pass": 142, "fail": 0, "skip": 0}, "heavy": {"checks": 68, "pass": 67, "fail": 0, "skip": 1}},
                "counts": {"pass": 209}, "fails": {}, "not_run": [], "skipped": 1,
                "latency": [{"key": "client.start", "candidate": 112, "reference": 115, "state": "steady"}]}


class ConciseTests(unittest.TestCase):
    """The screen a reviewer reads: the verdict, the claim, one table of stages and one chart. Every
    other chart, the evidence and the CI jobs fold."""

    def test_one_table_and_one_chart_on_the_screen(self):
        g = pr_report.gate_eval(GATE_METRICS)
        md = pr_report.render(PR, RUN, [job("api-int"), job("api-unit")], [("evidence/x.json", DOC, [])], generated="g", release_gates=[g])
        screen = md.split("<details>")[0]
        self.assertEqual(screen.count("```mermaid"), 1, screen)
        self.assertEqual(screen.count("| Stage | Result |"), 1)
        self.assertIn("<summary><b>More charts</b>", md)
        self.assertLessEqual(len([l for l in screen.splitlines() if l.strip() and not l.startswith(("%%", "  ", "xychart", "```"))]), 14, screen)


class TestedYourChange(unittest.TestCase):
    """2026-11-12: #3287's race fix passed one lane run; the comment never said whether a check had exercised it."""

    def test_the_row_names_the_category_the_word_and_each_checks_rate(self):
        rel = {"categories": ["snapshot"], "matched": {"snapshot": ["snapshot", "snapshots"]},
               "checks": {"snapshot.list_and_delete": [3, 3], "snapshot.deep.fork_diverges": [3, 3]}, "pass": 6, "runs": 6}
        cell = pr_report.tested_change_cell({"relevant": rel})
        self.assertTrue(cell.startswith("✅ 6/6 runs pass across 2 check(s) in snapshot (snapshot/snapshots)"))
        self.assertIn("`list_and_delete` 3/3", cell)
        self.assertNotIn("informational", cell)

    def test_a_failing_repeat_is_shown_first_and_marked_informational(self):
        rel = {"categories": ["snapshot"], "matched": {"snapshot": ["snapshot"]},
               "checks": {"snapshot.a": [3, 3], "snapshot.list_and_delete": [2, 3]}, "pass": 5, "runs": 6}
        cell = pr_report.tested_change_cell({"relevant": rel})
        self.assertTrue(cell.startswith("⚠️ 5/6"))
        self.assertLess(cell.index("list_and_delete"), cell.index("`a`"))
        self.assertIn("does not block", cell)

    def test_no_category_and_an_older_runner(self):
        self.assertIn("no check category matches", pr_report.tested_change_cell({"relevant": {"categories": []}}))
        self.assertIsNone(pr_report.tested_change_cell({"suite": "full"}))
        self.assertIsNone(pr_report.tested_change_cell(None))

    def test_the_lane_cell_drops_the_your_change_part(self):
        self.assertEqual(pr_report.lane_parts("✅ light suite + lifecycle (no named check) · light 167/167 · your change: snapshot 6/6 · lane abc1234"),
                         ["light 167/167", "lane abc1234"])


class PrDynamicTests(unittest.TestCase):
    """A feature PR's dynamic tests run on the lane on its own head before merge (pr-dynamic.py posts
    `Benchmaxxer / dynamic`); the report shows that status and its numbers, and is never ✅ without it."""

    def render(self, status, pr_dyn=None):
        return pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", DOC, [])], generated="g",
                                pr_dyn=pr_dyn, pr_dyn_status=status)

    def test_no_lane_run_neither_waits_nor_shows(self):
        # Owner 2026-12-06: the load lane gates prod, not main, so a PR with no lane status is not waiting.
        md = self.render(None)
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed")
        self.assertNotIn("Lane (this PR", md)
        md = self.render(("pending", "running on the lane"))
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed")

    def test_a_failure_on_the_lane_is_shown_never_blocking(self):
        md = self.render(("failure", "❌ live_convert FAIL · light 153/153 · lane e5419d1af"))
        # A status a bench still posts is shown, and never blocks.
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed")
        self.assertIn("| Lane (this PR, not required) | ❌ live_convert FAIL · light 153/153 · lane e5419d1af |", md)
        # A description that leads with its counts: the headline does not call a count the failure.
        for st in (("failure", "❌ light 150/153 · lane e5419d1af"), ("error", "❌ bench unreachable"), ("pending", "rolling the lane")):
            self.assertEqual(self.render(st).splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed", st)

    def test_a_pass_draws_its_numbers_and_survives_a_later_ci_post(self):
        d = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 153/153", "at": "t",
             "checks": {"lifecycle.create_named_unkeyed": {"status": "pass", "timings": {"unkeyed_named_create": [568.7]}}}}
        md = self.render(("success", "✅ create_named_unkeyed PASS (unkeyed_named_create 569) · light 153/153"), d)
        self.assertTrue(md.splitlines()[1].startswith("## ✅"), md.splitlines()[1])
        self.assertIn('title "Dynamic tests on the lane, this PR: 1 pass, 0 not passing (median ms)"', md)
        self.assertEqual(pr_report.pr_dynamic_from(md, PR["head"]["sha"])["checks"]["lifecycle.create_named_unkeyed"]["status"], "pass")
        self.assertIsNone(pr_report.pr_dynamic_from(md, "f" * 40))   # another head: nothing carried over

    def test_a_check_with_only_metrics_or_only_wall_time_still_draws_its_panel(self):
        # 2026-11-09 bench results: root_disk_restart recorded root_restart_s, automation_policy
        # accepted_user_agent_bytes, resident_mounted_start_cycles nothing but its wall time.
        for row, title, bar in (
            ({"status": "pass", "timings": {}, "metrics": {"root_restart_s": 1.38, "keyed_sandbox": "sbx_x"}},
             "1 pass, 0 not passing (median ms; a metric in its own unit, named on its bar)", "bar [1.38]"),
            ({"status": "pass", "timings": {}, "metrics": {}, "wall_ms": 3372},
             "1 pass, 0 not passing (median ms)", "bar [3372]"),
        ):
            d = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 155/155", "at": "t",
                 "checks": {"volume.deep.root_disk_restart_keeps_files_with_no_hold": row}}
            md = self.render(("success", "✅ PASS · light 155/155"), d)
            self.assertIn(f'title "Dynamic tests on the lane, this PR: {title}"', md)
            self.assertIn(bar, md)

    def test_one_check_shows_all_its_timings(self):
        t = {"keyed_create": [970.6, 946.7], "repeat_env_create_first": [970.6],
             "repeat_env_create_second": [946.7], "repeat_env_start": [320.9]}
        d = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 155/155", "at": "t",
             "checks": {"lifecycle.large_env_repeat_values": {"status": "pass", "timings": t, "metrics": {}}}}
        md = self.render(("success", "✅ PASS · light 155/155"), d)
        self.assertIn("repeat_env_start", md)
        self.assertIn("bar [970.6, 970.6, 946.7, 320.9]", md)

    def test_before_after_flags_only_a_clearly_worse_time_and_never_blocks(self):
        row = {"status": "pass", "timings": {"keyed_create": [970.6], "repeat_env_start": [420.0], "tiny": [30.0]},
               "metrics": {}, "before": {"status": "pass", "timings": {"keyed_create": [900.0], "repeat_env_start": [200.0], "tiny": [10.0]}}}
        d = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 155/155", "at": "t", "baseline": "f8d2ffbe378f-x",
             "checks": {"lifecycle.large_env_repeat_values": row}}
        md = self.render(("success", "✅ PASS · light 155/155"), d)
        self.assertTrue(md.splitlines()[1].startswith("## ✅"), md.splitlines()[1])   # a worse number is not a failure
        self.assertIn("**Before → after on the lane**", md)
        self.assertIn("never blocks the merge", md)
        self.assertIn("| `large_env_repeat_values` | repeat_env_start | 200 ms | 420 ms | 🔴 +220 ms (+110%) |", md)
        self.assertIn("| `large_env_repeat_values` | keyed_create | 900 ms | 970.6 ms | +71 ms (+8%) |", md)   # within the noise band
        self.assertIn("| `large_env_repeat_values` | tiny | 10 ms | 30 ms | +20 ms (+200%) |", md)       # under 50 ms: not flagged
        # Only the flagged number is on the screen; the rest are one line, and every row is in the fold.
        screen, fold = md.split("<details>")[0], md.split("<summary><b>Before → after</b> (3 numbers)</summary>")[1].split("</details>")[0]
        self.assertIn("(against the reference `f8d2ffbe378f`; informational, never blocks the merge): 🔴 1 worse beyond noise "
                      "(±25 % / 50 ms); 2 other lane timings within noise.", screen)
        self.assertIn("repeat_env_start | 200 ms | 420 ms | 🔴", screen)
        self.assertNotIn("keyed_create | 900 ms", screen)
        self.assertNotIn("tiny | 10 ms", screen)
        for metric in ("keyed_create", "repeat_env_start", "tiny"):
            self.assertIn(f"| `large_env_repeat_values` | {metric} |", fold)
        self.assertIn("bars after, line before", md)
        self.assertIn('"before"', pr_report.pr_dynamic_embed(d))   # a later CI post keeps the before

    LC = {"before": {"create": {"p50": 704, "p90": 762, "n": 10}, "start": {"p50": 285, "n": 10}, "stop": {"p50": 513, "n": 10},
                     "exec1": {"p50": 58, "n": 10}, "exec2": {"p50": 24, "n": 10}, "cp_start": {"p50": 263, "n": 10}},
          "after": {"create": {"p50": 690, "p90": 750, "n": 10}, "start": {"p50": 420, "n": 10}, "stop": {"p50": 380, "n": 10},
                    "exec1": {"p50": 60, "n": 10}, "exec2": {"p50": 25, "n": 10}, "host_stop": {"p50": 300, "n": 10}}}

    def test_a_check_the_pr_edits_is_shown_but_never_judged(self):
        # #3300 rewrote upload_cap and its helpers; its report flagged the edited checks red against a before
        # that timed other test code. The lane runner now lists them in `edited`.
        checks = {"files.deep.native_crud_contract": {"status": "pass", "timings": {"native_put_small": [134.5]},
                                                      "before": {"status": "pass", "timings": {"native_put_small": [10.0]}}},
                  "files.deep.names_symlinks_empty_binary": {"status": "pass", "wall_ms": 1657, "before": {"status": "pass", "wall_ms": 858}},
                  "x.other": {"status": "pass", "timings": {"t": [600.0]}, "before": {"status": "pass", "timings": {"t": [200.0]}}}}
        edited = ["files.deep.native_crud_contract", "files.deep.names_symlinks_empty_binary"]
        rows = pr_report.before_after_rows(checks, edited)
        by = {r[0]: r for r in rows}
        self.assertTrue(by["other"][4].startswith("🔴"))                       # an unedited check is judged as before
        for c in ("native_crud_contract", "names_symlinks_empty_binary"):
            self.assertFalse(by[c][4].startswith(("🔴", "🟢")), by[c])
            self.assertTrue(by[c][4].endswith(pr_report.EDITED_NOTE), by[c])
        text = "\n".join(pr_report.before_after_section(rows, "be7760c24d24"))
        self.assertIn("🔴 1 worse", text)
        self.assertIn("2 numbers from checks this PR edits, not judged", text)
        self.assertNotIn("other lane timing", text.split("\n")[0])            # edited rows are not counted as "within noise"
        # the edited list survives the compact embed a later CI post reads back
        self.assertIn('"edited":["files.deep.native_crud_contract"', pr_report.pr_dynamic_embed({"edited": edited, "checks": {}}))

    def test_every_lane_run_shows_create_resume_stop_before_and_after(self):
        # 2026-11-09 (user): "why only 1 metric, where is create resume": #3141's report showed only the check
        # its evidence named. The runner measures lane-perf on every head; the report shows it.
        d = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 158/158", "at": "t", "baseline": "f8d2ffbe378f-x",
             "lifecycle": self.LC, "checks": {"lifecycle.delete_twice_then_404": {"status": "pass", "wall_ms": 887}}}
        md = self.render(("success", "✅ PASS · light 158/158"), d)
        self.assertTrue(md.splitlines()[1].startswith("## ✅"), md.splitlines()[1])   # a worse resume blocks nothing
        self.assertIn("| `lifecycle` | create p50 | 704 ms | 690 ms | -14 ms (-2%) |", md)
        self.assertIn("| `lifecycle` | resume p50 | 285 ms | 420 ms | 🔴 +135 ms (+47%) |", md)
        self.assertIn("| `lifecycle` | stop p50 | 513 ms | 380 ms | 🟢 -133 ms (-26%) |", md)
        screen = md.split("<details>")[0]
        self.assertIn("🔴 1 worse, 🟢 1 better beyond noise (±25 % / 50 ms); 3 other lane timings within noise.", screen)
        self.assertIn("| `lifecycle` | resume p50 |", screen)
        self.assertIn("| `lifecycle` | stop p50 |", screen)
        self.assertNotIn("| `lifecycle` | create p50 |", screen)   # -14 ms: folded
        self.assertNotIn("CP start p50", md)       # measured by one run only: no row
        self.assertNotIn("host stop p50", md)
        self.assertIn('title "Lifecycle on the lane, this PR (p50 ms of 10; bars after, line before)"', md)
        self.assertIn('x-axis ["create", "resume", "stop", "first exec", "exec after resume"]', md)
        self.assertIn("bar [690, 420, 380, 60, 25]", md)
        self.assertIn("line [704, 285, 513, 58, 24]", md)
        self.assertEqual(pr_report.pr_dynamic_from(pr_report.pr_dynamic_embed(d), PR["head"]["sha"])["lifecycle"], self.LC)

    def test_no_reference_lifecycle_draws_the_bars_alone_and_no_rows(self):
        d = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 158/158", "at": "t",
             "lifecycle": {"after": self.LC["after"], "before": None}, "checks": {}}
        md = self.render(("success", "✅ PASS · light 158/158"), d)
        self.assertIn('title "Lifecycle on the lane, this PR (p50 ms of 10)"', md)
        self.assertNotIn("| `lifecycle` |", md)
        self.assertEqual(pr_report.lifecycle_chart(None), "")
        self.assertEqual(pr_report.lifecycle_rows({"after": None, "before": None}), [])

    def test_the_report_shows_this_prs_heavy_and_destructive_tiers(self):
        base = {"sha": PR["head"]["sha"], "verdict": "success", "proof": "light 161/161", "at": "t", "checks": {}}
        ok = dict(base, suite="full", full={"pass": 84, "fail": 0, "skip": 1, "total": 85, "new": [], "known": []})
        md = self.render(("success", "✅ light 161/161 · heavy+destructive 84/84"), ok)
        self.assertIn("| Lane (this PR, not required) | ✅ light 161/161 · heavy+destructive 84/84 |", md)
        self.assertNotIn("Heavy + destructive", md)                       # one row, not a second one repeating it
        bad = dict(base, suite="full", full={"pass": 82, "fail": 3, "skip": 1, "total": 86,
                                            "new": ["compat.daytona_ts_sdk", "compat.own_clients_core_flow"], "known": ["x.y"]})
        md = self.render(("failure", "❌ heavy/destructive: 2 failing · light 161/161 · lane e5419d1af"), bad)
        self.assertIn("| Lane (this PR, not required) | ❌ light 161/161 · heavy+destructive: 2 failing that pass on the reference: `daytona_ts_sdk`, "
                      "`own_clients_core_flow` · also failing on the reference, not this PR's: `x.y` · lane e5419d1af |", md)
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed")   # shown, not blocking
        md = self.render(("success", "✅ light 161/161"), dict(base, suite="light"))
        self.assertIn("| Lane (this PR, not required) | ✅ light 161/161 · light suite only: no runtime code changed |", md)
        md = self.render(("pending", "running"), dict(base, suite="full"))
        self.assertIn("| Lane (this PR, not required) | ⏳ running · heavy+destructive not finished, or the light suite failed first |", md)
        self.assertIn("| Lane (this PR, not required) | ✅ passed |", self.render(("success", "✅"), base))     # an older run: the status alone
        self.assertEqual(pr_report.pr_dynamic_from(pr_report.pr_dynamic_embed(ok), PR["head"]["sha"])["full"]["pass"], 84)

    def test_a_skipped_job_has_no_negative_time(self):
        self.assertEqual(pr_report._dur("2026-11-09T09:00:00Z", "2026-11-09T08:16:45Z"), "—")
        self.assertEqual(pr_report._dur("2026-11-09T09:00:00Z", "2026-11-09T09:07:00Z"), "7m 00s")

    def test_a_feature_merged_before_pr_runs_is_not_outstanding(self):
        merged = dict(PR, merged_at="2026-11-08T11:00:00Z")
        md = pr_report.render(merged, RUN, [job("api-int")], [("evidence/x.json", DOC, [])], generated="g")
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed")
        self.assertNotIn("Lane (this PR", md)

    def test_a_merged_pr_that_was_run_still_shows_its_lane_result(self):
        merged = dict(PR, merged_at="2026-11-08T13:00:00Z")
        md = pr_report.render(merged, RUN, [job("api-int")], [("evidence/x.json", DOC, [])], generated="g",
                              pr_dyn_status=("failure", "❌ x FAIL · light 1/1 · lane e5419d1af"))
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and pre-prod gate passed")
        self.assertIn("| Lane (this PR, not required) | ❌ x FAIL", md)

    def test_a_fix_prs_lane_run_is_shown_never_waited_for(self):
        # pr_verdict fails the gate of every PR whose head has no lane pass; #3173 and #3201 read ✅
        # with their gate red (2026-11-09).
        plain = dict(PR, labels=[{"name": "ready-for-test"}])
        md = pr_report.render(plain, RUN, [job("api-int")], [], generated="g")
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI passed")
        self.assertNotIn("Lane (this PR", md)
        md = pr_report.render(plain, RUN, [job("api-int")], [], generated="g",
                              pr_dyn_status=("success", "✅ light suite + lifecycle (no named check) · light 163/163 · lane 2f18bdbad"))
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI passed")
        self.assertIn("| Lane (this PR, not required) | ✅ light 163/163 · lane 2f18bdbad |", md)   # "(no named check)" says nothing the count does not
        md = pr_report.render(plain, RUN, [job("api-int")], [], generated="g",
                              pr_dyn_status=("failure", "❌ heavy/destructive: 1 failing · light 163/163 · lane 9fb25bf9e"))
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI passed")   # shown in its row, never blocking

    def test_a_fix_pr_merged_before_pr_runs_shows_no_lane_row(self):
        plain = dict(PR, labels=[{"name": "ready-for-test"}], merged_at="2026-11-08T11:00:00Z")
        md = pr_report.render(plain, RUN, [job("api-int")], [], generated="g")
        self.assertNotIn("Lane (this PR)", md)
        self.assertNotIn("lane", md.splitlines()[1])
        self.assertTrue(md.splitlines()[1].startswith("## ✅"), md.splitlines()[1])


class ProdTests(unittest.TestCase):
    """A merged PR whose deploy passed on prod says so: 2026-11-13 #3336 still read 'Ready' an hour after it shipped."""

    PROD = {"sha": "d77c7b74df20faf2b5971d790e88260fa7323637", "at": "2026-11-13T22:41:54Z", "url": "https://x/runs/1"}

    def test_a_live_pr_is_shipped_with_a_prod_row(self):
        merged = dict(PR, merged_at="2026-11-13T21:47:55Z")
        md = pr_report.render(merged, RUN, [job("api-int")], [("evidence/x.json", DOC, [])], generated="g",
                              pr_dyn_status=("success", "✅ light 171/171 · lane e769f256f"), prod=self.PROD)
        self.assertEqual(md.splitlines()[1], "## ✅ Shipped — live on prod since 2026-11-13 22:41 UTC; CI, evidence, lane and pre-prod gate passed")
        self.assertIn("| Prod | ✅ live since 2026-11-13 22:41 UTC · control plane `d77c7b74d` first carried it ([deploy run](https://x/runs/1)) |", md)

    def test_no_prod_row_until_a_deploy_carried_it(self):
        md = pr_report.render(dict(PR, merged_at="2026-11-13T21:47:55Z"), RUN, [job("api-int")], [("evidence/x.json", DOC, [])],
                              generated="g", pr_dyn_status=("success", "✅ light 171/171 · lane e769f256f"))
        self.assertNotIn("| Prod |", md)
        self.assertIn("## ✅ Ready", md)

    def test_a_blocker_still_wins_over_prod(self):
        md = pr_report.render(dict(PR, merged_at="2026-11-13T21:47:55Z"), RUN, [job("api-int", "failure")], [("evidence/x.json", DOC, [])],
                              generated="g", pr_dyn_status=("success", "✅ light 1/1 · lane e"), prod=self.PROD)
        self.assertTrue(md.splitlines()[1].startswith("## ❌ Blocked"), md.splitlines()[1])
        self.assertIn("| Prod | ✅ live since", md)    # the row still tells the truth

    def test_prod_state_is_the_earliest_green_prod_deploy_that_contains_the_merge(self):
        class G(pr_report.GitHub):
            def __init__(self, contained):
                super().__init__("o/r", token="t"); self.contained = contained; self.compared = []
            def _req(self, method, path, body=None, raw=False):
                if "/actions/workflows/deploy-cp.yml/runs" in path:
                    assert "branch=prod" in path and "status=success" in path, path
                    return {"workflow_runs": [{"head_sha": h, "updated_at": f"T{h}", "html_url": f"u{h}"} for h in ("c3", "c2", "c1", "c0")]}
                if "/compare/" in path:
                    head = path.rsplit("...", 1)[1]; self.compared.append(head)
                    return {"status": "ahead" if head in self.contained else "diverged"}
                raise AssertionError(path)
        g = G({"c3", "c2"})
        self.assertEqual(g.prod_state("m"), {"sha": "c2", "at": "Tc2", "url": "uc2"})
        self.assertEqual(g.compared, ["c3", "c2", "c1"])     # stops at the first deploy without it
        self.assertIsNone(G(set()).prod_state("m"))          # not on prod yet: no row, never a stale "not yet"


class ReleaseGateTests(unittest.TestCase):
    """A PR whose own head was not gated shows the dynamic tests of the release gate that carried it."""

    def test_a_release_gate_is_the_prs_dynamic_tests(self):
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g",
                              release_gates=[pr_report.gate_eval(GATE_METRICS)])
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence and release gate passed")   # no PR lane run outstanding
        self.assertIn("| Release gate | ✅ PASS · 209/210 dynamic · latency 1/1 steady · release `6758f8861` carrying this PR |", md)
        self.assertIn("xychart-beta", md.split("<details>")[0])

    def test_the_prs_own_dynamic_test_is_read_from_the_release_gate(self):
        # The stage that blocks: the release gate ran this PR's named check on the lane. A gate that
        # carried the PR and did not pass (or never ran) its check turns the report red.
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        doc["tests"] = list(doc.get("tests") or []) + [{"id": "verify/giga/checks_startkind.py::startkind.resume.remote_decode", "kind": "giga"}]
        def gate(row):
            g = pr_report.gate_eval(GATE_METRICS)
            g["checks"] = {"startkind.resume.remote_decode": row} if row else {}
            return g
        ok = {"check": "startkind.resume.remote_decode", "status": "pass", "timings": {"resume_decode_ttfc": [2501.6, 2413.2]},
              "metrics": {"resume_decode_host_p50": {"fetch_decode_ms": 3.4, "fetch_decoded_chunks": 2650.0}}}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[gate(ok)],
                              pr_dyn_status=("success", "✅ create_named PASS (keyed_create 900) · light 153/153 · lane e5419d1af"))
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence, dynamic test and release gate passed")
        self.assertIn("| Dynamic test | ✅ PASS `startkind.resume.remote_decode` · resume_decode_ttfc 2,501.6 · fetch_decode_ms 3.4", md)
        for row, word in ((dict(ok, status="fail"), "❌ FAIL"), (dict(ok, status="skip"), "❌ SKIPPED"), (None, "❌ NOT RUN")):
            md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[gate(row)])
            self.assertTrue(md.splitlines()[1].startswith("## ❌ Blocked — dynamic test: startkind.resume.remote_decode "), (word, md.splitlines()[1]))
            self.assertIn(word, md)
        # Before any gate carried it, the test is listed as waiting, not as a pass.
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g")
        self.assertIn("⏳ runs at the release gate", md)

    def test_a_check_the_gate_never_ran_takes_this_prs_lane_result(self):
        # 2026-11-13 #3246: its web.cm_qr_link passed on its own lane run; the re-gate of its release ran no feature
        # PR (prod already had it), and the shipped PR's report read "Blocked — dynamic test: … NOT RUN".
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        doc["tests"] = list(doc.get("tests") or []) + [{"id": "verify/giga/checks_web_cm.py::web.cm_qr_link", "kind": "giga"}]
        g = pr_report.gate_eval(GATE_METRICS)
        g["checks"] = {}                                                    # the gate carried the PR and never ran it
        lane_ok = {"sha": PR["head"]["sha"], "checks": {"web.cm_qr_link": {"status": "pass", "metrics": {"cm_page_ms": 63.1}}}}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[g],
                              pr_dyn=lane_ok, pr_dyn_status=("success", "✅ cm_qr_link PASS (cm_page_ms 63.1) · light 167/167 · lane 639b78845"))
        # The PR's lane run is information since #4170 (not in the passed list); its check result still feeds the row.
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence, dynamic test and release gate passed")
        self.assertIn("| Dynamic test | ✅ PASS `web.cm_qr_link` · cm_page_ms 63.1 · " + pr_report.LANE_ONLY_NOTE + " |", md)
        # a lane run that failed the check still blocks, and says where the result came from
        lane_bad = {"sha": PR["head"]["sha"], "checks": {"web.cm_qr_link": {"status": "fail"}}}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[g], pr_dyn=lane_bad)
        self.assertTrue(md.splitlines()[1].startswith("## ❌ Blocked — dynamic test: web.cm_qr_link FAIL"), md.splitlines()[1])
        self.assertIn(pr_report.LANE_ONLY_NOTE, md)
        # with no lane result either, it stays NOT RUN; before any gate, it still waits for the gate
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[g])
        self.assertIn("❌ NOT RUN `web.cm_qr_link`", md)
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", pr_dyn=lane_ok)
        self.assertIn("⏳ runs at the release gate", md)

    def test_the_panel_draws_the_prs_dynamic_tests_from_the_release_gate(self):
        # The panel image of the PR's own dynamic tests: each check's timings (median ms) as the
        # release gate measured them on the lane, or its wall time when it records none.
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        doc["tests"] = list(doc.get("tests") or []) + [
            {"id": "verify/giga/checks_startkind.py::startkind.resume.remote_decode", "kind": "giga"},
            {"id": "verify/giga/checks_keyed_create.py::lifecycle.create_named_unkeyed", "kind": "giga"}]
        g = pr_report.gate_eval(GATE_METRICS)
        g["checks"] = {
            "startkind.resume.remote_decode": {"status": "pass", "timings": {"resume_decode_ttfc": [2501.6, 2413.2, 2450.0]}},
            "lifecycle.create_named_unkeyed": {"status": "fail", "timings": {}, "wall_ms": 1830.4}}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[g])
        top = md.split("<details>")[0]
        self.assertIn('title "Dynamic tests on the lane, release gate: 1 pass, 1 not passing (median ms)"', top)
        self.assertIn("bar [2450.0, 1830.4]", top)
        self.assertIn('x-axis ["remote_decode resume_decode_ttfc", "create_named_unkeyed wall"]', top)
        # No gate yet, or a gate that carried none of them: no chart (the table says why).
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g")
        self.assertNotIn("Dynamic tests on the lane", md)
        g["checks"] = {}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[g])
        self.assertNotIn("Dynamic tests on the lane", md)

    def test_a_feature_without_a_dynamic_test_says_so(self):
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g")
        self.assertIn("| Dynamic test | ❌ none named", md)

    def test_without_one_the_report_still_says_no_gate_run(self):
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g")
        self.assertIn("| Release gate | — not run yet |", md)
        self.assertNotIn("gate", md.splitlines()[1])

    def test_a_gate_of_a_build_without_the_pr_is_refused(self):
        import json, tempfile
        from unittest import mock
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(GATE_METRICS, f)
        fake = mock.MagicMock()
        fake.pr.return_value = dict(PR, merged_at=None)
        fake.contains.return_value = False
        with mock.patch.object(pr_report, "GitHub", return_value=fake), \
             mock.patch.object(pr_report, "build", return_value=(dict(PR, merged_at=None), RUN, [job("api-int")], [])):
            with self.assertRaises(SystemExit) as e:
                pr_report.main(["--repo", "x/y", "--pr", "2487", "--gate", f.name])
        self.assertIn("does not contain PR #2487", str(e.exception))
        fake.contains.assert_called_once_with("6758f8861c25e3fa9aa205891bc81db019ef1fd9", PR["head"]["sha"])


class PickRunTests(unittest.TestCase):
    def test_the_run_that_ran_the_most_jobs_wins_over_a_label_runs_one(self):
        from unittest import mock
        gh = mock.MagicMock(repo="x/y")
        gh._req.return_value = {"workflow_runs": [
            {"id": 1, "status": "completed", "conclusion": "success"},   # label event: 1 job, 12 skipped
            {"id": 2, "status": "completed", "conclusion": "success"},   # the real run: 15 jobs
            {"id": 3, "status": "completed", "conclusion": "skipped"}]}
        gh.jobs.side_effect = lambda rid: ([job("pr-report")] + [job(f"s{i}", "skipped", tests={}) for i in range(12)] if rid == 1
                                           else [job(f"j{i}") for i in range(15)])
        run, jobs = pr_report.pick_run(gh, "abc")
        self.assertEqual(run["id"], 2)
        self.assertEqual(len(jobs), 15)

    def test_a_given_run_id_is_used_as_is(self):
        from unittest import mock
        gh = mock.MagicMock(repo="x/y")
        gh.tests_run.return_value = {"id": 9}
        gh.jobs.return_value = [job("a")]
        run, jobs = pr_report.pick_run(gh, "abc", 9)
        self.assertEqual(run["id"], 9)
        gh._req.assert_not_called()


class BlobTests(unittest.TestCase):
    """Job logs come from GitHub's signed blob storage, which refuses at times
    (2026-11-04: HTTP 503 "Egress is over the account limit"): retried, then a
    RuntimeError that build() turns into "log unavailable" for that job."""

    def _urlopen(self, outcomes):
        import urllib.error
        calls = []

        class Resp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake(url, timeout=None):
            calls.append(url)
            o = outcomes.pop(0)
            if isinstance(o, int):
                raise urllib.error.HTTPError(url, o, "Egress is over the account limit.", {}, io.BytesIO(b""))
            return Resp(o)
        return fake, calls

    def test_a_refusal_that_clears_is_retried(self):
        from unittest import mock
        fake, calls = self._urlopen([503, 503, b"log body"])
        with mock.patch("urllib.request.urlopen", fake):
            self.assertEqual(pr_report._blob("https://blob/x", wait=0), b"log body")
        self.assertEqual(len(calls), 3)

    def test_a_refusal_that_stays_is_a_runtime_error(self):
        from unittest import mock
        fake, calls = self._urlopen([503, 503, 503])
        with mock.patch("urllib.request.urlopen", fake):
            with self.assertRaises(RuntimeError):
                pr_report._blob("https://blob/x", wait=0)
        self.assertEqual(len(calls), 3)

    def test_a_missing_log_is_not_retried(self):
        from unittest import mock
        fake, calls = self._urlopen([404])
        with mock.patch("urllib.request.urlopen", fake):
            with self.assertRaises(RuntimeError):
                pr_report._blob("https://blob/x", wait=0)
        self.assertEqual(len(calls), 1)

    def test_build_reports_without_the_log_it_could_not_read(self):
        from unittest import mock
        gh = mock.Mock()
        gh.pr.return_value = {"head": {"sha": "abc"}}
        gh.evidence.return_value = []
        gh.job_log.side_effect = RuntimeError("job log blob: 503")
        with mock.patch.object(pr_report, "pick_run", return_value=({"id": 1}, [{"id": 7, "status": "completed", "conclusion": "success", "name": "api-int"}])):
            _, _, jobs, _ = pr_report.build(gh, 1)
        self.assertIn("log unavailable", jobs[0]["tests"]["notes"][0])

    def test_the_reporting_job_does_not_report_itself_as_pending(self):
        # tests.yml's gate job posts the report from inside the run it reports.
        from unittest import mock
        gh = mock.Mock()
        gh.pr.return_value = {"head": {"sha": "abc"}}
        gh.evidence.return_value = []
        jobs = [{"id": 7, "status": "completed", "conclusion": "success", "name": "api-int"},
                {"id": 8, "status": "in_progress", "conclusion": None, "name": "gate"}]
        env = {"PR_REPORT_SELF_JOB": "gate", "GITHUB_RUN_ID": "1"}
        with mock.patch.object(pr_report, "pick_run", return_value=({"id": 1}, [dict(j) for j in jobs])), \
             mock.patch.dict(os.environ, env):
            _, _, got, _ = pr_report.build(gh, 1, fetch_logs=False)
        self.assertEqual([j["name"] for j in got], ["api-int"])
        self.assertEqual(pr_report.summarize_jobs(got)["pending"], [])
        # Reporting another run (a manual re-render) keeps every job.
        with mock.patch.object(pr_report, "pick_run", return_value=({"id": 2}, [dict(j) for j in jobs])), \
             mock.patch.dict(os.environ, env):
            _, _, got, _ = pr_report.build(gh, 1, fetch_logs=False)
        self.assertEqual(len(got), 2)


# #3268 (2026-11-12): a merged fix PR. CI, its lane run (light and heavy+destructive) and the release gate
# passed; live staging, which has no hosts, failed 6 checks; ten lifecycle timings within noise. Its report
# read "## ❌ 12/12 CI jobs · 14,323 tests · no evidence (not a feature PR) · release gate PASS · live staging
# 6 new fail · on the lane PASS". The lifecycle is the lane run's own record, from the report's embed.
PR_3268 = {"number": 3268, "head": {"sha": "9b612aa0bef2832a521c6cec7d04ab18e313dc45"}, "labels": [{"name": "ready-for-test"}],
           "merged_at": "2026-11-12T03:40:00Z", "merge_commit_sha": "64b2762bb0000000000000000000000000000000"}
RUN_3268 = {"id": 43140103886, "html_url": "https://github.com/kortix-ai/platinum/actions/runs/43140103886", "head_sha": PR_3268["head"]["sha"]}
JOBS_3268 = [job(n, tests={"pass": p, "fail": 0, "skip": k, "notes": notes}) for n, p, k, notes in (
    ("api-int", 4503, 9, []), ("api-unit", 6834, 59, []), ("changes", 0, 0, ["no test summary in the log"]), ("cli", 258, 0, []),
    ("edge", 220, 0, []), ("gate", 0, 0, ["no test summary in the log"]), ("infra-sh", 266, 1, ["85 shell suites ok"]),
    ("mcp", 215, 0, []), ("native-runtime", 0, 0, ["runtime calibration PASS"]), ("sdk", 468, 3, []),
    ("test-guards", 1294, 0, ["175 evidence file(s), 0 problem(s)"]), ("web-unit", 265, 0, []))] + \
    [job(n, "skipped", tests={}) for n in ("feature-evidence", "go", "go-volfs-trixie", "go-volimg")]
METRICS_3268 = {"verdict": "PASS",
                "meta": {"sha": "64b2762bb0000000000000000000000000000000", "sha12": "64b2762bb000", "run_id": "64b2762bb000-20261112T031000Z", "giga": "64b2762bb000"},
                "ref_meta": {"run_id": "3c200f1363b3-20261112T022059Z"},
                "tiers": {"light": {"checks": 166, "pass": 166, "fail": 0, "skip": 0}, "heavy": {"checks": 101, "pass": 94, "fail": 0, "skip": 7},
                          "destructive": {"checks": 4, "pass": 4, "fail": 0, "skip": 0}},
                "counts": {"pass": 264}, "fails": {}, "not_run": [], "skipped": 7,
                "latency": [{"key": k, "candidate": c, "reference": r, "state": "steady"} for k, c, r in (
                    ("client.create", 712, 716), ("client.start", 268, 266), ("client.stop", 520, 528),
                    ("client.exec", 55, 56), ("boot.cold", 1190, 1204), ("boot.resume", 240, 243))]}
LIVE_3268 = {"target": "staging", "sha": "64b2762bb000", "pass": 25, "skip": 129, "fail": 18, "known": 12, "fixed": [], "baseline": True,
             # One name per line: gitleaks' generic-api-key rule reads `files_api_matrix", "<name>"` as a key and its value.
             "detail": {}, "new": ["volume.deep.crud_contract_quota_errors", "volume.deep.durability_fsync_setting",
                                   "volume.deep.files_api_matrix",
                                   "volume.deep.other_4", "volume.deep.other_5", "volume.deep.other_6"]}
LIFECYCLE_3268 = {
    "after": {"create": {"p50": 715, "p90": 736, "n": 10}, "exec1": {"p50": 56, "p90": 65, "n": 10}, "stop": {"p50": 522, "p90": 591, "n": 10},
              "start": {"p50": 266, "p90": 315, "n": 10}, "exec2": {"p50": 24, "p90": 31, "n": 10}, "cp_create": {"p50": 64, "n": 10},
              "cp_start": {"p50": 250, "n": 10}, "host_stop": {"p50": 380, "n": 10}, "host_create": {"p50": 602, "n": 10},
              "host_start": {"p50": 116, "n": 10}},
    "before": {"create": {"p50": 716, "p90": 750, "n": 10}, "exec1": {"p50": 56, "p90": 104, "n": 10}, "stop": {"p50": 528, "p90": 591, "n": 10},
               "start": {"p50": 266, "p90": 285, "n": 10}, "exec2": {"p50": 23, "p90": 28, "n": 10}, "cp_create": {"p50": 66, "n": 10},
               "cp_start": {"p50": 249, "n": 10}, "host_start": {"p50": 114, "n": 10}, "host_create": {"p50": 596, "n": 10},
               "host_stop": {"p50": 384, "n": 10}}}
PR_DYN_3268 = {"sha": PR_3268["head"]["sha"], "verdict": None, "proof": "light 166/166", "at": "2026-11-12T03:11:56Z",
               "baseline": "3c200f1363b3-20261112T022059Z", "lifecycle": LIFECYCLE_3268, "suite": "full",
               "full": {"pass": 98, "fail": 0, "skip": 1, "total": 99, "new": [], "known": []}, "checks": {}}
STATUS_3268 = ("success", "✅ light suite + lifecycle (no named check) · light 166/166 · heavy+destructive 98/98 · lane 6aea43a16")


def visible(md):
    """What a reader sees without opening a fold: every <details> block removed."""
    return re.sub(r"<details>.*?</details>", "", md, flags=re.S)


def render_3268(**kw):
    g = pr_report.gate_eval(METRICS_3268)
    g["checks"] = {}
    args = dict(release_gates=[g], live=LIVE_3268, pr_dyn=PR_DYN_3268, pr_dyn_status=STATUS_3268, generated="2026-11-12 04:07 UTC")
    args.update(kw)
    return pr_report.render(PR_3268, RUN_3268, JOBS_3268, [], **args)


class ReadableReportTests(unittest.TestCase):
    """The report read at a glance (#3268): a one-word verdict over the blocking stages only, one lane row,
    the stages in the order they run, and before → after numbers within noise folded."""

    def test_the_3268_report_is_ready_with_one_lane_row_and_noise_folded(self):
        md = render_3268()
        screen = visible(md)
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI and release gate passed")
        rows = [l for l in screen.splitlines() if l.startswith("| ") and not l.startswith("| Stage")]
        self.assertEqual(rows, [
            "| CI | ✅ 12/12 jobs · 14,323 pass · 0 fail · 72 skip |",
            "| Lane (this PR, not required) | ✅ light 166/166 · heavy+destructive 98/98 · lane 6aea43a16 |",
            "| Release gate | ✅ PASS · 264/271 dynamic · latency 6/6 steady · release `64b2762bb` carrying this PR |",
            "| Live staging (informational) | ⚠️ 25 pass · 6 new fail: `volume.deep.crud_contract_quota_errors`, "
            "`volume.deep.durability_fsync_setting`, `volume.deep.files_api_matrix` … +3 more · 12 known · 129 skip · `64b2762bb` |"])
        self.assertIn("**Before → after on the lane:** 10 lane timings, all within noise (±25 % / 50 ms) of the reference "
                      "`3c200f1363b3`. Informational, never blocks the merge.", screen)
        self.assertNotIn("| Check | Metric |", screen)                 # no table of -1 ms, +0 ms on the screen
        self.assertIn("<summary><b>Before → after</b> (10 numbers)</summary>", md)
        self.assertIn("| `lifecycle` | host stop p50 | 384 ms | 380 ms | -4 ms (-1%) |", md)   # folded, still there
        self.assertEqual(screen.count("```mermaid"), 1)
        self.assertIn("<summary><b>More charts</b> (4)</summary>", md)
        self.assertEqual(pr_report.pr_dynamic_from(md, PR_3268["head"]["sha"])["full"]["pass"], 98)
        # A screen: the verdict, the build line, the table, the before → after line (and the chart).
        self.assertEqual(len([l for l in screen.splitlines() if l.strip() and not l.startswith(("%%", "  ", "xychart", "```", "<!--"))]), 9, screen)

    def test_only_blocking_stages_turn_the_headline(self):
        # Live staging and before → after never do; each blocking stage does, and says why.
        self.assertTrue(render_3268(live=dict(LIVE_3268, new=["a.b"] * 40)).splitlines()[1].startswith("## ✅ Ready"))
        worse = copy.deepcopy(PR_DYN_3268)
        worse["lifecycle"]["after"]["start"]["p50"] = 900
        md = render_3268(pr_dyn=worse)
        self.assertTrue(md.splitlines()[1].startswith("## ✅ Ready"), md.splitlines()[1])
        self.assertIn("🔴 1 worse beyond noise (±25 % / 50 ms); 9 other lane timings within noise.", md)
        g = pr_report.gate_eval(dict(METRICS_3268, verdict="FAIL"))
        self.assertEqual(render_3268(release_gates=[g]).splitlines()[1], "## ❌ Blocked — release gate FAIL")
        self.assertEqual(render_3268(pr_dyn_status=("failure", "❌ light suite: 1 failing (files_api_matrix) · light 165/166 · lane 6aea43a16")).splitlines()[1],
                         "## ✅ Ready — CI and release gate passed")   # a PR lane failure is information only
        self.assertEqual(render_3268(pr_dyn_status=("pending", "running on the lane")).splitlines()[1], "## ✅ Ready — CI and release gate passed")
        jobs = JOBS_3268[:1] + [job("api-unit", "failure"), job("sdk", "failure"), job("cli", "failure"), job("edge", "failure")]
        self.assertEqual(pr_report.render(PR_3268, RUN_3268, jobs, [], pr_dyn_status=STATUS_3268).splitlines()[1],
                         "## ❌ Blocked — CI: 4 jobs failing (api-unit, sdk, cli … +1 more)")

    def test_a_known_failure_blocks_while_ci_still_runs(self):
        jobs = [job("api-int"), job("go", None, "in_progress", tests={})]
        md = pr_report.render(PR_3268, RUN_3268, jobs, [], pr_dyn_status=("failure", "❌ live_convert FAIL · light 1/1"))
        self.assertEqual(md.splitlines()[1], "## ⏳ Waiting — CI running: 1/2 jobs done")
        self.assertIn("| CI | ⏳ 1/2 jobs · 10 pass · 0 fail · 1 skip · 1 running |", md)
        self.assertEqual(pr_report.render(PR_3268, None, [], [], pr_dyn_status=STATUS_3268).splitlines()[1],
                         "## ⏳ Waiting — no CI job has run yet")

    def test_rows_follow_the_order_the_stages_run_in(self):
        doc = {k: v for k, v in DOC.items() if k != "eval"}
        doc["tests"] = list(doc["tests"]) + [{"id": "verify/giga/checks_startkind.py::startkind.resume.remote_decode", "kind": "giga"}]
        g = pr_report.gate_eval(GATE_METRICS)
        g["checks"] = {"startkind.resume.remote_decode": {"status": "pass", "timings": {"ttfc": [2501.6]}}}
        md = pr_report.render(PR, RUN, [job("api-int")], [("evidence/x.json", doc, [])], generated="g", release_gates=[g],
                              live=LIVE_3268, pr_dyn_status=STATUS_3268)
        stages = [l.split(" | ")[0][2:] for l in visible(md).splitlines() if l.startswith("| ") and not l.startswith("| Stage")]
        self.assertEqual(stages, ["CI", "Lane (this PR, not required)", "Dynamic test", "Release gate", "Evidence", "Live staging (informational)"])
        self.assertEqual(md.splitlines()[1], "## ✅ Ready — CI, evidence, dynamic test and release gate passed")

    def test_a_cut_list_of_heavy_failures_says_how_many_it_left_out(self):
        new = [f"compat.c{i}" for i in range(8)]
        part = pr_report.full_suite_part({"suite": "full", "full": {"pass": 80, "skip": 0, "total": 88, "new": new, "known": []}})
        self.assertEqual(part, "heavy+destructive: 8 failing that pass on the reference: `c0`, `c1`, `c2`, `c3`, `c4`, `c5` … +2 more")


if __name__ == "__main__":
    unittest.main()
