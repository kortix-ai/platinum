"""A burst of creates runs whole, each one once, with placement.reserve_pick_once on (apps/api/src/scheduler.ts
reservationBatchStatements; off by default).

With flags.create_gate_batch a burst create's host reservations that queue behind two in flight on one host go out
together as one transaction. Each of them used to send its own pick of that host (the ranking statement, parsed,
planned and run with the host row locked); with placement.reserve_pick_once a pick that is the same statement as the
pick sent just before it is left out and each apply still re-checks the host's room. The exactness (every reservation
counts, a full host refuses the ones past its room, no deadlock with an open create) is proven by
apps/api/src/scheduler.reservePickOnce.int.test.ts against a real database; this check is the live smoke test: a
burst through the deployed API still runs whole with the settings on.

The setting only acts on a burst create's reservation (the burst-spread pick: flags.sched_burst_spread_adaptive picks
it for a create of an org that has another in flight) once three or more queue on one host of one control-plane node.
With the operator key (meta.admin_key_file) the check turns flags.create_gate_batch, flags.sched_burst_spread_adaptive
and placement.reserve_pick_once on, waits 45 s for every control-plane node's config refresh, sends 18 creates at once in the smallest shape, waits
for each to run and runs one exec in each, then puts the settings back, pass or fail. It fails when a create fails or
does not run, when two creates answer one id, or when an exec does not answer. It records how many reservations the
batches carried (platinum_create_gate_batched_total{gate="reserve"} over platinum_create_gate_batches_total, from
/metrics of the node that answers it, with a note when they did not move: the burst went to another node or formed
no batch). On production it never changes a setting: it runs as-is. Without the operator
key, or on an API that has no such setting yet, it runs AS-IS: the same burst, settings untouched, which must still
run whole. Every sandbox is deleted.
"""
from __future__ import annotations

import os
import re
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

KEYS = ("flags.create_gate_batch", "flags.sched_burst_spread_adaptive", "placement.reserve_pick_once")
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


def _config_rows(ctx, admin):
    """{key: row} of GET /internal/admin/config.json for KEYS ({key, value, source}); a key the API lacks is absent."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r["key"]: r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key") in KEYS}


def _undo(ctx, admin, key, row):
    """The undo of setting `key`, made BEFORE the PUT: a PUT that commits but whose answer is lost goes back too."""
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        if stored is None:
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{key}", timeout=30, retry_503=False,
                                headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": stored}, timeout=30,
                                retry_503=False, headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {key} -> {c2}: {str(b2)[:160]}")
    return undo


def _reserve_batched(ctx, admin):
    """(batches, items) of the reservation gate from /metrics of the node that answers, or None."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else ""
    n = re.search(r'platinum_create_gate_batches_total\{gate="reserve"\} (\d+)', text)
    i = re.search(r'platinum_create_gate_batched_total\{gate="reserve"\} (\d+)', text)
    return (int(n.group(1)), int(i.group(1))) if code == 200 and n and i else None


def _burst(ctx, n, admin):
    """n creates at once in the smallest shape, each waited to running, then one exec in each."""
    before = _reserve_batched(ctx, admin)
    body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

    def one(_):
        c, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        return c, (b if isinstance(b, dict) else {}), ms

    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(one, range(n)))
    bad = [(c, str(b)[:120]) for c, b, _ in made if c not in (200, 201, 202) or not b.get("id")]
    if bad:
        raise Fail(f"{len(bad)} of {n} creates failed: {bad[:2]}")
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
    after = _reserve_batched(ctx, admin)
    if before is not None and after is not None:
        ctx.metric("reserve_batches", after[0] - before[0])
        ctx.metric("reservations_batched", after[1] - before[1])
        if after[1] <= before[1]:
            ctx.note("the answering node's reservation batch counters did not move: the burst went to another node, "
                     "or no reservations queued together on one host")
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    ctx.metric("create_ms_max", round(ms[-1]))
    return f"{n} creates at once all ran and each answered one exec; create p50 {ms[len(ms) // 2]:.0f} ms, max {ms[-1]:.0f} ms"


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


@check("placement.reserve_pick_once_burst", "placement", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def reserve_pick_once_burst(ctx):
    """With placement.reserve_pick_once, flags.create_gate_batch and the adaptive burst spread on, 18 creates sent at
    once all run, each answers one exec, and the settings go back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the settings cannot be read or set")
    rows = _config_rows(ctx, admin)
    missing = [k for k in KEYS if k not in rows]
    if missing:
        return _as_is(ctx, f"{', '.join(missing)} not a config key on this API (a release before it)", admin)
    if _is_prod(ctx):
        return _as_is(ctx, "production: the check never changes " + ", ".join(
            f"{k} (now {rows[k].get('value')})" for k in KEYS), admin)
    ctx.reserve(BURST)
    undos = []
    try:
        changed = False
        for key in KEYS:
            if rows[key].get("value") is True:
                ctx.metric(key, "true (already)")
                continue
            undos.append(_undo(ctx, admin, key, rows[key]))
            c, b, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": True}, timeout=30, retry_503=False,
                              headers=_as(admin))
            if c != 200:
                raise Fail(f"PUT /internal/admin/config/{key} true -> {c}: {str(b)[:160]}")
            ctx.metric(key, True)
            changed = True
        if changed:
            request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST, admin)
    finally:
        try:
            errors = []
            for undo in reversed(undos):
                try:
                    undo()
                except Fail as e:
                    errors.append(str(e))
            if errors:
                raise Fail("; ".join(errors))
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
