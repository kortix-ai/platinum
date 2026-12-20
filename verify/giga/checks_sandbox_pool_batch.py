"""An org's warm-pool claims that arrive together share transactions (flags.sandbox_pool_batch_claim, sandboxPool.ts).

A claim's room check holds the org's admission lock through its COMMIT, so a burst's claims ran one after another
(prod us-east 2026-12-20: 100 creates at once, all from a ready window, pool_claim= p50 707 / p90 895 ms). With the
org's sandboxPoolBatchClaim grant, claims of one bucket that arrive while two are in flight go out together as one
transaction, each claim its own sandbox with its own create's fields.

The check grants its own org a pool of BURST and the batching (the target's operator credential,
meta.admin_key_file, like sandbox.warm_pool_claim), notes the bucket with one plain create, waits for the keeper to
fill it, then makes BURST unnamed plain creates at once (a named claim never batches) and asserts what a user sees:
every create answers 201 with a sandbox of its own, some from the pool, each running and answering a command, each
with its own create's metadata. From /metrics of the node that answers it records the pool-claim batch counters
(platinum_create_gate_batch*_total{gate="pool_claim"}) as metrics, never as a verdict: claims share a transaction
only when they overlap, which depends on the target's commit latency, and two reads may reach different nodes (the
batching itself is proven by apps/api/src/sandboxPoolBatchClaim.int.test.ts). The org's old values are put back.
"""
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor

from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browser_proxy_targeting import _org, org_override

BURST = 8
# Each control-plane node rereads limits.org_overrides every 20 s (config.ts).
CONFIG_REREAD_S = 25
# The leader's keeper passes every 2 s and fills two at a time per org; BURST restores take seconds.
FILL_WAIT_S = 90


def pool_claim_counters(text):
    """(batches, items) of the pool-claim batcher from a /metrics text, or None when it has none."""
    n = re.search(r'^platinum_create_gate_batches_total\{gate="pool_claim"\} (\d+)$', text, re.M)
    i = re.search(r'^platinum_create_gate_batched_total\{gate="pool_claim"\} (\d+)$', text, re.M)
    return (int(n.group(1)), int(i.group(1))) if n and i else None


def _counters(ctx, key):
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True,
                         headers={"Authorization": f"Bearer {key}"})
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else ""
    return pool_claim_counters(text) if code == 200 else None


@check("sandbox.warm_pool_batch_claim", "lifecycle", kind="correctness", cost="heavy", serial=True)
def warm_pool_batch_claim(ctx):
    """With sandboxWarmPool and sandboxPoolBatchClaim, a burst of plain creates claims together: each its own sandbox."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to grant the pool")
    org = _org(ctx)
    run = os.urandom(3).hex()
    ctx.reserve(BURST + 1)
    with org_override(ctx, key, org, "sandboxWarmPool", BURST), org_override(ctx, key, org, "sandboxPoolBatchClaim", True):
        time.sleep(CONFIG_REREAD_S)
        # One plain create notes the bucket (no template, no size: the target's default at its own size).
        code, b, _ = ctx.req("POST", "/v1/sandboxes", {"metadata": {"giga_run": ctx.run_id, "giga_step": "note"},
                                                       "wait": True}, timeout=600)
        if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"noting the bucket: plain create -> HTTP {code}: {str(b)[:200]}")
        ctx.adopt(b["id"])
        ctx.req("DELETE", f"/v1/sandboxes/{b['id']}", timeout=120)
        time.sleep(FILL_WAIT_S)
        before = _counters(ctx, key)

        def one(i):
            c, body, ms = ctx.req("POST", "/v1/sandboxes", {"metadata": {"giga_run": ctx.run_id, "giga_burst": f"{run}-{i}"},
                                                            "wait": True}, timeout=600, retry_503=False)
            if isinstance(body, dict) and body.get("id"):
                ctx.adopt(body["id"])
            return i, c, (body if isinstance(body, dict) else {}), ms

        with ThreadPoolExecutor(max_workers=BURST) as pool:
            got = list(pool.map(one, range(BURST)))
        after = _counters(ctx, key)

    bad = [(i, c, str(b)[:120]) for i, c, b, _ in got if c not in (200, 201) or not b.get("id")]
    if bad:
        raise Fail(f"{len(bad)} of {BURST} burst creates failed: {bad[:3]}")
    ids = [b["id"] for _, _, b, _ in got]
    if len(set(ids)) != BURST:
        raise Fail(f"{BURST} creates answered {len(set(ids))} distinct sandboxes: two creates got the same one")
    pooled = [b for _, _, b, _ in got if b.get("via") == "pool"]
    ms = sorted(m for _, _, b, m in got if b.get("via") == "pool")
    ctx.metric("pool_batch_burst", BURST)
    ctx.metric("pool_batch_from_pool", len(pooled))
    if ms:
        ctx.metric("pool_batch_claim_p50_ms", ms[len(ms) // 2])
        ctx.metric("pool_batch_claim_max_ms", ms[-1])
    if len(pooled) < 2:
        raise Fail(f"only {len(pooled)} of {BURST} creates came from a pool of {BURST} filled for {FILL_WAIT_S} s")
    for i, _, b, _ in got:
        if b.get("state") not in ("running", None) and b.get("via") == "pool":
            raise Fail(f"pooled create {b['id']} answered state {b.get('state')!r}, not running")
        c, out, _ = ctx.req("POST", f"/v1/sandboxes/{b['id']}/exec", {"cmd": f"echo pool-{run}-{i}"}, timeout=120)
        if c != 200 or f"pool-{run}-{i}" not in str(out):
            raise Fail(f"exec in {b['id']} -> {c}: {str(out)[:160]}")
        c, s, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=60)
        meta = (s or {}).get("metadata") or {} if isinstance(s, dict) else {}
        if c != 200 or meta.get("giga_burst") != f"{run}-{i}":
            raise Fail(f"{b['id']} carries metadata {meta!r}, not its own create's (giga_burst {run}-{i})")
    if before is not None and after is not None:
        db, di = after[0] - before[0], after[1] - before[1]
        ctx.metric("pool_batch_transactions", db)
        ctx.metric("pool_batch_claims", di)
        if di and db >= di:
            ctx.note(f"{di} pool claims read on this node took {db} transactions: none overlapped here")
    else:
        ctx.note("the answering node's /metrics names no pool-claim counters (older build): batching not read")
    for sid in ids:
        ctx.req("DELETE", f"/v1/sandboxes/{sid}", timeout=120)
