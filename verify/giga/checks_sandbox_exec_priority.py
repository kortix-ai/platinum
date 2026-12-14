"""A sandbox's first commands after a restore outrank the host's background work while they run
(flags.restore_exec_priority, org override `restoreExecPriority`; hosts/host-agent exec_priority.go).

A burst of creates restores dozens of VMs on a host at once and its CPU runs out. On Prod us-east (c100 burst,
2026-12-14 19:04Z) us-node1 (32 cores) and the OVH host (16) were 95-99% busy for the burst's middle 1.2 s, and a
sandbox's first command took 400-900 ms where it takes ~100 ms on an idle host: its vCPU was runnable but waiting behind
the other VMs' restores and memory prefaults (schedstat run-queue wait 247 ms of a 515 ms command at the mean on
us-node1). With the org's restoreExecPriority on, for the first 10 s after a restore resumes the guest, each RPC the
control plane relays to it raises the VM scope's cpu.weight tenfold while it runs and puts it back when it answers.

sandbox.first_exec_priority turns the org's `restoreExecPriority` override on with the target's operator credential
(put back as it was after), then makes ROUNDS sandboxes from the target's template and runs a command in each the
moment its create answers, and a second one after it. When the target's template boots cold (its first create logs
no restoreClone TOTAL line), the rounds use browsers instead (console_events, which no warm-pool bucket serves, so
each is a restore_clone), the command run in the browser's sandbox. Each create that was a restore (its host logged a
restoreClone TOTAL line for it) must have logged an exec-priority line: the scope's weight raised by the agent's
factor while the command ran, and put back (restored=yes) when it answered or its window closed. The line is what
tells the setting on from off (off, the control plane sends no execPriority and the agent logs none); the commands'
times are reported (first_exec, second_exec), not judged: a target with idle hosts runs them as fast either way.
No operator credential: Skip (the setting is per org and off by default). No host access, or no create a restore:
the commands are measured and timed, then Skip, as nothing else tells the setting on from off.
"""
import os
import re
import shlex
import time

import contextlib

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check

FIELD = "restoreExecPriority"
ROUNDS = 3
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
LINE_WAIT_S = 20  # the agent writes the line when the RPC answers; the journal may lag it
FACTOR = 10  # exec_priority.go execPriorityFactor
WEIGHT_MAX = 10000  # cgroup v2's highest cpu.weight
LINE = re.compile(r"(sbx_[0-9A-Za-z]+) exec-priority weight=(\d+)->(\d+) held=(\d+)ms end=(\S+) restored=(\S+)")
RESTORE = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
# The agent's lines when a window or a boost did not go on (exec_priority.go): reported in a failure.
REFUSED = re.compile(r"(sbx_[0-9A-Za-z]+) exec-priority not (?:granted|applied): (.*)")
READ_OK = "__journal_read__"
_sleep = time.sleep  # a seam for the offline run (test_sandbox_exec_priority.py)


def parse_host(out, sid):
    """(was a restore, [(orig, boosted, held ms, end, restored), ...], [why a window or boost did not go on]) for sid
    from its host's journal lines."""
    restored, boosts, refused = False, [], []
    for line in (out or "").splitlines():
        m = RESTORE.search(line)
        if m and m.group(1) == sid:
            restored = True
        m = LINE.search(line)
        if m and m.group(1) == sid:
            boosts.append((int(m.group(2)), int(m.group(3)), int(m.group(4)), m.group(5), m.group(6)))
        m = REFUSED.search(line)
        if m and m.group(1) == sid:
            refused.append(m.group(2)[:160])
    return restored, boosts, refused


def boost_verdict(boosts, refused=()):
    """What is wrong with a restored sandbox's exec-priority lines, or None."""
    if not boosts:
        if refused:
            return f"its host-agent did not boost it: {'; '.join(refused)}"
        return "its host-agent logged no exec-priority line while its commands ran (an agent without exec_priority.go?)"
    for orig, boosted, _held, end, restored in boosts:
        if boosted != min(orig * FACTOR, WEIGHT_MAX) or boosted <= orig:
            return f"its scope's weight went {orig}->{boosted} (want {orig}->{min(orig * FACTOR, WEIGHT_MAX)})"
        if end not in ("answered", "window") or restored != "yes":
            return f"the boost ended by {end} and was put back: {restored} (want answered or window, yes)"
    return None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _host_lines(ctx, sid):
    """sid's restoreClone TOTAL and exec-priority lines from its host's agent journal; raises Skip without host access
    or when the journal could not be read (ssh or sudo refused), so an unread journal never reads as a cold boot."""
    pat = shlex.quote(f"{sid} (restoreClone TOTAL=|exec-priority )")
    out = g.host_ssh("J=$(sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat) && "
                     f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -E {pat} || true", timeout=60, ctx=ctx, sid=sid) or ""
    if READ_OK not in out:
        raise Skip(f"{sid}'s host-agent journal was not read (ssh or sudo refused: {out.strip()[:120]!r})")
    return out


def _browser(ctx, n):
    """(sandbox id, browser id) of a fresh browser: console_events, so no warm-pool bucket serves it."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-exec-priority-{n}", "console_events": True},
                         timeout=240, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running" or not b.get("sandbox_id"):
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    return b["sandbox_id"], b["id"]


@check("sandbox.first_exec_priority", "sandbox", kind="correctness", cost="heavy", serial=True)
def sandbox_first_exec_priority(ctx):
    """With the org's exec priority on, a restored sandbox's first commands run with its scope's cpu.weight raised
    tenfold while they run, put back when they answer; the commands' times are reported."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): restoreExecPriority is per org and off by default")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    old, put_back, host_note = None, None, None
    firsts, seconds, restores, seen, mode, rounds = [], [], 0, [], "sandbox", 0
    stack = contextlib.ExitStack()
    try:
        patched = _patch(ctx, admin, org, {"set": {FIELD: True}})
        old = patched.get("old") or {}
        _sleep(SETTLE_S)
        while restores < ROUNDS and rounds < ROUNDS + 1:
            rounds += 1
            bid = None
            if mode == "sandbox":
                sid, _ms = ctx.create()
            else:
                sid, bid = _browser(ctx, rounds)
            try:
                _, _, first = ctx.exec(sid, ["true"])
                _, _, second = ctx.exec(sid, ["true"])
                firsts.append(round(first))
                seconds.append(round(second))
                ctx.time("first_exec", first)
                ctx.time("second_exec", second)
                if host_note is not None:
                    continue
                try:
                    deadline = time.monotonic() + LINE_WAIT_S
                    while True:
                        was_restore, boosts, refused = parse_host(_host_lines(ctx, sid), sid)
                        if not was_restore or boosts or time.monotonic() >= deadline:
                            break
                        _sleep(2)
                except Skip as e:
                    host_note = str(e)
                    break
            finally:
                if bid:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            if not was_restore:
                if mode == "sandbox":
                    ctx.note(f"{sid} booted cold (no restoreClone TOTAL line): the rounds use browsers")
                    stack.enter_context(browsers_on(ctx))
                    mode = "browser"
                continue
            restores += 1
            bad = boost_verdict(boosts, refused)
            if bad:
                raise Fail(f"{sid}: {bad}")
            seen.extend({"weight": f"{b[0]}->{b[1]}", "held_ms": b[2], "end": b[3], "via": mode} for b in boosts)
            for b in boosts:
                ctx.time("exec_priority_held", b[2])
    finally:
        stack.close()
        if isinstance(old, dict):
            try:
                if isinstance(old.get(FIELD), bool):
                    _patch(ctx, admin, org, {"set": {FIELD: old[FIELD]}})
                else:
                    _patch(ctx, admin, org, {"unset": [FIELD]})
            except Fail as e:  # an error already on its way is the one to report
                ctx.note(f"{FIELD} was not put back: {e}")
                put_back = e
    if put_back:
        raise Fail(f"{FIELD} was left on for {org}: {put_back}")
    if host_note:
        raise Skip(f"commands measured (first {firsts}, second {seconds} ms), but the host side was not read ({host_note}): "
                   "without the agent's line the setting on cannot be told from off")
    if not restores:
        raise Skip(f"commands measured (first {firsts}, second {seconds} ms), but none of the {rounds} creates was a restore "
                   "(no restoreClone TOTAL line): exec priority applies to restores only")
    return {"first_exec_ms": firsts, "second_exec_ms": seconds, "restores": restores, "boosts": seen}
