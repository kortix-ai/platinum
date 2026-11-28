"""Owned DELETE billing preparation: concurrent admission and checkout progress."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check

# The budget checks_delete_settlement.py gives its DELETE burst (and concurrency.burst_20 a create burst),
# kept here so this module does not import another check module.
BURST_BUDGET_ROUNDS = 3
BURST_BUDGET_REFILL_S = 5


@check("sandbox.delete_billing_preparation_burst", "concurrency", cost="heavy")
def delete_billing_preparation_burst(ctx):
    """DELETE must release its checkout and never let a tombstone start again.

    Real-Postgres tests cover cancellation, post-tombstone facts,
    rollback and one/two-connection pools. This check covers public lifecycle and pool progress.

    A burst refused whole with 429s never reached the delete path: the org's write budget was already
    spent by the heavy tier's other checks in the same org. Release gate 9d9906302 (2026-11-23 08:01):
    all 20 DELETEs 429. Such a round deleted nothing, so the box is still there to race again: after
    BURST_BUDGET_REFILL_S, at most BURST_BUDGET_ROUNDS rounds, as sandbox.delete_settlement_burst does
    (#3666). The first round that reached the delete path is judged; BURST_BUDGET_ROUNDS whole-refused
    rounds still fail.
    """
    sid, _ = ctx.create()
    peer, _ = ctx.create()
    ctx.exec(sid, "true")
    for attempt in range(1, BURST_BUDGET_ROUNDS + 1):
        replies = g.parallel(20, lambda i: ctx.req(
            "DELETE", f"/v1/sandboxes/{sid}", timeout=60,
            retry_503=False, retry_429=False))
        codes = sorted(r[0] for r in replies)
        if any(c != 429 for c in codes):
            break
        ctx.note(f"delete burst round {attempt}: all 20 refused with 429 (the org's write budget)")
        if attempt < BURST_BUDGET_ROUNDS:
            time.sleep(BURST_BUDGET_REFILL_S)
    ctx.metric("delete_codes", codes)
    ctx.metric("delete_burst_rounds", attempt)
    if not any(200 <= c < 300 for c in codes) or any(c not in (200, 202, 404, 429) for c in codes):
        raise Fail(f"owned billing burst did not complete cleanly: {codes}"
                   + (f" after {attempt} rounds" if attempt > 1 else ""))
    code, body, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 404:
        raise Fail(f"tombstone reappeared: HTTP {code} {str(body)[:160]}")
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=30)
    if code not in (404, 429):
        raise Fail(f"terminal sandbox accepted START: HTTP {code} {str(body)[:160]}")
    ctx.exec(peer, "true")
    ctx.delete(peer)
