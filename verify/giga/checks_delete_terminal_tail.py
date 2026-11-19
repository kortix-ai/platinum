"""Awaited terminal DELETE: burst, tombstone visibility, and pool progress.

The real-PG owner proof and financial parity/refusal matrix establish candidate
behavior; this public Development check validates lifecycle and pool progress.
A run against Development main is not evidence of deployed candidate effect.
"""
from __future__ import annotations

import gutil as g
from core import Fail, check


# Serial (2026-11-17): its burst of terminal requests counts any non-terminal answer as a failure, and in
# a parallel heavy tier the other checks' writes spend the lane org's write limiter: six wide on 11-17
# sandbox.delete_plan_tail_burst got twenty 429s ("terminal DELETE burst did not finish cleanly",
# #3496, 1 of 5 runs) and an eight-wide A/B failed sandbox.delete_claim_tail_burst the same way. A 429 from
# limits other checks drained is not what these checks measure (workers.lifecycle_under_load, #3488).
@check("sandbox.delete_terminal_tail_burst", "concurrency", cost="heavy", serial=True)
def delete_terminal_tail_burst(ctx):
    sid, _ = ctx.create()
    peer, _ = ctx.create()
    ctx.exec(sid, "true")
    replies = g.parallel(20, lambda i: ctx.req(
        "DELETE", f"/v1/sandboxes/{sid}", timeout=60,
        retry_503=False, retry_429=False))
    codes = sorted(r[0] for r in replies)
    ctx.metric("delete_codes", codes)
    if not any(200 <= c < 300 for c in codes) or any(c not in (200, 202, 404, 429) for c in codes):
        raise Fail(f"terminal DELETE burst did not complete cleanly: {codes}")
    code, body, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 404:
        raise Fail(f"tombstone reappeared: HTTP {code} {str(body)[:160]}")
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=30)
    if code not in (404, 429):
        raise Fail(f"terminal sandbox accepted START: HTTP {code} {str(body)[:160]}")
    code, body, _ = ctx.req("GET", "/v1/sandboxes?paginated=true&limit=50", timeout=30)
    if code != 200 or not isinstance(body, dict):
        raise Fail(f"post-delete list cannot progress: HTTP {code}")
    if any(r.get("id") == sid for r in body.get("rows", [])):
        raise Fail("terminal sandbox still appears in live inventory")
    ctx.exec(peer, "true")
    ctx.delete(peer)
