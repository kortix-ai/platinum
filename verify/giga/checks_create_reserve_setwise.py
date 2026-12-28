"""A burst of one org's creates reserves each create's host once with flags.create_reserve_setwise on (apps/api/src/scheduler.ts reservationSetwise).

Each create reserves a host. With flags.create_gate_batch the reservations of one host that queue behind two in flight
go out together, one pick and one apply per reservation; with flags.create_reserve_setwise that batch's applies are ONE
statement that walks the reservations in order against the room the pick's host row has. That it answers each
reservation exactly what the per-reservation applies answer (capacity edges, overcommit ratios, RAM factors, GPU hosts,
failed gates, concurrent batches on one host) is proven against a real database by
apps/api/src/scheduler.reserveSetwise.int.test.ts; this check is the live test: a burst through the deployed API is
placed whole, each create on a host once, and runs.

With the operator key (meta.admin_key_file) the check turns both flags on (each only when it is not on already),
waits 45 s for every control-plane node's config refresh, sends 18 creates at once in the smallest shape, waits for
each to run and runs one exec in each, then puts each flag back, pass or fail. It fails when a create is refused or
fails, does not run, when two creates answer one id, when an exec does not answer, or when a reservation batch failed
(platinum_create_gate_batch_failures_total{gate="reserve"} rose) with the flag on. It records the set-wise batches the
burst sent (platinum_create_reserve_setwise_batches_total / _batched_total) and the reservation batches, from /metrics
of the node that answers. On production it never changes a flag: it runs as-is. Without the operator key, or on an API
that has no such flag yet, it runs AS-IS: the same burst, flags untouched, which must still be placed whole. Every
sandbox is deleted.
"""
from __future__ import annotations

import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

KEYS = ("flags.create_gate_batch", "flags.create_reserve_setwise")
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


def _counters(ctx, admin):
    """{name: value} of the reservation gate's and the set-wise counters from /metrics of the node that answers, or None."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) and code == 200 else ""
    pats = {
        "reserve_batches": r'platinum_create_gate_batches_total\{gate="reserve"\} (\d+)',
        "reserve_batched": r'platinum_create_gate_batched_total\{gate="reserve"\} (\d+)',
        "reserve_failures": r'platinum_create_gate_batch_failures_total\{gate="reserve"\} (\d+)',
        "setwise_batches": r'platinum_create_reserve_setwise_batches_total (\d+)',
        "setwise_batched": r'platinum_create_reserve_setwise_batched_total (\d+)',
    }
    found = {k: re.search(p, text) for k, p in pats.items()}
    if not all(found[k] for k in ("reserve_batches", "reserve_batched", "reserve_failures")):
        return None
    return {k: int(m.group(1)) for k, m in found.items() if m}


def _burst(ctx, n, admin, setwise_on=False):
    """n creates at once in the smallest shape: each placed and created once, each running, one exec in each."""
    before = _counters(ctx, admin)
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
        raise Fail(f"{len(bad)} of {n} creates sent at once were not placed and created: {bad[:2]}")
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
    after = _counters(ctx, admin)
    if before is not None and after is not None:
        for k in after:
            if k in before:
                ctx.metric(k, after[k] - before[k])
        failed = after["reserve_failures"] - before["reserve_failures"]
        if setwise_on and failed > 0:
            # A set-wise statement that fails re-runs each reservation alone when the batch provably rolled back, and
            # the burst still runs whole: the failure counter is the only sign of it.
            raise Fail(f"{failed} reservation batch(es) failed with the set-wise apply on "
                       "(platinum_create_gate_batch_failures_total{gate=\"reserve\"})")
        if setwise_on and after.get("setwise_batches", 0) == before.get("setwise_batches", 0):
            ctx.note("no reservation of this burst went set-wise on the answering node (it went to another node, or "
                     "each host's reservations arrived with fewer than 2 in flight): the set-wise apply was not exercised")
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    ctx.metric("create_ms_max", round(ms[-1]))
    return f"{n} creates at once each placed once, all ran and each answered one exec; create p50 {ms[len(ms) // 2]:.0f} ms, max {ms[-1]:.0f} ms"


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


@check("create.reserve_setwise_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def create_reserve_setwise_burst(ctx):
    """With flags.create_gate_batch and flags.create_reserve_setwise on, 18 creates of one org sent at once are each
    placed on a host once, all run and each answers one exec; no reservation batch fails; the flags go back."""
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
