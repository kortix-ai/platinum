"""A burst of creates runs whole, each one once, with flags.create_gate_batch on (apps/api/src/gateBatch.ts).

Before its spawn transaction a create admits against its org's in-flight cap and pool (one statement under the
org's advisory lock) and reserves its host (a burst create: a transaction of its own). With the flag, the admissions
of one org's creates and the burst creates' reservations of one host that queue behind two in flight go out
together as one transaction each: the same statements in order, one round trip. The cap, pool and host-room
exactness and the failed-batch paths are proven by apps/api/src/api/sandboxes.gateBatch.int.test.ts against a real
database; this check is the live smoke test: a burst through the deployed API still runs whole.

With the operator key (meta.admin_key_file) the check turns flags.create_gate_batch on, waits 45 s for every
control-plane node's config refresh, sends 18 creates at once in the smallest shape, waits for each to run and runs
one exec in each, then puts the flag back, pass or fail. It fails when a create fails or does not run, when two
creates answer one id, or when an exec does not answer. It records how many gates the batches carried
(platinum_create_gate_batched_total over platinum_create_gate_batches_total, from /metrics of the node that answers
it). On production it never changes the flag: it runs as-is. Without the operator key, or on an API that has no such
flag yet, it runs AS-IS: the same burst, flag untouched, which must still run whole. Every sandbox is deleted.
"""
from __future__ import annotations

import os
import re
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

KEY = "flags.create_gate_batch"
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


def _config_row(ctx, admin):
    """The flag's row of GET /internal/admin/config.json ({key, value, source}), or None when the API has none."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    for r in b.get("config") or []:
        if isinstance(r, dict) and r.get("key") == KEY:
            return r
    return None


def _undo(ctx, admin, row):
    """The undo of setting the flag, made BEFORE the PUT: a PUT that commits but whose answer is lost goes back too."""
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        if stored is None:
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{KEY}", timeout=30, retry_503=False,
                                headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": stored}, timeout=30,
                                retry_503=False, headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {KEY} -> {c2}: {str(b2)[:160]}")
    return undo


def _batched(ctx, admin):
    """{gate: (batches, items)} from /metrics of the node that answers, or None when it has no such counters."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else ""
    if code != 200 or "platinum_create_gate_batches_total" not in text:
        return None
    out = {}
    for gate in ("admit", "reserve"):
        n = re.search(r'platinum_create_gate_batches_total\{gate="%s"\} (\d+)' % gate, text)
        i = re.search(r'platinum_create_gate_batched_total\{gate="%s"\} (\d+)' % gate, text)
        if n and i:
            out[gate] = (int(n.group(1)), int(i.group(1)))
    return out


def _burst(ctx, n, admin):
    """n creates at once in the smallest shape, each waited to running, then one exec in each."""
    before = _batched(ctx, admin)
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
    after = _batched(ctx, admin)
    if before is not None and after is not None:
        for gate in ("admit", "reserve"):
            if gate in before and gate in after:
                sent = after[gate][0] - before[gate][0]
                carried = after[gate][1] - before[gate][1]
                ctx.metric(f"{gate}_batches", sent)
                ctx.metric(f"{gate}_gates_batched", carried)
        if after.get("admit", (0, 0))[1] == before.get("admit", (0, 0))[1]:
            ctx.note("the answering node's admission counters did not move: the burst went to another node, or "
                     "this run's creates did not take the admission path")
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


@check("create.gate_batch_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def create_gate_batch_burst(ctx):
    """With flags.create_gate_batch on, 18 creates sent at once all run, each answers one exec, and the flag goes back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the flag cannot be read or set")
    row = _config_row(ctx, admin)
    if row is None:
        return _as_is(ctx, f"{KEY} is not a config key on this API (a release before it)", admin)
    if _is_prod(ctx):
        return _as_is(ctx, f"production: the check never changes {KEY} there (now {row.get('value')})", admin)
    ctx.reserve(BURST)
    undo = None
    try:
        if row.get("value") is True:
            ctx.metric(KEY, "true (already)")
        else:
            undo = _undo(ctx, admin, row)
            c, b, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": True}, timeout=30, retry_503=False,
                              headers=_as(admin))
            if c != 200:
                raise Fail(f"PUT /internal/admin/config/{KEY} true -> {c}: {str(b)[:160]}")
            ctx.metric(KEY, True)
            request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST, admin)
    finally:
        try:
            if undo:
                undo()
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
