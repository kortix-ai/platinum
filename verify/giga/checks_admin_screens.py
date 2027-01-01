"""The admin panel's heaviest screen reads, made the way an operator's browser makes them
(apps/web/app/admin/admin-app.tsx): the templates tab's topology.json, the compute-units
list's sandboxes.json and the inference page's inference.json. Each check asserts the
contract its handler documents (apps/api/src/api/admin.ts, adminInference.ts) and records
each read's wall time. Read-only: GETs with the target's operator credential
(meta.admin_key_file), which is never printed. Safe on prod.

Prod 2026-11-09, before: topology.json 14.5-17.9 s on a first open (5 of 5 cold reads),
1.85 MB of JSON; sandboxes.json 7.5 s on a first load (an exact count of 70,701 live rows);
inference.json 2.1 s on a first load.
"""
from __future__ import annotations

import time

from checks_meta import _admin_key, _http, _json
from core import Fail, Skip, check

TOPOLOGY = "/internal/admin/topology.json"
SANDBOXES = "/internal/admin/sandboxes.json?limit=50&offset=0"
INFERENCE = "/internal/admin/inference.json?hours=24"


def _timed_get(ctx, path, key):
    """(status, parsed JSON or None, wall ms)."""
    t0 = time.perf_counter()
    code, _, body = _http(ctx, "GET", path, key=key)
    return code, _json(body), (time.perf_counter() - t0) * 1000.0


@check("admin.screen_reads", "admin", kind="correctness", cost="light")
def admin_screen_reads(ctx):
    """The templates tab gets its counts and host presence in the shape the panel reads, the
    compute-units page gets a bounded total, and the inference page names the node its live
    breaker and capacity state was read on. Each read's wall time is recorded."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    code, _, _ = _http(ctx, "GET", TOPOLOGY, key=False)
    if code not in (401, 403):
        raise Fail(f"anonymous topology.json -> {code}, wanted a refusal")

    code, topo, first_ms = _timed_get(ctx, TOPOLOGY, admin)
    if code != 200 or not isinstance(topo, dict):
        raise Fail(f"topology.json -> {code}, wanted JSON")
    for host in topo.get("hosts") or []:
        meta = host.get("metadata") or {}
        extra = sorted(set(meta) - {"templatePresence", "warmedTemplates"})
        if extra:
            raise Fail(f"host {host.get('id')} metadata carries {extra}; the templates tab reads only "
                       "templatePresence and warmedTemplates")
        entries = (meta.get("templatePresence") or {}).get("templates") or []
        if any(not (isinstance(e, dict) and e.get("hasRootfs") is True and e.get("name")) for e in entries):
            raise Fail(f"host {host.get('id')} sent a presence entry without a named rootfs")
    templates = topo.get("templates")
    if not isinstance(templates, list):
        raise Fail("topology.json carries no templates list")
    for t in templates:
        if not isinstance(t.get("liveSbx"), int) or not isinstance(t.get("totalSbx"), int) or t["liveSbx"] > t["totalSbx"]:
            raise Fail(f"template {t.get('id')}: liveSbx {t.get('liveSbx')!r} / totalSbx {t.get('totalSbx')!r}, "
                       "wanted integers with live <= lifetime")
    code, _, cached_ms = _timed_get(ctx, TOPOLOGY, admin)
    if code != 200:
        raise Fail(f"second topology.json -> {code}")

    code, page, sandboxes_ms = _timed_get(ctx, SANDBOXES, admin)
    if code != 200 or not isinstance(page, dict) or not isinstance(page.get("rows"), list):
        raise Fail(f"sandboxes.json -> {code}, wanted a paged JSON list")
    if not isinstance(page.get("total_exact"), bool) or not isinstance(page.get("has_more"), bool):
        raise Fail("sandboxes.json must say whether its total is exact (total_exact) and whether a next page exists")
    if len(page["rows"]) > 50 or not isinstance(page.get("total"), int) or page["total"] < len(page["rows"]):
        raise Fail(f"sandboxes.json: {len(page['rows'])} rows against a total of {page.get('total')!r}")

    code, inference, inference_ms = _timed_get(ctx, INFERENCE, admin)
    if code != 200 or not isinstance(inference, dict):
        raise Fail(f"inference.json -> {code}, wanted JSON")
    for part in ("capacity", "breakers"):
        if not isinstance(inference.get(part), dict) or not inference[part].get("node"):
            raise Fail(f"inference.json {part} must name the node it was read on")

    ctx.metric("topology_first_ms", round(first_ms))
    ctx.metric("topology_second_ms", round(cached_ms))
    ctx.metric("topology_templates", len(templates))
    ctx.metric("sandboxes_page_ms", round(sandboxes_ms))
    ctx.metric("inference_ms", round(inference_ms))
