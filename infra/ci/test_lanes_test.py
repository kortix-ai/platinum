"""Tests for test_lanes.py (run by tests.yml's test-guards: python3 -m unittest discover -s infra/ci)."""
import json, os, re, sys, unittest, urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_lanes as tl  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

TREE = [
    ("apps/api/src/server.ts", "100644", "a1"),
    ("apps/api/src/orgSecrets/lease.ts", "100644", "a2"),
    ("apps/web/app/page.tsx", "100644", "w1"),
    ("hosts/host-agent/main.go", "100644", "h1"),
    ("infra/scripts/host-install.sh", "100755", "i1"),
    ("infra/test/x.test.sh", "100755", "i2"),
    ("evidence/2600-x.json", "100644", "e1"),
    ("README.md", "100644", "r1"),
    ("docs/README.md", "100644", "d1"),
    ("packages/sdk-ts/src/index.ts", "100644", "p1"),
    (".github/workflows/tests.yml", "100644", "t1"),
    (".github/workflows/deploy-cp.yml", "100644", "t2"),
    ("infra/ci/test_lanes.py", "100644", "l1"),
]


def edit(tree, path, oid="changed"):
    return [(p, m, oid if p == path else o) for p, m, o in tree]


class Reads(unittest.TestCase):
    def test_shared_files_are_every_lanes_input(self):
        for lane in tl.SUITES["tests"]["lanes"]:
            self.assertTrue(tl.reads("tests", lane, ".github/workflows/tests.yml"), lane)
            self.assertTrue(tl.reads("tests", lane, "infra/ci/test_lanes.py"), lane)
            self.assertTrue(tl.reads("tests", lane, "bun.lock"), lane)

    def test_inert_paths_are_nobodys_input(self):
        for lane in tl.SUITES["tests"]["lanes"]:
            for p in ("evidence/2600-x.json", "README.md", "research_notes/a/b.py"):
                # test-guards validates evidence/ and research_notes/: it reads everything.
                self.assertEqual(tl.reads("tests", lane, p), lane == "guards", (lane, p))
        # A root glob is root-only: docs/README.md is docs.
        self.assertTrue(tl.reads("tests", "api", "docs/README.md"))

    def test_go_reads_its_cross_module_files_only(self):
        self.assertTrue(tl.reads("tests", "go", "apps/api/src/orgSecrets/lease.ts"))
        self.assertTrue(tl.reads("tests", "go", "infra/scripts/host-install.sh"))
        self.assertFalse(tl.reads("tests", "go", "apps/api/src/server.ts"))
        self.assertFalse(tl.reads("tests", "go", "infra/test/x.test.sh"))
        self.assertFalse(tl.reads("tests", "go", "apps/web/app/page.tsx"))

    def test_api_reads_hosts_for_its_source_fences(self):
        self.assertTrue(tl.reads("tests", "api", "hosts/host-agent/main.go"))
        self.assertTrue(tl.reads("tests", "infra", ".github/workflows/deploy-cp.yml"))
        self.assertFalse(tl.reads("tests", "api", ".github/workflows/deploy-cp.yml"))


class Digest(unittest.TestCase):
    def test_a_lane_digest_moves_only_with_its_inputs(self):
        base = {l: tl.digest("tests", l, TREE) for l in tl.SUITES["tests"]["lanes"]}
        after = {l: tl.digest("tests", l, edit(TREE, "apps/web/app/page.tsx")) for l in base}
        self.assertNotEqual(base["web"], after["web"])
        self.assertNotEqual(base["api"], after["api"])  # api reads apps/web
        self.assertEqual(base["go"], after["go"])
        self.assertEqual(base["edge"], after["edge"])
        ev = {l: tl.digest("tests", l, edit(TREE, "evidence/2600-x.json")) for l in base}
        self.assertEqual({l: d for l, d in base.items() if l != "guards"}, {l: d for l, d in ev.items() if l != "guards"})
        self.assertNotEqual(base["guards"], ev["guards"])
        wf = {l: tl.digest("tests", l, edit(TREE, ".github/workflows/tests.yml")) for l in base}
        self.assertTrue(all(base[l] != wf[l] for l in base))

    def test_a_rename_moves_the_digest(self):
        moved = [("hosts/host-agent/other.go" if p == "hosts/host-agent/main.go" else p, m, o) for p, m, o in TREE]
        self.assertNotEqual(tl.digest("tests", "go", TREE), tl.digest("tests", "go", moved))

    def test_a_lane_reading_nothing_is_an_error(self):
        with self.assertRaises(ValueError):
            tl.digest("quality", "sdkpy", [("apps/api/x.ts", "100644", "a")])


RUN_PR = {"id": 1, "event": "pull_request", "path": ".github/workflows/tests.yml", "head_branch": "feat",
          "repository": {"id": 7}, "head_repository": {"id": 7}, "html_url": "https://run/1"}


def fake_get(artifacts, runs):
    def get(path, token):
        if "/actions/artifacts?" in path:
            return {"artifacts": artifacts}
        rid = int(path.rsplit("/", 1)[1])
        return runs[rid]
    return get


class Proof(unittest.TestCase):
    def art(self, name, run=1, head_repo=7, expired=False):
        return {"name": name, "expired": expired, "workflow_run": {"id": run, "repository_id": 7, "head_repository_id": head_repo}}

    def test_trusted_runs(self):
        self.assertTrue(tl.trusted_run(RUN_PR))
        self.assertTrue(tl.trusted_run(dict(RUN_PR, path=".github/workflows/tests.yml@refs/pull/1/merge")))
        self.assertFalse(tl.trusted_run(dict(RUN_PR, path=".github/workflows/evil.yml")))
        self.assertFalse(tl.trusted_run(dict(RUN_PR, head_repository={"id": 8})))
        main = dict(RUN_PR, event="push", path=".github/workflows/deploy-cp.yml", head_branch="main")
        self.assertTrue(tl.trusted_run(main))
        self.assertFalse(tl.trusted_run(dict(main, head_branch="feat")))
        self.assertTrue(tl.trusted_run(dict(main, event="schedule", path=".github/workflows/nightly.yml")))

    def test_find_proof(self):
        n = "tests-proof-go-abc"
        self.assertEqual(tl.find_proof("o/r", n, "", fake_get([self.art(n)], {1: RUN_PR})), "https://run/1")
        self.assertIsNone(tl.find_proof("o/r", n, "", fake_get([self.art(n, expired=True)], {1: RUN_PR})))
        self.assertIsNone(tl.find_proof("o/r", n, "", fake_get([self.art(n, head_repo=9)], {1: RUN_PR})))
        self.assertIsNone(tl.find_proof("o/r", n, "", fake_get([self.art("tests-proof-go-abcd")], {1: RUN_PR})))
        evil = dict(RUN_PR, path=".github/workflows/evil.yml")
        self.assertIsNone(tl.find_proof("o/r", n, "", fake_get([self.art(n)], {1: evil})))

    def test_plan_runs_a_lane_without_proof_and_on_any_error(self):
        go = tl.digest("tests", "go", TREE)
        get = fake_get([self.art(f"tests-proof-go-{go}")], {1: RUN_PR})

        def only_go(path, token):
            if "/actions/artifacts?" in path and f"go-{go}" not in path:
                return {"artifacts": []}
            return get(path, token)
        p = tl.plan("tests", TREE, "o/r", "", get=only_go, log=lambda *_: None)
        self.assertFalse(p["go"][0])
        self.assertTrue(all(p[l][0] for l in p if l != "go"))
        self.assertTrue(all(r[0] for r in tl.plan("tests", TREE, "o/r", "", run_all=True, get=only_go).values()))

        def broken(path, token):
            raise urllib.error.URLError("down")
        self.assertTrue(all(r[0] for r in tl.plan("tests", TREE, "o/r", "", get=broken, log=lambda *_: None).values()))


class Diff(unittest.TestCase):
    def test_diff_plan(self):
        p = tl.diff_plan("quality", ["hosts/host-agent/main.go"])
        self.assertTrue(p["go"][0] and p["nft"][0])
        self.assertFalse(p["api"][0] or p["web"][0] or p["sdkpy"][0] or p["edge"][0])
        self.assertTrue(all(r[0] for r in tl.diff_plan("quality", None).values()))
        self.assertTrue(all(r[0] for r in tl.diff_plan("quality", [".github/workflows/quality.yml"]).values()))
        self.assertFalse(any(r[0] for r in tl.diff_plan("quality", ["evidence/1-x.json"]).values()))


class Verdict(unittest.TestCase):
    LANES = {"api": ["api-unit", "api-int"], "go": ["go", "go-volimg"]}

    def needs(self, lanes=None, **results):
        flags = {"api": "true", "go": "false", **(lanes or {})}
        n = {"changes": {"result": "success", "outputs": {"lanes": json.dumps(self.LANES), **flags}},
             "test-guards": {"result": "success"}, "feature-evidence": {"result": "skipped"},
             "api-unit": {"result": "success"}, "api-int": {"result": "success"},
             "go": {"result": "skipped"}, "go-volimg": {"result": "skipped"}}
        for j, r in results.items():
            n[j.replace("_", "-")] = {"result": r}
        return n

    def test_deepagents_skips_with_unchanged_or_proven_sdk_lane(self):
        for reason in ('unchanged', 'reused proof'):
            n = self.needs()
            lanes = {**self.LANES, 'sdk': tl.SUITES['tests']['lanes']['sdk']['jobs']}
            n['changes']['outputs'].update(lanes=json.dumps(lanes), sdk='false')
            for job in lanes['sdk']:
                n[job] = {'result': 'skipped'}
            self.assertIn('deepagents', lanes['sdk'])
            self.assertTrue(tl.verdict(n)[0], reason)

    def test_a_lane_skipped_on_its_proof_passes(self):
        self.assertEqual(tl.verdict(self.needs()), (True, [], ["api"]))

    def test_a_lane_that_had_to_run_must_pass(self):
        ok, problems, proven = tl.verdict(self.needs(api_int="failure"))
        self.assertFalse(ok)
        self.assertEqual(proven, [])
        self.assertFalse(tl.verdict(self.needs({"go": "true"}))[0])  # asked for, skipped: not a pass
        ok, _, proven = tl.verdict(self.needs({"go": "true"}, go="success", go_volimg="success"))
        self.assertTrue(ok)
        self.assertEqual(proven, ["api", "go"])

    def test_a_green_lane_is_proven_even_when_another_is_red(self):
        ok, _, proven = tl.verdict(self.needs({"go": "true"}, go="success", go_volimg="success", api_unit="failure"))
        self.assertFalse(ok)
        self.assertEqual(proven, ["go"])

    def test_a_proven_lane_that_ran_anyway_must_not_fail(self):
        self.assertFalse(tl.verdict(self.needs(go="failure"))[0])

    def test_unlaned_jobs(self):
        self.assertFalse(tl.verdict(self.needs(test_guards="failure"))[0])
        self.assertFalse(tl.verdict(self.needs(test_guards="skipped"))[0])
        self.assertTrue(tl.verdict(self.needs(feature_evidence="success"))[0])
        self.assertFalse(tl.verdict(self.needs(feature_evidence="failure"))[0])

    def test_changes_itself(self):
        n = self.needs()
        n["changes"]["result"] = "failure"
        self.assertFalse(tl.verdict(n)[0])
        self.assertFalse(tl.verdict(self.needs({"api": ""}))[0])
        # Not admitted: only feature-evidence ran.
        idle = {j: {"result": "skipped"} for j in self.needs()}
        idle["feature-evidence"] = {"result": "failure"}
        self.assertFalse(tl.verdict(idle)[0])
        idle["feature-evidence"] = {"result": "success"}
        self.assertEqual(tl.verdict(idle), (True, [], []))


def workflow_jobs(name):
    """{job id: text of its block} of a workflow, by indentation (no YAML parser in the stdlib)."""
    with open(os.path.join(ROOT, ".github", "workflows", name)) as f:
        text = f.read()
    body = text.split("\njobs:\n", 1)[1]
    parts = re.split(r"(?m)^  ([A-Za-z0-9_-]+):\s*$", body)
    return dict(zip(parts[1::2], parts[2::2]))


class Wiring(unittest.TestCase):
    """Every lane job is gated on its lane and reported by the gate; nothing else is gated."""

    def check(self, suite, workflow, gate):
        jobs = workflow_jobs(workflow)
        lanes = tl.SUITES[suite]["lanes"]
        owner = {j: l for l, spec in lanes.items() for j in spec["jobs"]}
        for job, lane in owner.items():
            self.assertIn(job, jobs, f"{workflow} has no job {job} (lane {lane})")
            self.assertIn(f"needs.changes.outputs.{lane} == 'true'", jobs[job], f"{workflow}:{job} is not gated on lane {lane}")
        for job, block in jobs.items():
            if job not in owner:
                self.assertNotRegex(block, r"needs\.changes\.outputs\.\w+ == 'true'", f"{workflow}:{job} is gated but in no lane")
        if gate:
            needs = re.search(r"needs: \[([^\]]*)\]", jobs[gate]).group(1)
            listed = {n.strip() for n in needs.split(",")}
            self.assertEqual(listed, set(jobs) - {gate}, f"{workflow}:{gate} must need every other job")
            for lane in lanes:
                self.assertIn(f"tests-proof-{lane}-", jobs[gate], f"{gate} uploads no proof for lane {lane}")

    def test_tests_yml(self):
        self.check("tests", "tests.yml", "gate")

    def test_quality_yml(self):
        self.check("quality", "quality.yml", None)


if __name__ == "__main__":
    unittest.main()


class PullRequestRules(unittest.TestCase):
    """`gate` blocks the merge, and GitHub reads a skipped check as green: so every PR event decides."""
    def needs(self, changes="success", **results):
        n = {"changes": {"result": changes, "outputs": {"lanes": json.dumps({"api": ["api-unit"]}), "api": "true"}},
             "feature-evidence": {"result": "skipped"}, "api-unit": {"result": "success"}}
        if changes == "skipped":
            n["api-unit"] = {"result": "skipped"}
        for j, r in results.items():
            n[j.replace("_", "-")] = {"result": r}
        return n

    def test_an_unadmitted_pr_is_red_not_skipped(self):
        ok, problems, _ = tl.pr_verdict(self.needs("skipped"), "fix(x): y", [], lambda: None)
        self.assertFalse(ok)
        self.assertIn("not admitted", problems[0])

    def test_a_feat_or_perf_pr_needs_the_feature_label(self):
        for title in ("feat(api): a", "perf(cas): b", "perf: c", "feat(x)!: d"):
            ok, problems, _ = tl.pr_verdict(self.needs(), title, ["ready-for-test"], lambda: None)
            self.assertFalse(ok, title)
            self.assertTrue(any("label it `feature`" in p for p in problems), title)
        for title in ("fix(api): a", "test(giga): b", "docs: c", "evidence: d", "featured(x): e"):
            self.assertTrue(tl.pr_verdict(self.needs(), title, ["ready-for-test"], lambda: None, lambda: ("success", "✅ · light 158/158"))[0], title)
        self.assertTrue(tl.pr_verdict(self.needs(feature_evidence="success"), "perf(cas): b", ["ready-for-test", "feature"], lambda: None, lambda: ("success", "✅ x PASS · light 153/153"))[0])

    def test_a_one_commit_pr_is_judged_by_the_subject_its_squash_carries(self):
        # 2026-11-15 #3359: titled fix(billing), one commit perf(billing); the squash merged as perf(...)
        # and the release gate failed every candidate after it with "#3359 no evidence".
        green = lambda: ("success", "✅ · light 158/158")
        ok, problems, _ = tl.pr_verdict(self.needs(), "fix(billing): a", ["ready-for-test"], lambda: None, green,
                                        subject="perf(billing): the parked-segment pass reads the parked boxes first")
        self.assertFalse(ok)
        self.assertTrue(any("only commit is a feat or perf commit" in p and "perf(billing)" in p for p in problems), problems)
        # Labelled a feature, or a subject that is not one: no rule.
        self.assertTrue(tl.pr_verdict(self.needs(feature_evidence="success"), "fix(billing): a", ["ready-for-test", "feature"],
                                      lambda: None, green, subject="perf(billing): b")[0])
        for subject in ("", "fix(billing): b", "featured: c"):
            self.assertTrue(tl.pr_verdict(self.needs(), "fix(billing): a", ["ready-for-test"], lambda: None, green, subject=subject)[0], subject)
        # A feat/perf title already names the label once, not twice.
        _, problems, _ = tl.pr_verdict(self.needs(), "perf(x): a", ["ready-for-test"], lambda: None, green, subject="perf(x): a")
        self.assertEqual(sum("feature" in p for p in problems), 1, problems)

    def test_squash_subject_reads_only_a_one_commit_pr(self):
        import io
        real = tl.urllib.request.urlopen
        def serve(body):
            def fake(req, timeout=None):
                self.assertIn("/pulls/3359/commits?per_page=2", req.full_url)
                return io.BytesIO(json.dumps(body).encode())
            return fake
        try:
            tl.urllib.request.urlopen = serve([{"commit": {"message": "perf(billing): a\n\nbody"}}])
            self.assertEqual(tl.squash_subject("o/r", 3359, "t"), "perf(billing): a")
            tl.urllib.request.urlopen = serve([{"commit": {"message": "perf: a"}}, {"commit": {"message": "fix: b"}}])
            self.assertEqual(tl.squash_subject("o/r", 3359, "t"), "")
            tl.urllib.request.urlopen = serve({"message": "Not Found"})
            self.assertEqual(tl.squash_subject("o/r", 3359, "t"), "")
        finally:
            tl.urllib.request.urlopen = real

    def test_a_label_event_repeats_the_suite_verdict_instead_of_greening_over_it(self):
        labels = ["ready-for-test", "feature"]
        quiet = self.needs("skipped", feature_evidence="success")   # adding `feature` after the suite ran
        self.assertTrue(tl.pr_verdict(quiet, "perf(x): y", labels, lambda: "success", lambda: ("success", "✅ x PASS · light 153/153"))[0])
        ok, problems, _ = tl.pr_verdict(quiet, "perf(x): y", labels, lambda: "failure")
        self.assertFalse(ok)
        self.assertIn("last gate: failure", problems[-1])
        self.assertFalse(tl.pr_verdict(quiet, "perf(x): y", labels, lambda: None)[0])   # still running: not yet
        def boom():
            raise tl.urllib.error.URLError("down")
        self.assertFalse(tl.pr_verdict(quiet, "perf(x): y", labels, boom)[0])          # unreadable: not a pass

    def test_the_verdict_reads_the_pr_as_it_is_now(self):
        # The opened event of a PR created with --label carries no labels; GitHub can order that run's
        # check suite after the labelled one, and the ruleset then reads its red gate (#3091).
        import io
        seen = {}
        def fake(req, timeout=None):
            seen["url"] = req.full_url
            return io.BytesIO(json.dumps({"title": "perf(x): y", "labels": [{"name": "ready-for-test"}, {"name": "feature"}]}).encode())
        orig = tl.urllib.request.urlopen
        tl.urllib.request.urlopen = fake
        try:
            self.assertEqual(tl.live_pr("o/r", "3091", "t"), ("perf(x): y", ["ready-for-test", "feature"], False))
        finally:
            tl.urllib.request.urlopen = orig
        self.assertTrue(seen["url"].endswith("/repos/o/r/pulls/3091"))

    def test_a_draft_is_red_never_skipped_whatever_else_passed(self):
        # #3084's draft head a482d2ee1: the gate was skipped, GitHub read mergeable_state=clean, and the
        # head had no lane run. A draft's gate now runs and is red; ready, the same PR is judged as usual.
        n, labels = self.needs(feature_evidence="success"), ["ready-for-test", "feature"]
        ok, problems, _ = tl.pr_verdict(n, "perf(x): y", labels, lambda: None, lambda: ("success", "✅"), draft=True)
        self.assertFalse(ok)
        self.assertIn("a draft", problems[0])
        self.assertTrue(tl.pr_verdict(n, "perf(x): y", labels, lambda: None, lambda: ("success", "✅"), draft=False)[0])
        self.assertFalse(tl.pr_verdict(self.needs(), "fix(x): y", ["ready-for-test"], lambda: None, draft=True)[0])

    def test_the_draft_state_is_read_live(self):
        import io
        orig = tl.urllib.request.urlopen
        tl.urllib.request.urlopen = lambda req, timeout=None: io.BytesIO(json.dumps({"title": "t", "labels": [], "draft": True}).encode())
        try:
            self.assertEqual(tl.live_pr("o/r", "1", "t")[2], True)
        finally:
            tl.urllib.request.urlopen = orig

    def test_the_gate_job_is_never_skipped_for_a_draft(self):
        wf = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "workflows", "tests.yml")).read()
        gate = wf[wf.index("\n  gate:\n"):]
        gate = gate[:gate.index("\n    steps:")]
        self.assertIn("if: ${{ always() }}", gate)
        self.assertNotIn("draft", gate.split("if:")[-1].split("\n")[0])

    def test_a_feature_pr_merges_only_once_its_dynamic_test_passed_on_this_head(self):
        # pr-dynamic.py rolls the head onto the lane, runs its evidence's giga checks and posts
        # `Benchmaxxer / dynamic`; a feature PR is red until that status is green on this exact head.
        n, labels = self.needs(feature_evidence="success"), ["ready-for-test", "feature"]
        ok, problems, _ = tl.pr_verdict(n, "perf(x): y", labels, lambda: None, lambda: None)
        self.assertFalse(ok)
        self.assertIn("has not happened on this head", problems[-1])
        ok, problems, _ = tl.pr_verdict(n, "perf(x): y", labels, lambda: None, lambda: ("pending", "rolling the lane"))
        self.assertFalse(ok)
        self.assertIn("running on the lane: rolling the lane", problems[-1])
        for st in ("failure", "error"):
            ok, problems, _ = tl.pr_verdict(n, "perf(x): y", labels, lambda: None, lambda: (st, "❌ x FAIL"))
            self.assertFalse(ok, st)
            self.assertIn("did not pass on the lane: ❌ x FAIL", problems[-1])
        self.assertTrue(tl.pr_verdict(n, "perf(x): y", labels, lambda: None, lambda: ("success", "✅"))[0])
        def boom():
            raise tl.urllib.error.URLError("down")
        self.assertFalse(tl.pr_verdict(n, "perf(x): y", labels, lambda: None, boom)[0])     # unreadable: not a pass
        self.assertFalse(tl.pr_verdict(n, "perf(x): y", labels, lambda: None)[0])           # no lookup: not proven
        # Owner, 2026-11-09 ("enforced before merge, all should pass"): a fix needs its lane run too, the light
        # suite as the bench ran it on this head (submitted as regress: no named check).
        ok, problems, _ = tl.pr_verdict(self.needs(), "fix(x): y", ["ready-for-test"], lambda: None)
        self.assertFalse(ok)
        self.assertIn("lane run has not happened on this head", problems[-1])
        self.assertFalse(tl.pr_verdict(self.needs(), "fix(x): y", ["ready-for-test"], lambda: None, lambda: ("failure", "❌ light suite failed"))[0])
        self.assertTrue(tl.pr_verdict(self.needs(), "fix(x): y", ["ready-for-test"], lambda: None,
                                      lambda: ("success", "✅ light suite + lifecycle (no named check) · light 158/158"))[0])
        self.assertFalse(tl.pr_verdict(self.needs(), "feat(x): y", ["ready-for-test", "feature"], lambda: None, lambda: None)[0])

    def test_a_feature_pr_with_red_evidence_is_red(self):
        self.assertFalse(tl.pr_verdict(self.needs(feature_evidence="failure"), "feat(x): y", ["ready-for-test", "feature"], lambda: None)[0])

    def test_the_suite_verdict_ignores_the_prs_own_rules(self):
        job = lambda n, c, st="completed": {"name": n, "conclusion": c, "status": st}
        ran = [job("changes", "success"), job("api-unit", "success"), job("go (hosts/host-agent)", "skipped")]
        # Red only for the missing label: the suite passed, so adding the label is green.
        self.assertEqual(tl.suite_of(ran + [job("gate", "failure"), job("feature-evidence", "skipped")]), "success")
        self.assertEqual(tl.suite_of(ran + [job("api-int", "failure"), job("gate", "failure")]), "failure")
        self.assertEqual(tl.suite_of(ran + [job("api-int", "cancelled")]), "failure")
        self.assertIsNone(tl.suite_of(ran + [job("api-int", None, "in_progress")]))   # not finished: not yet
        self.assertIsNone(tl.suite_of([job("changes", "skipped"), job("gate", "success")]))   # did not run the suite

