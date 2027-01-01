"""A restored sandbox's in-guest upkeep (the /tmp migration and the guest baseline) starts a second after the restore,
past the create's first command (flags.restore_defer_guest_chores, org override `restoreDeferGuestChores`;
hosts/host-agent guest_chores.go).

Once a restore is done the host starts the guest's clock sync, network keepalive, /tmp migration and baseline at once.
The last two are shell scripts of a dozen or more processes, and they run beside the sandbox's first command, inside
the same CPU quota. On Prod us-east (c100 burst, 2026-12-16) the first command answered ~355 ms after the restore and
the baseline ~470-490 ms (p95 ~800 ms); commands whose baseline was done early took a p50 163-182 ms, the others
393-400 ms. With the org's restoreDeferGuestChores on, the clock sync and the keepalive still start at once and the
other two start guestChoresDelay (1 s) later, or never when the sandbox is torn down first.

sandbox.restore_defers_guest_chores turns the org's override on with the target's operator credential (put back as it
was after), makes ROUNDS sandboxes from the target's template and runs a command in each the moment its create answers,
and a second one after it. When the target's template boots cold (its first create logs no restoreClone TOTAL line),
the rounds use browsers instead (console_events, which no warm-pool bucket serves, so each is a restore_clone). Each
create that was a restore must have logged `guest-chores deferred=<the agent's delay>ms`, then `guest-chores started
after=<at least that>ms` (or `dropped`, torn down first). The lines are what tell the setting on from off (off, the
control plane sends no deferChores and the agent logs none); the commands' times are reported (first_exec,
second_exec), not judged: a target with idle hosts runs them as fast either way. No operator credential: Skip (the
setting is per org and off by default). No host access, or no create a restore: the commands are measured, then Skip.
"""
import contextlib
import os
import re
import shlex
import time

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check

FIELD = "restoreDeferGuestChores"
ROUNDS = 3
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
LINE_WAIT_S = 20  # the started line comes guestChoresDelay after the restore; the journal may lag it
DELAY_MS = 1000  # guest_chores.go guestChoresDelay
RESTORE = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
DEFERRED = re.compile(r"(sbx_[0-9A-Za-z]+) guest-chores deferred=(\d+)ms")
ENDED = re.compile(r"(sbx_[0-9A-Za-z]+) guest-chores (started|dropped) after=(\d+)ms")
READ_OK = "__journal_read__"
_sleep = time.sleep  # a seam for the offline run (test_sandbox_defer_chores.py)


def parse_host(out, sid):
    """(was a restore, [deferred ms, ...], [(started|dropped, after ms), ...]) for sid from its host's journal lines."""
    restored, deferred, ended = False, [], []
    for line in (out or "").splitlines():
        m = RESTORE.search(line)
        if m and m.group(1) == sid:
            restored = True
        m = DEFERRED.search(line)
        if m and m.group(1) == sid:
            deferred.append(int(m.group(2)))
        m = ENDED.search(line)
        if m and m.group(1) == sid:
            ended.append((m.group(2), int(m.group(3))))
    return restored, deferred, ended


def chores_verdict(deferred, ended):
    """What is wrong with a restored sandbox's guest-chores lines, read after the caller's wait, or None. The sandbox
    is alive while the check reads them, so its chores must have started, after the delay; a drop is a bug."""
    if not deferred:
        return "its host-agent logged no guest-chores line (the setting off, or an agent without guest_chores.go?)"
    if any(d != DELAY_MS for d in deferred):
        return f"its chores were deferred {deferred} ms (want {DELAY_MS})"
    if any(how == "dropped" for how, _ in ended):
        return "its chores were dropped while the sandbox was running (want them started)"
    started = [after for how, after in ended if how == "started"]
    if not started:
        return f"its chores were deferred {deferred[-1]} ms and had not started {LINE_WAIT_S} s later"
    if min(started) < DELAY_MS:
        return f"its chores started {min(started)} ms after the restore, before the {DELAY_MS} ms delay"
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
    """sid's restoreClone TOTAL and guest-chores lines from its host's agent journal; raises Skip without host access
    or when the journal could not be read (ssh or sudo refused), so an unread journal never reads as a cold boot."""
    pat = shlex.quote(f"{sid} (restoreClone TOTAL=|guest-chores )")
    out = g.host_ssh("J=$(sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat) && "
                     f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -E {pat} || true", timeout=60, ctx=ctx, sid=sid) or ""
    if READ_OK not in out:
        raise Skip(f"{sid}'s host-agent journal was not read (ssh or sudo refused: {out.strip()[:120]!r})")
    return out


def _browser(ctx, n):
    """(sandbox id, browser id) of a fresh browser: console_events, so no warm-pool bucket serves it."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-defer-chores-{n}", "console_events": True},
                         timeout=240, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running" or not b.get("sandbox_id"):
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    return b["sandbox_id"], b["id"]


@check("sandbox.restore_defers_guest_chores", "sandbox", kind="correctness", cost="heavy", serial=True)
def sandbox_restore_defers_guest_chores(ctx):
    """With the org's deferred guest chores on, a restored sandbox's /tmp migration and baseline start a second after
    the restore, past its first command; the commands' times are reported."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): restoreDeferGuestChores is per org and off by default")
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
            was_restore, deferred, ended = False, [], []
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
                        was_restore, deferred, ended = parse_host(_host_lines(ctx, sid), sid)
                        # The deferred line comes from the agent's goroutine after the clock sync, and the
                        # journal may lag: keep reading until the chores ended or the wait is over.
                        if not was_restore or ended or time.monotonic() >= deadline:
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
            bad = chores_verdict(deferred, ended)
            if bad:
                raise Fail(f"{sid}: {bad}")
            seen.extend({"deferred_ms": deferred[-1], "how": how, "after_ms": after, "via": mode} for how, after in ended)
            for how, after in ended:
                if how == "started":
                    ctx.time("guest_chores_started_after", after)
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
                   "(no restoreClone TOTAL line): the deferral applies to restores only")
    return {"first_exec_ms": firsts, "second_exec_ms": seconds, "restores": restores, "chores": seen}
