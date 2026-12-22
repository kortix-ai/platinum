"""A sandbox's committed changes go out to the region's other control-plane processes
(flags.sandbox_events_db_wake, apps/api/src/dbWake.ts installSandboxEventsDbWake).

A create served by one process whose host reports to another waited for its 500 ms backstop after the sandbox was
running. With the flag on, each committed sandbox or command change is NOTIFYed (gathered, a few per create) and the
other processes wake their waits. The lane runs one control-plane process, so no create there is served away from its
host's process: this check proves the sending half end to end on the lane's database. With the flag on, creates still
come up and run a command, and the process's own counters (GET /internal/admin/db-wake) show their events went out
through Postgres with no send failing. The receiving half is the integration test in apps/api/src/dbWake.int.test.ts.
"""
from __future__ import annotations

import os
import time

from core import Fail, Skip, check

FLAG = "flags.sandbox_events_db_wake"
CREATES = 3
SETTLE_S = 45  # the flag reaches every process within the config refresh (~20 s)


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


def _snap(ctx, key):
    code, b, _ = ctx.req("GET", "/internal/admin/db-wake", timeout=30, retry_503=False, headers=_as(key))
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("sandboxEvents"), dict):
        raise Fail(f"GET /internal/admin/db-wake -> {code}: {str(b)[:160]}")
    return b


def _flag_was(ctx, key):
    """The flag's value before the check (True or False), as GET /internal/admin/config.json reports it."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(key))
    rows = (b or {}).get("config") if isinstance(b, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}.get(FLAG) is True


def _flag_back(ctx, key, was, tries=3):
    """The flag as it was: on again where it was on (a target that runs with it), else its default (off, no stored
    row). None, or the last error after `tries` tries."""
    last = None
    for i in range(tries):
        if was:
            code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, retry_503=False, headers=_as(key))
        else:
            code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", None, retry_503=False, headers=_as(key))
        if code in (200, 204):
            return None
        last = f"{'PUT' if was else 'DELETE'} /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}"
        time.sleep(2 * (i + 1))
    return last


@check("ops.sandbox_events_db_wake", "lifecycle", kind="correctness", cost="light", serial=True)
def sandbox_events_db_wake(ctx):
    """Flag on: CREATES sandboxes come up and run a command, and their events leave the process as NOTIFYs (keys sent
    grow, no send fails). The flag goes back to what it was after."""
    key = _admin(ctx)
    if not key:
        raise Skip("turning a flag on needs the target's operator credential (meta.admin_key_file)")
    before = _snap(ctx, key)
    was = _flag_was(ctx, key)
    if not before.get("on"):
        raise Skip("this control plane has no cross-process listener (a transaction pooler without PT_DB_LISTEN_URL)")
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, retry_503=False, headers=_as(key))
    if code not in (200, 204):
        raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {code}: {str(b)[:160]}")
    try:
        t_end = time.monotonic() + SETTLE_S
        made = 0
        create_ms = []
        sent0 = before["sandboxEvents"]["keysSent"]
        failed0 = before["stats"].get("sendFailed", 0)
        now = before
        # Until the flag has reached the process (keys start to go out), then CREATES more.
        while True:
            t0 = time.monotonic()
            sid = ctx.create(metadata={"giga_events_db_wake": str(made)})[0]
            create_ms.append(round((time.monotonic() - t0) * 1000))
            try:
                out = ctx.exec(sid, ["sh", "-c", "echo up"], timeout_ms=30000)[0]
                if "up" not in str(out):
                    raise Fail(f"{sid}: the command after the create printed {str(out)[:120]!r}")
            finally:
                ctx.delete(sid)
            made += 1
            now = _snap(ctx, key)
            sending = now["sandboxEvents"]["keysSent"] > sent0
            if sending and made >= CREATES:
                break
            if not sending and time.monotonic() > t_end:
                raise Fail(f"{made} creates in {SETTLE_S} s with {FLAG} on, and no sandbox event went out "
                           f"(keys sent {sent0} -> {now['sandboxEvents']['keysSent']})")
            if made >= CREATES + 20:
                break
        if not sending:
            raise Fail(f"{made} creates with {FLAG} on, and no sandbox event went out "
                       f"(keys sent {sent0} -> {now['sandboxEvents']['keysSent']})")
        keys = now["sandboxEvents"]["keysSent"] - sent0
        failed = now["stats"].get("sendFailed", 0) - failed0
        if failed > 0:
            raise Fail(f"{failed} NOTIFY(s) failed while {made} creates ran with {FLAG} on")
        if not now.get("healthy"):
            raise Fail("the listener does not hear its own pings: the NOTIFYs it sends are not coming back")
        ctx.metric("events_db_wake_creates", made)
        ctx.metric("events_db_wake_keys_sent", keys)
        ctx.metric("events_db_wake_notifies", now["sandboxEvents"]["notifies"] - before["sandboxEvents"]["notifies"])
        ctx.metric("events_db_wake_create_ms_last", create_ms[-1])
    finally:
        err = _flag_back(ctx, key, was)
        if err:
            ctx.note(f"{FLAG} not put back: {err}")
