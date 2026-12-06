"""A burst of creates spreads over the fleet under the org setting schedBurstSpread (apps/api/src/scheduler.ts
reserveSpread; off by default, flags.sched_burst_spread).

With placement.reserve_before_spawn_tx a create reserves its host before its spawn transaction, and its
host_commands row (what the in-flight depth key counts) is only visible once that transaction commits. A burst
that arrives within one transaction's time reads depth 0 everywhere and the lottery places it on weights that
do not move within a second: on Dev (2026-12-04) 19 of 20 creates at once landed on one host. With the setting
on, placement reads every candidate, chooses in the control plane counting its own uncommitted placements in
each host's depth, and reserves the chosen host.

The setting is per org and off by default, so the check turns it on for its own org with the operator key
(meta.admin_key_file): PATCH /internal/admin/org-overrides/<org> {"set": {"schedBurstSpread": true}}, then
waits 45 s for every control-plane node's config refresh. It reads the ready general-pool hosts, creates 3 per
host at once (at most 15, under the per-IP spawn burst of 20) in the smallest shape and waits for each to run.
Each create's answer names its host (host_id; GET /v1/sandboxes/<id> hostId when it does not). It fails when a
create fails or does not run, when a host is not named, when a burst over 2+ hosts used one host, or when a
host took more than twice its even share. Every sandbox is deleted, and the org's old value is put back,
pass or fail.
"""
from __future__ import annotations

import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check, request_pause

PER_HOST = 3
MAX_BURST = 15
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _setting_on(ctx, admin):
    """schedBurstSpread on for this run's org; returns the undo (the org's old value, or unset)."""
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                          retry_503=False, headers=_as(admin))
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    old = (patch({"set": {"schedBurstSpread": True}}).get("old") or {}).get("schedBurstSpread")
    ctx.metric("sched_burst_spread_old", old if isinstance(old, bool) else "unset")
    return lambda: patch({"set": {"schedBurstSpread": old}} if isinstance(old, bool) else {"unset": ["schedBurstSpread"]})


@check("placement.burst_spreads_over_hosts", "placement", kind="correctness", cost="heavy", needs=("fleet",))
def burst_spreads_over_hosts(ctx):
    """With schedBurstSpread on for the org, 3 creates per ready host sent at once all run, on 2+ hosts,
    and no host takes more than twice its even share."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and off by default")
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
    ctx.reserve(n)
    undo = _setting_on(ctx, admin)
    try:
        request_pause(ctx, SETTLE_S)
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
        split = Counter(hosts)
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
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
            undo()
