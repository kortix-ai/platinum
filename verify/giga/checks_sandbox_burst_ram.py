"""Burst RAM (org override `sandboxBurstRamMb`, off for every org; apps/api config.ts sandboxBurstRamMbFor,
api/sandboxes.ts BURST RAM, seedBaker.ts burstSnapshotConfigs).

An org granted M MiB gets a guest of M MiB for each lone create that asks for less: placed and admitted at M, billed
at the RAM it asked for (the API keeps answering that RAM in ram_mb, and the guest's in burst_ram_mb).

sandbox.burst_ram, off production and with the target's operator credential only, grants the check's own org
BURST_MB, makes one create naming no template and no size (the org's default template at its default size), and
requires the guest's MemTotal to be about BURST_MB while the API answers the template's own ram_mb. The grant is put
back as it was (its undo is built before the PATCH and retried, so a lost answer or a 503 never leaves it on), and a
second lone create must report its own RAM again. Serial: the grant changes every create of the org while it is on,
and a check running beside it would make a create storm, which gets no burst. No operator credential: Skip (the
grant is per org and off by default).
"""
import os
import time

import gutil as g
from core import Fail, Skip, check, clock, request_pause

FIELD = "sandboxBurstRamMb"
BURST_MB = 4096  # within config.ts [SANDBOX_BURST_RAM_MB_MIN, SANDBOX_BURST_RAM_MB_MAX], above any light default
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
MEMINFO = "awk '/^MemTotal:/ {print $2}' /proc/meminfo"
_sleep = time.sleep  # a seam for the offline run (test_sandbox_burst_ram.py)


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _own_grant(ctx, admin, org):
    """This org's sandboxBurstRamMb as stored (a number), or None when unset."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    v = ((value.get("limits.org_overrides") or {}).get(org) or {}).get(FIELD)
    return v if isinstance(v, int) and not isinstance(v, bool) else None


def _undo_with_retry(undo, tries=3):
    """Run `undo` up to `tries` times (a lost answer or a 503 must not leave the grant on)."""
    last = None
    for i in range(tries):
        try:
            undo()
            return None
        except Exception as e:  # noqa: BLE001 - every failure of the undo is retried
            last = e
            _sleep(2 * (i + 1))
    return last


def _lone_create(ctx):
    """One create naming no template and no size, waited to running: (sandbox id, its API body, guest MemTotal MiB, ms)."""
    ctx.reserve()
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {"wait": True, "metadata": {"giga_run": ctx.run_id}}, timeout=180)
    ms = (clock() - t0) * 1000
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"create with no template and no size -> {code}: {str(b)[:200]}")
    sid = b["id"]
    ctx.adopt(sid)
    if code == 202 or b.get("wait_timed_out"):
        ctx.wait_state(sid, {"running"}, timeout=180)
    code, sb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 200 or not isinstance(sb, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(sb)[:160]}")
    out, _, _ = ctx.exec(sid, MEMINFO, timeout_ms=30000)
    try:
        kb = int(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"{sid}: /proc/meminfo MemTotal read {out!r}")
    return sid, sb, kb // 1024, ms


def _ram(sb):
    for k in ("ram_mb", "ramMb"):
        if isinstance(sb.get(k), int):
            return sb[k]
    return None


def _burst(sb):
    for k in ("burst_ram_mb", "burstRamMb"):
        if k in sb:
            return sb[k]
    return None


@check("sandbox.burst_ram", "sandbox", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def sandbox_burst_ram(ctx):
    """With sandboxBurstRamMb granted to its own org, a lone create with no size runs a guest of about BURST_MB
    (MemTotal) while the API keeps its ram_mb at the template's; with the grant put back, the guest has its own RAM."""
    if _is_prod(ctx):
        raise Skip("production: the check never changes an org's setting there")
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): sandboxBurstRamMb is per org and off by default")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    old = _own_grant(ctx, admin, org)
    ctx.metric("burst_ram_old_grant", old if old is not None else "unset")
    # The undo exists before the PATCH: a PATCH that commits but whose answer is lost is still put back.
    undo = (lambda: _patch(ctx, admin, org, {"set": {FIELD: old}})) if old is not None \
        else (lambda: _patch(ctx, admin, org, {"unset": [FIELD]}))
    granted, failed = False, None
    try:
        granted = True
        _patch(ctx, admin, org, {"set": {FIELD: BURST_MB}})
        request_pause(ctx, SETTLE_S)
        sid, sb, mem, ms = _lone_create(ctx)
        asked = _ram(sb)
        ctx.metric("burst_ram_guest_memtotal_mb", mem)
        ctx.metric("burst_ram_create_ms", round(ms))
        ctx.metric("burst_ram_api_ram_mb", asked if asked is not None else "missing")
        if asked is None or asked >= BURST_MB:
            raise Skip(f"the org's default create has {asked} MB, not below the grant's {BURST_MB}: nothing to burst")
        # MemTotal is the guest's RAM less what its kernel reserves (a few percent).
        if not (BURST_MB * 0.85 <= mem <= BURST_MB * 1.02):
            raise Fail(f"{sid}: a lone {asked} MB create under a {BURST_MB} MB burst RAM grant has MemTotal {mem} MiB, "
                       f"want about {BURST_MB}")
        if _burst(sb) != BURST_MB:
            raise Fail(f"{sid}: GET answers burst_ram_mb {_burst(sb)!r}, want {BURST_MB} (ram_mb {asked}, what is billed)")
        ctx.delete(sid)
        err = _undo_with_retry(undo)
        granted = False
        if err is not None:
            raise Fail(f"could not put back {FIELD}={old!r} for org {org}: {err}")
        if old is not None and old > asked:
            ctx.note(f"the org had {FIELD}={old} before the check: the create after it bursts again, not checked")
            return
        request_pause(ctx, SETTLE_S)
        sid, sb, mem, _ = _lone_create(ctx)
        ctx.metric("burst_ram_after_memtotal_mb", mem)
        if mem > max(asked * 1.1, asked + 128) or _burst(sb) not in (None, 0):
            raise Fail(f"{sid}: with the grant put back a lone {asked} MB create has MemTotal {mem} MiB "
                       f"(burst_ram_mb {_burst(sb)!r}): the grant is still applied")
        ctx.delete(sid)
    except BaseException as e:
        failed = e
        raise
    finally:
        if granted:
            err = _undo_with_retry(undo)
            if err is not None:
                if failed is None:
                    raise Fail(f"could not put back {FIELD}={old!r} for org {org}: {err}")
                ctx.note(f"also could not put back {FIELD}={old!r} for org {org}: {err}")
