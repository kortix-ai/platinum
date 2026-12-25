"""The request pool's stall overflow switch (db.stall_overflow, apps/api/src/db/acquireDeadline.ts): the
switch reaches the process that serves requests, and requests keep answering whichever way it is set.

With the target's operator key, it reads the switch's row in /internal/admin/config.json (a boolean, off by
default) and the process's own platinum_db_stall_overflow_enabled and platinum_db_stall_overflow_max from
/metrics: the gauge must match the switch within one config refresh, and the cap must be 4. Off production,
it then turns the switch on (the undo is made before the PUT and runs pass or fail), waits for the gauge to say
1, sends a burst of request reads that must all answer 200, puts the switch back (three tries, backing off) and waits
for the gauge to follow. On production it never changes the switch.

The operator key: where the target configures one (meta.admin_key_file: the lane and lane-ns, where the pre-prod gate
and the PR dynamic runs take it, and dev), a missing or empty key file FAILS: nothing it asserts can be read without
it, and request reads alone pass on an API with no switch. Where no key is configured (bench, staging, prod in the
bench's live targets.json, 2026-12-25), it Skips: those targets were never meant to read operator config.

A real stall is not induced here: it is per connection and provider-side, and blocking the lane's request pool
would stall every concurrent check. apps/api/src/db/acquireDeadline.overflow.int.test.ts blocks a real
Postgres connection and proves the routing.
"""
from __future__ import annotations

import os
import re
import time
from concurrent.futures import ThreadPoolExecutor

from core import Fail, Skip, check

KEY = "db.stall_overflow"
CAP = 4              # STALL_OVERFLOW_DB_MAX (apps/api/src/db/poolSize.ts)
SETTLE_S = 60        # app_config refreshes every 20 s on every control-plane node
BURST = 16
RESTORE_TRIES = 3


def _admin(ctx):
    """The target's operator key; None where the target configures none; Fail where it does and the file is gone."""
    p = ctx.t.meta.get("admin_key_file")
    if not p:
        return None
    path = os.path.expanduser(p)
    key = None
    if os.path.exists(path):
        with open(path) as f:
            key = f.read().strip() or None
    if not key:
        raise Fail("meta.admin_key_file is configured for this target but the file is missing or empty: the switch, "
                   "its gauge and its cap cannot be read, and request reads alone pass on an API without the switch")
    return key


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _config_row(ctx, admin):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    for r in b.get("config") or []:
        if isinstance(r, dict) and r.get("key") == KEY:
            return r
    raise Fail(f"{KEY} is not in /internal/admin/config.json: this API has no stall overflow switch")


def _gauges(ctx, admin):
    """(enabled, cap, overflowed) as the process that answers /metrics reports them."""
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else ""
    if code != 200:
        raise Fail(f"GET /metrics -> {code}")
    en = re.search(r"^platinum_db_stall_overflow_enabled (\d+)$", text, re.M)
    cap = re.search(r"^platinum_db_stall_overflow_max (\d+)$", text, re.M)
    ov = re.search(r'^platinum_db_acquire_statements_total\{pool="request",outcome="overflowed"\} (\d+)$', text, re.M)
    if not (en and cap and ov):
        raise Fail("/metrics has no platinum_db_stall_overflow_enabled / _max / acquire_statements_total samples")
    return int(en.group(1)), int(cap.group(1)), int(ov.group(1))


def _await_gauge(ctx, admin, want):
    """Seconds until the process's gauge says want; Fail after SETTLE_S."""
    t0 = time.monotonic()
    while True:
        enabled, cap, _ = _gauges(ctx, admin)
        if cap != CAP:
            raise Fail(f"platinum_db_stall_overflow_max {cap}, wanted {CAP} (the cap counted in the connection budget)")
        if enabled == want:
            return time.monotonic() - t0
        if time.monotonic() - t0 > SETTLE_S:
            raise Fail(f"{KEY} is {bool(want)} in config but the process still reports "
                       f"platinum_db_stall_overflow_enabled {enabled} after {SETTLE_S} s: the switch did not reach it")
        time.sleep(3)


def _burst(ctx):
    """BURST request reads at once; every one must answer 200. Returns the slowest in ms."""
    def one(_):
        c, _, ms = ctx.req("GET", "/v1/sandboxes?limit=1", timeout=60, retry_503=False)
        return c, ms
    with ThreadPoolExecutor(BURST) as ex:
        res = list(ex.map(one, range(BURST)))
    bad = [c for c, _ in res if c != 200]
    if bad:
        raise Fail(f"{len(bad)} of {BURST} request reads answered {sorted(set(bad))}, wanted 200")
    return max(ms for _, ms in res)


@check("db.stall_overflow_switch", "meta", kind="correctness", cost="light")
def stall_overflow_switch(ctx):
    """db.stall_overflow is a boolean the serving process applies within one config refresh, with a cap of 4
    connections; with it on (off production), request reads all answer, and it goes back as it was."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("this target configures no operator key (meta.admin_key_file); the switch is checked on the lane, "
                   "lane-ns and dev, which have one")
    row = _config_row(ctx, admin)
    if row.get("type") != "boolean" or row.get("default") is not False:
        raise Fail(f"{KEY}: type {row.get('type')!r}, default {row.get('default')!r}; wanted a boolean, off by default")
    was = row.get("value") is True
    _await_gauge(ctx, admin, 1 if was else 0)
    ctx.metric("burst_max_ms", round(_burst(ctx)))
    if _is_prod(ctx) or was:
        return
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        last = None
        for attempt in range(RESTORE_TRIES):
            if attempt:
                time.sleep(2 ** attempt)
            try:
                if stored is None:
                    c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{KEY}", timeout=30, retry_503=False,
                                        headers=_as(admin))
                else:
                    c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": stored}, timeout=30,
                                        retry_503=False, headers=_as(admin))
            except Exception as e:  # a dropped connection is retried like a refusal
                c2, b2 = None, e
            if c2 == 200:
                return
            last = f"{c2}: {str(b2)[:160]}"
        raise Fail(f"restoring {KEY} failed {RESTORE_TRIES} times (last {last}); put it back by hand: "
                   f"DELETE /internal/admin/config/{KEY}")

    try:
        code, b, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": True}, timeout=30, retry_503=False,
                             headers=_as(admin))
        if code != 200:
            raise Fail(f"PUT /internal/admin/config/{KEY} true -> {code}: {str(b)[:160]}")
        ctx.metric("settle_on_s", round(_await_gauge(ctx, admin, 1), 1))
        ctx.metric("burst_on_max_ms", round(_burst(ctx)))
        ctx.metric("overflowed_total", _gauges(ctx, admin)[2])
    finally:
        undo()
    ctx.metric("settle_off_s", round(_await_gauge(ctx, admin, 0), 1))
