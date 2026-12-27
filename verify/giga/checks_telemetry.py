"""The telemetry store: where an installation has one, this control plane may read it and the process beside it keeps it
current; where it has none, nothing is on.

All read GET /internal/admin/runtime's `telemetry` (apps/api/src/telemetry/store.ts telemetryStatus) with the
operator key. `ready` is the process's own proof, at most 20 minutes old, made against the live store with its read
login: an org sees its own rows in every table and no other org's, a query that names no org is refused, and a
query's own SQL cannot name another. So a store whose row policy was dropped fails here.
"""
import functools
import time
from datetime import datetime, timezone

from checks_agents import _operator_key
from core import Fail, Skip, check


class NoStore(Skip):
    """This installation keeps nothing of its apps, and its answers agree: the control plane says telemetry is off, or
    an app's route answers 404 telemetry_off while /v1/auth/me does not name appsTelemetry."""


def passes_without_store(fn):
    """A check of a feature that reads or writes the telemetry store. Where an installation has no store, that agreeing
    answer is what ships there (the pre-prod lane has none), so the check passes on it and notes that nothing was
    stored or read: a Skip would leave the feature unproven on the lane and fail every release. A store that is there
    and wrong, or answers that disagree, still fail."""
    @functools.wraps(fn)
    def run(ctx):
        try:
            return fn(ctx)
        except NoStore as off:
            if (getattr(getattr(ctx, "t", None), "meta", None) or {}).get("telemetry_write_url_file"):
                raise Fail(f"this target names a store (meta.telemetry_write_url_file), and it answered: {off}") from None
            ctx.note(f"no store: {off}; nothing was stored or read")
            return None
    return run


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
@passes_without_store
def telemetry_store_ready(ctx):
    """A configured telemetry store has its schema and passed its self-test: one org never sees another's rows."""
    t = _telemetry(ctx)
    if not t["on"]:
        raise NoStore("no telemetry store is configured on this target (PT_TELEMETRY_READ_URL)")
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


def _age_s(at):
    return (datetime.now(timezone.utc) - datetime.fromisoformat(str(at).replace("Z", "+00:00"))).total_seconds()


@check("telemetry.process_current", "apps", kind="correctness", cost="light")
@passes_without_store
def telemetry_process_current(ctx):
    """The telemetry process answers, takes rows, and has every signal in the store up to the last five minutes."""
    t = _telemetry(ctx)
    if not t["on"]:
        raise NoStore("no telemetry store is configured on this target (PT_TELEMETRY_READ_URL)")
    if "process" not in t:
        raise Skip("this API is from before the telemetry process")
    if t["process"] is None:
        raise Skip("this target reads a telemetry store and writes to none (PT_TELEMETRY_WRITE_URL)")
    # One that has just started tells how far it is within 20 s, and the control plane asks every 15.
    until = time.time() + 45
    while True:
        p, wrong = t["process"], []
        if p.get("reachable") is not True:
            wrong.append(f"it does not answer (last at {p.get('as_of')})")
        else:
            if p.get("accepting") is not True:
                wrong.append("it takes no rows")
            behind = {k: at for k, at in (p.get("stored_until") or {}).items() if not at or _age_s(at) > 300}
            if behind or not p.get("stored_until"):
                errors = {k: v.get("error") for k, v in (p.get("lanes") or {}).items() if v.get("error")}
                wrong.append(f"stored only up to {behind or 'nobody knows when'}; {errors or 'no error said'}")
        if not wrong:
            break
        if time.time() > until:
            raise Fail("the telemetry process: " + "; ".join(wrong))
        time.sleep(3)
        t = _telemetry(ctx)
    lag = max(_age_s(at) for at in p["stored_until"].values())
    ctx.metric("stored_lag_s", round(lag, 1))
    ctx.metric("waiting_bytes", sum(v["bytes"] for v in p["lanes"].values()) + p["waiting_bytes"])
    ctx.metric("lost_at", {k: at for k, at in p["lost_at"].items() if at})
    return f"every signal is stored up to {lag:.0f} s ago"
