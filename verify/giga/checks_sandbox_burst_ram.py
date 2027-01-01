"""Burst RAM (org override `sandboxBurstRamMb`, off for every org; apps/api config.ts sandboxBurstRamMbFor,
api/sandboxes.ts BURST RAM, seedBaker.ts burstSnapshotConfigs).

An org granted M MiB gets a guest of M MiB for each lone create that asks for less and restores its template's
stateful capture taken at M (seedBaker.ts burstSnapshotConfigs bakes it once the grant is on): placed and admitted at
M, billed at the RAM it asked for (the API keeps answering that RAM in ram_mb, and the guest's in burst_ram_mb). Every
other create keeps the RAM it asked for: a cold boot (no stateful capture, or none at M on its host) and a disk copy
of a burst sandbox (a fork, a clone, a create from a snapshot), whose kernel would otherwise initialise all of M.

sandbox.burst_ram, off production and with the target's operator credential only, grants the check's own org
BURST_MB and makes one create naming no template and no size (the org's default template at its default size). When
that template has no stateful capture, the create is a cold boot and must keep its own RAM. When it has one, the
check waits for its capture at BURST_MB on a host (the operator's host list), and a lone create must then run a guest
of about BURST_MB (MemTotal) while the API answers the template's own ram_mb; a fork of it, a disk copy, must boot at
the template's RAM. The grant is put back as it was (its undo is built before the PATCH and retried, so a lost answer
or a 503 never leaves it on), and a second lone create must report its own RAM again. Serial: the grant changes every
create of the org while it is on, and a check running beside it would make a create storm, which gets no burst. No
operator credential: Skip (the grant is per org and off by default).
"""
import os
import time

import gutil as g
from core import Fail, Skip, check, clock, request_pause

FIELD = "sandboxBurstRamMb"
BURST_MB = 4096  # within config.ts [SANDBOX_BURST_RAM_MB_MIN, SANDBOX_BURST_RAM_MB_MAX], above any light default
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
BAKE_WAIT_S = 300  # the seed baker takes the capture at BURST_MB once the grant is on (Dev 2026-12-17: 46 s)
BAKE_POLL_S = 10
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


def _template_stateful(ctx, sb):
    """Does the sandbox's template have a stateful capture (the only kind a burst RAM create restores)?"""
    tid = sb.get("template_id") or sb.get("templateId")
    if not tid:
        return False, None
    code, t, _ = ctx.req("GET", f"/v1/templates/{g.q(tid)}", timeout=30)
    return (code == 200 and isinstance(t, dict) and t.get("capture") == "stateful"), tid


def _capture_baked(ctx, admin, tid):
    """Is the template's capture at BURST_MB (`stateful-<id>-ram<M>` or `-vcpu<N>-ram<M>`) on some host?"""
    code, hosts, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(hosts, list):
        return False
    pre, ram = f"stateful-{tid}-", f"ram{BURST_MB}"
    for h in hosts:
        for snap in (((h or {}).get("metadata") or {}).get("snapshotTemplates") or []):
            name = str((snap or {}).get("name") or "")
            rest = name[len(pre):] if name.startswith(pre) else ""
            if rest == ram or (rest.startswith("vcpu") and rest.endswith("-" + ram)):
                return True
    return False


def _hosts_boot_copies_at_ask(ctx, admin):
    """Does every ready host's agent boot a disk copy at the command's RAM (metadata.diskCloneRamV)? Before a host
    roll a copy boots, and is booked, at the snapshot's burst RAM, as before."""
    code, hosts, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(hosts, list):
        return False
    ready = [h for h in hosts if isinstance(h, dict) and h.get("state") == "ready"]
    return bool(ready) and all(isinstance(((h.get("metadata") or {}).get("diskCloneRamV")), int)
                               and (h.get("metadata") or {}).get("diskCloneRamV") >= 1 for h in ready)


def _keeps_own_ram(sid, sb, mem, asked, what):
    if mem > max(asked * 1.1, asked + 128) or _burst(sb) not in (None, 0):
        raise Fail(f"{sid}: {what} has MemTotal {mem} MiB (burst_ram_mb {_burst(sb)!r}) for its {asked} MB: "
                   f"it must keep the RAM it asked for")


def _fork_memtotal(ctx, sid):
    """Fork `sid` (a disk copy: a cold boot of its snapshot's disk) and read the copy's MemTotal MiB."""
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{g.q(sid)}/fork", {}, timeout=180)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"fork of {sid} -> {code}: {str(b)[:200]}")
    fid = b["id"]
    ctx.adopt(fid)
    ctx.wait_state(fid, {"running"}, timeout=180)
    code, fb, _ = ctx.req("GET", f"/v1/sandboxes/{fid}", timeout=30)
    out, _, _ = ctx.exec(fid, MEMINFO, timeout_ms=30000)
    try:
        return fid, (fb if isinstance(fb, dict) else {}), int(out.strip().splitlines()[-1]) // 1024
    except (ValueError, IndexError):
        raise Fail(f"{fid}: /proc/meminfo MemTotal read {out!r}")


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
    """With sandboxBurstRamMb granted to its own org, a lone create with no size that restores its template's capture
    at BURST_MB runs a guest of about BURST_MB (MemTotal) while the API keeps its ram_mb at the template's, and a fork of
    it boots at the template's RAM; a cold boot keeps its own RAM; with the grant put back, the guest has its own RAM."""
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
        ctx.metric("burst_ram_api_ram_mb", asked if asked is not None else "missing")
        if asked is None or asked >= BURST_MB:
            raise Skip(f"the org's default create has {asked} MB, not below the grant's {BURST_MB}: nothing to burst")
        stateful, tid = _template_stateful(ctx, sb)
        if not stateful:
            # A cold boot: it keeps the RAM it asked for, granted or not.
            ctx.metric("burst_ram_cold_memtotal_mb", mem)
            _keeps_own_ram(sid, sb, mem, asked, f"a lone cold boot of {asked} MB under a {BURST_MB} MB burst RAM grant")
            ctx.note(f"the org's default template {tid} has no stateful capture: checked that a cold boot keeps its RAM")
            ctx.delete(sid)
        else:
            if _burst(sb) in (None, 0):
                # Placed before the capture at BURST_MB was on its host: no burst, the ask's guest.
                _keeps_own_ram(sid, sb, mem, asked, "a create placed on a host without the capture at the grant's RAM")
                ctx.delete(sid)
                waited = 0
                while not _capture_baked(ctx, admin, tid):
                    if waited >= BAKE_WAIT_S:
                        raise Fail(f"no host has the capture of {tid} at {BURST_MB} MB {BAKE_WAIT_S} s after the grant")
                    _sleep(BAKE_POLL_S)
                    waited += BAKE_POLL_S
                sid, sb, mem, ms = _lone_create(ctx)
            ctx.metric("burst_ram_guest_memtotal_mb", mem)
            ctx.metric("burst_ram_create_ms", round(ms))
            # MemTotal is the guest's RAM less what its kernel reserves (a few percent).
            if not (BURST_MB * 0.85 <= mem <= BURST_MB * 1.02):
                raise Fail(f"{sid}: a lone {asked} MB create under a {BURST_MB} MB burst RAM grant has MemTotal {mem} MiB, "
                           f"want about {BURST_MB}")
            if _burst(sb) != BURST_MB:
                raise Fail(f"{sid}: GET answers burst_ram_mb {_burst(sb)!r}, want {BURST_MB} (ram_mb {asked}, what is billed)")
            # A disk copy cold-boots: at the RAM its source asked for, on a host whose agent can (diskCloneRamV).
            rolled = _hosts_boot_copies_at_ask(ctx, admin)
            fid, fb, fmem = _fork_memtotal(ctx, sid)
            ctx.metric("burst_ram_fork_memtotal_mb", fmem)
            if rolled:
                _keeps_own_ram(fid, fb, fmem, asked, f"a fork of a {BURST_MB} MB burst guest of {asked} MB")
            elif not (BURST_MB * 0.85 <= fmem <= BURST_MB * 1.02 and _burst(fb) == BURST_MB):
                _keeps_own_ram(fid, fb, fmem, asked, f"a fork of a {BURST_MB} MB burst guest of {asked} MB on a host from before diskCloneRamV")
            else:
                ctx.note("a host agent from before diskCloneRamV: the fork booted, and is booked, at the burst RAM, as before")
            ctx.delete(fid)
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
