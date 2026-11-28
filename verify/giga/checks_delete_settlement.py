"""Terminal DELETE settlement: burst, tombstone visibility and subsequent progress."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check

# The same budget concurrency.burst_20 gives a create burst (checks_concurrency.py), kept here so this module
# does not import another check module.
BURST_BUDGET_ROUNDS = 3
BURST_BUDGET_REFILL_S = 5


@check("sandbox.delete_settlement_burst", "concurrency", cost="heavy")
def delete_settlement_burst(ctx):
    """Twenty terminal requests settle once, never hang a pool or resurrect a box.

    The public API cannot inspect the financial watermark; real-Postgres tests
    inject claim/plan/SQL failures and inspect atomic settlement separately.
    This Development check covers the user-visible lifecycle and pool progress.

    A burst refused whole with 429s never reached the delete path: the org's write
    budget was already spent, and the heavy tier runs six checks at once in one org.
    PR #3663 568641e5f (lane, 2026-11-21 11:30): all 20 DELETEs 429 in 1.3 s, after
    eleven straight passes of this check. Such a round deleted nothing, so the box is
    still there to race again: after BURST_BUDGET_REFILL_S, at most BURST_BUDGET_ROUNDS
    rounds, as concurrency.burst_20 does for creates. The first round that reached the
    delete path is the one judged, and BURST_BUDGET_ROUNDS whole-refused rounds still fail.
    """
    sid, _ = ctx.create()
    ctx.exec(sid, "true")
    for attempt in range(1, BURST_BUDGET_ROUNDS + 1):
        answers = g.parallel(20, lambda i: ctx.req(
            "DELETE", f"/v1/sandboxes/{sid}", timeout=60,
            retry_503=False, retry_429=False))
        codes = [a[0] for a in answers]
        if any(c != 429 for c in codes):
            break
        ctx.note(f"delete burst round {attempt}: all 20 refused with 429 (the org's write budget)")
        if attempt < BURST_BUDGET_ROUNDS:
            time.sleep(BURST_BUDGET_REFILL_S)
    ctx.metric("delete_codes", sorted(codes))
    ctx.metric("delete_burst_rounds", attempt)
    if not any(200 <= c < 300 for c in codes) or any(c not in (200, 202, 404, 429) for c in codes):
        raise Fail(f"terminal DELETE burst did not finish cleanly: {sorted(codes)}"
                   + (f" after {attempt} rounds" if attempt > 1 else ""))
    code, body, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 404:
        raise Fail(f"deleted sandbox reappeared: HTTP {code} {str(body)[:160]}")
    code, body, _ = ctx.req("GET", "/v1/sandboxes?paginated=true&limit=50", timeout=30)
    if code != 200 or not isinstance(body, dict):
        raise Fail(f"post-delete list cannot progress: HTTP {code}")
    if any(r.get("id") == sid for r in body.get("rows", [])):
        raise Fail("terminal sandbox still appears in live inventory")
    follow, _ = ctx.create()
    ctx.exec(follow, "true")
    ctx.delete(follow)
