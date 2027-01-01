"""Sandboxes prefer hosts (apps/api/src/sandboxPreferHosts.ts; per org limits.org_overrides[org].sandboxPreferHosts,
sandboxPreferHostsMinCpu and sandboxPreferHostsLone; unset everywhere by default).

A plain create of the org's minimum vCPUs or more ranks the org's listed hosts first among the hosts placement would
take anyway; a smaller create, and every 1 vCPU create whatever minimum is stored, is placed as before (unless the org
also has sandboxPreferHostsLone and the create is lone, below). Nothing is fenced.

The check turns the preference on for its own org with the operator key (meta.admin_key_file): PATCH
/internal/admin/org-overrides/<org> {"set": {"sandboxPreferHosts": [<host>], "sandboxPreferHostsMinCpu": <large>}},
first proving the PATCH refuses a minimum of 1. It waits 45 s for every control-plane node's config refresh, creates
LARGE creates of <large> vCPUs and SMALL creates of the target's smallest shape (skipWarmPool, so each is a placement)
and reads each one's host. It then prefers the OTHER host and does it again, so a pass cannot be the lottery
favouring one host. Every large create must land on the preferred host. The small creates must not all have followed
the preference in both rounds (2 x SMALL of them): placed as before they split over the hosts.

Sizes follow the target's template: its own minimum (meta.min_shape; the lane's kortix-twin is 4 vCPU / 8 GB) is the
small create and twice its vCPUs the large one, else 1 and 2 vCPUs. The target template is used because every host
holds it: template locality ranks above the preference. It needs two ready, heartbeating, uncordoned general-pool
hosts (the lane has two). Every sandbox is deleted and the org's old values are put back (or unset), pass or fail.

placement.sandbox_prefer_hosts_lone: with sandboxPreferHostsLone as well, a LONE create (no other create of the org in
flight in the control plane) of any size takes the preference, while a create in a burst is placed as without it. The
check makes LONE creates one after another, each waited to running (so each is alone), of the small size, under the
minimum, and sends BURST creates of the same size at once. Every lone create must land on the preferred host; the burst
creates must not all have followed the preference in both rounds (a burst's first create arrives alone). The
small size here carries 1 GiB more than the template's minimum, so no create matches a warm snapshot's shape (whose
locality ranks above the preference).
"""
from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check, request_pause

LARGE = 3
SMALL = 6
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
LONE = 3
BURST = 6
FIELDS = ("sandboxPreferHosts", "sandboxPreferHostsMinCpu", "sandboxPreferHostsLone")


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


def shapes(min_shape, shape):
    """(small, large) create shapes for a target: its template's minimum (else 1 vCPU) and twice its vCPUs and RAM."""
    lo = min_shape or (1, 1024, shape[2] if shape else 10)
    small = (int(lo[0]), int(lo[1]), int(lo[2]))
    return small, (small[0] * 2, small[1] * 2, small[2])


def own_entry(config_rows, org):
    """This org's limits.org_overrides entry from GET /internal/admin/config.json's rows ({} when it has none)."""
    for r in config_rows or []:
        if isinstance(r, dict) and r.get("key") == "limits.org_overrides":
            v = r.get("value")
            own = v.get(org) if isinstance(v, dict) else None
            return own if isinstance(own, dict) else {}
    return {}


def small_followed(rounds):
    """Whether every small create of every round landed on that round's preferred host: [(preferred, [hosts])]."""
    return bool(rounds) and all(hosts and all(h == want for h in hosts) for want, hosts in rounds)


def _post(ctx, body):
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=240, retry_503=False)
    if isinstance(b, dict) and b.get("id"):
        ctx.adopt(b["id"])
    return code, b if isinstance(b, dict) else {}


def _host_of(ctx, body, code, b):
    """The host of an answered create, waited to running."""
    if code not in (200, 201, 202) or not b.get("id"):
        raise Fail(f"create {body['cpu']}c/{body['ram_mb']}MB -> {code}: {str(b)[:200]}")
    if b.get("state") != "running":
        ctx.wait_state(b["id"], {"running"}, timeout=240)
    host = b.get("host_id")
    if not host:
        c, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
        host = ((got or {}).get("hostId") or (got or {}).get("host_id")) if isinstance(got, dict) else None
    if not host:
        raise Fail(f"{b['id']}: neither the create's answer nor GET /v1/sandboxes/<id> names its host")
    return host


def _create(ctx, shape):
    """One create of `shape` from the target's template, never a warm-pool claim, waited to running: its host."""
    ctx.reserve()
    body = ctx.create_body(shape=shape, wait=True, skipWarmPool=True)
    code, b = _post(ctx, body)
    return b.get("id"), _host_of(ctx, body, code, b)


def _burst(ctx, shape, n):
    """n creates of `shape` sent at once, never warm-pool claims, each waited to running: their hosts."""
    ctx.reserve(n)
    body = ctx.create_body(shape=shape, wait=True, skipWarmPool=True)
    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(lambda _: _post(ctx, body), range(n)))
    return [_host_of(ctx, body, code, b) for code, b in made]


def lone_shape(small):
    """The small create with 1 GiB more RAM: no warm snapshot's shape, so the preference is what places it."""
    return (small[0], small[1] + 1024, small[2])


def _clear(ctx):
    with ctx.cleanup_phase():
        for sid in list(ctx.sandboxes):
            if ctx.delete(sid) in (200, 202, 204, 404):
                ctx.sandboxes.remove(sid)


def _restore(ctx, patch, old):
    back = {"set": {f: old[f] for f in FIELDS if old.get(f) is not None},
            "unset": [f for f in FIELDS if old.get(f) is None]}
    patch({k: v for k, v in back.items() if v})


# Both destructive: 18 sandboxes each do not fit the heavy run's budget (2026-12-14: with the first one in it, three
# later checks were skipped as "run budget" and the release gate failed), and where a create lands is clearest on a
# quiet lane.
@check("placement.sandbox_prefer_hosts", "placement", kind="correctness", cost="destructive", serial=True, needs=("fleet",))
def sandbox_prefer_hosts(ctx):
    """With the org's sandboxPreferHosts naming one general host and sandboxPreferHostsMinCpu the large size, every
    large create lands on that host, then on the other when it is named instead; the small creates are placed as
    before (not all of them on the preferred host in both rounds); a minimum of 1 is refused; the org's old values are
    put back."""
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
    small, large = shapes(ctx.t.meta.get("min_shape"), ctx.t.shape)
    url = f"/internal/admin/org-overrides/{g.q(org)}"

    def patch(body):
        c, b, _ = ctx.req("PATCH", url, body, timeout=30, retry_503=False, headers=_as(admin))
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH {url} {body} -> {c}: {str(b)[:200]}")
        return b

    # The burst shape can never take the preference: a minimum of 1 is refused. An API without the field refuses
    # it as not patchable: nothing to check there.
    c, b, _ = ctx.req("PATCH", url, {"set": {"sandboxPreferHostsMinCpu": 1}}, timeout=30, retry_503=False, headers=_as(admin))
    if c == 400 and "not patchable" in str(b):
        raise Skip("sandboxPreferHostsMinCpu is not an org override on this API")
    if c != 400 or "from 2 to" not in str(b):
        raise Fail(f"sandboxPreferHostsMinCpu 1 was not refused: {c} {str(b)[:200]}")

    # The org's old values, read before the first write: put back on every path, even a write whose answer was lost.
    c, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if c != 200 or not isinstance(cfg, dict):
        raise Fail(f"GET /internal/admin/config.json -> {c}: {str(cfg)[:160]}")
    old = own_entry(cfg.get("config"), org)
    ctx.metric("prefer_hosts_old", ", ".join(f"{f}={old.get(f)!r}" for f in FIELDS))
    rounds = []
    try:
        first = {"set": {"sandboxPreferHosts": [hosts[0]], "sandboxPreferHostsMinCpu": large[0]}}
        if old.get("sandboxPreferHostsLone") is not None:
            first["unset"] = ["sandboxPreferHostsLone"]  # its small creates must be judged by the minimum alone
        patch(first)
        ctx.metric("shapes", f"small {small[0]}c/{small[1]}MB, large {large[0]}c/{large[1]}MB")
        for i, want in enumerate((hosts[0], hosts[1])):
            if i:
                patch({"set": {"sandboxPreferHosts": [want]}})
            request_pause(ctx, SETTLE_S)
            big = [_create(ctx, large)[1] for _ in range(LARGE)]
            little = [_create(ctx, small)[1] for _ in range(SMALL)]
            rounds.append((want, little))
            ctx.metric(f"large_on_preferred_{i + 1}", sum(1 for h in big if h == want))
            ctx.metric(f"small_on_preferred_{i + 1}", sum(1 for h in little if h == want))
            off = [h for h in big if h != want]
            if off:
                raise Fail(f"sandboxPreferHosts [{want}], minimum {large[0]}: {len(off)} of {LARGE} {large[0]} vCPU creates "
                           f"landed elsewhere: {big}")
            _clear(ctx)
        if small_followed(rounds):
            raise Fail(f"every {small[0]} vCPU create followed the preference in both rounds ({2 * SMALL} of {2 * SMALL}), "
                       f"under the minimum of {large[0]}: {rounds}")
    finally:
        _clear(ctx)
        with ctx.cleanup_phase():
            _restore(ctx, patch, old)


@check("placement.sandbox_prefer_hosts_lone", "placement", kind="correctness", cost="destructive", serial=True, needs=("fleet",))
def sandbox_prefer_hosts_lone(ctx):
    """With the org's sandboxPreferHosts naming one general host, a minimum above the small size and
    sandboxPreferHostsLone, every lone small create (one after another) lands on that host, then on the other when it
    is named instead; small creates sent at once are placed as before (not all of them on the preferred host in both
    rounds); a non-boolean is refused; the org's old values are put back."""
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
    small, large = shapes(ctx.t.meta.get("min_shape"), ctx.t.shape)
    shape = lone_shape(small)
    url = f"/internal/admin/org-overrides/{g.q(org)}"

    def patch(body):
        c, b, _ = ctx.req("PATCH", url, body, timeout=30, retry_503=False, headers=_as(admin))
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH {url} {body} -> {c}: {str(b)[:200]}")
        return b

    c, b, _ = ctx.req("PATCH", url, {"set": {"sandboxPreferHostsLone": "yes"}}, timeout=30, retry_503=False, headers=_as(admin))
    if c == 400 and "not patchable" in str(b):
        raise Skip("sandboxPreferHostsLone is not an org override on this API")
    if c != 400 or "boolean" not in str(b):
        raise Fail(f"sandboxPreferHostsLone \"yes\" was not refused: {c} {str(b)[:200]}")
    c, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if c != 200 or not isinstance(cfg, dict):
        raise Fail(f"GET /internal/admin/config.json -> {c}: {str(cfg)[:160]}")
    old = own_entry(cfg.get("config"), org)
    ctx.metric("prefer_hosts_old", ", ".join(f"{f}={old.get(f)!r}" for f in FIELDS))
    ctx.metric("shape", f"{shape[0]}c/{shape[1]}MB, minimum {large[0]} vCPU")
    bursts = []
    try:
        for i, want in enumerate((hosts[0], hosts[1])):
            patch({"set": {"sandboxPreferHosts": [want], "sandboxPreferHostsMinCpu": large[0], "sandboxPreferHostsLone": True}})
            request_pause(ctx, SETTLE_S)
            lone = [_create(ctx, shape)[1] for _ in range(LONE)]
            ctx.metric(f"lone_on_preferred_{i + 1}", sum(1 for h in lone if h == want))
            off = [h for h in lone if h != want]
            if off:
                raise Fail(f"sandboxPreferHostsLone, [{want}]: {len(off)} of {LONE} lone {shape[0]} vCPU creates landed "
                           f"elsewhere: {lone}")
            _clear(ctx)
            together = _burst(ctx, shape, BURST)
            bursts.append((want, together))
            ctx.metric(f"burst_on_preferred_{i + 1}", sum(1 for h in together if h == want))
            _clear(ctx)
        if small_followed(bursts):
            raise Fail(f"every one of {BURST} creates sent at once followed the preference in both rounds: {bursts}")
    finally:
        _clear(ctx)
        with ctx.cleanup_phase():
            _restore(ctx, patch, old)
