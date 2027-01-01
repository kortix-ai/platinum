"""A burst of one org's creates admits each create once with flags.create_admit_setwise on (apps/api/src/spawnInflightGate.ts).

Before its spawn transaction a create admits against its org's in-flight cap and pool. With flags.create_gate_batch
the admissions of one org that queue behind two in flight go out together; with flags.create_admit_setwise that
batch is ONE statement (sandbox_spawn_admit_pool_batch, drizzle 0284) instead of a transaction of one statement per
create. That it answers each create exactly what the statements one after the other answer (the in-flight cap and
the pool, refusals mid-batch included) is proven by apps/api/src/spawnAdmitPoolBatch.int.test.ts and the cap, pool
and failed-batch paths by apps/api/src/api/sandboxes.gateBatch.int.test.ts against a real database; this check is
the live test: a burst through the deployed API is admitted whole, once each.

With the operator key (meta.admin_key_file) the check turns both flags on (each only when it is not on already),
waits 45 s for every control-plane node's config refresh, sends 18 creates at once in the smallest shape, waits for
each to run and runs one exec in each, then puts each flag back, pass or fail. It fails when a create is refused or
fails, does not run, when two creates answer one id, or when an exec does not answer. It records the admission
batches the burst sent (platinum_create_gate_batches_total / _batched_total, gate="admit", from /metrics of the node
that answers) and the admission's time from that node's [create-timing] lines (admit~, reserve; GET
/internal/admin/create-timing). On production it never changes a flag: it runs as-is. Without the operator key, or on
an API that has no such flag yet, it runs AS-IS: the same burst, flags untouched, which must still be admitted whole.
Every sandbox is deleted.
"""
from __future__ import annotations

import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, check, request_pause

KEYS = ("flags.create_gate_batch", "flags.create_admit_setwise")
BURST = 18           # under the per-IP spawn burst of 20
SETTLE_S = 45        # app_config refreshes every 20 s on every control-plane node


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _pct(xs, p):
    s = sorted(xs)
    return s[min(len(s) - 1, int(round(p * (len(s) - 1))))] if s else None


def _rows(ctx, admin):
    """{key: row} of GET /internal/admin/config.json for KEYS ({key, value, source}); a key the API lacks is absent."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r["key"]: r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key") in KEYS}


def _undo(ctx, admin, key, row):
    """The undo of turning `key` on, made BEFORE the PUT: a PUT that commits but whose answer is lost goes back too."""
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        if stored is None:
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{key}", timeout=30, retry_503=False, headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": stored}, timeout=30, retry_503=False,
                                headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {key} -> {c2}: {str(b2)[:160]}")
    return undo


def _admit_counters(ctx, admin):
    """(batches, items, failures) of the admission gate from /metrics of the node that answers, or None."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else ""
    found = [re.search(r'platinum_create_gate_%s_total\{gate="admit"\} (\d+)' % name, text) if code == 200 else None
             for name in ("batches", "batched", "batch_failures")]
    return tuple(int(m.group(1)) for m in found) if all(found) else None


def _burst(ctx, n, admin, setwise_on=False):
    """n creates at once in the smallest shape: each admitted and created once, each running, one exec in each."""
    before = _admit_counters(ctx, admin)
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    since = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 2))
    body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

    def one(_):
        c, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        return c, (b if isinstance(b, dict) else {}), ms

    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(one, range(n)))
    bad = [(c, str(b)[:160]) for c, b, _ in made if c not in (200, 201, 202) or not b.get("id")]
    if bad:
        raise Fail(f"{len(bad)} of {n} creates sent at once were not admitted and created: {bad[:2]}")
    ids = [b["id"] for _, b, _ in made]
    if len(set(ids)) != n:
        raise Fail(f"{n} creates answered {len(set(ids))} distinct ids")
    for _, b, _ in made:
        if b.get("state") != "running":
            ctx.wait_state(b["id"], {"running"}, timeout=180)

    def run(sid):
        out, _, _ = ctx.exec(sid, ["sh", "-c", "echo ok"], timeout_ms=30000)
        return sid, out

    with ThreadPoolExecutor(max_workers=n) as pool:
        ran = list(pool.map(run, ids))
    wrong = [(sid, out[:80]) for sid, out in ran if "ok" not in out]
    if wrong:
        raise Fail(f"{len(wrong)} of {n} execs did not answer: {wrong[:2]}")
    after = _admit_counters(ctx, admin)
    if before is not None and after is not None:
        ctx.metric("admit_batches", after[0] - before[0])
        ctx.metric("admit_gates_batched", after[1] - before[1])
        ctx.metric("admit_batch_failures", after[2] - before[2])
        if setwise_on and after[2] > before[2]:
            # A set-wise statement that fails (say the lane lacks drizzle 0284) re-runs each admission alone, and the
            # burst still runs whole: the failure counter is the only sign of it.
            raise Fail(f"{after[2] - before[2]} admission batch(es) failed with the set-wise statement on "
                       "(platinum_create_gate_batch_failures_total{gate=\"admit\"})")
        if setwise_on and after[1] == before[1]:
            ctx.note("no admission of this burst queued into a batch on the answering node (it went to another node, "
                     "or each arrived with fewer than 2 in flight): the set-wise statement was not exercised")
    if admin:
        # The burst's [create-timing] lines on the control plane that answered this read (one process's ring).
        q = f"/internal/admin/create-timing?since={g.q(since)}&limit=500" + (f"&org={g.q(org)}" if org else "")
        c, t, _ = ctx.req("GET", q, timeout=30, retry_503=False, headers=_as(admin))
        admit, reserve = [], []
        for r in ((t.get("rows") or []) if c == 200 and isinstance(t, dict) else []):
            if not isinstance(r, dict) or r.get("sandboxId") not in set(ids):
                continue
            s = str(r.get("line") or "")
            m = re.search(r"(?:^|\s)admit~=(\d+)", s)
            if m:
                admit.append(int(m.group(1)))
            m = re.search(r"(?:^|\s)reserve=(\d+)", s)
            if m:
                reserve.append(int(m.group(1)))
        ctx.metric("create_timing_lines", len(reserve))
        if admit:
            ctx.metric("admit_p50_ms", _pct(admit, 0.5))
            ctx.metric("admit_p90_ms", _pct(admit, 0.9))
        if reserve:
            ctx.metric("reserve_p50_ms", _pct(reserve, 0.5))
            ctx.metric("reserve_p90_ms", _pct(reserve, 0.9))
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    ctx.metric("create_ms_max", round(ms[-1]))
    return f"{n} creates at once each admitted once, all ran and each answered one exec; create p50 {ms[len(ms) // 2]:.0f} ms, max {ms[-1]:.0f} ms"


def _as_is(ctx, why, admin=None):
    ctx.metric("mode", "as-is")
    ctx.metric("as_is_reason", why)
    ctx.reserve(BURST)
    try:
        return f"as-is ({why}): " + _burst(ctx, BURST, admin)
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)


@check("create.admit_setwise_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def create_admit_setwise_burst(ctx):
    """With flags.create_gate_batch and flags.create_admit_setwise on, 18 creates of one org sent at once are each
    admitted once, all run and each answers one exec; the flags go back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the flags cannot be read or set")
    rows = _rows(ctx, admin)
    if KEYS[1] not in rows:
        return _as_is(ctx, f"{KEYS[1]} is not a config key on this API (a release before it)", admin)
    if _is_prod(ctx):
        return _as_is(ctx, f"production: the check never changes {', '.join(KEYS)} there", admin)
    ctx.reserve(BURST)
    undos = []
    try:
        for key in KEYS:
            row = rows.get(key)
            if row is None:
                raise Fail(f"{key} is not a config key on this API")
            if row.get("value") is True:
                ctx.metric(key, "true (already)")
            else:
                undos.append(_undo(ctx, admin, key, row))
                c, b, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": True}, timeout=30, retry_503=False,
                                  headers=_as(admin))
                if c != 200:
                    raise Fail(f"PUT /internal/admin/config/{key} true -> {c}: {str(b)[:160]}")
                ctx.metric(key, True)
        if undos:
            request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST, admin, setwise_on=True)
    finally:
        failing = sys.exc_info()[1] is not None
        try:
            errors = []
            for undo in reversed(undos):
                try:
                    undo()
                except Exception as e:  # every flag goes back, whatever one restore answered
                    errors.append(e)
            if errors and not failing:
                raise errors[0]
            for e in errors:  # the burst's own failure is the one reported; a failed restore is still said
                ctx.note(f"restoring a flag also failed: {e}")
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
