"""Hosts keep their template presence, and creates still place and run, with flags.host_template_presence_column on
(apps/api/src/hostTemplatePresence.ts; off by default).

A heartbeat's templatePresence (every template directory on the host) is nearly all of hosts.metadata. With the flag a
beat writes it to hosts.template_presence and removes it from metadata; every reader takes the metadata key when it is
there, else the column, and the admin views (/v1/admin/hosts, /admin/topology.json) show it inside metadata as before.
apps/api/src/hostTemplatePresence.int.test.ts proves the writer and the readers against a real database; this check is
the live smoke test.

With the operator key (meta.admin_key_file) the check turns the flag on, waits 80 s (every control-plane node's config
refresh, then a presence beat from every host), and fails unless every fresh ready host still shows
metadata.templatePresence.templates in GET /v1/admin/hosts; then it sends 6 creates at once in the smallest shape, waits
for each to run and runs one exec in each, and puts the flag back, pass or fail. On production it never changes the
flag: it runs as-is. Without the operator key, or on an API that has no such flag yet, it runs AS-IS: the same burst,
flag untouched, which must still run whole. Every sandbox is deleted.
"""
from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

KEY = "flags.host_template_presence_column"
BURST = 6
SETTLE_S = 80        # config refresh (20 s) on every node, then a presence beat (~30 s) from every host


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _config_row(ctx, admin):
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
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{KEY}", timeout=30, retry_503=False, headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": stored}, timeout=30, retry_503=False,
                                headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {KEY} -> {c2}: {str(b2)[:160]}")
    return undo


def _hosts_keep_presence(ctx, admin):
    """Every fresh ready host shows metadata.templatePresence.templates in GET /v1/admin/hosts."""
    code, rows, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers=_as(admin))
    rows = rows.get("hosts", rows.get("rows", rows)) if isinstance(rows, dict) else rows
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(rows)[:160]}")
    fresh = [h for h in rows if isinstance(h, dict) and h.get("state") == "ready"
             and (h.get("hb_age_s") is None or float(h.get("hb_age_s")) < 60)]
    missing = [h.get("id") for h in fresh
               if not isinstance(((h.get("metadata") or {}).get("templatePresence") or {}).get("templates"), list)]
    if missing:
        raise Fail(f"{len(missing)} of {len(fresh)} fresh ready hosts show no metadata.templatePresence: {missing[:3]}")
    ctx.metric("hosts_with_presence", len(fresh))


def _burst(ctx, n):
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
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    return f"{n} creates at once all ran and each answered one exec; create p50 {ms[len(ms) // 2]:.0f} ms"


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


@check("hosts.template_presence_column", "placement", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def host_template_presence_column(ctx):
    """With flags.host_template_presence_column on, every fresh ready host still shows its template presence, 6 creates
    sent at once all run and answer one exec, and the flag goes back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the flag cannot be read or set")
    row = _config_row(ctx, admin)
    if row is None:
        return _as_is(ctx, f"{KEY} is not a config key on this API (a release before it)")
    if _is_prod(ctx):
        return _as_is(ctx, f"production: the check never changes {KEY} there (now {row.get('value')})")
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
        _hosts_keep_presence(ctx, admin)
        return _burst(ctx, BURST)
    finally:
        try:
            if undo:
                undo()
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
