"""Browsers prefer hosts (apps/api/src/browsers/preferHosts.ts; browsers.prefer_hosts, per org
limits.org_overrides[org].browserPreferHosts; unset everywhere by default).

A browser create of an org with preferred hosts ranks those hosts first among the hosts placement would take
anyway; nothing is fenced, so a preferred host that cannot take the create is skipped and the create lands
elsewhere. The check turns the preference on for its own org with the operator key (meta.admin_key_file):
PATCH /internal/admin/org-overrides/<org> {"set": {"browserPreferHosts": [<host id>]}}, waits 45 s for every
control-plane node's config refresh, creates BROWSERS browsers and reads each one's host from its sandbox
(GET /v1/sandboxes/<id>, hostId). It then prefers the OTHER host and does it again, so a pass cannot be the
lottery happening to favour one host. Each browser asks for console_events, which no warm-pool bucket serves,
so every one is a fresh placement, never a pooled browser made before the setting.

It needs two ready, heartbeating, uncordoned general-pool hosts (the lane has two). Every browser is deleted and
the org's old value is put back (or unset), pass or fail.
"""
from __future__ import annotations

import os

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check, request_pause

BROWSERS = 3
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
FIELD = "browserPreferHosts"


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _placeable(ctx, admin):
    code, rows, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers=_as(admin))
    rows = rows.get("hosts", rows.get("rows", rows)) if isinstance(rows, dict) else rows
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(rows)[:160]}")
    return [h["id"] for h in rows if isinstance(h, dict) and h.get("id") and h.get("state") == "ready"
            and (h.get("hb_age_s") is None or float(h.get("hb_age_s")) < 30)
            and str((h.get("metadata") or {}).get("cordoned", "")) != "true"
            and h.get("pool") in (None, "", "general")]


def _browser_host(ctx, extra):
    """A new browser that is no warm-pool claim: (browser id, its host). Its sandbox is adopted at once."""
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-prefer-{os.urandom(4).hex()}", "console_events": True, **extra},
                            timeout=240, retry_503=False)
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not sid:
        raise Fail(f"browser create -> {code}: {str(made)[:200]}")
    c, got, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    host = ((got or {}).get("hostId") or (got or {}).get("host_id")) if isinstance(got, dict) else None
    if not host:
        raise Fail(f"{sid}: GET /v1/sandboxes/<id> -> {c} names no host")
    return made["id"], host


@check("browsers.prefer_hosts", "browsers", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def prefer_hosts(ctx):
    """With the org's browserPreferHosts naming one general host, every new browser lands on it; naming the
    other host, every new browser lands there instead; the org's old value is put back."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and off by default")
    hosts = _placeable(ctx, admin)
    if len(hosts) < 2:
        raise Skip(f"{len(hosts)} placeable general-pool host(s): a preference needs two to be seen")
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

    # Browsers may be switched off on the target (flags.browsers_enabled, global): a create would 404.
    with browsers_on(ctx):
        made = []
        old = (patch({"set": {FIELD: [hosts[0]]}}).get("old") or {}).get(FIELD)
        ctx.metric("prefer_hosts_old", old if isinstance(old, list) else "unset")
        try:
            for want in (hosts[0], hosts[1]):
                if want != hosts[0]:
                    patch({"set": {FIELD: [want]}})
                request_pause(ctx, SETTLE_S)
                got = []
                for _ in range(BROWSERS):
                    bid, host = _browser_host(ctx, {})
                    made.append(bid)
                    got.append(host)
                ctx.metric(f"prefer_hosts_on_preferred_{len(made) // BROWSERS}", sum(1 for h in got if h == want))
                off = [h for h in got if h != want]
                if off:
                    raise Fail(f"browserPreferHosts [{want}]: {len(off)} of {BROWSERS} new browsers landed elsewhere: {got}")
        finally:
            with ctx.cleanup_phase():
                for bid in made:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
                patch({"set": {FIELD: old}} if isinstance(old, list) else {"unset": [FIELD]})
