"""Browser lifecycle events: what a platform customer reads instead of polling.

The check creates a browser, pauses, resumes and deletes it, then reads its events
(GET /v1/browsers/{id}/events) and the org's (GET /v1/browsers/events?since=). It asserts one
event per step, in order, numbered 1 to 5 by seq, each naming the browser and its sandbox, with
the status the step left it in, and that the org list returns the same events in the same order.
The org list leaves out its newest 5 seconds (browsers/events.ts EVENTS_SETTLE_MS), so the check
reads it again until the last event shows, for up to ORG_LIST_WAIT_S.
Webhook delivery of the same objects is proven against Postgres by
apps/api/src/api/browsers.events.int.test.ts: a lane target has no public receiver to sign for.
"""
import time
import urllib.parse

from checks_browsers import _create_running, browsers_on, failure_metric
from core import Fail, check

WANT = [
    ("browser.created", "starting"),
    ("browser.ready", "running"),
    ("browser.paused", "paused"),
    ("browser.resumed", "running"),
    ("browser.deleted", "deleted"),
]


# The org list's settle window is 5 s; this leaves room for a slow target.
ORG_LIST_WAIT_S = 20


def _page(ctx, path):
    code, b, _ = ctx.req("GET", path)
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET {path} -> {code}: {str(b)[:200]}")
    return b


@check("browsers.events", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_events(ctx):
    """Create, pause, resume, delete: one event each, seq 1 to 5, in the browser's and the org's event lists."""
    with browsers_on(ctx), failure_metric(ctx):
        bid, sid, _ = _create_running(ctx)
        deleted = False
        try:
            for step in ("pause", "resume"):
                code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/{step}", {}, timeout=240)
                if code != 200:
                    raise Fail(f"{step} -> {code}: {str(b)[:160]}")
            code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            if code != 200:
                raise Fail(f"delete -> {code}: {str(b)[:160]}")
            deleted = True
            # A repeated delete records nothing.
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)

            rows = _page(ctx, f"/v1/browsers/{bid}/events?limit=200")["rows"]
            got = [(e.get("type"), e.get("status")) for e in rows]
            ctx.metric("events_recorded", len(rows))
            if got != WANT:
                raise Fail(f"events of {bid}: {got}, wanted {WANT}")
            if [e.get("seq") for e in rows] != list(range(1, len(WANT) + 1)):
                raise Fail(f"seq: {[e.get('seq') for e in rows]}, wanted 1..{len(WANT)}")
            for e in rows:
                if e.get("browser_id") != bid or e.get("sandbox_id") != sid or not str(e.get("id", "")).startswith("bev_"):
                    raise Fail(f"an event names the wrong browser or sandbox: {str(e)[:200]}")

            since = urllib.parse.quote(rows[0]["occurred_at"])
            deadline = time.monotonic() + ORG_LIST_WAIT_S
            while True:
                org, cursor = [], None
                for _ in range(50):
                    q = f"/v1/browsers/events?limit=200&since={since}" + (f"&cursor={urllib.parse.quote(cursor)}" if cursor else "")
                    page = _page(ctx, q)
                    org += [e for e in page["rows"] if e.get("browser_id") == bid]
                    cursor = page.get("next_cursor")
                    if not cursor:
                        break
                if len(org) >= len(rows) or time.monotonic() > deadline:
                    break
                time.sleep(1)
            if [e.get("id") for e in org] != [e["id"] for e in rows]:
                raise Fail(f"the org list has {len(org)} of this browser's {len(rows)} events, or another order")
        finally:
            if not deleted:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
