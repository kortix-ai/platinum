"""Tests for evidence/check.py and evidence/gate_eval.py: every rule rejects the slop it names, a real
document passes, and the git check runs against a real repository."""
import copy, glob, io, json, os, shutil, subprocess, sys, tempfile, unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import check  # noqa: E402
import gate_eval  # noqa: E402

SHA = "95141eb2e3e85e513490074b4df36160769f86b1"
BASE = {
    "schema": check.SCHEMA, "feature": "expose-noop-no-audit", "pr": 2482, "commit": SHA,
    "claim": "A re-expose that changes nothing writes no audit row (84% of prod audit writes before).",
    "metrics": [{"name": "audit rows for 7 exposes", "unit": "rows", "before": 7, "after": 2, "n": 7, "where": "dev",
                 "source": "GET /v1/audit?limit=200 after expose-dev-check.py"}],
    "tests": [{"id": "expose.unchanged.int.test.ts: no-op writes no row", "kind": "integration",
               "command": "bun test src/expose.unchanged.int.test.ts", "result": "pass",
               "fails_without_change": True, "without_change": "received 6 extra sandbox.expose rows"}],
    "eval": [{"kind": "live-dev", "commit": SHA, "result": "pass", "detail": "7 calls wrote 2 rows",
              "source": "python3 -I /root/expose-dev-check.py"}],
    "rollback": "git revert 95141eb2e3e8, no migration",
}
GATE_METRICS = {
    "verdict": "PASS", "counts": {"pass": 213}, "skipped": 1, "not_run": [], "fails": {},
    "tiers": {"light": {"checks": 142}, "heavy": {"checks": 68}, "destructive": {"checks": 4}},
    "latency": [{"key": "client.start", "candidate": 115, "reference": 113, "state": "steady"}],
    "meta": {"sha": "813eb6c16093842911250a4d1d12de20ff2628fb", "run_id": "813eb6c16093-20261102T142631Z",
             "giga": "5b7701a43a24", "rev": "gh/staging"},
    "ref_meta": {"run_id": "77595069109c-20261102T133000Z"},
}


def put(path, text):
    with open(path, "w") as f:
        f.write(text)


def errors(doc, **kw):
    return check.check_doc(doc, **kw)


def mutate(fn):
    d = copy.deepcopy(BASE)
    fn(d)
    return errors(d)


class RulesTests(unittest.TestCase):
    def assertRejects(self, fn, needle):
        errs = mutate(fn)
        self.assertTrue(any(needle in e for e in errs), f"wanted {needle!r} in {errs}")

    def test_the_base_document_is_valid(self):
        self.assertEqual(errors(BASE), [])

    def test_shape(self):
        self.assertRejects(lambda d: d.update(schema="v1"), "must be 'platinum.feature-evidence/v1'")
        self.assertRejects(lambda d: d.pop("rollback"), "rollback: missing")
        self.assertRejects(lambda d: d.update(notes="it works great"), "notes: unknown field")
        self.assertRejects(lambda d: d.update(commit="abc"), "commit: must be a commit SHA")
        self.assertRejects(lambda d: d.update(feature="Expose Fix"), "feature: must be a slug")

    def test_placeholders_anywhere(self):
        self.assertRejects(lambda d: d["metrics"][0].update(source="TBD after deploy"), "placeholder 'TBD'")
        self.assertRejects(lambda d: d["tests"][0].update(command="bun test <file>"), "placeholder '<file>'")
        self.assertRejects(lambda d: d.update(rollback="revert ??? if needed"), "placeholder '???'")

    def test_prose_cannot_hedge_or_be_vague(self):
        self.assertRejects(lambda d: d.update(claim="This should work for the expose route now."), "hedges")
        self.assertRejects(lambda d: d.update(claim="Exposes are much faster and more efficient now."), "without a number")
        self.assertEqual(mutate(lambda d: d.update(claim="Resume is 63 ms faster at p50 on prod (261 -> 198 ms).")), [])
        self.assertRejects(lambda d: d["eval"][0].update(detail="seems fine on dev after deploy"), "hedges")

    def test_a_metric_is_a_number_with_provenance(self):
        self.assertRejects(lambda d: d["metrics"][0].update(before=None, after=None), "needs a measured number")
        self.assertRejects(lambda d: d["metrics"][0].update(after="lower"), "after: must be a finite number")
        self.assertRejects(lambda d: d["metrics"][0].update(after=float("nan")), "must be a finite number")
        self.assertRejects(lambda d: d["metrics"][0].pop("n"), "n_before: sample size")
        self.assertRejects(lambda d: d["metrics"][0].update(n=0), "sample size must be an integer >= 1")
        self.assertRejects(lambda d: d["metrics"][0].update(where="my laptop"), "is not one of")
        self.assertRejects(lambda d: d["metrics"][0].update(source="measured"), "source: must be 12-600")
        self.assertRejects(lambda d: d.update(metrics=[]), "metrics: needs at least 1 entry")

    def test_a_test_must_discriminate(self):
        self.assertRejects(lambda d: d["tests"][0].update(fails_without_change=False), "a test that passes either way proves nothing")
        self.assertRejects(lambda d: d["tests"][0].pop("without_change"), "without_change: must be a string")
        self.assertRejects(lambda d: d["tests"][0].update(result="skip"), "a failing or unrun test is not evidence")
        self.assertRejects(lambda d: d["tests"][0].update(kind="manual"), "kind: must be one of")

    def test_eval_pins_a_commit(self):
        self.assertRejects(lambda d: d["eval"][0].update(commit="dev"), "eval[0].commit: must be a commit SHA")
        self.assertRejects(lambda d: d["eval"][0].update(result="partial"), "eval[0].result")
        self.assertRejects(lambda d: d.update(eval=[]), "eval: needs at least 1 entry")

    def test_gaps_are_named_with_a_reason(self):
        self.assertEqual(mutate(lambda d: d.update(not_measured=[{"what": "prod effect", "why": "not promoted yet (next promotion)"}])), [])
        self.assertRejects(lambda d: d.update(not_measured=[{"what": "prod effect", "why": "probably fine"}]), "hedges")
        self.assertRejects(lambda d: d.update(not_measured=["prod"]), "must be {\"what\"")

    def test_file_name_matches_pr_and_feature(self):
        errs = check.check_doc(BASE, "evidence/2482-other-name.json")
        self.assertTrue(any("must be named 2482-expose-noop-no-audit.json" in e for e in errs), errs)


class DynamicTestRuleTests(unittest.TestCase):
    """From DYNAMIC_FROM_PR on, a feature names its verify/giga check or says why there can be none."""
    def new(self):
        d = copy.deepcopy(BASE)
        d["pr"] = check.DYNAMIC_FROM_PR
        return d

    def test_new_feature_without_a_dynamic_test_is_refused(self):
        self.assertTrue(any("dynamic test" in e for e in errors(self.new())))

    def test_a_giga_check_satisfies_it(self):
        d = self.new()
        d["tests"].append({"id": "verify/giga/checks_expose.py::expose.noop_writes_no_audit_row", "kind": "giga",
                           "command": "python3 verify/giga/giga.py run --target lane --check expose.noop_writes_no_audit_row", "result": "pass",
                           "fails_without_change": True, "without_change": "the lane wrote 6 extra audit rows"})
        self.assertEqual([e for e in errors(d) if "dynamic test" in e], [])

    def test_a_giga_test_without_its_file_does_not_count(self):
        d = self.new()
        d["tests"].append({"id": "lane check of the expose path", "kind": "giga", "command": "python3 giga.py run",
                           "result": "pass", "fails_without_change": False, "without_change": "passes either way"})
        self.assertTrue(any("dynamic test" in e for e in errors(d)))

    def test_a_stated_reason_waives_it(self):
        d = self.new()
        d["not_measured"] = [{"what": "dynamic test of the billing cutover",
                              "why": "the lane has no Stripe account, so the cutover cannot run there"}]
        self.assertEqual([e for e in errors(d) if "dynamic test" in e], [])

    def test_older_evidence_is_grandfathered(self):
        self.assertEqual([e for e in errors(copy.deepcopy(BASE)) if "dynamic test" in e], [])

    def strict(self):
        d = copy.deepcopy(BASE)
        d["pr"] = check.STRICT_FROM_PR
        d["tests"].append({"id": "verify/giga/checks_expose.py::expose.noop_writes_no_audit_row", "kind": "giga",
                           "command": "python3 verify/giga/giga.py run --target lane --check expose.noop_writes_no_audit_row", "result": "pass",
                           "fails_without_change": True, "without_change": "the lane wrote 6 extra audit rows"})
        return d

    def test_from_strict_on_no_waiver_replaces_the_dynamic_test(self):
        d = self.strict()
        d["tests"] = [t for t in d["tests"] if t["kind"] != "giga"]
        d["not_measured"] = [{"what": "dynamic test of the billing cutover",
                              "why": "the lane has no Stripe account, so the cutover cannot run there"}]
        errs = [e for e in errors(d) if "dynamic test" in e]
        self.assertTrue(errs)
        self.assertNotIn("not_measured", errs[0])   # the message no longer offers the waiver

    def test_from_strict_on_one_metric_shows_before_and_after(self):
        d = self.strict()
        d["metrics"] = [{**m, "after": None} if "after" in m else m for m in d["metrics"]]
        for m in d["metrics"]:
            m.pop("after", None)
        self.assertTrue(any("both before and after" in e for e in errors(d)))
        d = self.strict()
        self.assertEqual([e for e in errors(d) if "both before and after" in e or "dynamic test" in e], [])


    def test_the_pr_being_merged_is_strict_whatever_its_number(self):
        # #3047: opened before STRICT_FROM_PR, merged after it with a waiver (2026-11-08). As the PR
        # under check (--pr) it merges now: no waiver, a dynamic test and a before/after metric.
        d = copy.deepcopy(BASE)
        d["pr"] = check.DYNAMIC_FROM_PR
        d["not_measured"] = [{"what": "dynamic test of the billing cutover",
                              "why": "the lane has no Stripe account, so the cutover cannot run there"}]
        self.assertEqual([e for e in errors(d) if "dynamic test" in e], [])   # history: waived
        try:
            check.MERGING_PR = d["pr"]
            self.assertTrue(any("dynamic test" in e for e in errors(d)))     # merging now: refused
            old = copy.deepcopy(BASE)                                         # below DYNAMIC_FROM_PR too
            check.MERGING_PR = old["pr"]
            self.assertTrue(any("dynamic test" in e for e in errors(old)))
        finally:
            check.MERGING_PR = None


class GateEvalTests(unittest.TestCase):
    def doc_with(self, m):
        d = copy.deepcopy(BASE)
        d["eval"] = [gate_eval.gate_eval(m)]
        return errors(d)

    def test_a_passing_gate_run_is_valid_evidence(self):
        e = gate_eval.gate_eval(GATE_METRICS)
        self.assertEqual((e["tests"]["pass"], e["tests"]["total"], e["run_id"]), (213, 214, "813eb6c16093-20261102T142631Z"))
        self.assertEqual(self.doc_with(GATE_METRICS), [])

    def test_review_unrun_or_regressed_runs_do_not_clear(self):
        review = dict(GATE_METRICS, verdict="REVIEW")
        self.assertTrue(any("must be PASS" in x for x in self.doc_with(review)))
        holes = dict(GATE_METRICS, not_run=["integrity.resume_remote_after_eviction"])
        self.assertTrue(any("not_run: must be 0" in x for x in self.doc_with(holes)))
        slow = dict(GATE_METRICS, latency=[{"key": "client.start", "candidate": 300, "reference": 113, "state": "regressed"}])
        self.assertTrue(any("regressed" in x for x in self.doc_with(slow)))

    def test_run_id_and_commit_must_agree(self):
        d = copy.deepcopy(BASE)
        e = gate_eval.gate_eval(GATE_METRICS)
        e["commit"] = SHA  # a different commit than the run measured
        d["eval"] = [e]
        self.assertTrue(any("names a different commit" in x for x in errors(d)))


class GitAndCliTests(unittest.TestCase):
    def setUp(self):
        self.repo = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.repo, True)
        run = lambda *a: subprocess.run(["git", "-C", self.repo, *a], check=True, capture_output=True, text=True).stdout.strip()
        run("init", "-q"); run("config", "user.email", "t@example.com"); run("config", "user.name", "t")
        put(os.path.join(self.repo, "a"), "a")
        # The doc's dynamic test, registered in HEAD as a merging PR's must be (check_git).
        os.makedirs(os.path.join(self.repo, "verify", "giga"))
        put(os.path.join(self.repo, "verify", "giga", "checks_expose.py"),
            '@check("expose.noop_writes_no_audit_row", "expose", kind="correctness", cost="light")\ndef c(ctx): pass\n')
        run("add", "a", "verify"); run("commit", "-qm", "a")
        self.inside = run("rev-parse", "HEAD")
        run("checkout", "-qb", "side"); put(os.path.join(self.repo, "b"), "b")
        run("add", "b"); run("commit", "-qm", "b")
        self.side = run("rev-parse", "HEAD")
        run("checkout", "-q", "-")
        self.old = check.HERE
        check.HERE = self.repo
        self.addCleanup(lambda: setattr(check, "HERE", self.old))

    def doc(self, sha):
        # Strict-compliant (a dynamic test and a before/after metric): these tests are about git and the
        # CLI, and the PR they pass with --pr is checked as a PR merging now.
        d = copy.deepcopy(BASE)
        d["commit"] = d["eval"][0]["commit"] = sha
        d["tests"].append({"id": "verify/giga/checks_expose.py::expose.noop_writes_no_audit_row", "kind": "giga",
                           "command": "python3 verify/giga/giga.py run --target lane --check expose.noop_writes_no_audit_row",
                           "result": "pass", "fails_without_change": True, "without_change": "the lane wrote 6 extra audit rows"})
        return d

    def test_commit_must_be_in_head_history(self):
        self.assertEqual(errors(self.doc(self.inside), git=True), [])
        self.assertTrue(any("not in HEAD's history" in e for e in errors(self.doc(self.side), git=True)))
        self.assertTrue(any("not in this repository" in e for e in errors(self.doc("0" * 40), git=True)))

    def test_a_squash_merged_pr_is_in_history_through_its_squash_commit(self):
        # The evidence names the PR branch commit; main holds only "subject (#2482)".
        run = lambda *a: subprocess.run(["git", "-C", self.repo, *a], check=True, capture_output=True, text=True).stdout.strip()
        self.assertTrue(any("not in HEAD's history" in e for e in errors(self.doc(self.side), git=True)))
        put(os.path.join(self.repo, "c"), "c")
        run("add", "c"); run("commit", "-qm", "fix(audit): a re-expose that changes nothing writes no audit row (#2482)")
        self.assertEqual(errors(self.doc(self.side), git=True), [])
        other = dict(self.doc(self.side), pr=2483)
        self.assertTrue(any("not in HEAD's history" in e for e in errors(other, git=True)))  # another PR's squash proves nothing

    def test_the_default_branch_checker_reads_the_prs_checkout(self):
        # CI runs main's check.py (trusted/evidence) against the PR's tree: --repo points the git
        # checks there, while the checker itself lives elsewhere.
        check.HERE = self.old
        self.addCleanup(lambda: setattr(check, "REPO", None))
        path = os.path.join(self.repo, "2482-expose-noop-no-audit.json")
        put(path, json.dumps(self.doc(self.inside)))
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(check.main(["--pr", "2482", "--git", "--repo", self.repo, path]), 0, out.getvalue())
        put(path, json.dumps(self.doc(self.side)))
        with redirect_stdout(io.StringIO()):
            self.assertEqual(check.main(["--pr", "2482", "--git", "--repo", self.repo, path]), 1)

    def test_a_dynamic_test_must_be_a_registered_check_in_head(self):
        run = lambda *a: subprocess.run(["git", "-C", self.repo, *a], check=True, capture_output=True, text=True).stdout.strip()
        os.makedirs(os.path.join(self.repo, "verify", "giga"), exist_ok=True)
        put(os.path.join(self.repo, "verify", "giga", "checks_expose.py"),
            'from core import check\n\n@check("expose.noop_writes_no_audit_row", "flows", cost="light")\ndef f(t):\n    pass\n')
        run("add", "verify"); run("commit", "-qm", "giga check")
        head = run("rev-parse", "HEAD")
        def with_giga(test_id):
            d = self.doc(head)
            d["tests"].append({"id": test_id, "kind": "giga", "command": "python3 verify/giga/giga.py run --target lane",
                               "result": "pass", "fails_without_change": False, "without_change": "passes either way"})
            return d
        self.assertEqual(errors(with_giga("verify/giga/checks_expose.py::expose.noop_writes_no_audit_row"), git=True), [])
        self.assertTrue(any("registers no @check" in e for e in
                            errors(with_giga("verify/giga/checks_expose.py::expose.not_there"), git=True)))
        self.assertTrue(any("is not in HEAD" in e for e in
                            errors(with_giga("verify/giga/checks_missing.py::x.y"), git=True)))

    def test_cli_exit_codes_and_pr_lookup(self):
        good = os.path.join(self.repo, "2482-expose-noop-no-audit.json")
        put(good, json.dumps(self.doc(self.inside)))
        self.assertEqual(check.main([good]), 0)
        self.assertEqual(check.main(["--pr", "2482", good]), 0)
        self.assertEqual(check.main(["--pr", "9999", good]), 1)
        os.mkdir(os.path.join(self.repo, "bad"))
        bad = os.path.join(self.repo, "bad", "2482-expose-noop-no-audit.json")
        put(bad, json.dumps(dict(self.doc(self.inside), claim="This change should work for every exposed port.")))
        self.assertEqual(check.check_file(bad), [f"{bad}: claim: hedges ('should work'): state what was measured instead"])
        self.assertEqual(check.main([bad]), 1)


class CommittedEvidenceTests(unittest.TestCase):
    def test_every_committed_evidence_file_is_valid(self):
        files = sorted(glob.glob(os.path.join(os.path.dirname(os.path.abspath(__file__)), "[0-9]*-*.json")))
        self.assertTrue(files, "no evidence files found")
        for f in files:
            self.assertEqual(check.check_file(f), [], f)


if __name__ == "__main__":
    unittest.main()
