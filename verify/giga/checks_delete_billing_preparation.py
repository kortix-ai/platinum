"""Owned DELETE billing preparation: concurrent admission and checkout progress."""
from __future__ import annotations

import gutil as g
from core import Fail, check


@check("sandbox.delete_billing_preparation_burst", "concurrency", cost="heavy")
def delete_billing_preparation_burst(ctx):
    """DELETE must release its checkout and never let a tombstone start again.

    Real-Postgres tests cover cancellation, post-tombstone facts,
    rollback and one/two-connection pools. This check covers public lifecycle and pool progress.
    """
    sid, _ = ctx.create()
    peer, _ = ctx.create()
    ctx.exec(sid, "true")
    replies = g.parallel(20, lambda i: ctx.req(
        "DELETE", f"/v1/sandboxes/{sid}", timeout=60,
        retry_503=False, retry_429=False))
    codes = sorted(r[0] for r in replies)
    ctx.metric("delete_codes", codes)
    if not any(200 <= c < 300 for c in codes) or any(c not in (200, 202, 404, 429) for c in codes):
        raise Fail(f"owned billing burst did not complete cleanly: {codes}")
    code, body, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 404:
        raise Fail(f"tombstone reappeared: HTTP {code} {str(body)[:160]}")
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=30)
    if code not in (404, 429):
        raise Fail(f"terminal sandbox accepted START: HTTP {code} {str(body)[:160]}")
    ctx.exec(peer, "true")
    ctx.delete(peer)
