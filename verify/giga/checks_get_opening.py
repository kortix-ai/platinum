"""GET's request-local opening must not cache a previous sandbox state or env values."""
from __future__ import annotations

import gutil as g
from core import Fail, check


@check("lifecycle.get_opening_fresh_and_private", "lifecycle")
def get_opening_fresh_and_private(ctx):
    """Repeated GETs preserve annotations, reflect rename/stop, and never disclose env values."""
    sid, _ = ctx.create()
    path = f"/v1/sandboxes/{sid}"
    marker = f"giga-private-{ctx.run_id}"
    name = f"giga-get-{ctx.run_id[-12:]}"
    code, body, _ = ctx.req("PATCH", path + "/env", {"env": {"GIGA_GET_PRIVATE": marker}})
    if code != 200:
        raise Fail(f"env patch -> {code}: {str(body)[:160]}")
    code, body, _ = ctx.req("PATCH", path, {"name": name})
    if code != 200:
        raise Fail(f"rename -> {code}: {str(body)[:160]}")

    def read(expected_state):
        code, body, ms = ctx.req("GET", path)
        ctx.time("get_opening_read", ms)
        if code != 200 or not isinstance(body, dict) or body.get("id") != sid:
            raise Fail(f"GET -> {code}: {str(body)[:160]}")
        if body.get("state") != expected_state or body.get("name") != name:
            raise Fail(f"stale GET: state={body.get('state')} name={body.get('name')}")
        if marker in str(body) or "envVars" in body or "env_vars" in body:
            raise Fail("GET disclosed an env value")
        if "GIGA_GET_PRIVATE" not in (body.get("env_var_keys") or []):
            raise Fail("GET omitted the env key name")
        missing = [k for k in ("root_disk", "work_disk", "home_disk", "scratch_disk", "live_resize", "templateName") if k not in body]
        if missing:
            raise Fail(f"GET omitted annotations: {missing}")

    for _ in range(3):
        read("running")
    g.stop(ctx, sid)
    for _ in range(3):
        read("stopped")
    ctx.metric("get_reads_verified", 6)
