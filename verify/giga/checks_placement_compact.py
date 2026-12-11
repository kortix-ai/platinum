"""A burst of creates with the host reservation sent without its SQL comments (placement.compact_reservation_sql,
apps/api/src/scheduler.ts reservationSql; off by default).

The reservation's pick statement was 18-19 KB of text, past the 16,384 characters under which the database driver
keeps a statement's described parameter types and warm-on-open prepares it. On a request connection that had not
run it (they live 42-70 s), the pick was described first, a round trip of its own, and apply and COMMIT went out a
round trip after it had locked the host row; every reservation queued on that row waited it out. With the flag on the
pick is ~3-4 KB and the reservation is one round trip on every connection. The SQL is otherwise the same.

The flag is global, so the check turns it on with the operator key (meta.admin_key_file), waits for every control
plane's config refresh, sends 3 creates per ready general-pool host at once (at most 15, under the per-IP spawn
burst of 20) in the smallest shape and waits for each to run. It fails when a create fails or does not run, or when
a create is not placed on a ready host. From the control plane's [create-timing] lines of the burst
(GET /internal/admin/create-timing) it records the reservation's time (resv~) and the reserve phase. Every sandbox
is deleted, and the flag's old value is put back, pass or fail. Without the operator key it skips.
"""
from __future__ import annotations

import os
import re
import time
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check, request_pause

FLAG = "placement.compact_reservation_sql"
PER_HOST = 3
MAX_BURST = 15
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _pct(xs, p):
    s = sorted(xs)
    return s[min(len(s) - 1, int(round(p * (len(s) - 1))))] if s else None


@check("placement.compact_reservation_burst", "placement", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def compact_reservation_burst(ctx):
    """With placement.compact_reservation_sql on, 3 creates per ready host sent at once all run on ready hosts."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the flag is global and off by default")
    code, rows, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers=_as(admin))
    rows = rows.get("hosts", rows.get("rows", rows)) if isinstance(rows, dict) else rows
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(rows)[:160]}")
    ready = {h.get("id") for h in rows if isinstance(h, dict) and h.get("state") == "ready"
             and (h.get("hb_age_s") is None or float(h.get("hb_age_s")) < 60)
             and str((h.get("metadata") or {}).get("cordoned", "")) != "true"
             and (h.get("pool") in (None, "", "general"))}
    if not ready:
        raise Skip("no ready general-pool host")
    n = min(MAX_BURST, PER_HOST * len(ready))
    ctx.reserve(n)
    c, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, timeout=30, retry_503=False, headers=_as(admin))
    if c != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {c}: {str(b)[:160]}")
    old = b.get("old")
    ctx.metric("compact_reservation_sql_old", old if isinstance(old, bool) else "unset")
    try:
        request_pause(ctx, SETTLE_S)
        code, me, _ = ctx.req("GET", "/v1/me")
        org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
        since = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 2))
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
            raise Fail(f"{len(bad)} of {n} creates failed with the compact reservation: {bad[:2]}")
        for _, b in made:
            if b.get("state") != "running":
                ctx.wait_state(b["id"], {"running"}, timeout=180)
            h = b.get("host_id")
            if not h:
                c, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
                h = ((got or {}).get("hostId") or (got or {}).get("host_id")) if isinstance(got, dict) else None
            if h not in ready:
                raise Fail(f"{b['id']} was placed on {h!r}, not one of the {len(ready)} ready general-pool hosts")
        ctx.metric("burst_creates", n)
        ctx.metric("burst_hosts_ready", len(ready))
        # The burst's [create-timing] lines on the control plane that answered this read (one process's ring).
        ids = {b["id"] for _, b in made}
        q = f"/internal/admin/create-timing?since={g.q(since)}&limit=500" + (f"&org={g.q(org)}" if org else "")
        c, t, _ = ctx.req("GET", q, timeout=30, retry_503=False, headers=_as(admin))
        rows_t = (t.get("rows") or []) if c == 200 and isinstance(t, dict) else []
        resv, reserve = [], []
        for r in rows_t:
            if not isinstance(r, dict) or r.get("sandboxId") not in ids:
                continue
            s = str(r.get("line") or "")
            m = re.search(r"\bresv~=(\d+)", s)
            if m:
                resv.append(int(m.group(1)))
            m = re.search(r"\breserve=(\d+)", s)
            if m:
                reserve.append(int(m.group(1)))
        ctx.metric("create_timing_lines", len(resv))
        if resv:
            ctx.metric("resv_p50_ms", _pct(resv, 0.5))
            ctx.metric("resv_p90_ms", _pct(resv, 0.9))
        if reserve:
            ctx.metric("reserve_p50_ms", _pct(reserve, 0.5))
            ctx.metric("reserve_p90_ms", _pct(reserve, 0.9))
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
            ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": bool(old) if isinstance(old, bool) else False},
                    timeout=30, retry_503=False, headers=_as(admin))
