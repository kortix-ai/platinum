"""A burst of creates runs whole, each one once, with hosts.poll_claim_max set (apps/api/src/hostCommandClaim.ts
pollClaimLimit; 0 = off, the host's own ?max=4).

The host agent asks for its next batch of commands only once the last is in, and asks for 4. A host given ~50
creates at once took them in 12-14 polls: prod us-east 2026-12-15 06:10Z, 100 creates at once on 2 hosts, a create
waited p50 204 ms / p90 290 ms from its commit to the poll that handed it out. The knob makes one poll claim up to
that many commands, at most 64 (the most ids one ack takes). What could break is delivery: a batch the host never
acks is handed out again 3 s later, and a command the host runs twice or never fails its create.

With the operator key (meta.admin_key_file) the check sets hosts.poll_claim_max to 16, waits 45 s for every
control-plane node's config refresh, sends 18 creates at once in the smallest shape, waits for each to run and runs
one exec in each, then puts the knob back, pass or fail. It fails when a create fails or does not run, when two
creates answer one id, or when an exec does not answer. On production it never changes the knob: it runs as-is.
Without the operator key, or on an API that has no such key yet, it runs AS-IS: the same burst, knob untouched,
which must still run whole. Every sandbox is deleted. A host takes more than 4 in one poll only when more than 4 of
its creates are due at once: the check records the most creates one host got (burst_max_on_one_host) and notes
when no host got more than 4, so a pass there did not exercise a larger batch.
"""
from __future__ import annotations

import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

KEY = "hosts.poll_claim_max"
VALUE = 16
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
    """This key's row of GET /internal/admin/config.json ({key, value, source}), or None when the API has none."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    for r in b.get("config") or []:
        if isinstance(r, dict) and r.get("key") == KEY:
            return r
    return None


def _undo(ctx, admin, row):
    """The undo of setting the knob, made BEFORE the PUT: a PUT that commits but whose answer is lost goes back too."""
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        if stored is None:
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{KEY}", timeout=30, retry_503=False,
                                headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": stored}, timeout=30, retry_503=False,
                                headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {KEY} -> {c2}: {str(b2)[:160]}")
    return undo


def _burst(ctx, n):
    """n creates at once in the smallest shape, each waited to running, then one exec in each."""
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
    hosts = []
    for _, b, _ in made:
        h = b.get("host_id")
        if not h:
            c, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
            h = ((got or {}).get("hostId") or (got or {}).get("host_id")) if isinstance(got, dict) else None
        if not h:
            raise Fail(f"{b['id']}: neither the create's answer nor GET /v1/sandboxes/<id> names its host")
        hosts.append(h)
    split = Counter(hosts)
    ctx.metric("burst_hosts_used", len(split))
    ctx.metric("burst_max_on_one_host", max(split.values()))
    if max(split.values()) <= 4:
        ctx.note(f"no host got more than 4 of the {n} creates ({dict(split)}): a larger batch was not exercised")
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    ctx.metric("create_ms_max", round(ms[-1]))
    p50 = ms[len(ms) // 2]
    return f"{n} creates at once all ran and each answered one exec; create p50 {p50:.0f} ms, max {ms[-1]:.0f} ms"


def _as_is(ctx, why):
    ctx.metric("mode", "as-is")
    ctx.metric("as_is_reason", why)
    ctx.reserve(BURST)
    try:
        return f"as-is ({why}): " + _burst(ctx, BURST)
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)


@check("dispatch.poll_claim_max_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def poll_claim_max_burst(ctx):
    """With hosts.poll_claim_max 16, 18 creates sent at once all run, each answers one exec, and the knob goes back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the knob cannot be read or set")
    row = _config_row(ctx, admin)
    if row is None:
        return _as_is(ctx, f"{KEY} is not a config key on this API (a release before it)")
    if _is_prod(ctx):
        return _as_is(ctx, f"production: the check never changes {KEY} there (now {row.get('value')})")
    ctx.reserve(BURST)
    undo = None
    try:
        if row.get("value") == VALUE:
            ctx.metric(KEY, f"{VALUE} (already)")
        else:
            undo = _undo(ctx, admin, row)
            c, b, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": VALUE}, timeout=30, retry_503=False,
                              headers=_as(admin))
            if c != 200:
                raise Fail(f"PUT /internal/admin/config/{KEY} {VALUE} -> {c}: {str(b)[:160]}")
            ctx.metric(KEY, VALUE)
            request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST)
    finally:
        try:
            if undo:
                undo()
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
