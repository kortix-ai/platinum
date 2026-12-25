"""A control-plane process that is not the region leader resolves warm snapshots too
(flags.snapshot_resolve_followers, apps/api/src/seedBaker.ts startSnapshotResolveFollower).

A create restores only when its process holds the template's warm-snapshot config, and only the region leader's
baker filled those configs: every other process (a second CP node, the new colour of a blue-green swap) cold-booted
every create. With the flag on, such a process reads the same configs every 5 s, read-only, and its loop stops for
good once the process leads (the baker takes over; the two never both write them).

The lane runs one control-plane process, the leader, so no create there is served by a follower. This check proves
what each process that answers shows through GET /internal/admin/snapshot-resolve, with the flag on: a leader bakes
and runs no follower loop beside it; a follower (a target with more than one process) runs the loop and its passes
advance with no error. A create with the flag on still comes up and runs a command. The follower's own restores are
the integration test in apps/api/src/seedBaker.followerResolve.int.test.ts.
"""
from __future__ import annotations

import os
import time

from core import Fail, Skip, check

FLAG = "flags.snapshot_resolve_followers"
ROUTE = "/internal/admin/snapshot-resolve"
SETTLE_S = 60   # the flag reaches every process within the config refresh (~20 s)
WATCH_S = 16    # three follower ticks (5 s each)
POLL_S = 2


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


def _snap(ctx, key):
    code, b, _ = ctx.req("GET", ROUTE, timeout=30, retry_503=False, headers=_as(key))
    if code == 404:
        raise Fail(f"GET {ROUTE} -> 404: this control plane predates the follower resolve loop")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("follower"), dict) or not isinstance(b.get("resolved"), dict):
        raise Fail(f"GET {ROUTE} -> {code}: {str(b)[:160]}")
    return b


def _flag_was(ctx, key):
    """The flag's value before the check (True or False), as GET /internal/admin/config.json reports it."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(key))
    rows = (b or {}).get("config") if isinstance(b, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}.get(FLAG) is True


def _flag_back(ctx, key, was, tries=3):
    """The flag as it was: on again where it was on, else its default (off, no stored row). None, or the last error."""
    last = None
    for i in range(tries):
        if was:
            code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, retry_503=False, headers=_as(key))
        else:
            code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", None, retry_503=False, headers=_as(key))
        if code in (200, 204, 404):
            return None
        last = f"{'PUT' if was else 'DELETE'} /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}"
        time.sleep(2 * (i + 1))
    return last


def _judge(seen):
    """seen: pid -> [answers in order]. Raises Fail on a process that breaks the contract; returns (leaders, followers)."""
    leaders, followers = [], []
    for pid, answers in seen.items():
        last = answers[-1]
        f = last["follower"]
        if f.get("stoppedBecause") == "shutdown":
            continue  # a colour draining out of a deploy: it serves what it has, and resolves no more
        if last.get("leader") or last.get("baking"):
            leaders.append(pid)
            if f.get("running"):
                raise Fail(f"pid {pid} leads (baking={last.get('baking')}) and its follower resolve loop still runs: "
                           "the baker and the follower loop must never both write the configs")
            if not last.get("baking"):
                raise Fail(f"pid {pid} holds the region lease and does not bake")
            continue
        followers.append(pid)
        if not f.get("running"):
            raise Fail(f"pid {pid} is a follower with {FLAG} on and its resolve loop is not running "
                       f"(stopped: {f.get('stoppedBecause')})")
        first = answers[0]["follower"]
        if f.get("failures", 0) > first.get("failures", 0) and f.get("lastError"):
            raise Fail(f"pid {pid}: follower resolve passes failing: {f.get('lastError')}")
        if len(answers) > 1 and f.get("passes", 0) <= first.get("passes", 0):
            raise Fail(f"pid {pid}: follower resolve passes did not advance in {WATCH_S} s "
                       f"({first.get('passes')} -> {f.get('passes')})")
    return leaders, followers


@check("ops.snapshot_resolve_followers", "lifecycle", kind="correctness", cost="light", serial=True)
def snapshot_resolve_followers(ctx):
    """Flag on: every process that answers GET /internal/admin/snapshot-resolve keeps the contract (a leader bakes
    with no follower loop; a follower's loop runs and its passes advance), and a create runs a command. The flag goes
    back to what it was after."""
    key = _admin(ctx)
    if not key:
        raise Skip("turning a flag on needs the target's operator credential (meta.admin_key_file)")
    _snap(ctx, key)
    was = _flag_was(ctx, key)
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, retry_503=False, headers=_as(key))
    if code not in (200, 204):
        raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {code}: {str(b)[:160]}")
    try:
        # Until the flag has reached the process that answers.
        t_end = time.monotonic() + SETTLE_S
        while True:
            s = _snap(ctx, key)
            if s.get("flag") is True:
                break
            if time.monotonic() > t_end:
                raise Fail(f"{FLAG} still off in pid {s.get('pid')} {SETTLE_S} s after it was turned on")
            time.sleep(POLL_S)
        # Every answer for WATCH_S, by process: a follower's passes advance on its 5 s tick.
        seen = {}
        t_end = time.monotonic() + WATCH_S
        while True:
            s = _snap(ctx, key)
            seen.setdefault(s.get("pid"), []).append(s)
            if time.monotonic() > t_end:
                break
            time.sleep(POLL_S)
        leaders, followers = _judge(seen)
        sid = ctx.create(metadata={"giga_snapshot_resolve": "1"})[0]
        try:
            out = ctx.exec(sid, ["sh", "-c", "echo up"], timeout_ms=30000)[0]
            if "up" not in str(out):
                raise Fail(f"{sid}: the command after the create printed {str(out)[:120]!r}")
        finally:
            ctx.delete(sid)
        last = [a[-1] for a in seen.values()]
        ctx.metric("snapshot_resolve_processes", len(seen))
        ctx.metric("snapshot_resolve_leaders", len(leaders))
        ctx.metric("snapshot_resolve_followers", len(followers))
        ctx.metric("snapshot_resolve_stateful_max", max(a["resolved"].get("stateful", 0) for a in last))
        ctx.metric("snapshot_resolve_follower_passes", sum(seen[p][-1]["follower"].get("passes", 0) for p in followers))
    finally:
        err = _flag_back(ctx, key, was)
        if err:
            ctx.note(f"{FLAG} not put back: {err}")
