"""The telemetry store: where an installation has one, this control plane may read it; where it has none, nothing is on.

Both read GET /internal/admin/runtime's `telemetry` (apps/api/src/telemetry/store.ts telemetryStatus) with the
operator key. `ready` is the process's own proof, at most 20 minutes old, made against the live store with its read
login: an org sees its own rows in every table and no other org's, a query that names no org is refused, and a
query's own SQL cannot name another. So a store whose row policy was dropped fails here.
"""
from checks_agents import _operator_key
from core import Fail, Skip, check


def _telemetry(ctx):
    key = _operator_key(ctx)
    if not key:
        raise Skip("no operator key (meta.admin_key_file) to read the process's telemetry status")
    code, b, _ = ctx.req("GET", "/internal/admin/runtime", timeout=20, headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/runtime -> {code}: {str(b)[:160]}")
    t = b.get("telemetry")
    if t is None:
        raise Skip(f"this API ({getattr(ctx.t, 'version', '') or 'unknown release'}) is from before the telemetry store")
    if not isinstance(t, dict) or not isinstance(t.get("on"), bool):
        raise Fail(f"telemetry in /internal/admin/runtime has no on/off: {str(t)[:160]}")
    return t


@check("telemetry.store_ready", "apps", kind="correctness", cost="light")
def telemetry_store_ready(ctx):
    """A configured telemetry store has its schema and passed its self-test: one org never sees another's rows."""
    t = _telemetry(ctx)
    if not t["on"]:
        raise Skip("no telemetry store is configured on this target (PT_TELEMETRY_READ_URL)")
    ctx.metric("schema", t.get("schema"))
    ctx.metric("region", t.get("region"))
    ctx.metric("tested_at", t.get("tested_at"))
    if t.get("ready") is not True:
        raise Fail(f"the telemetry store may not be read: {t.get('reason')} (tested {t.get('tested_at')})")
    if not isinstance(t.get("schema"), int) or t["schema"] < 1:
        raise Fail(f"the telemetry store is ready without a schema version: {t}")
    return f"schema {t['schema']}, self-test passed at {t.get('tested_at')}"


@check("telemetry.off_without_store", "apps", kind="correctness", cost="light")
def telemetry_off_without_store(ctx):
    """Without a store configured the control plane says off and nothing else: no proof, no schema, no fault."""
    t = _telemetry(ctx)
    if t["on"]:
        raise Skip("a telemetry store is configured on this target: telemetry.store_ready judges it")
    if t != {"on": False}:
        raise Fail(f"telemetry is off but says more than that: {t}")
    return "no store configured; telemetry is off"
