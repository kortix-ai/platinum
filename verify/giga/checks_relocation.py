"""A sandbox moved to another host keeps what the user set up on it.

Relocation is something the platform does on its own (the reconciler's rebalance,
a drain, a /resume whose source cannot take the box back), so a user never asks
for it and never gets to check what survived. Prod 2026-10-15: the panel sandbox
came back from a rebalance with its port answering "token-required". Plain
stop/start keeps exposure modes (network.exposure_mode_survives_stop_start), and
on Dev a forced move kept `public` in the API (2026-10-16), so this pins the move
itself: exposure modes and, where the edge reaches guests at all, reachability.

Forcing a move takes an operator key (POST /v1/sandboxes/:id/migrate is admin
only), so the check runs only where the target names one in meta.admin_key_file,
and it needs two ready hosts, so it is Dev's (bench has one).
"""
from __future__ import annotations

import os
import time
import urllib.error
import urllib.request

import core
import gutil as g
from core import Fail, Skip, check


def _admin(ctx) -> core.Ctx:
    path = (ctx.t.meta or {}).get("admin_key_file")
    if not path or not os.path.exists(os.path.expanduser(path)):
        raise Skip("forcing a relocation needs an operator key: set meta.admin_key_file on this target")
    key = open(os.path.expanduser(path)).read().strip()
    return core.Ctx(core.Target(name=f"{ctx.t.name}-admin", api=ctx.t.api, key=key), ctx.run_id)


def _get(url: str) -> int:
    """Unauthenticated GET, as a browser would send it; the status (0 = no answer)."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"}), timeout=15) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:  # noqa: BLE001 — connection failures are results too
        return 0


def _ready_hosts(admin):
    code, b, _ = admin.req("GET", "/v1/admin/hosts")
    rows = b.get("rows", []) if isinstance(b, dict) else (b if isinstance(b, list) else [])
    ready = [h["id"] for h in rows if h.get("state") == "ready"]
    if len(ready) < 2:
        raise Skip(f"needs two ready hosts to move between (admin hosts -> {code}, {len(ready)} ready)")
    return ready


def _modes(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    ex = ((b or {}).get("metadata") or {}).get("exposures") or {}
    return {p: (bool(e.get("public")), bool(e.get("has_token"))) for p, e in ex.items()}


@check("relocation.exposure_survives_move", "network", cost="heavy")
def exposure_survives_move(ctx):
    """A box forced onto another host keeps each port's exposure mode, and a public port stays reachable when it was."""
    admin = _admin(ctx)
    tpl = (ctx.t.meta or {}).get("net_template") or ctx.t.template
    sid, _ = ctx.create(template=tpl)
    ctx.wait_state(sid, {"running"}, 180)
    ctx.exec(sid, "mkdir -p /srv && echo reloc-ok > /srv/index.html && "
                  "(cd /srv && nohup python3 -m http.server 8080 >/dev/null 2>&1 &) && "
                  "(cd /srv && nohup python3 -m http.server 8081 >/dev/null 2>&1 &) && "
                  + g.sh_wait_port(8080) + " && " + g.sh_wait_port(8081))
    c1, pub, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8080, "public": True})
    c2, prv, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8081})
    if c1 != 200 or c2 != 200:
        raise Fail(f"expose -> {c1}/{c2}: {str(pub)[:120]} {str(prv)[:120]}")
    before = _modes(ctx, sid)
    pub_before = _get(pub["url"])
    prv_before = _get(prv["url"].split("?")[0])

    g.stop(ctx, sid)
    # host_id is not in the public sandbox body, so the move itself says where the
    # box is: "already on target host" names the source. The move needs the stop's
    # snapshot in S3, which lands ~30 s after the stop; the CP refuses until then,
    # so retry that refusal and nothing else.
    hosts = _ready_hosts(admin)
    end, last, dst = time.time() + 180, None, None
    while time.time() < end and dst is None:
        for cand in hosts:
            code, body, _ = admin.req("POST", f"/v1/sandboxes/{sid}/migrate",
                                      {"target_host_id": cand, "keep_stopped": True}, timeout=300, retry_503=False)
            last = (cand, code, str(body)[:200])
            if code == 200:
                dst = (body or {}).get("targetHostId") or cand
                break
            if "already on target host" in str(body):
                continue
            if "cross-host snapshot" not in str(body):
                raise Fail(f"migrate -> {cand}: HTTP {code}: {str(body)[:200]}")
        if dst is None:
            time.sleep(5)
    if dst is None:
        raise Fail(f"migrate never went through in 180 s: {last}")
    ctx.note(f"moved to {dst}")

    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
    if code not in (200, 202):
        raise Fail(f"start after the move -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, 180)
    after = _modes(ctx, sid)
    if after != before:
        raise Fail(f"exposure modes changed across the move: before {before}, after {after} "
                   "(port: (public, has_token))")
    # Reachability is only asserted where it held before the move: an edge that cannot
    # reach any guest (Dev 2026-10-16: 502 on fresh boxes too) says nothing about moves.
    pub_after = _get(pub["url"])
    prv_after = _get(prv["url"].split("?")[0])
    ctx.metric("public_status", {"before": pub_before, "after": pub_after})
    ctx.metric("private_no_token_status", {"before": prv_before, "after": prv_after})
    if pub_before == 200 and pub_after != 200:
        raise Fail(f"the public port answered 200 before the move and {pub_after} after it")
    if prv_after == 200:
        raise Fail("the private port answered 200 without a token after the move")
    if pub_before != 200:
        ctx.note(f"public port unreachable before the move ({pub_before}): reachability not asserted")
