"""One org's own guest NIC cap (apps/api/src/config.ts orgNetMbps, host-agent vm_disklimits.go netLimits).

Every host caps each guest NIC with PT_VM_NET_MBPS (vm_ratelimit.go), a Cloud Hypervisor token bucket per
direction: prod us-east's OVH host runs 850 Mb/s, and a benchmark's `bun install` of ~800 MB from the npm
registry downloads flat at that cap. limits.org_overrides[org].vmNetMbps gives one org its own Mb/s in
place of the host's, sent to the host as `netLimits` on every command that brings a VM up.

The check:
  - gives its own org vmNetMbps 3000 with the operator key (meta.admin_key_file);
  - downloads from a bulk source for up to 10 s in a sandbox created before the grant (the host's cap) and in
    one created after it (the org's), and records both rates (download_mbps_host_cap / _org_cap). They are
    recorded, never judged: the source, the link and the neighbours decide them as much as the cap does;
  - waits for every control-plane node to load the grant and creates the second sandbox;
  - asks the sandbox's host (when the target gives host access) for the host agent's PT_VM_NET_MBPS, whether
    fair sharing is ACTIVE (its HTB root on pt-br0, not merely the flag: a host whose install failed closed has
    the flag and no sharing), and for the NIC's limiter in CH's vm.info. Without active sharing the NIC's
    bandwidth bucket must be the org's 3000 Mb/s (375000000 bytes per 1000 ms), whatever the host's own flag;
    with it the host's tc classes own the rate and the bucket must NOT be the org's. A target that names hosts
    but whose host could not be read fails; one with no host access at all records that and passes;
  - puts the org's override back as it was (read before the change, so a lost PATCH answer still restores
    it). It refuses to run when the org already stores a vmNetMbps the admin PATCH could not put back
    (outside 100..10000), rather than lose it.
Not neutral for the window (about a minute): every sandbox of the same org that boots or resumes in it also
gets 3000 Mb/s each way, so it runs serial (alone, after the parallel pass): network.fair_share_concurrent_downloads
compares three boxes' rates and would see mixed caps.
"""
from __future__ import annotations

import json
import os
import re

import gutil as g
from checks_network import FAIR_URLS
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FIELDS = ("vmNetMbps",)
GRANT_MBPS = 3000
MIN_MBPS, MAX_MBPS = 100, 10000  # config.ts ORG_VM_NET_MBPS_MIN / _MAX: what the admin PATCH accepts
DOWNLOAD_S = 10


def _download_mbps(ctx, sid):
    """Mb/s of a bulk download of up to DOWNLOAD_S seconds from the first source that answers, or None (no
    curl, no source). Recorded only: never a reason to fail or skip the check."""
    for url in FAIR_URLS:
        try:
            out, _, _ = ctx.exec(sid, f"command -v curl >/dev/null || {{ echo NOTOOL; exit 0; }}; "
                                      f"curl -s -o /dev/null --max-time {DOWNLOAD_S} -w '%{{size_download}} %{{time_total}}' '{url}'; true",
                                 check_rc=False, timeout_ms=(DOWNLOAD_S + 30) * 1000)
        except Fail:
            return None
        if "NOTOOL" in out:
            return None
        try:
            size, secs = out.split()[-2:]
            mbps = round(float(size) * 8 / 1e6 / max(float(secs), 0.001), 1)
        except ValueError:
            continue
        if mbps > 0:
            return mbps
    return None


def _admin_key(ctx):
    path = ctx.t.meta.get("admin_key_file")
    if path and os.path.exists(os.path.expanduser(path)):
        return open(os.path.expanduser(path)).read().strip() or None
    return None


def _as(ctx, key, method, path, data=None):
    return g.raw(ctx, method, path, data=data, auth=False, retry_429=False, timeout=30,
                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})


def _patch(ctx, admin, org, body):
    code, b = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", json.dumps(body).encode())
    b = g.jbody(b)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _stored_mbps(ctx, admin, org):
    """The org's stored vmNetMbps (None when unset), from the admin config read."""
    code, b = _as(ctx, admin, "GET", "/internal/admin/config.json")
    b = g.jbody(b)
    rows = (b or {}).get("config") if isinstance(b, dict) else None
    row = next((r for r in rows or [] if isinstance(r, dict) and r.get("key") == "limits.org_overrides"), None)
    if code != 200 or row is None:
        raise Fail(f"GET /internal/admin/config.json -> {code}: no limits.org_overrides row")
    entry = (row.get("value") or {}).get(org) or {}
    return entry.get("vmNetMbps") if isinstance(entry, dict) else None


def restorable(v):
    """Can the admin PATCH put this stored value back? None (unset) or a whole number in MIN_MBPS..MAX_MBPS."""
    return v is None or (isinstance(v, int) and not isinstance(v, bool) and MIN_MBPS <= v <= MAX_MBPS)


def parse_host_view(out):
    """(host reached, host PT_VM_NET_MBPS or None, fair sharing on, NIC bandwidth bucket bytes or None) from the
    host query. Reached is the query's own marker line: a host that answered but has no NIC limiter on the VM
    is a failure, not a missing view."""
    reached = bool(re.search(r"^pt-net-view$", out or "", re.M))
    host_mbps = None
    m = re.search(r"^PT_VM_NET_MBPS=\s*(\d+)\s*$", out or "", re.M)
    if m:
        host_mbps = int(m.group(1))
    fair = bool(re.search(r"^pt-fair-active$", out or "", re.M))
    bucket = None
    i = (out or "").find("{")
    if i >= 0:
        try:
            info = json.loads(out[i:])
            nets = (info.get("config") or {}).get("net") or []
            bw = ((nets[0].get("rate_limiter_config") or {}).get("bandwidth") or {}) if nets else {}
            bucket = bw.get("size")
        except (ValueError, AttributeError, IndexError):
            bucket = None
    return reached, host_mbps, fair, bucket


def _host_view(ctx, sid):
    """The host agent's NIC flags and the NIC's CH limiter, or (False, None, False, None) without host access."""
    cmd = ("echo pt-net-view; P=$(systemctl show -p MainPID --value platinum-host-agent); "
           "sudo -n cat /proc/$P/environ | tr '\\0' '\\n' | grep -E '^PT_VM_NET_MBPS=' ; "
           "sudo -n tc qdisc show dev pt-br0 root 2>/dev/null | grep -q 'htb 2:' && echo pt-fair-active; "
           f"sudo -n curl -s --max-time 5 --unix-socket /var/platinum/data/vms/{sid}/api.sock http://localhost/api/v1/vm.info")
    try:
        return parse_host_view(g.host_ssh(cmd, timeout=60, ctx=ctx, sid=sid))
    except Skip:
        return False, None, False, None


@check("limits.org_net_cap", "limits", kind="correctness", cost="light", serial=True, needs=("fleet",))
def org_net_cap(ctx):
    """An org's own vmNetMbps 3000 replaces the host's per-guest NIC cap: a new sandbox's CH NIC bucket is
    3000 Mb/s (375000000 B per 1000 ms) on a host without fair sharing, whatever its PT_VM_NET_MBPS."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file)")
    code, me = ctx.req("GET", "/v1/me", timeout=20)[:2]
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    stored = _stored_mbps(ctx, admin, org)
    if not restorable(stored):
        raise Skip(f"org {org} stores vmNetMbps {stored!r}, which the admin PATCH cannot put back ({MIN_MBPS}..{MAX_MBPS}); "
                   "not changing it")
    want = GRANT_MBPS * 1_000_000 // 8
    base, _ = ctx.create()
    with g.EGRESS_LOAD_LOCK:  # the download fills the guest's NIC: no internet fetch is judged beside it
        before = _download_mbps(ctx, base)
    if before is not None:
        ctx.metric("download_mbps_host_cap", before)
    failed = None
    try:
        _patch(ctx, admin, org, {"set": {"vmNetMbps": GRANT_MBPS}})
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create()
        with g.EGRESS_LOAD_LOCK:
            after = _download_mbps(ctx, sid)
        if after is not None:
            ctx.metric("download_mbps_org_cap", after)
        reached, host_mbps, fair, bucket = _host_view(ctx, sid)
        if not reached:
            if g.target_hosts(ctx):
                raise Fail(f"the target names hosts but {sid}'s host could not be read: the NIC limiter is unproven")
            ctx.note("no host access: the NIC limiter could not be read")
            return
        ctx.metric("host_net_mbps_flag", host_mbps or 0)
        ctx.metric("nic_bucket_mbps", round((bucket or 0) * 8 / 1e6, 1))
        if fair:
            if bucket == want:
                raise Fail(f"fair sharing is on but the NIC bucket is the org's {want} B/s: tc no longer owns the rate")
            ctx.note(f"fair sharing active (HTB root on pt-br0): the bucket is the guest budget {bucket}, not the org's")
            return
        if bucket != want:
            raise Fail(f"NIC limiter {bucket} bytes/s, wanted the org's {want} ({GRANT_MBPS} Mb/s) in place of the "
                       f"host's PT_VM_NET_MBPS={host_mbps if host_mbps is not None else 'unset'}")
    except BaseException as e:
        failed = e
        raise
    finally:
        # Back to what was stored before the change (read first: a PATCH whose answer was lost still changed
        # the org). A failed restore fails the check, unless the check already failed: then it is noted.
        try:
            _patch(ctx, admin, org, {"set": {"vmNetMbps": stored}} if stored is not None else {"unset": list(FIELDS)})
        except Exception as e:  # noqa: BLE001 — reported either way
            if failed is None:
                raise Fail(f"could not put org {org}'s vmNetMbps back to {stored!r}: {e}") from e
            ctx.note(f"could not put org {org}'s vmNetMbps back to {stored!r} either: {e}")
