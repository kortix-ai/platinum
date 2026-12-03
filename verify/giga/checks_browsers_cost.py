"""Browsers: the cost guardrails a user sees.

browsers.cost_contract (light, no browser host): GET /v1/browsers/limits answers the org's
running count against what its pool fits and the live per-GiB prices, the list carries
X-Total-Running with the same count,
and a policy that cannot act (on_expire alone, a duration out of bounds) is refused with 400
before any browser exists.

browsers.cost_guardrails (heavy) walks them on a live API with a browser host: GET /v1/browsers/limits answers the org's running count
against what its pool fits; a create with max_duration_minutes answers expires_at (the start
plus the duration) and the policy; a get carries `usage`, an estimate of running time, bytes
and cost; the limits count the new browser as running; a policy that cannot act is refused
before any browser exists. Then the expiry sweep: a browser made with max_duration_minutes 1
must be paused by the control plane within EXPIRY_WAIT_S, with no call from the check.
"""
import contextlib
import time
import urllib.request
from datetime import datetime, timezone

from checks_browsers import FLAG, FLAG_OPEN_S, _create_running, _operator_key, _set_flag, browsers_on, failure_metric
from core import Fail, Skip, check

# One minute of policy, the sweep's 60 s period, and the stop itself.
EXPIRY_WAIT_S = 240


def _ts(s):
    return datetime.fromisoformat(str(s).replace("Z", "+00:00"))


def _limits(ctx):
    code, b, _ = ctx.req("GET", "/v1/browsers/limits", retry_503=False)
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("running"), int) or not isinstance(b.get("max_running"), int):
        raise Fail(f"GET /v1/browsers/limits -> {code}: {str(b)[:200]}")
    return b


@contextlib.contextmanager
def _namespace_on(ctx):
    """The /v1/browsers namespace on for the check, without waiting for a template (the light check
    makes no browser). Off with an operator credential: on, then back. Off without one: Skip."""
    code, _, _ = ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)
    if code != 404:
        yield
        return
    key = _operator_key(ctx)
    if not key:
        raise Skip("browsers are switched off on this target and it gives no operator credential to switch them on")
    old = _set_flag(ctx, key, True)
    try:
        end = time.monotonic() + FLAG_OPEN_S
        while ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)[0] == 404:
            if time.monotonic() > end:
                raise Fail(f"{FLAG} is on but /v1/browsers still answers 404 after {FLAG_OPEN_S} s")
            time.sleep(2)
        yield
    finally:
        _set_flag(ctx, key, bool(old) if isinstance(old, bool) else False)


def _running_header(ctx):
    """X-Total-Running of GET /v1/browsers (ctx.req returns no headers)."""
    req = urllib.request.Request(ctx.t.api + "/v1/browsers?limit=1",
                                 headers={"Authorization": f"Bearer {ctx.t.key}", "User-Agent": "giga-eval/1"})
    with urllib.request.urlopen(req, timeout=30) as r:
        r.read()
        return r.headers.get("X-Total-Running")


@check("browsers.cost_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_cost_contract(ctx):
    with _namespace_on(ctx), failure_metric(ctx):
        lim = _limits(ctx)
        size = lim.get("browser_size") or {}
        if size != {"cpu": 2, "ram_mb": 2048, "disk_gb": 10}:
            raise Fail(f"limits.browser_size = {size!r}")
        pool = lim.get("pool") or {}
        for k in ("cpu", "ram_mb", "disk_gb"):
            if not isinstance((pool.get(k) or {}).get("cap"), int) or pool[k]["cap"] < 1:
                raise Fail(f"limits.pool.{k} = {pool.get(k)!r}")
        if lim.get("max_duration_minutes_max") != 10080 or not isinstance(lim.get("default_idle_timeout_minutes"), int):
            raise Fail(f"limits = {lim}")
        # The live per-GiB prices the New Browser panel shows (pricing.* config, dollars).
        prices = lim.get("prices") or {}
        for k in ("residential_gib_usd", "egress_gib_usd"):
            v = prices.get(k)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0:
                raise Fail(f"limits.prices.{k} = {v!r}")
        want = lim["max_running"]
        if want != min(pool["cpu"]["cap"] // 2, pool["ram_mb"]["cap"] // 2048, pool["disk_gb"]["cap"] // 10):
            raise Fail(f"max_running {want} is not what the pool fits: {pool}")
        header = _running_header(ctx)
        if header is None or not header.isdigit() or int(header) != lim["running"]:
            raise Fail(f"X-Total-Running = {header!r}, limits.running = {lim['running']}")
        ctx.metric("browsers_running", lim["running"])
        ctx.metric("browsers_max_running", want)
        code, before, _ = ctx.req("GET", "/v1/browsers?limit=1")
        total = before.get("total") if isinstance(before, dict) else None
        for body in ({"on_expire": "delete"}, {"max_duration_minutes": 0}, {"max_duration_minutes": 10081},
                     {"max_duration_minutes": 5, "on_expire": "stop"}):
            code, b, _ = ctx.req("POST", "/v1/browsers", body, retry_503=False)
            if code != 400 or not isinstance(b, dict) or b.get("code") != "bad_request":
                raise Fail(f"create {body} -> {code}, wanted 400 bad_request: {str(b)[:160]}")
        code, after, _ = ctx.req("GET", "/v1/browsers?limit=1")
        if isinstance(after, dict) and after.get("total") != total:
            raise Fail(f"a refused create made a browser: total {total} -> {after.get('total')}")


@check("browsers.cost_guardrails", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_cost_guardrails(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        before = _limits(ctx)
        if before["max_running"] < 1:
            raise Fail(f"limits say no browser fits the pool: {before}")
        ctx.metric("browsers_max_running", before["max_running"])

        # Refused before anything is made: on_expire alone, and a duration out of bounds.
        for body in ({"on_expire": "delete"}, {"max_duration_minutes": 0}, {"max_duration_minutes": 10081}):
            code, b, _ = ctx.req("POST", "/v1/browsers", body, retry_503=False)
            if code != 400:
                raise Fail(f"create {body} -> {code}, wanted 400: {str(b)[:160]}")

        bid, sid, _ = _create_running(ctx, {"max_duration_minutes": 30})
        try:
            code, got, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            if code != 200 or not isinstance(got, dict):
                raise Fail(f"GET /v1/browsers/{bid} -> {code}: {str(got)[:160]}")
            if got.get("max_duration_minutes") != 30 or got.get("on_expire") != "pause" or not got.get("expires_at"):
                raise Fail(f"policy on the read: {({k: got.get(k) for k in ('max_duration_minutes', 'on_expire', 'expires_at')})}")
            left_s = (_ts(got["expires_at"]) - datetime.now(timezone.utc)).total_seconds()
            if not 25 * 60 <= left_s <= 31 * 60:
                raise Fail(f"expires_at {got['expires_at']} is {left_s:.0f} s away, wanted about 1800")
            u = got.get("usage")
            if not isinstance(u, dict) or u.get("estimate") is not True:
                raise Fail(f"a get carries no usage estimate: {str(u)[:160]}")
            for k in ("running_seconds", "egress_bytes", "residential_bytes", "estimated_cost_usd"):
                if not isinstance(u.get(k), (int, float)) or u[k] < 0:
                    raise Fail(f"usage.{k} = {u.get(k)!r}")
            if set(u.get("breakdown_usd") or {}) != {"compute", "storage", "requests", "egress", "residential"}:
                raise Fail(f"usage.breakdown_usd = {u.get('breakdown_usd')!r}")
            ctx.metric("usage_estimated_cost_usd", u["estimated_cost_usd"])
            after = _limits(ctx)
            if after["running"] < 1:
                raise Fail(f"limits count no running browser beside {bid}: {after}")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{bid}")

        # The sweep: nothing but the control plane pauses this one.
        bid, sid, _ = _create_running(ctx, {"max_duration_minutes": 1})
        try:
            t0 = time.monotonic()
            status = "running"
            while time.monotonic() - t0 < EXPIRY_WAIT_S:
                time.sleep(10)
                code, got, _ = ctx.req("GET", f"/v1/browsers/{bid}")
                status = got.get("status") if isinstance(got, dict) else f"http {code}"
                if status in ("pausing", "paused"):
                    break
            if status not in ("pausing", "paused"):
                raise Fail(f"a browser with max_duration_minutes 1 is still {status} after {EXPIRY_WAIT_S} s")
            ctx.time("browser_expiry_pause", (time.monotonic() - t0) * 1000)
        finally:
            ctx.req("DELETE", f"/v1/browsers/{bid}")
