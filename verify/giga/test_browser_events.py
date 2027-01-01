"""Local tests for checks_browser_events.browsers_events against a faked API; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_browser_events as c
from core import REGISTRY, Fail

BID, SID = "brw_1", "sbx_1"


def fake_ctx(record=True, settle_reads=0):
    """A target whose browser routes record an event per step, as the API does; `record=False` records none.
    The org list leaves out the newest event for its first `settle_reads` reads, as its settle window does."""
    events = []
    org_reads = [0]

    def add(kind, status):
        if record:
            events.append({"id": f"bev_{len(events) + 1:02d}", "type": kind, "status": status, "browser_id": BID,
                           "sandbox_id": SID, "seq": len(events) + 1, "occurred_at": f"2026-12-02T10:00:0{len(events)}.000Z"})

    def req(method, path, body=None, **kw):
        if method == "POST" and path.endswith("/pause"):
            add("browser.paused", "paused")
            return 200, {"status": "paused"}, 1
        if method == "POST" and path.endswith("/resume"):
            add("browser.resumed", "running")
            return 200, {"status": "running"}, 1
        if method == "DELETE":
            if not any(e["type"] == "browser.deleted" for e in events):
                add("browser.deleted", "deleted")
            return 200, {"id": BID, "status": "deleted"}, 1
        if method == "GET" and path.startswith(f"/v1/browsers/{BID}/events"):
            return 200, {"rows": list(events), "has_more": False, "next_cursor": None}, 1
        if method == "GET" and path.startswith("/v1/browsers/events"):
            other = {"id": "bev_99", "type": "browser.created", "browser_id": "brw_other"}
            org_reads[0] += 1
            shown = events[:-1] if org_reads[0] <= settle_reads else events
            return 200, {"rows": [other, *shown], "has_more": False, "next_cursor": None}, 1
        raise AssertionError((method, path))

    def created(_ctx, extra=None):
        add("browser.created", "starting")
        add("browser.ready", "running")
        return BID, SID, "wss://x"

    ctx = Mock()
    ctx.req.side_effect = req
    return ctx, created


class BrowserEvents(unittest.TestCase):
    def test_registered_heavy_serial_correctness(self):
        spec = REGISTRY["browsers.events"]
        self.assertTrue(spec.serial)
        self.assertEqual((spec.kind, spec.cost), ("correctness", "heavy"))

    def test_passes_when_each_step_records_one_event(self):
        ctx, created = fake_ctx()
        with patch.object(c, "browsers_on"), patch.object(c, "_create_running", side_effect=created):
            c.browsers_events(ctx)
        ctx.metric.assert_any_call("events_recorded", 5)

    def test_reads_the_org_list_again_until_the_newest_event_settles(self):
        ctx, created = fake_ctx(settle_reads=2)
        with patch.object(c, "browsers_on"), patch.object(c, "_create_running", side_effect=created), \
                patch.object(c.time, "sleep") as slept:
            c.browsers_events(ctx)
        self.assertEqual(slept.call_count, 2)

    def test_fails_when_the_org_list_never_shows_the_newest_event(self):
        ctx, created = fake_ctx(settle_reads=10_000)
        clock = iter(range(0, 10_000, 5))
        with patch.object(c, "browsers_on"), patch.object(c, "_create_running", side_effect=created), \
                patch.object(c.time, "sleep"), patch.object(c.time, "monotonic", side_effect=lambda: next(clock)):
            with self.assertRaises(Fail):
                c.browsers_events(ctx)

    def test_fails_when_no_event_is_recorded(self):
        ctx, created = fake_ctx(record=False)
        with patch.object(c, "browsers_on"), patch.object(c, "_create_running", side_effect=created):
            with self.assertRaises(Fail):
                c.browsers_events(ctx)


if __name__ == "__main__":
    unittest.main()
