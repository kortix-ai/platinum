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


def pr(labels=("feature", "ready-for-test"), draft=False, fork=False, state="open", number=3107, sha=SHA):
    return {"number": number, "state": state, "draft": draft, "labels": [{"name": l} for l in labels],
            "head": {"sha": sha, "repo": {"full_name": "someone/fork" if fork else REPO}}}


class Eligible(unittest.TestCase):
    def test_feature_ready_same_repo(self):
        self.assertTrue(pdc.eligible(pr(), REPO))

    def test_not_eligible(self):
        for p in (pr(labels=("feature",)), pr(labels=("ready-for-test",)), pr(draft=True), pr(fork=True),
                  pr(state="closed")):
            self.assertFalse(pdc.eligible(p, REPO), p)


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

    def submit(self, pr, sha):
        self.submitted.append((pr, sha))


class Handle(unittest.TestCase):
    def test_new_head_is_submitted_and_marked_pending(self):
        g, b = FakeGitHub(None), FakeBench(None)
        pdc.handle(pr(), g, b, NOW, log=lambda *_: None)
        self.assertEqual(b.submitted, [(3107, SHA)])
        self.assertEqual(g.posted[0][1], "pending")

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


class Off(unittest.TestCase):
    def test_off_unless_the_variable_says_on(self):
        old = os.environ.pop("PR_DYNAMIC_CONTROLLER", None)
        try:
            self.assertEqual(pdc.main(), 0)  # returns before reading any credential
        finally:
            if old is not None:
                os.environ["PR_DYNAMIC_CONTROLLER"] = old


if __name__ == "__main__":
    unittest.main()
