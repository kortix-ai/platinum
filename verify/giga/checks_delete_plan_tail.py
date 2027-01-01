"""Terminal DELETE settlement: burst, tombstone visibility and subsequent progress."""
from __future__ import annotations

import gutil as g
from core import Fail, check


# Serial (2026-11-17): its burst of terminal requests counts any non-terminal answer as a failure, and in
# a parallel heavy tier the other checks' writes spend the lane org's write limiter: six wide on 11-17
# sandbox.delete_plan_tail_burst got twenty 429s ("terminal DELETE burst did not finish cleanly",
# #3496, 1 of 5 runs) and an eight-wide A/B failed sandbox.delete_claim_tail_burst the same way. A 429 from
# limits other checks drained is not what these checks measure (workers.lifecycle_under_load, #3488).
@check("sandbox.delete_plan_tail_burst", "concurrency", cost="heavy", serial=True)
def delete_plan_tail_burst(ctx):
    """Twenty terminal requests settle once, never hang a pool or resurrect a box.

    The public API cannot inspect the financial watermark; real-Postgres tests
    inject claim/plan/SQL failures and inspect atomic settlement separately.
    This Development check covers the user-visible lifecycle and pool progress.
    """
    sid, _ = ctx.create()
    ctx.exec(sid, "true")
    answers = g.parallel(20, lambda i: ctx.req(
        "DELETE", f"/v1/sandboxes/{sid}", timeout=60,
        retry_503=False, retry_429=False))
    codes = [a[0] for a in answers]
    ctx.metric("delete_codes", sorted(codes))
    if not any(200 <= c < 300 for c in codes) or any(c not in (200, 202, 404, 429) for c in codes):
        raise Fail(f"terminal DELETE burst did not finish cleanly: {sorted(codes)}")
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
