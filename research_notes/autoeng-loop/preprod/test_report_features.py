"""The release gate's feature rule (report.features_gate): every feature in a release passes its
dynamic test on the lane, or the release fails. Run: python3 -m unittest test_report_features"""
import unittest
import report as r


class FeaturesGate(unittest.TestCase):
    def test_a_passing_dynamic_test_passes(self):
        rows, bad = r.features_gate({3072: {"file": "evidence/3072-x.json", "feature": "x", "checks": ["a.b"]}},
                                    {"a.b": {"status": "pass"}})
        self.assertEqual(bad, [])
        self.assertEqual(rows[0]["status"], "pass")

    def test_fail_skip_error_or_not_run_fail_the_release(self):
        for st in ("fail", "skip", "error", None):
            giga = {"a.b": {"status": st}} if st else {}
            _, bad = r.features_gate({3072: {"file": "f", "feature": "x", "checks": ["a.b"]}}, giga)
            self.assertEqual(bad, [f"#3072 a.b: {st or 'not run'}"], st)

    def test_no_grandfathering_by_pr_number(self):
        # #3047 (opened before the rule, merged after it, with a waiver) shipped with no dynamic test.
        _, bad = r.features_gate({3047: {"file": "evidence/3047-x.json", "feature": "x", "checks": []}}, {})
        self.assertEqual(bad, ["#3047 no dynamic test"])

    def test_a_feature_with_no_evidence_is_not_skipped(self):
        _, bad = r.features_gate({3099: {"file": None, "feature": "perf(api): y", "checks": []}}, {})
        self.assertEqual(bad, ["#3099 no evidence"])

    def test_feature_titles(self):
        for t, want in (("perf(api): x (#1)", True), ("feat: x (#1)", True), ("feat!: x (#1)", True),
                        ("fix(api): x (#1)", False), ("exp: x (#1)", False), ("evidence(report): x (#1)", False)):
            self.assertEqual(bool(r.FEATURE_TITLE.match(t)), want, t)


    def test_a_reverted_feature_leaves_the_release(self):
        # 2026-12-07: #4245 reverted after its check failed the gate; the revert's own release must not need it.
        subjects = ['Revert "perf(browsers): a large upload\'s parts go to the guest while its body still arrives (#4245)" (#4251)',
                    "perf(browsers): a large upload's parts go to the guest while its body still arrives (#4245)",
                    "feat(api): z (#4300)"]
        self.assertEqual(r.reverted_prs(subjects), {4245})
        # git's own revert subject before a squash adds the PR number
        self.assertEqual(r.reverted_prs(['Revert "feat: x (#12)"']), {12})
        # a revert of a revert, a plain fix and a feature title revert nothing
        self.assertEqual(r.reverted_prs(['Revert "Revert \"feat: x (#12)\" (#13)" (#14)', "fix: y (#15)", "feat: Revert something (#16)"]), {13})
        self.assertFalse(r.FEATURE_TITLE.match(subjects[0]))

    def test_a_revert_titled_its_own_way_takes_its_feature_out(self):
        # 2026-12-30: #5573 `revert: the home page's moving 3D block scenes` took #5341 back, evidence and code; every
        # gate after it failed "#5341 no evidence". The evidence it deleted names the PR, the code it changed is #5341's.
        import os, subprocess, tempfile
        with tempfile.TemporaryDirectory() as d:
            def git(*a):
                return subprocess.run(["git", "-C", d, *a], capture_output=True, text=True)
            def commit(subject, **files):
                for name, body in files.items():
                    p = os.path.join(d, name.replace("__", "/"))
                    if body is None:
                        os.remove(p)
                    else:
                        os.makedirs(os.path.dirname(p), exist_ok=True)
                        open(p, "w").write(body)
                git("add", "-A")
                git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", subject)
                return git("rev-parse", "HEAD").stdout.strip()
            git("init", "-q")
            base = commit("base", web__page="old", api__x="x")
            commit("feat(web): moving pictures (#5341)", web__page="new", **{"evidence__5341-pics.json": "{}"})
            commit("feat(api): y (#5400)", api__x="y", **{"evidence__5400-y.json": '{"tests": []}'})
            # a revert that drops another PR's evidence but none of its code takes nothing back
            commit("revert: tidy (#5500)", **{"evidence__5400-y.json": None})
            head = commit("revert: the home page's moving pictures (#5573)", web__page="old", **{"evidence__5341-pics.json": None})
            files = set(git("ls-tree", "--name-only", head, "evidence/").stdout.split())
            self.assertEqual(r.reverted_by_evidence(git, base, head, files), {5341})
            self.assertEqual(sorted(r.release_features(d, base, head)), [5400])
            # brought back by a later commit: it ships again, and needs its proof again
            head = commit("feat(web): moving pictures again (#5600)", web__page="new", **{"evidence__5341-pics.json": "{}"})
            files = set(git("ls-tree", "--name-only", head, "evidence/").stdout.split())
            self.assertEqual(r.reverted_by_evidence(git, base, head, files), set())
            self.assertIn(5341, r.release_features(d, base, head))


class FeatureOrgChecks(unittest.TestCase):
    """A release feature's check that needs lane org B runs again as lane-ns; its result stands (37c92f358 gate)."""

    def test_only_the_org_feature_checks_of_the_release(self):
        feats = {3255: {"file": "f", "feature": "x", "checks": ["errors.capacity_refusal_names_resource"]},
                 3304: {"file": "f", "feature": "y", "checks": ["volume.node_share_hot_file", "volume.deep.other"]},
                 3999: {"file": "f", "feature": "z", "checks": ["web.contact_booking"]}}
        self.assertEqual(r.feature_org_checks(feats), ["errors.capacity_refusal_names_resource", "volume.node_share_hot_file"])
        self.assertEqual(r.feature_org_checks(None), [])

    def test_the_lane_ns_result_replaces_the_main_lane_skip(self):
        import json, os, tempfile
        with tempfile.TemporaryDirectory() as d:
            def put(name, rows):
                with open(os.path.join(d, name), "w") as f:
                    f.write("\n".join(json.dumps(x) for x in rows))
            c = "errors.capacity_refusal_names_resource"
            put("giga.jsonl", [{"header": True, "sha": "git:abc", "checks": [c]},
                               {"check": c, "status": "skip", "detail": "this org has no GPU access"}])
            put("giga-features.jsonl", [{"header": True, "sha": "git:abc", "checks": [c]}, {"check": c, "status": "pass"}])
            giga, _, versions = r.load_giga(d)
            self.assertEqual(giga[c]["status"], "pass")
            self.assertIn(("giga-features.jsonl", "git:abc"), versions)
            _, bad = r.features_gate({3255: {"file": "f", "feature": "x", "checks": [c]}}, giga)
            self.assertEqual(bad, [])

    def test_same_list_as_the_pr_runner(self):
        import os, re
        src = open(os.path.join(os.path.dirname(os.path.abspath(r.__file__)), "pr-dynamic.py")).read()
        m = re.search(r"^FEATURE_ORG_CHECKS = (\(.*?\))$", src, re.M)
        self.assertIsNotNone(m)
        self.assertEqual(eval(m.group(1)), r.FEATURE_ORG_CHECKS)

    def test_same_list_as_the_lane_roll_light_proof(self):
        # lane-roll.sh's light proof runs these on lane org B and leaves them out of the main-org run.
        import os, re
        here = os.path.dirname(os.path.abspath(r.__file__))
        src = open(os.path.join(here, "..", "lane-roll.sh")).read()
        m = re.search(r'ORGB="\$\{PT_ORGB_CHECKS-([^}]*)\}"', src)
        self.assertIsNotNone(m, "lane-roll.sh no longer defaults PT_ORGB_CHECKS")
        self.assertEqual(tuple(m.group(1).split(",")), tuple(r.FEATURE_ORG_CHECKS))


if __name__ == "__main__":
    unittest.main()
