"""GPU hosts take CPU sandboxes last and never overcommit RAM (apps/api/src/scheduler.ts, noGpuRank and
ramAllocRatioSql).

The check makes plain creates and reads each one's host, then reads every host's RAM limit from the operator's
capacity view. While a host without a GPU can take the create, none may land on a GPU host, and a GPU host's RAM
limit is never above the RAM it has, whatever the fleet's overcommit ratio.

On a target without GPU hosts only the creates are proven: they are placed as before. The check says so in a note and
in the metric gpu_hosts. It needs the operator key (meta.admin_key_file) to see hosts.
"""
from __future__ import annotations

import os

from core import Fail, Skip, check

CREATES = 5


def _admin_get(ctx, admin, path):
    code, b, _ = ctx.req("GET", path, timeout=30, headers={"Authorization": f"Bearer {admin}"})
    rows = b.get("hosts", b.get("rows")) if isinstance(b, dict) else b
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET {path} -> {code}: {str(b)[:160]}")
    return rows


def over_raw_ram(gpu_hosts, capacity_rows):
    """The GPU hosts whose RAM limit is above their raw RAM: [(id, limit, raw)]."""
    return [(r["id"], r["ramLimitMb"], r["ramTotalMb"]) for r in capacity_rows
            if r.get("id") in gpu_hosts and float(r["ramLimitMb"]) > float(r["ramTotalMb"])]


def cpu_host_with_room(gpu_hosts, capacity_rows, cpu, ram_mb):
    """Whether a healthy general-pool host without a GPU has room for the whole run, by a wide margin."""
    return any(r.get("id") not in gpu_hosts and r.get("placementHealthy") and r.get("pool") in (None, "", "general")
               and float(r.get("ramHeadroomMb") or 0) >= 4 * CREATES * ram_mb
               and float(r["cpuTotal"]) - float(r["cpuAllocated"]) >= 4 * CREATES * cpu for r in capacity_rows)


@check("placement.gpu_hosts_last", "placement", kind="correctness", cost="heavy", needs=("fleet",))
def gpu_hosts_last(ctx):
    """Plain creates stay off GPU hosts while a host without a GPU has room, and no GPU host sells more RAM than it has."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        raise Skip("needs the operator key (meta.admin_key_file) to see which host a sandbox is on")
    with open(os.path.expanduser(p)) as f:
        admin = f.read().strip()
    gpu = {h["id"] for h in _admin_get(ctx, admin, "/v1/admin/hosts") if int(h.get("gpu_total") or 0) > 0}
    rows = _admin_get(ctx, admin, "/internal/admin/capacity.json")
    ctx.metric("gpu_hosts", len(gpu))
    body = ctx.create_body(wait=False, skipWarmPool=True)
    room = cpu_host_with_room(gpu, rows, body["cpu"], body["ram_mb"])
    hosts = []
    for _ in range(CREATES):
        ctx.reserve()
        code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
        if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"a plain create -> {code}: {str(b)[:200]}")
        ctx.adopt(b["id"])
        host = b.get("host_id")
        if not host:
            _, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
            host = (got.get("hostId") or got.get("host_id")) if isinstance(got, dict) else None
        if not host:
            raise Fail(f"{b['id']}: neither the create's answer nor GET /v1/sandboxes/<id> names its host")
        hosts.append(host)
    on_gpu = sum(h in gpu for h in hosts)
    ctx.metric("creates_on_gpu_hosts", on_gpu)
    if not gpu:
        return ctx.note("no GPU host on this target: only that plain creates are placed")
    over = over_raw_ram(gpu, rows)
    ctx.metric("gpu_hosts_over_raw_ram", len(over))
    problems = []
    if not room:
        ctx.note("no host without a GPU has room to spare: where the creates land proves nothing here")
    elif on_gpu:
        problems.append(f"{on_gpu} of {CREATES} plain creates landed on a GPU host while a host without one had room")
    if over:
        problems.append("GPU hosts sell more RAM than they have (id, limit MB, raw MB): " + str(over[:3]))
    if problems:
        raise Fail("; ".join(problems))
