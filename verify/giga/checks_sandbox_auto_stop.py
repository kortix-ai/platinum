"""A sandbox's idle timer changed in place (auto_stop_minutes on PATCH /v1/sandboxes/:id, shown back as
autoStopMinutes): PTXP keeps a user's primary machine on with 0 (ptxp/CONTEXT.md "Idle", 2026-12-12)."""
from __future__ import annotations

from core import Fail, check


@check("lifecycle.patch_auto_stop", "lifecycle", kind="correctness", cost="light")
def patch_auto_stop(ctx):
    """Create with auto_stop_minutes 60. PATCH auto_stop_minutes 0 answers 200 with autoStopMinutes 0, and
    GET shows 0 (never stopped for idleness). An out-of-range value (43201) is a 400 invalid_auto_stop and
    leaves 0 in place. The name is untouched throughout."""
    sid, _ = ctx.create(wait=False, auto_stop_minutes=60)
    code, g, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 200 or not isinstance(g, dict) or g.get("autoStopMinutes") != 60:
        raise Fail(f"GET {sid} after a create with auto_stop_minutes=60 -> {code}: autoStopMinutes={g.get('autoStopMinutes') if isinstance(g, dict) else g!r}")
    name = g.get("name")

    code, p, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}", {"auto_stop_minutes": 0}, timeout=30)
    if code != 200 or not isinstance(p, dict) or p.get("autoStopMinutes") != 0:
        raise Fail(f"PATCH auto_stop_minutes=0 -> {code}: {str(p)[:200]}")

    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}", {"auto_stop_minutes": 43201}, timeout=30, retry_503=False)
    if code != 400 or not isinstance(b, dict) or b.get("code") != "invalid_auto_stop":
        raise Fail(f"PATCH auto_stop_minutes=43201 -> {code} {str(b)[:200]}, wanted 400 invalid_auto_stop")

    code, g, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 200 or not isinstance(g, dict):
        raise Fail(f"GET {sid} -> {code}: {str(g)[:160]}")
    if g.get("autoStopMinutes") != 0:
        raise Fail(f"{sid}: GET autoStopMinutes={g.get('autoStopMinutes')!r} after PATCH 0 and a refused PATCH (wanted 0)")
    if g.get("name") != name:
        raise Fail(f"{sid}: name {name!r} became {g.get('name')!r}; PATCH auto_stop_minutes must not touch it")
