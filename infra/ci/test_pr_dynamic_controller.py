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

    def submit(self, pr, sha, mode="", prio=False):
        self.submitted.append((pr, sha, mode) + (("prio",) if prio else ()))


class Handle(unittest.TestCase):
    def test_new_head_is_submitted_and_marked_pending(self):
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA, "")])
        self.assertEqual(g.posted[0][1], "pending")

    def test_a_regress_head_is_submitted_when_pushed_lately_however_many_are_queued(self):
        recent, old = "2026-11-08T12:00:00Z", "2026-10-01T00:00:00Z"
        fix = lambda n, at: dict(pr(labels=("ready-for-test",), title="fix(x): y", number=n, sha=f"{n:040x}"), updated_at=at)
        self.assertTrue(pdc.may_submit(fix(5, old), NOW, recent))          # pushed lately, whatever updated_at says
        self.assertFalse(pdc.may_submit(fix(5, recent), NOW, old))         # a head weeks old, though the PR was touched
        self.assertFalse(pdc.may_submit(fix(5, recent), NOW, None))        # commit date unreadable: hold
        self.assertTrue(pdc.may_submit(pr(), NOW))                         # a feature always goes
        # No in-flight cap (2026-11-16): a held PR lost its arrival time, since the worker's place is its first sight.
        self.assertFalse(hasattr(pdc, "REGRESS_INFLIGHT") or hasattr(pdc, "regress_room"))
        g, b = FakeGitHub(None), FakeBench(None)
        self.assertEqual(pdc.handle(fix(5, recent), g, b, NOW, log=lambda *_: None, current=None, allowed=False), "held")
        self.assertEqual((b.submitted, g.posted), ([], []))                # held: nothing queued, nothing posted
        # A head already in flight is followed whatever its age.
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

    def test_a_pass_submits_the_oldest_pr_first(self):
        # The bench stamps each new head as it arrives and the worker's first sight of a PR is its place, so heads
        # found in one pass go in PR order. (Until 2026-11-16 the order was updated_at, for freed cap slots.)
        import inspect
        src = inspect.getsource(pdc.main)
        self.assertIn('sorted(prs, key=lambda p: p.get("number") or 0)', src)
        self.assertNotIn("reverse=True", src)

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

    def test_a_bench_priority_head_is_submitted_with_prio(self):
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(labels=("feature", "ready-for-test", "bench-priority")), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA, "", "prio")])
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(labels=("ready-for-test", "bench-priority"), title="docs: a"), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA, "regress", "prio")])

    def test_bench_priority_skips_the_age_window(self):
        old = "2026-10-01T00:00:00Z"
        labelled = pr(labels=("ready-for-test", "bench-priority"), title="docs: a")
        self.assertTrue(pdc.may_submit(labelled, NOW, old))
        self.assertTrue(pdc.may_submit(labelled, NOW, None))
        self.assertFalse(pdc.may_submit(pr(labels=("ready-for-test",), title="docs: a"), NOW, old))

    def test_a_head_queued_before_the_label_is_marked_on_the_bench(self):
        g, b = FakeGitHub("pending"), FakeBench({"state": "queued"})
        got = pdc.handle(pr(labels=("feature", "ready-for-test", "bench-priority")), g, b, NOW, log=lambda *_: None)
        self.assertEqual((got, b.submitted, g.posted), ("wait", [(3107, SHA, "", "prio")], []))
        # Running already, or without the label: nothing is sent.
        for labels, state in ((("feature", "ready-for-test", "bench-priority"), "running"),
                              (("feature", "ready-for-test"), "queued")):
            g, b = FakeGitHub("pending"), FakeBench({"state": state})
            pdc.handle(pr(labels=labels), g, b, NOW, log=lambda *_: None)
            self.assertEqual(b.submitted, [], (labels, state))

    def test_the_bench_hears_prio_only_when_asked(self):
        sent = []
        class B(pdc.Bench):
            def __init__(self):
                pass
            def run(self, *args):
                sent.append(args)
        B().submit(3264, SHA, "", prio=True); B().submit(3380, SHA, "regress", prio=True); B().submit(3141, SHA, prio="yes")
        self.assertEqual(sent, [("submit", "3264", SHA, "prio"), ("submit", "3380", SHA, "regress", "prio"),
                                ("submit", "3141", SHA)])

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

    def test_a_head_the_bench_does_not_know_is_still_held_when_not_allowed(self):
        for bench in (None, {"state": "none"}):
            g, b = FakeGitHub(None), FakeBench(bench)
            self.assertEqual(pdc.handle(self.fix(), g, b, NOW, log=lambda *_: None, current=None, allowed=False), "held")
            self.assertEqual((b.submitted, g.posted), ([], []))


class MemoBenchReadsOnce(unittest.TestCase):
    def test_memo_bench_reads_each_status_once(self):
        calls = []
        class B:
            def status(self, sha):
                calls.append(sha); return {"state": "queued"}
            def submit(self, *a):
                return "ok"
        m = pdc.MemoBench(B())
        m.status("a"); m.status("a"); m.status("b")
        self.assertEqual(calls, ["a", "b"])
        self.assertEqual(m.submit(1), "ok")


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


class FakeRelayGitHub(FakeGateGitHub):
    """Staging's newest commits with a preprod-gate state each."""

    def __init__(self, head, states, commits):
        super().__init__(states.get(head), head=head)
        self.states, self.commits = states, commits

    def dynamic_state(self, sha, context=None):
        return self.states.get(sha)

    def recent_commits(self, branch, n):
        return self.commits[:n]


class FakeRelayBench(FakeGateBench):
    def __init__(self, results):
        super().__init__(None)
        self.results = results

    def gate_status(self, sha):
        return self.results.get(sha)


OLD = "b" * 40


class RelaySupersededGates(unittest.TestCase):
    """2026-11-17: 59ed6503b passed its gate at 17:18 after staging moved to a87bafd9f at 17:06, and the pass
    only ever relayed staging's head, so the success never reached GitHub and prod could not be promoted."""

    def test_a_finished_gate_of_an_earlier_head_is_posted(self):
        g = FakeRelayGitHub(SHA, {SHA: "pending", OLD: "pending"}, [SHA, OLD])
        b = FakeRelayBench({OLD: dict(GOOD, sha=OLD)})
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertIn((OLD, "success", "gate PASS", "https://claude.ai/artifact/x"), g.posted)
        self.assertEqual(b.submitted, [])

    def test_an_earlier_head_with_no_bench_result_is_never_submitted(self):
        g = FakeRelayGitHub(SHA, {SHA: "pending", OLD: "pending"}, [SHA, OLD])
        b = FakeRelayBench({})
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual([p for p in g.posted if p[0] == OLD], [])
        self.assertNotIn(OLD, b.submitted)

    def test_a_settled_earlier_head_is_left_alone(self):
        g = FakeRelayGitHub(SHA, {SHA: "pending", OLD: "success"}, [SHA, OLD])
        b = FakeRelayBench({OLD: dict(GOOD, sha=OLD, state="failure", description="gate FAIL")})
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual([p for p in g.posted if p[0] == OLD], [])

    def test_a_result_naming_another_commit_is_not_posted(self):
        g = FakeRelayGitHub(SHA, {SHA: "pending", OLD: "pending"}, [SHA, OLD])
        b = FakeRelayBench({OLD: dict(GOOD, sha=SHA)})
        pdc.release_gate_pass(g, b, NOW, log=lambda *_: None)
        self.assertEqual([p for p in g.posted if p[0] == OLD], [])


# ------------------------------------------------------------------ the release train
def c(n):
    return f"{n:040x}"


# deploy-hosts.yml's shape: comments (one with an apostrophe), a list under on.push.paths, and another `paths`
# key elsewhere that is not the push filter.
HOSTS_YML = """name: Deploy Hosts
on:
  push:
    branches: [main]
    paths:
      - 'hosts/**'
      - 'apps/edge/**'
      # apps/api/src/api/sandboxes.ts is DELIBERATELY NOT HERE.
      - 'infra/deploy-hosts.sh'
      - 'infra/scripts/render-edge-env.sh'   # the edge proxy's env is rendered on every host deploy
      - '.github/workflows/deploy-hosts.yml'
  workflow_dispatch:
    inputs:
      paths:
        description: 'not the push filter'
"""


class FakeTrainGitHub:
    """A linear history (oldest first, each commit with the files it changes), branch heads, preprod-gate
    statuses and workflow runs. It answers the train's reads as GitHub does and records every dispatch."""

    deploy_succeeded = pdc.GitHub.deploy_succeeded  # the real rule, over the fake run list

    def __init__(self, history, main, staging, prod):
        self.history, self.heads = history, {"main": main, "staging": staging, "prod": prod}
        self.gates, self.all_runs, self.jobs, self.dispatched = {}, [], {}, []
        self.dispatch_ok, self.workflow_text, self.cap = True, HOSTS_YML, pdc.COMPARE_FILES_CAP

    def branch_head(self, branch):
        return self.heads.get(branch)

    def dynamic_state(self, sha, context=None):
        assert context == "preprod-gate"
        return self.gates.get(sha)

    def compare(self, base, head):
        order = [s for s, _ in self.history]
        if base not in order or head not in order:
            return "diverged", [], True
        b, h = order.index(base), order.index(head)
        files = [f for _, fs in self.history[b + 1:h + 1] for f in fs]  # empty unless head is ahead
        return ("identical" if b == h else "ahead" if b < h else "behind"), files, len(files) < self.cap

    def runs(self, workflow, branch=None, event=None, status=None, head_sha=None, per_page=30):
        out = [r for r in self.all_runs if r["workflow"] == workflow
               and branch in (None, r["head_branch"]) and event in (None, r["event"])
               and head_sha in (None, r["head_sha"]) and status in (None, r["status"], r["conclusion"])]
        return sorted(out, key=lambda r: r["id"], reverse=True)[:per_page]

    def file_at(self, path, ref):
        return self.workflow_text if path == ".github/workflows/deploy-hosts.yml" else None

    def run_jobs(self, run_id):
        return self.jobs.get(run_id, [])

    def dispatch(self, workflow, ref, inputs):
        self.dispatched.append((workflow, ref, inputs))
        return self.dispatch_ok

    def run(self, workflow, branch, sha, conclusion="success", status="completed", event="push",
            ended="2026-11-08T17:00:00Z", roll="success"):
        rid = 1000 + len(self.all_runs)
        r = {"id": rid, "workflow": workflow, "head_branch": branch, "head_sha": sha, "event": event,
             "status": status, "conclusion": conclusion if status == "completed" else None, "updated_at": ended}
        self.all_runs.append(r)
        if workflow == "deploy-hosts.yml":
            self.jobs[rid] = [{"name": "tests / changes", "conclusion": "success"}, {"name": "roll", "conclusion": roll}]
        return r

    def workflows(self):
        return [w for w, _, _ in self.dispatched]


def world():
    """Every rule could act: prod c3 -> staging c5 (gated, deployed); c2's host change is on prod but not on the
    Production hosts (last rolled c1) and Development rolled it (at c2); main c6 is deployed on Development."""
    hist = [(c(1), ["docs/a.md"]), (c(2), ["hosts/agent/main.go"]), (c(3), ["apps/api/src/a.ts"]),
            (c(4), ["apps/api/src/b.ts"]), (c(5), ["apps/api/src/c.ts"]), (c(6), ["apps/web/x.tsx"])]
    w = FakeTrainGitHub(hist, main=c(6), staging=c(5), prod=c(3))
    w.gates[c(5)] = "success"
    w.run("deploy-cp.yml", "staging", c(5), event="workflow_dispatch")
    w.run("deploy-cp.yml", "prod", c(3), event="workflow_dispatch")
    w.run("deploy-cp.yml", "main", c(6))
    w.run("deploy-hosts.yml", "prod", c(1), event="workflow_dispatch")  # the last Production roll
    w.run("deploy-hosts.yml", "main", c(2))                             # Development rolled c2's host change
    return w


def text(path):
    with open(path) as f:
        return f.read()


def train(w, now=NOW):
    lines = []
    acted = pdc.release_train_pass(w, now, log=lines.append)
    return acted, lines


class ReleaseTrainPromoteProd(unittest.TestCase):
    def test_a_gated_and_deployed_staging_head_is_promoted_to_prod(self):
        w = world()
        acted, lines = train(w)
        self.assertEqual(acted, "promote prod")
        self.assertEqual(w.dispatched, [("promote-prod.yml", "prod", {"sha": c(5)})])
        self.assertIn("next pass (one action per pass)", lines[-1])

    def test_never_without_a_gate_success_on_the_exact_staging_head(self):
        for gate in ("pending", "failure", "error", None):
            w = world()
            w.gates[c(5)] = gate
            _, lines = train(w)
            self.assertNotIn("promote-prod.yml", w.workflows(), gate)
            self.assertIn(f"preprod-gate is {gate or 'missing'}, not success", lines[0])
        w = world()
        w.gates = {c(4): "success"}  # an older commit's PASS proves nothing about staging's head
        train(w)
        self.assertNotIn("promote-prod.yml", w.workflows())

    def test_never_when_prod_is_not_an_ancestor_of_staging(self):
        w = world()
        w.heads["prod"] = "e" * 40  # off staging's history
        _, lines = train(w)
        self.assertNotIn("promote-prod.yml", w.workflows())
        self.assertIn("is not an ancestor of staging", lines[0])

    def test_never_when_the_staging_deploy_is_red_or_still_running(self):
        for status, conclusion in (("completed", "failure"), ("in_progress", None), ("completed", "cancelled")):
            w = world()
            w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-cp.yml" and r["head_branch"] == "staging")]
            w.run("deploy-cp.yml", "staging", c(5), conclusion=conclusion, status=status, event="workflow_dispatch")
            _, lines = train(w)
            self.assertNotIn("promote-prod.yml", w.workflows(), (status, conclusion))
            self.assertIn("no successful staging deploy-cp run", lines[0])

    def test_a_later_failed_redeploy_does_not_hide_the_green_one_the_release_proof_accepts(self):
        w = world()
        w.run("deploy-cp.yml", "staging", c(5), conclusion="failure", event="workflow_dispatch")
        train(w)
        self.assertEqual(w.workflows(), ["promote-prod.yml"])

    def test_never_while_a_promotion_is_in_flight(self):
        for status in ("queued", "in_progress", "waiting", "pending", "requested"):
            w = world()
            w.run("promote-prod.yml", "prod", c(3), status=status, event="workflow_dispatch")
            _, lines = train(w)
            self.assertNotIn("promote-prod.yml", w.workflows(), status)
            self.assertIn("is in flight", lines[0])

    def test_a_release_workflow_change_in_range_is_left_to_the_owner(self):
        for wf in pdc.TRAIN_GUARDED:
            w = world()
            w.history[3] = (c(4), ["apps/api/src/b.ts", wf])
            _, lines = train(w)
            self.assertNotIn("promote-prod.yml", w.workflows(), wf)
            self.assertIn("workflow change in range: the owner promotes it", lines[0])
            self.assertIn(wf, lines[0])
        w = world()
        w.history[3] = (c(4), [".github/workflows/tests.yml"])  # not a release workflow
        train(w)
        self.assertEqual(w.workflows(), ["promote-prod.yml"])
        w = world()
        w.history[2] = (c(3), [".github/workflows/promote-prod.yml"])  # on prod already: not in P..S
        train(w)
        self.assertEqual(w.workflows(), ["promote-prod.yml"])

    def test_a_range_too_big_to_list_is_left_to_the_owner(self):
        w = world()
        w.cap = 1  # GitHub listed its maximum: a workflow change may be hidden
        _, lines = train(w)
        self.assertNotIn("promote-prod.yml", w.workflows())
        self.assertIn("cannot be ruled out", lines[0])

    def test_a_promotion_that_failed_from_this_prod_head_is_not_retried(self):
        for conclusion in ("failure", "cancelled"):
            w = world()
            w.run("promote-prod.yml", "prod", c(3), conclusion=conclusion, event="workflow_dispatch")
            _, lines = train(w)
            self.assertNotIn("promote-prod.yml", w.workflows(), conclusion)
            self.assertIn("did not succeed: the owner looks", lines[0])
        w = world()
        w.run("promote-prod.yml", "prod", c(2), conclusion="failure", event="workflow_dispatch")  # from an older prod
        train(w)
        self.assertEqual(w.workflows(), ["promote-prod.yml"])


def roll_world():
    """Prod is staging's head (rule 1 idle); c2's host change is on prod (c3), not on the Production hosts."""
    w = world()
    w.heads["staging"] = c(3)
    w.gates = {c(3): "success"}
    w.run("deploy-cp.yml", "staging", c(3), event="workflow_dispatch")
    return w


ROLL = ("deploy-hosts.yml", "prod", {"environment": "Production", "hosts": ""})


class ReleaseTrainHostRoll(unittest.TestCase):
    def test_the_production_hosts_roll_once_prod_carries_host_code_development_rolled(self):
        w = roll_world()
        acted, lines = train(w)
        self.assertEqual((acted, w.dispatched), ("roll Production hosts", [ROLL]))
        self.assertIn("hosts/agent/main.go", lines[1])
        self.assertIn("promote staging: next pass", lines[-1])

    def test_no_roll_without_a_host_path_change(self):
        for files in (["apps/api/src/api/sandboxes.ts"], ["infra/deploy-cp.sh"], ["hostsfoo/x"], ["apps/edgeless/y"]):
            w = roll_world()
            w.history[1] = (c(2), files)
            _, lines = train(w)
            self.assertNotIn("deploy-hosts.yml", w.workflows(), files)
            self.assertIn("changes no deploy-hosts path: no roll", lines[1])
        for files in (["apps/edge/proxy/main.go"], ["infra/scripts/render-edge-env.sh"], [".github/workflows/deploy-hosts.yml"]):
            w = roll_world()
            w.history[1] = (c(2), files)
            train(w)
            self.assertEqual(w.dispatched, [ROLL], files)

    def test_a_deleted_or_renamed_host_file_counts(self):
        w = roll_world()
        w.history[1] = (c(2), ["infra/new-place.sh", "infra/deploy-hosts.sh"])  # compare lists a rename's old path
        train(w)
        self.assertEqual(w.dispatched, [ROLL])

    def test_no_roll_until_development_rolled_that_host_code(self):
        w = roll_world()
        w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-hosts.yml" and r["head_branch"] == "main")]
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("Development has not rolled", lines[1])
        w.run("deploy-hosts.yml", "main", c(1))                           # before the host change
        w.run("deploy-hosts.yml", "main", c(2), conclusion="failure")     # red
        w.run("deploy-hosts.yml", "main", c(2), roll="skipped")           # superseded: its roll job never ran
        train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())

    def test_a_development_roll_of_a_commit_that_contains_prod_counts(self):
        w = roll_world()
        w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-hosts.yml" and r["head_branch"] == "main")]
        w.run("deploy-hosts.yml", "main", c(5), event="workflow_dispatch")
        train(w)
        self.assertEqual(w.dispatched, [ROLL])

    def test_a_development_roll_older_than_prod_counts_only_with_the_same_host_code(self):
        w = roll_world()
        w.heads["prod"] = w.heads["staging"] = c(5)
        w.gates = {c(5): "success"}
        w.run("deploy-cp.yml", "prod", c(5), event="workflow_dispatch")
        train(w)  # Development rolled c2; c3..c5 change no host path
        self.assertEqual(w.dispatched, [ROLL])
        w = roll_world()
        w.heads["prod"] = w.heads["staging"] = c(5)
        w.gates = {c(5): "success"}
        w.run("deploy-cp.yml", "prod", c(5), event="workflow_dispatch")
        w.history[3] = (c(4), ["hosts/agent/vm.go"])  # a host change Development never rolled
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("Development has not rolled", lines[1])

    def test_never_while_a_roll_is_pending_or_running(self):
        # deploy-hosts-Production cancels a pending run when another is queued.
        for branch, status in (("prod", "queued"), ("prod", "waiting"), ("prod", "in_progress"), ("main", "in_progress")):
            w = roll_world()
            w.run("deploy-hosts.yml", branch, c(3) if branch == "prod" else c(6), status=status,
                  event="workflow_dispatch" if branch == "prod" else "push")
            _, lines = train(w)
            self.assertNotIn("deploy-hosts.yml", w.workflows(), (branch, status))
            self.assertIn("is in flight", lines[1])

    def test_never_while_a_prod_promotion_runs(self):
        w = roll_world()
        w.run("promote-prod.yml", "prod", c(3), status="in_progress", event="workflow_dispatch")
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("prod's head can move under a roll", lines[1])

    def test_never_before_prod_is_deployed(self):
        w = roll_world()
        w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-cp.yml" and r["head_branch"] == "prod")]
        w.run("deploy-cp.yml", "prod", c(3), status="in_progress", event="workflow_dispatch")
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("no successful prod deploy-cp run", lines[1])

    def test_hosts_already_on_prod_or_never_rolled_are_left_alone(self):
        w = roll_world()
        w.run("deploy-hosts.yml", "prod", c(3), event="workflow_dispatch")  # any hosts input: H = P
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("nothing to roll", lines[1])
        w = roll_world()
        w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-hosts.yml" and r["head_branch"] == "prod")]
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("the owner rolls the first", lines[1])

    def test_a_roll_that_failed_on_this_prod_head_is_not_retried(self):
        w = roll_world()
        w.run("deploy-hosts.yml", "prod", c(3), conclusion="failure", event="workflow_dispatch")
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("did not succeed: the owner looks before another roll", lines[1])

    def test_an_unreadable_workflow_never_rolls(self):
        w = roll_world()
        w.workflow_text = "name: Deploy Hosts\non:\n  workflow_dispatch:\n"
        _, lines = train(w)
        self.assertNotIn("deploy-hosts.yml", w.workflows())
        self.assertIn("cannot read deploy-hosts.yml on.push.paths", lines[1])


def staging_world():
    """Prod is staging's head c5 and the Production hosts run it: only main c6 is ahead."""
    w = world()
    w.heads["prod"] = c(5)
    w.run("deploy-cp.yml", "prod", c(5), event="workflow_dispatch")
    w.run("deploy-hosts.yml", "prod", c(5), event="workflow_dispatch")
    return w


PROMOTE_STAGING = ("promote-staging.yml", "main", {"sha": c(6)})


class ReleaseTrainPromoteStaging(unittest.TestCase):
    def test_a_deployed_main_head_is_promoted_to_staging(self):
        w = staging_world()
        acted, lines = train(w)
        self.assertEqual((acted, w.dispatched), ("promote staging", [PROMOTE_STAGING]))
        self.assertEqual(len(lines), 3)

    def test_never_while_the_staging_gate_runs(self):
        w = staging_world()
        w.gates[c(5)] = "pending"
        _, lines = train(w)
        self.assertEqual(w.dispatched, [])
        self.assertIn("preprod-gate is pending (the gate runs on it)", lines[2])

    def test_a_settled_gate_lets_staging_move(self):
        for gate in ("failure", "success"):
            w = staging_world()
            w.gates[c(5)] = gate
            train(w)
            self.assertEqual(w.dispatched, [PROMOTE_STAGING], gate)

    def test_a_missing_gate_waits_while_the_gate_controller_may_still_submit_it(self):
        def missing(status="completed", conclusion="success", ended="2026-11-08T17:00:00Z", deployed=True):
            w = staging_world()
            w.gates = {}
            w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-cp.yml" and r["head_branch"] == "staging")]
            if deployed:
                w.run("deploy-cp.yml", "staging", c(5), status=status, conclusion=conclusion, ended=ended, event="workflow_dispatch")
            _, lines = train(w)
            return w.dispatched, lines[2]
        self.assertEqual(missing()[0], [PROMOTE_STAGING])                          # deploy ended 60 min ago
        self.assertEqual(missing(conclusion="failure")[0], [PROMOTE_STAGING])      # red 60 min ago: never gated
        got, why = missing(ended="2026-11-08T17:50:00Z")                           # 10 min ago
        self.assertEqual(got, [])
        self.assertIn("ended 10 min ago", why)
        got, why = missing(status="in_progress")
        self.assertEqual(got, [])
        self.assertIn("still running", why)
        got, why = missing(deployed=False)
        self.assertEqual(got, [])
        self.assertIn("cannot tell whether a gate will run", why)

    def test_never_before_main_is_deployed_on_development(self):
        for status, conclusion in (("completed", "failure"), ("in_progress", None)):
            w = staging_world()
            w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-cp.yml" and r["head_branch"] == "main")]
            w.run("deploy-cp.yml", "main", c(6), status=status, conclusion=conclusion)
            _, lines = train(w)
            self.assertEqual(w.dispatched, [], (status, conclusion))
            self.assertIn("no successful Development deploy-cp run", lines[2])

    def test_never_while_a_staging_promotion_is_in_flight(self):
        w = staging_world()
        w.run("promote-staging.yml", "main", c(6), status="queued", event="workflow_dispatch")
        _, lines = train(w)
        self.assertEqual(w.dispatched, [])
        self.assertIn("is in flight", lines[2])

    def test_never_when_staging_is_not_an_ancestor_of_main(self):
        w = staging_world()
        w.heads["staging"] = "d" * 40
        _, lines = train(w)
        self.assertEqual(w.dispatched, [])
        self.assertIn("is not an ancestor of main", lines[2])

    def test_a_promotion_that_failed_from_this_main_head_is_not_retried(self):
        w = staging_world()
        w.run("promote-staging.yml", "main", c(6), conclusion="failure", event="workflow_dispatch")
        _, lines = train(w)
        self.assertEqual(w.dispatched, [])
        self.assertIn("did not succeed", lines[2])
        w.history.append((c(7), ["apps/api/src/d.ts"]))  # main moved: a new promotion
        w.heads["main"] = c(7)
        w.run("deploy-cp.yml", "main", c(7))
        train(w)
        self.assertEqual(w.dispatched, [("promote-staging.yml", "main", {"sha": c(7)})])


class ReleaseTrainPass(unittest.TestCase):
    def test_one_action_per_pass_the_first_that_applies(self):
        w = world()  # all three rules apply
        train(w)
        self.assertEqual(w.workflows(), ["promote-prod.yml"])
        w = world()
        w.gates[c(5)] = "failure"  # rule 1 off; rules 2 and 3 apply
        train(w)
        self.assertEqual(w.workflows(), ["deploy-hosts.yml"])
        w = world()
        w.gates[c(5)] = "failure"
        w.all_runs = [r for r in w.all_runs if not (r["workflow"] == "deploy-hosts.yml" and r["head_branch"] == "main")]
        train(w)
        self.assertEqual(w.workflows(), ["promote-staging.yml"])

    def test_every_rule_logs_one_line_when_nothing_acts(self):
        w = staging_world()
        w.heads["main"] = c(5)
        acted, lines = train(w)
        self.assertIsNone(acted)
        self.assertEqual([l.split(":")[1].strip() for l in lines], ["promote prod", "roll Production hosts", "promote staging"])
        self.assertTrue(all(": no, " in l for l in lines), lines)

    def test_a_malformed_head_does_nothing(self):
        for bad in ("main; rm -rf /", None, c(5)[:39], "F" * 40, c(5) + "\n"):
            w = world()
            w.heads["staging"] = bad
            acted, lines = train(w)
            self.assertEqual((acted, w.dispatched), (None, []), bad)
            self.assertEqual(len(lines), 1)
            self.assertIn("no usable staging head", lines[0])

    def test_a_refused_dispatch_fails_the_pass_and_tries_nothing_else(self):
        w = world()
        w.dispatch_ok = False
        with self.assertRaises(RuntimeError):
            train(w)
        self.assertEqual(w.workflows(), ["promote-prod.yml"])


class ReleaseTrainReading(unittest.TestCase):
    def test_push_paths_reads_the_real_workflow_as_host_roll_superseded_does(self):
        root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
        wf = os.path.join(root, ".github", "workflows", "deploy-hosts.yml")
        if not os.path.exists(wf):
            self.skipTest("no checkout of .github")
        mine = pdc.push_paths(text(wf))
        import subprocess
        awk = subprocess.run(["bash", os.path.join(root, "infra", "scripts", "host-roll-superseded.sh"), "--paths", wf],
                             capture_output=True, text=True).stdout.split()
        self.assertGreater(len(mine), 10)
        self.assertEqual([p[:-3] if p.endswith("/**") else p for p in mine], awk)  # the script drops a trailing /**
        self.assertNotIn("apps/api/src/api/sandboxes.ts", mine)

    def test_push_paths_reads_only_the_push_filter(self):
        self.assertEqual(pdc.push_paths(HOSTS_YML), ["hosts/**", "apps/edge/**", "infra/deploy-hosts.sh",
                                                     "infra/scripts/render-edge-env.sh", ".github/workflows/deploy-hosts.yml"])
        self.assertEqual(pdc.push_paths("on:\n  push:\n    paths:\n    - a/**\n    - \"b.sh\"\njobs:\n"), ["a/**", "b.sh"])
        self.assertEqual(pdc.push_paths("on:\n  push:\n    paths: ['a/**', b.sh]  # flow\n"), ["a/**", "b.sh"])
        self.assertEqual(pdc.push_paths("on:\n  pull_request:\n    paths:\n      - a\n"), [])
        self.assertEqual(pdc.push_paths(""), [])

    def test_github_paths_filter_globs(self):
        m = pdc.paths_match
        self.assertTrue(m(["hosts/**"], "hosts/agent/vm/pause.go"))
        self.assertFalse(m(["hosts/**"], "hostsx/a.go"))
        self.assertFalse(m(["infra/*.sh"], "infra/scripts/x.sh"))   # * stops at /
        self.assertTrue(m(["infra/*.sh"], "infra/env.sh"))
        self.assertTrue(m(["docs/**/*.md"], "docs/a.md"))           # **/ is zero or more directories
        self.assertTrue(m(["docs/**/*.md"], "docs/x/y/a.md"))
        self.assertTrue(m(["**/Dockerfile"], "Dockerfile"))
        self.assertFalse(m(["infra/env.sh"], "infra/env.shx"))      # a plain path is exact
        self.assertTrue(m(["*.jsx?"], "a.js") and m(["*.jsx?"], "a.jsx"))
        self.assertTrue(m(["v[12].txt"], "v2.txt") and not m(["v[12].txt"], "v3.txt"))
        self.assertFalse(m(["hosts/**", "!hosts/**/*.md"], "hosts/README.md"))  # a later ! excludes
        self.assertTrue(m(["hosts/**", "!hosts/**/*.md", "hosts/keep.md"], "hosts/keep.md"))

    def client(self, answer):
        calls = []
        g = pdc.GitHub.__new__(pdc.GitHub)
        g.repo = REPO
        g.call = lambda method, path, body=None: calls.append((method, path, body)) or answer(method, path)
        return g, calls

    def test_compare_lists_a_renames_old_path_and_flags_a_full_page(self):
        g, calls = self.client(lambda m, p: (200, {"status": "ahead", "files": [
            {"filename": "infra/moved.yml", "previous_filename": ".github/workflows/promote-prod.yml"}, {"filename": "a"}]}))
        self.assertEqual(g.compare(c(1), c(2)), ("ahead", ["infra/moved.yml", ".github/workflows/promote-prod.yml", "a"], True))
        self.assertEqual(calls[0][1], f"/repos/{REPO}/compare/{c(1)}...{c(2)}")
        g, _ = self.client(lambda m, p: (200, {"status": "ahead", "files": [{"filename": f"f{i}"} for i in range(300)]}))
        self.assertFalse(g.compare(c(1), c(2))[2])

    def test_an_unreadable_answer_raises_instead_of_reading_as_nothing(self):
        g, _ = self.client(lambda m, p: (502, None))
        for read in (lambda: g.runs("promote-prod.yml", per_page=20), lambda: g.compare(c(1), c(2)), lambda: g.run_jobs(7),
                     lambda: g.deploy_succeeded(c(1), "staging")):
            with self.assertRaises(RuntimeError):
                read()

    def test_runs_are_filtered_by_github_and_read_newest_first(self):
        g, calls = self.client(lambda m, p: (200, {"workflow_runs": [{"id": 1}, {"id": 3}, {"id": 2}]}))
        self.assertEqual([r["id"] for r in g.runs("deploy-hosts.yml", branch="prod", event="workflow_dispatch",
                                                   status="success", per_page=1)], [3, 2, 1])
        self.assertEqual(calls[0][1], f"/repos/{REPO}/actions/workflows/deploy-hosts.yml/runs"
                                      "?branch=prod&event=workflow_dispatch&status=success&per_page=1")

    def test_dispatch_sends_the_ref_and_inputs(self):
        g, calls = self.client(lambda m, p: (204, None))
        self.assertTrue(g.dispatch("promote-prod.yml", "prod", {"sha": c(5)}))
        self.assertEqual(calls, [("POST", f"/repos/{REPO}/actions/workflows/promote-prod.yml/dispatches",
                                  {"ref": "prod", "inputs": {"sha": c(5)}})])
        g, _ = self.client(lambda m, p: (422, None))
        self.assertFalse(g.dispatch("promote-prod.yml", "prod", {"sha": c(5)}))

    def test_file_at_reads_the_file_at_that_commit(self):
        import base64
        g, calls = self.client(lambda m, p: (200, {"encoding": "base64", "content": base64.b64encode(HOSTS_YML.encode()).decode()}))
        self.assertEqual(g.file_at(".github/workflows/deploy-hosts.yml", c(3)), HOSTS_YML)
        self.assertEqual(calls[0][1], f"/repos/{REPO}/contents/.github/workflows/deploy-hosts.yml?ref={c(3)}")

    def test_the_workflows_inputs_are_the_ones_the_train_sends(self):
        root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "workflows")
        if not os.path.isdir(root):
            self.skipTest("no checkout of .github")
        read = lambda f: text(os.path.join(root, f))
        for wf in ("promote-prod.yml", "promote-staging.yml"):
            self.assertRegex(read(wf), r"workflow_dispatch:\n    inputs:\n      sha:\n")
        self.assertRegex(read("deploy-hosts.yml"), r"\n      environment:\n(.*\n)*?        options: \[Development, Staging, Production\]")
        self.assertIn("\n      hosts:\n", read("deploy-hosts.yml"))
        ctl = read("pr-dynamic.yml")
        self.assertIn("RELEASE_TRAIN_CONTROLLER: ${{ vars.RELEASE_TRAIN_CONTROLLER }}", ctl)
        self.assertIn("vars.RELEASE_TRAIN_CONTROLLER == 'on'", ctl)
        self.assertIn("actions: write", ctl)


CONTROLLER_VARS = ("PR_DYNAMIC_CONTROLLER", "RELEASE_GATE_CONTROLLER", "RELEASE_TRAIN_CONTROLLER", "GITHUB_EVENT_NAME",
                   "GITHUB_REPOSITORY", "GITHUB_TOKEN")


class Off(unittest.TestCase):
    def setUp(self):
        self.saved = {k: os.environ.pop(k, None) for k in CONTROLLER_VARS}
        self.orig = (pdc.GitHub, pdc.release_train_pass)

    def tearDown(self):
        pdc.GitHub, pdc.release_train_pass = self.orig
        for k in CONTROLLER_VARS:
            os.environ.pop(k, None)
            if self.saved[k] is not None:
                os.environ[k] = self.saved[k]

    def test_off_unless_a_variable_says_on(self):
        self.assertEqual(pdc.main(), 0)  # returns before reading any credential

    def test_the_train_runs_only_when_its_variable_is_on_and_only_on_its_tick(self):
        passes = []
        pdc.GitHub = lambda repo, token: "gh"
        pdc.release_train_pass = lambda gh, now, log=print: passes.append(gh)
        os.environ.update(GITHUB_REPOSITORY=REPO, GITHUB_TOKEN="x")
        for value, event, runs in (("on", "schedule", 1), ("on", "workflow_dispatch", 1), ("on", "pull_request_target", 0),
                                   ("On", "schedule", 0), ("true", "schedule", 0), ("", "schedule", 0), ("off", "schedule", 0)):
            passes.clear()
            os.environ.update(RELEASE_TRAIN_CONTROLLER=value, GITHUB_EVENT_NAME=event)
            self.assertEqual(pdc.main(), 0, (value, event))
            self.assertEqual(len(passes), runs, (value, event))


class StaleGate(unittest.TestCase):
    """2026-11-23 #3720: the pass that posted the bench success at 18:08 died (RemoteDisconnected) before it reran
    the gate; the gate had run at 18:03 while the head was queued, and every later pass left it "settled"."""
    POSTED = dt.datetime(2026, 11, 23, 18, 8, 25, tzinfo=dt.timezone.utc)

    @staticmethod
    def gate(conclusion="failure", completed_at="2026-11-23T18:03:17Z", status="completed"):
        return {"id": 9, "name": "gate", "status": status, "conclusion": conclusion, "completed_at": completed_at}

    def test_only_a_gate_that_failed_before_the_success_was_posted_is_stale(self):
        self.assertTrue(pdc.stale_gate(self.gate(), self.POSTED))
        self.assertTrue(pdc.stale_gate(self.gate(), "2026-11-23T18:08:25Z"))             # ISO is read too
        self.assertFalse(pdc.stale_gate(self.gate(completed_at="2026-11-23T18:35:03Z"), self.POSTED))  # after: real
        self.assertFalse(pdc.stale_gate(self.gate("success"), self.POSTED))
        self.assertFalse(pdc.stale_gate(self.gate(status="in_progress", conclusion=None), self.POSTED))
        self.assertFalse(pdc.stale_gate(self.gate(completed_at=None), self.POSTED))
        self.assertFalse(pdc.stale_gate(self.gate(), None))

    def client(self, runs, gate):
        calls = []
        g = pdc.GitHub.__new__(pdc.GitHub)
        g.repo = REPO
        def call(method, path, body=None):
            calls.append((method, path))
            if "/runs?head_sha=" in path:
                return 200, {"workflow_runs": runs}
            if path.endswith("/jobs?per_page=100"):
                return 200, {"jobs": [gate]}
            return 201, None
        g.call = call
        return g, calls

    DONE = [{"id": 2, "status": "completed", "conclusion": "failure"},
            {"id": 1, "status": "completed", "conclusion": "cancelled"}]

    def test_a_stale_gate_of_the_live_run_is_rerun_once(self):
        g, calls = self.client(self.DONE, self.gate())
        self.assertEqual(g.rerun_stale_gate(SHA, self.POSTED), "stale gate rerun")
        self.assertIn(("GET", f"/repos/{REPO}/actions/runs/2/jobs?per_page=100"), calls)    # the live run, not 1
        self.assertEqual(calls[-1], ("POST", f"/repos/{REPO}/actions/jobs/9/rerun"))

    def test_a_gate_that_failed_after_the_success_is_left_alone(self):
        g, calls = self.client(self.DONE, self.gate(completed_at="2026-11-23T18:35:03Z"))
        self.assertIsNone(g.rerun_stale_gate(SHA, self.POSTED))
        self.assertNotIn("POST", [m for m, _ in calls])

    def test_nothing_is_rerun_while_a_run_of_the_head_is_going(self):
        g, calls = self.client([{"id": 2, "status": "in_progress", "conclusion": None}], self.gate())
        self.assertIsNone(g.rerun_stale_gate(SHA, self.POSTED))
        self.assertEqual([m for m, _ in calls], ["GET"])                                  # no jobs read, no rerun

    def test_the_status_read_remembers_when_it_was_posted(self):
        g = pdc.GitHub.__new__(pdc.GitHub)
        g.repo = REPO
        g.call = lambda m, path, body=None: (200, {"statuses": [
            {"context": pdc.CONTEXT, "state": "success", "updated_at": "2026-11-23T18:08:25Z"},
            {"context": "preprod-gate", "state": "pending", "updated_at": "2026-11-23T18:09:00Z"}]})
        self.assertEqual(g.dynamic_state(SHA), "success")
        self.assertEqual(g.posted_at[SHA], "2026-11-23T18:08:25Z")

    class Recording(FakeGitHub):
        def __init__(self, state, posted_at):
            super().__init__(state)
            self.posted_at, self.stale_checks = {SHA: posted_at}, []

        def rerun_stale_gate(self, sha, at):
            self.stale_checks.append((sha, at))
            return "stale gate rerun"

    def test_a_recently_settled_success_checks_its_gate(self):
        now = self.POSTED + dt.timedelta(minutes=25)
        g, lines = self.Recording("success", "2026-11-23T18:08:25Z"), []
        self.assertEqual(pdc.handle(pr(), g, FakeBench(None), now, log=lines.append), "settled")
        self.assertEqual(g.stale_checks, [(SHA, self.POSTED)])
        self.assertTrue(lines[-1].endswith("; stale gate rerun"), lines[-1])
        self.assertEqual((g.posted, g.reruns), ([], 0))                                   # nothing posted again

    def test_an_old_success_or_a_failure_is_not_checked(self):
        old = self.Recording("success", "2026-11-23T18:08:25Z")
        pdc.handle(pr(), old, FakeBench(None), self.POSTED + dt.timedelta(minutes=pdc.STALE_GATE_WINDOW_MIN + 1), log=lambda *_: None)
        failed = self.Recording("failure", "2026-11-23T18:08:25Z")
        pdc.handle(pr(), failed, FakeBench(None), self.POSTED + dt.timedelta(minutes=5), log=lambda *_: None)
        self.assertEqual((old.stale_checks, failed.stale_checks), ([], []))


if __name__ == "__main__":
    unittest.main()
