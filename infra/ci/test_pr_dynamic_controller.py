"""Tests for pr_dynamic_controller.py (run by tests.yml's test-guards: python3 -m unittest discover -s infra/ci)."""
import datetime as dt
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pr_dynamic_controller as pdc  # noqa: E402

REPO = "kortix-ai/platinum"
SHA = "0123456789abcdef0123456789abcdef01234567"
NOW = dt.datetime(2026, 11, 8, 18, 0, tzinfo=dt.timezone.utc)


def pr(labels=("feature", "ready-for-test"), draft=False, fork=False, state="open", number=3107, sha=SHA, title="perf(x): y"):
    return {"number": number, "state": state, "draft": draft, "labels": [{"name": l} for l in labels], "title": title,
            "head": {"sha": sha, "repo": {"full_name": "someone/fork" if fork else REPO}}}


class Eligible(unittest.TestCase):
    def test_feature_ready_same_repo(self):
        self.assertTrue(pdc.eligible(pr(), REPO))

    def test_not_eligible(self):
        for p in (pr(labels=("feature",)), pr(labels=()), pr(draft=True), pr(fork=True), pr(state="closed")):
            self.assertFalse(pdc.eligible(p, REPO), p)

    def test_every_admitted_pr_is_eligible_and_a_pr_that_is_not_a_feature_runs_as_regress(self):
        # Owner, 2026-11-09: every PR's lane run is enforced before merge, "all should pass".
        fix = pr(labels=("ready-for-test",), title="fix(vol): a")
        self.assertTrue(pdc.eligible(fix, REPO))
        self.assertEqual(pdc.mode(fix), "regress")
        self.assertEqual(pdc.mode(pr()), "")                                              # the feature label
        self.assertIsNone(pdc.mode(pr(labels=("ready-for-test",), title="feat(api): b")))  # a feature title, unlabeled
        self.assertEqual(pdc.mode(pr(labels=("ready-for-test",), title="featured(x): c")), "regress")

    def test_the_feature_title_rule_is_the_merge_verdicts(self):
        import test_lanes
        self.assertEqual(pdc.FEATURE_TITLE.pattern, test_lanes.FEATURE_TITLE.pattern)


class Decide(unittest.TestCase):
    def test_no_status_submits(self):
        self.assertEqual(pdc.decide(None, None, NOW)[:2], ("submit", "pending"))

    def test_settled_is_left_alone(self):
        for s in ("success", "failure", "error"):
            self.assertEqual(pdc.decide(s, {"state": "success"}, NOW)[0], "settled")

    def test_final_bench_result_is_posted_as_is(self):
        self.assertEqual(pdc.decide("pending", {"state": "success", "description": "2 checks passed"}, NOW),
                         ("post", "success", "2 checks passed"))
        self.assertEqual(pdc.decide("pending", {"state": "failure", "description": "x"}, NOW)[:2], ("post", "failure"))

    def test_description_is_capped_at_139(self):
        self.assertEqual(len(pdc.decide("pending", {"state": "failure", "description": "y" * 400}, NOW)[2]), 139)

    def test_infra_error_resubmits_only_after_20_min(self):
        young = {"state": "error", "description": "lane down", "at": "2026-11-08T17:50:00Z"}
        old = {"state": "error", "description": "lane down", "at": "2026-11-08T17:39:00Z"}
        self.assertEqual(pdc.decide("pending", young, NOW)[0], "wait")
        self.assertEqual(pdc.decide("pending", old, NOW)[:2], ("resubmit", "pending"))
        self.assertEqual(pdc.decide("pending", {"state": "error"}, NOW)[0], "resubmit")  # no time: re-submit

    def test_running_or_queued_waits(self):
        for b in ("queued", "running", "weird"):
            self.assertEqual(pdc.decide("pending", {"state": b}, NOW)[0], "wait")

    def test_lost_queue_resubmits(self):
        self.assertEqual(pdc.decide("pending", {"state": "none"}, NOW)[0], "submit")

    def test_unread_bench_waits(self):
        self.assertEqual(pdc.decide("pending", None, NOW)[0], "wait")


class FakeGitHub:
    def __init__(self, state):
        self.state, self.posted, self.reruns = state, [], 0

    def dynamic_state(self, sha):
        return self.state

    def post(self, sha, state, desc, target=None):
        self.posted.append((sha, state, desc))
        return True

    def rerun_gate(self, sha):
        self.reruns += 1
        return "gate rerun"


class FakeBench:
    def __init__(self, status):
        self.status_v, self.submitted = status, []

    def status(self, sha):
        return self.status_v

    def submit(self, pr, sha, mode=""):
        self.submitted.append((pr, sha, mode))


class Handle(unittest.TestCase):
    def test_new_head_is_submitted_and_marked_pending(self):
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA, "")])
        self.assertEqual(g.posted[0][1], "pending")

    def test_regress_heads_wait_for_room_and_only_a_pr_that_moved_lately_is_submitted(self):
        recent, old = "2026-11-08T12:00:00Z", "2026-10-01T00:00:00Z"
        fix = lambda n, at: dict(pr(labels=("ready-for-test",), title="fix(x): y", number=n, sha=f"{n:040x}"), updated_at=at)
        prs = [fix(1, recent), fix(2, recent), fix(3, recent), fix(4, recent), pr()]
        states = {p["head"]["sha"]: None for p in prs}
        self.assertEqual(pdc.regress_room(prs, states), pdc.REGRESS_INFLIGHT)
        states[prs[0]["head"]["sha"]] = states[prs[1]["head"]["sha"]] = "pending"
        self.assertEqual(pdc.regress_room(prs, states), pdc.REGRESS_INFLIGHT - 2)   # the feature never counts
        self.assertTrue(pdc.may_submit(fix(5, old), NOW, 1, recent))       # pushed lately, whatever updated_at says
        self.assertFalse(pdc.may_submit(fix(5, recent), NOW, 0, recent))   # no room
        self.assertFalse(pdc.may_submit(fix(5, recent), NOW, 3, old))      # a head weeks old, though the PR was touched
        self.assertFalse(pdc.may_submit(fix(5, recent), NOW, 3, None))     # commit date unreadable: hold
        self.assertTrue(pdc.may_submit(pr(), NOW, 0))                      # a feature always goes
        g, b = FakeGitHub(None), FakeBench(None)
        self.assertEqual(pdc.handle(fix(5, recent), g, b, NOW, log=lambda *_: None, current=None, allowed=False), "held")
        self.assertEqual((b.submitted, g.posted), ([], []))                # held: nothing queued, nothing posted
        # A head already in flight is followed whatever the room.
        g, b = FakeGitHub("pending"), FakeBench({"state": "success", "description": "✅", "sha": SHA})
        self.assertEqual(pdc.handle(fix(5, old), g, b, NOW, log=lambda *_: None, current="pending", allowed=False,
                                    report=lambda n, r: "ok"), "post")

    def test_no_gate_rerun_while_a_run_of_the_head_is_going_and_never_a_cancelled_runs(self):
        # 2026-11-09 #3156: a gate rerun of the run cancelled at its start cancelled the live run (api-int 13 min in).
        live = [{"id": 2, "status": "in_progress", "conclusion": None},
                {"id": 1, "status": "completed", "conclusion": "cancelled"}]
        self.assertEqual(pdc.gate_run(live), (None, "suite still running (its gate reads the status itself)"))
        done = [{"id": 1, "status": "completed", "conclusion": "success"},
                {"id": 2, "status": "completed", "conclusion": "cancelled"},
                {"id": 3, "status": "completed", "conclusion": "failure"}]
        self.assertEqual(pdc.gate_run(done)[0]["id"], 3)                       # newest that was not cancelled
        self.assertIsNone(pdc.gate_run([{"id": 1, "status": "completed", "conclusion": "cancelled"}])[0])

    def test_rerun_gate_posts_nothing_while_the_suite_runs(self):
        calls = []
        g = pdc.GitHub.__new__(pdc.GitHub)
        g.repo = REPO
        def call(method, path, body=None):
            calls.append((method, path))
            if "/runs?head_sha=" in path:
                return 200, {"workflow_runs": [{"id": 2, "status": "queued", "conclusion": None},
                                               {"id": 1, "status": "completed", "conclusion": "cancelled"}]}
            return 200, {"jobs": [{"id": 9, "name": "gate", "status": "completed"}]}
        g.call = call
        self.assertIn("still running", g.rerun_gate(SHA))
        self.assertEqual([m for m, _ in calls], ["GET"])                       # no jobs read, no rerun posted

    def test_the_commit_date_is_read_from_the_commit(self):
        g = pdc.GitHub.__new__(pdc.GitHub)
        g.repo = REPO
        g.call = lambda m, path: (200, {"commit": {"committer": {"date": "2026-11-09T11:00:00Z"}}}) if path.endswith(SHA) else (404, None)
        self.assertEqual(g.committed_at(SHA), "2026-11-09T11:00:00Z")
        self.assertIsNone(g.committed_at("f" * 40))

    def test_the_pr_that_waited_longest_gets_a_freed_slot_first(self):
        # 2026-11-09: newest-first held #3162 for 20 min while newer PRs took every freed slot.
        import inspect
        src = inspect.getsource(pdc.main)
        self.assertIn('sorted(prs, key=lambda p: p.get("updated_at") or "")', src)
        self.assertNotIn("reverse=True", src)
        self.assertGreaterEqual(pdc.REGRESS_INFLIGHT, 5)

    def test_a_submit_reads_the_pr_first_so_github_computes_its_merge(self):
        order = []
        g, b = FakeGitHub(None), FakeBench(None)
        g.touch_merge = lambda n: order.append(("read", n))
        orig = b.submit
        b.submit = lambda pr, sha, mode="": (order.append(("submit", pr)), orig(pr, sha, mode))
        pdc.handle(pr(labels=("ready-for-test",), title="fix(x): y"), g, b, NOW, log=lambda *_: None)
        self.assertEqual(order, [("read", 3107), ("submit", 3107)])
        calls = []
        gh = pdc.GitHub.__new__(pdc.GitHub)
        gh.repo = REPO
        gh.call = lambda m, path, body=None: calls.append((m, path)) or (200, {})
        gh.touch_merge(3170)
        self.assertEqual(calls, [("GET", f"/repos/{REPO}/pulls/3170")])

    def test_a_feat_or_perf_title_without_the_label_is_never_submitted(self):
        # 2026-11-09: the first pass after #3156 queued #1576 … #3029, unlabeled feat/perf PRs whose heads were last committed 10-16 .. 11-06.
        for current, bench in ((None, None), ("pending", {"state": "none"}), ("pending", {"state": "error", "at": "2026-11-08T00:00:00Z"})):
            g, b = FakeGitHub(current), FakeBench(bench)
            got = pdc.handle(pr(labels=("ready-for-test",), title="perf(host-agent): old"), g, b, NOW, log=lambda *_: None,
                             current=current, allowed=True)
            self.assertEqual((got, b.submitted, g.posted), ("unlabeled", [], []), (current, bench))
        g, b = FakeGitHub(None), FakeBench(None)                     # labeled: submitted as a feature
        pdc.handle(pr(labels=("ready-for-test", "feature"), title="perf(host-agent): old"), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA, "")])

    def test_a_fix_head_is_submitted_as_regress(self):
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(labels=("ready-for-test",), title="fix(vol): a"), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA, "regress")])

    def test_the_bench_hears_regress_only_for_regress(self):
        sent = []
        class B(pdc.Bench):
            def __init__(self):
                pass
            def run(self, *args):
                sent.append(args)
        B().submit(3154, SHA, "regress"); B().submit(3141, SHA); B().submit(3141, SHA, "rm -rf")
        self.assertEqual(sent, [("submit", "3154", SHA, "regress"), ("submit", "3141", SHA), ("submit", "3141", SHA)])

    def test_finished_head_posts_reruns_the_gate_and_refreshes_the_report(self):
        result = {"state": "failure", "description": "no dynamic test", "sha": SHA}
        g, b, reported = FakeGitHub("pending"), FakeBench(result), []
        pdc.handle(pr(), g, b, NOW, log=lambda *_: None, report=lambda n, r: reported.append((n, r)) or "ok")
        self.assertEqual(g.posted, [(SHA, "failure", "no dynamic test")])
        self.assertEqual((g.reruns, b.submitted), (1, []))
        self.assertEqual(reported, [(3107, result)])

    def test_report_is_not_refreshed_while_pending(self):
        g, b, reported = FakeGitHub("pending"), FakeBench({"state": "running"}), []
        pdc.handle(pr(), g, b, NOW, log=lambda *_: None, report=lambda n, r: reported.append(n) or "ok")
        self.assertEqual(reported, [])

    def test_report_failure_is_not_fatal(self):
        # Never the real evidence/pr_report.py: it posts to GitHub (a first draft of this test refreshed #3107's report).
        msg = pdc.post_report(3107, {"sha": SHA, "state": "success"}, script="/nonexistent/pr_report.py")
        self.assertTrue(msg.startswith("report refresh failed"), msg)

    def test_settled_head_touches_nothing(self):
        g, b = FakeGitHub("success"), FakeBench({"state": "failure"})
        pdc.handle(pr(), g, b, NOW, log=lambda *_: None)
        self.assertEqual((g.posted, g.reruns, b.submitted), ([], 0, []))

    def test_a_malformed_head_is_never_sent(self):
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(sha="deadbeef; rm -rf /"), g, b, NOW, log=lambda *_: None)
        self.assertEqual((g.posted, b.submitted), ([], []))


GOOD = {"sha": SHA, "state": "success", "description": "gate PASS", "report_url": "https://claude.ai/artifact/x", "at": "2026-11-08T17:59:00Z"}


class FollowsBenchHeads(unittest.TestCase):
    """A head submitted on the bench by hand has no status on GitHub: it is followed, never held (#3194)."""

    def fix(self):
        return dict(pr(labels=("ready-for-test",), title="chore(env): rotate", number=3194, sha=SHA), updated_at="2026-11-08T12:00:00Z")

    def test_a_queued_hand_submitted_head_is_followed_not_held(self):
        g, b = FakeGitHub(None), FakeBench({"state": "queued"})
        self.assertEqual(pdc.handle(self.fix(), g, b, NOW, log=lambda *_: None, current=None, allowed=False), "wait")
        self.assertEqual(b.submitted, [])                       # not queued a second time
        self.assertEqual([p[1] for p in g.posted], ["pending"])  # GitHub now shows it in flight

    def test_a_settled_hand_submitted_head_gets_its_result_posted(self):
        g, b = FakeGitHub(None), FakeBench({"state": "success", "description": "light 163/163", "sha": SHA})
        self.assertEqual(pdc.handle(self.fix(), g, b, NOW, log=lambda *_: None, current=None, allowed=False,
                                    report=lambda n, r: "ok"), "post")
        self.assertEqual([p[1] for p in g.posted], ["pending", "success"])
        self.assertEqual(g.reruns, 1)

    def test_a_head_the_bench_does_not_know_is_still_held_without_room(self):
        for bench in (None, {"state": "none"}):
            g, b = FakeGitHub(None), FakeBench(bench)
            self.assertEqual(pdc.handle(self.fix(), g, b, NOW, log=lambda *_: None, current=None, allowed=False), "held")
            self.assertEqual((b.submitted, g.posted), ([], []))


class DecideGate(unittest.TestCase):
    def test_no_status_submits(self):
        self.assertEqual(pdc.decide_gate(None, None, SHA, NOW)[:2], ("submit", "pending"))

    def test_posts_only_a_result_for_this_exact_commit(self):
        self.assertEqual(pdc.decide_gate("pending", GOOD, SHA, NOW)[:2], ("post", "success"))
        other = dict(GOOD, sha="f" * 40)
        self.assertEqual(pdc.decide_gate("pending", other, SHA, NOW)[0], "wait")
        self.assertEqual(pdc.decide_gate("pending", dict(GOOD, sha=None), SHA, NOW)[0], "wait")

    def test_target_url_only_https(self):
        self.assertEqual(pdc.decide_gate("pending", GOOD, SHA, NOW)[3], "https://claude.ai/artifact/x")
        self.assertIsNone(pdc.decide_gate("pending", dict(GOOD, report_url="javascript:alert(1)"), SHA, NOW)[3])

    def test_infra_error_is_never_a_final_status(self):
        young = {"sha": SHA, "state": "error", "description": "lane down", "at": "2026-11-08T17:55:00Z"}
        old = dict(young, at="2026-11-08T17:00:00Z")
        self.assertEqual(pdc.decide_gate("pending", young, SHA, NOW)[0], "wait")
        self.assertEqual(pdc.decide_gate("pending", old, SHA, NOW)[:2], ("resubmit", "pending"))

    def test_settled_is_left_alone(self):
        self.assertEqual(pdc.decide_gate("success", GOOD, SHA, NOW)[0], "settled")
        bad = dict(GOOD, state="failure", description="gate FAIL")
        self.assertEqual(pdc.decide_gate("failure", bad, SHA, NOW)[0], "settled")
        self.assertEqual(pdc.decide_gate("failure", None, SHA, NOW)[0], "settled")

    def test_a_regate_pass_replaces_a_posted_failure(self):
        # 2026-11-12 1539d03a1: FAIL posted at 15:34, re-gate PASS on the bench at 16:48, never posted.
        self.assertEqual(pdc.decide_gate("failure", GOOD, SHA, NOW), ("post", "success", "gate PASS", "https://claude.ai/artifact/x"))
        # Only for this exact commit, as any other post.
        self.assertEqual(pdc.decide_gate("failure", dict(GOOD, sha="f" * 40), SHA, NOW)[0], "wait")
        # A bench still running the re-gate leaves the failure as it is.
        self.assertEqual(pdc.decide_gate("failure", dict(GOOD, state="running"), SHA, NOW)[0], "settled")


class FakeGateGitHub(FakeGitHub):
    def __init__(self, state, head=SHA):
        super().__init__(state)
        self.head, self.contexts, self.deployed = head, [], True

    def branch_head(self, branch):
        return self.head

    def deploy_ok(self, sha, branch):
        return self.deployed

    def dynamic_state(self, sha, context=None):
        return self.state

    def post(self, sha, state, desc, target=None, context=None):
        self.posted.append((sha, state, desc, target)); self.contexts.append(context)
        return True


class FakeGateBench(FakeBench):
    def gate_status(self, sha):
        return self.status_v

    def gate_submit(self, sha):
        self.submitted.append(sha)


class ReleaseGatePass(unittest.TestCase):
    def test_new_staging_head_is_submitted_under_preprod_gate(self):
        g, b = FakeGateGitHub(None), FakeGateBench(None)
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual((b.submitted, g.contexts), ([SHA], ["preprod-gate"]))
        self.assertEqual(g.posted[0][1], "pending")

    def test_verdict_is_posted_with_its_report(self):
        g, b = FakeGateGitHub("pending"), FakeGateBench(GOOD)
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual(g.posted, [(SHA, "success", "gate PASS", "https://claude.ai/artifact/x")])

    def test_a_posted_failure_is_read_again_and_a_regate_pass_is_posted(self):
        g, b = FakeGateGitHub("failure"), FakeGateBench(GOOD)
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual(g.posted, [(SHA, "success", "gate PASS", "https://claude.ai/artifact/x")])
        self.assertEqual(b.submitted, [])

    def test_a_posted_failure_with_a_failing_bench_result_stays(self):
        g, b = FakeGateGitHub("failure"), FakeGateBench(dict(GOOD, state="failure", description="gate FAIL"))
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual((g.posted, b.submitted), ([], []))

    def test_undeployed_staging_head_is_not_submitted(self):
        g, b = FakeGateGitHub(None), FakeGateBench(None)
        g.deployed = False
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual((g.posted, b.submitted), ([], []))

    def test_malformed_head_does_nothing(self):
        g, b = FakeGateGitHub(None, head="main; rm -rf /"), FakeGateBench(None)
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual((g.posted, b.submitted), ([], []))


class Off(unittest.TestCase):
    def test_off_unless_a_variable_says_on(self):
        saved = {k: os.environ.pop(k, None) for k in ("PR_DYNAMIC_CONTROLLER", "RELEASE_GATE_CONTROLLER")}
        try:
            self.assertEqual(pdc.main(), 0)  # returns before reading any credential
        finally:
            for k, v in saved.items():
                if v is not None:
                    os.environ[k] = v


if __name__ == "__main__":
    unittest.main()
