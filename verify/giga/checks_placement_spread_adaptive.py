"""A burst of creates spreads over the fleet under the GLOBAL adaptive flag flags.sched_burst_spread_adaptive
(apps/api/src/scheduler.ts noteCreateArrival; off by default), while a lone create keeps the one-statement pick.

The burst-spread pick (placement.burst_spreads_over_hosts, the per-org schedBurstSpread) costs every create one
extra read and the collapsed spawn transaction, so it stayed per org. The adaptive flag takes it only for a create
that arrived in a burst: this control-plane process saw another create of the same org arrive less than 1 s before
it. Without a spread, a burst that arrives within one spawn transaction's time places on the lottery: on Dev
(2026-12-04) 19 of 20 creates at once landed on one host; on Prod EU (2026-12-12 03:05Z) 93 creates went 41/35/11/6
over four hosts, and clone p50 was 1.8-2.5 s on the two loaded hosts against 0.2-0.3 s on the light ones.

With the operator key (meta.admin_key_file) the check turns the global flag on and, when this run's org has its own
schedBurstSpread (which wins over the flag), unsets it for the run; it waits 45 s for every control-plane node's
config refresh and puts both back afterwards, pass or fail. It reads the ready general-pool hosts, creates 3 per
host at once (at most 15, under the per-IP spawn burst of 20) in the smallest shape and waits for each to run. It
fails when a create fails or does not run, when a host is not named, when a burst over 2+ hosts used one host, or
when a host took more than twice its even share. On production it never changes the flag: it runs as-is when the
flag is on there and skips otherwise. Without the operator key, or on an API that has no such flag yet, it runs AS-IS:
the same burst, which must run whole with every create naming its host; the spread itself is asserted only where the
flag is on. Every sandbox is deleted.
"""
from __future__ import annotations

import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check, request_pause

FLAG = "flags.sched_burst_spread_adaptive"
PER_HOST = 3
MAX_BURST = 15
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _config(ctx, admin):
    """GET /internal/admin/config.json as key -> row ({key, value, source})."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r.get("key"): r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key")}


def _flag_undo(ctx, admin, row):
    """The undo of turning the global flag on, made BEFORE the PUT: a PUT that commits but whose answer is lost is
    still put back."""
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        if stored is None:
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", timeout=30, retry_503=False, headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": stored}, timeout=30, retry_503=False,
                                headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {FLAG} -> {c2}: {str(b2)[:160]}")
    return undo


def _flag_on(ctx, admin):
    c, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, timeout=30, retry_503=False, headers=_as(admin))
    if c != 200:
        raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {c}: {str(b)[:160]}")
    ctx.metric("sched_burst_spread_adaptive", "on")


def _patch_org(ctx, admin, org, body):
    c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                      retry_503=False, headers=_as(admin))
    if c != 200 or not isinstance(b, dict) or not b.get("ok"):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")


def _burst(ctx, n):
    """n creates at once in the smallest shape, each waited to running; their host ids (each create must name one)."""
    body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

    def one(_):
        c, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        return c, b if isinstance(b, dict) else {}

    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(one, range(n)))
    bad = [(c, str(b)[:120]) for c, b in made if c not in (200, 201, 202) or not b.get("id")]
    if bad:
        raise Fail(f"{len(bad)} of {n} creates failed: {bad[:2]}")
    hosts = []
    for _, b in made:
        if b.get("state") != "running":
            ctx.wait_state(b["id"], {"running"}, timeout=180)
        h = b.get("host_id")
        if not h:
            c, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
            h = (got or {}).get("hostId") or (got or {}).get("host_id") if isinstance(got, dict) else None
        if not h:
            raise Fail(f"{b['id']}: neither the create's answer nor GET /v1/sandboxes/<id> names its host")
        hosts.append(h)
    return hosts


def _as_is(ctx, why, n=6):
    """The burst as this API places it, flags untouched: it must run whole and name every host. No spread claim."""
    ctx.metric("mode", "as-is")
    ctx.metric("as_is_reason", why)
    ctx.reserve(n)
    try:
        split = Counter(_burst(ctx, n))
        ctx.metric("burst_creates", n)
        ctx.metric("burst_hosts_used", len(split))
        ctx.metric("burst_max_on_one_host", max(split.values()))
        return f"as-is ({why}): {n} creates at once all ran, on {len(split)} host(s): {dict(split)}"
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)


@check("placement.burst_spread_adaptive", "placement", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def burst_spread_adaptive(ctx):
    """With flags.sched_burst_spread_adaptive on (and no org setting), 3 creates per ready host sent at once all
    run, on 2+ hosts, and no host takes more than twice its even share."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the flag cannot be read or turned on")
    code, rows, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers=_as(admin))
    rows = rows.get("hosts", rows.get("rows", rows)) if isinstance(rows, dict) else rows
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(rows)[:160]}")
    ready = [h for h in rows if isinstance(h, dict) and h.get("state") == "ready"
             and (h.get("hb_age_s") is None or float(h.get("hb_age_s")) < 60)
             and str((h.get("metadata") or {}).get("cordoned", "")) != "true"
             and (h.get("pool") in (None, "", "general"))]
    if len(ready) < 2:
        raise Skip(f"{len(ready)} ready general-pool host(s): nothing to spread over")
    n = min(MAX_BURST, PER_HOST * len(ready))
    # Everything that decides this burst's placement, from one config read: the adaptive flag, the always-on
    # flag (spreads every create, so the adaptive one would decide nothing) and this org's own setting (wins).
    cfg = _config(ctx, admin)
    row = cfg.get(FLAG)
    if row is None:
        return _as_is(ctx, f"{FLAG} is not a config key on this API (a release before it)", n)
    if (cfg.get("flags.sched_burst_spread") or {}).get("value") is True:
        raise Skip("flags.sched_burst_spread is on: every create spreads, the adaptive flag decides nothing")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    overrides = (cfg.get("limits.org_overrides") or {}).get("value")
    org_old = ((overrides or {}).get(org) or {}).get("schedBurstSpread") if isinstance(overrides, dict) else None
    ctx.metric("org_sched_burst_spread_old", org_old if isinstance(org_old, bool) else "unset")
    if isinstance(org_old, bool) and _is_prod(ctx):
        raise Skip(f"production: this org's own schedBurstSpread={org_old} decides, and the check never changes it there")
    if row.get("value") is not True and _is_prod(ctx):
        raise Skip(f"production with {FLAG} off: the check never changes a global flag there")
    ctx.reserve(n)
    undo_flag = None
    undo_org = None
    try:
        if row.get("value") is True:
            ctx.metric("sched_burst_spread_adaptive", "on (already)")
        else:
            undo_flag = _flag_undo(ctx, admin, row)
            _flag_on(ctx, admin)
        if isinstance(org_old, bool):
            # The undo exists before the PATCH: an unset that commits but whose answer is lost still gets put back.
            undo_org = lambda: _patch_org(ctx, admin, org, {"set": {"schedBurstSpread": org_old}})  # noqa: E731
            _patch_org(ctx, admin, org, {"unset": ["schedBurstSpread"]})
        request_pause(ctx, SETTLE_S)
        split = Counter(_burst(ctx, n))
        share = -(-n // len(ready))
        ctx.metric("burst_creates", n)
        ctx.metric("burst_hosts_ready", len(ready))
        ctx.metric("burst_hosts_used", len(split))
        ctx.metric("burst_max_on_one_host", max(split.values()))
        if len(split) < 2:
            raise Fail(f"{n} creates at once over {len(ready)} ready hosts all landed on one: {dict(split)}")
        if max(split.values()) > 2 * share:
            raise Fail(f"{n} creates at once over {len(ready)} ready hosts: one host took {max(split.values())} "
                       f"(even share {share}): {dict(split)}")
    finally:
        # The global flag and the org's setting go back first, whatever the cleanup of the sandboxes does after.
        try:
            if undo_flag:
                undo_flag()
        finally:
            try:
                if undo_org:
                    undo_org()
            finally:
                with ctx.cleanup_phase():
                    for sid in list(ctx.sandboxes):
                        ctx.delete(sid)
