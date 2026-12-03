"""Sold vs used per host (apps/api/src/hostUsage.ts, /internal/admin/host-usage.json), read the
way the admin overview's "sold vs used" panel reads it. The control plane samples every
heartbeating host every 5 minutes (capacitySampler.ts sampleHostUtil); this check asserts that
the target has recent samples, that every number is physically possible, and that the window
argument is refused outside 1..2160 hours. Read-only: GETs with the target's operator
credential (meta.admin_key_file), which is never printed. Safe on prod.
"""
from __future__ import annotations

import time

from checks_meta import _admin_key, _http, _json
from core import Fail, Skip, check

USAGE = "/internal/admin/host-usage.json?hours=24"


def _host_problem(h):
    """The first impossible value in one host row, or None."""
    for k in ("ram_physical_mb", "ram_sold_mb", "vm_used_mb", "vm_declared_mb", "cpu_advertised", "cpu_sold",
              "running", "stopped", "vm_sampled"):
        if not isinstance(h.get(k), (int, float)) or h[k] < 0:
            return f"{k}={h.get(k)!r}"
    if h["ram_physical_mb"] <= 0:
        return "ram_physical_mb is 0"
    # A guest cannot hold more than the host has (memory.current counts its page cache too).
    if h["vm_used_mb"] > h["ram_physical_mb"]:
        return f"vm_used_mb {h['vm_used_mb']} > physical {h['ram_physical_mb']}"
    if h.get("free_page_reporting") not in (None, "off", "root", "all"):
        return f"free_page_reporting={h.get('free_page_reporting')!r}"
    if h["vm_sampled"] > h["running"]:
        return f"vm_sampled {h['vm_sampled']} > running {h['running']}"
    for k in ("residency", "residency_p50", "residency_p90", "residency_max"):
        v = h.get(k)
        # memory.current may exceed the declared RAM by the VMM's own overhead, never by 2x.
        if v is not None and not (0 <= v <= 2):
            return f"{k}={v!r}"
    for k in ("mem_used_pct", "slice_pct", "cpu_used_pct"):
        v = h.get(k)
        if v is not None and not (0 <= v <= 1000):
            return f"{k}={v!r}"
    return None


@check("admin.host_usage", "admin", kind="correctness", cost="light")
def admin_host_usage(ctx):
    """Every live host has a sample from the last 15 minutes with physically possible values, each
    pool has a series and a summary, and a window outside 1..2160 hours is refused with 400."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    code, _, _ = _http(ctx, "GET", USAGE, key=False)
    if code not in (401, 403):
        raise Fail(f"anonymous host-usage.json -> {code}, wanted a refusal")
    for bad in ("0", "2161", "x"):
        code, _, body = _http(ctx, "GET", f"/internal/admin/host-usage.json?hours={bad}", key=admin)
        if code != 400 or (_json(body) or {}).get("code") != "invalid_request":
            raise Fail(f"hours={bad} -> {code}, wanted 400 invalid_request")

    t0 = time.perf_counter()
    code, _, body = _http(ctx, "GET", USAGE, key=admin)
    ms = (time.perf_counter() - t0) * 1000.0
    usage = _json(body)
    if code != 200 or not isinstance(usage, dict):
        raise Fail(f"host-usage.json -> {code}, wanted JSON")
    if usage.get("step_seconds") != 300 or not isinstance(usage.get("thresholds"), dict):
        raise Fail(f"24 h window: step_seconds {usage.get('step_seconds')!r}, wanted 300, and the refuse thresholds")
    hosts, pools = usage.get("hosts"), usage.get("pools")
    if not isinstance(hosts, list) or not isinstance(pools, list):
        raise Fail("host-usage.json carries no hosts or pools list")
    if not hosts:
        # The planner samples every 5 minutes on the leader; a control plane that has run for
        # 15 minutes with heartbeating hosts and still has no row is the bug this check is for.
        raise Fail("no host has a usage sample from the last 15 minutes")
    for h in hosts:
        why = _host_problem(h)
        if why:
            raise Fail(f"host {h.get('host_id')}: {why}")
    keys = {(h["region"], h["pool"]) for h in hosts}
    by_key = {(p.get("region"), p.get("pool")): p for p in pools}
    for k in keys:
        p = by_key.get(k)
        if not p or not p.get("series") or not isinstance(p.get("summary"), dict):
            raise Fail(f"pool {k} has hosts sampled now but no series or summary")
        if not isinstance(p["summary"].get("configured_ram_ratio"), (int, float)):
            raise Fail(f"pool {k} summary has no configured_ram_ratio")

    sold = sum(h["ram_sold_mb"] for h in hosts)
    used = sum(h["vm_used_mb"] for h in hosts)
    physical = sum(h["ram_physical_mb"] for h in hosts)
    ctx.metric("host_usage_ms", round(ms))
    ctx.metric("host_usage_hosts", len(hosts))
    ctx.metric("ram_sold_pct_of_physical", round(100.0 * sold / physical, 1))
    ctx.metric("ram_resident_pct_of_sold", round(100.0 * used / sold, 1) if sold else 0.0)
