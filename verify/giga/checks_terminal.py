"""The sandbox terminal's Clear control (#3245, apps/web/components/tabs/lib.ts clearPane).

The tabs workspace keeps each terminal in a tmux session inside the sandbox, so Clear runs there over
the exec API: Ctrl+L to the pane (the shell redraws its prompt and keeps a half-typed line), then the
pane history is dropped. tmux files the cleared screen into history, so the reverse order leaves the
old output in scrollback. This check drives that exact command on a live sandbox and reads the pane
the way the terminal's scrollback view does (capture-pane from the start of history).
"""
from __future__ import annotations

import time

from core import Fail, Skip, check

SESSION = "ptclear"
# Kept in step with clearPane in apps/web/components/tabs/lib.ts (user-less form).
CLEAR_CMD = f"tmux send-keys -t {SESSION} C-l 2>/dev/null; sleep 0.2; tmux clear-history -t {SESSION} 2>/dev/null; true"
CAPTURE = f"tmux capture-pane -p -J -S - -t {SESSION}"


def _wait_for(ctx, sid, needle, present, tries=20):
    out = ""
    for _ in range(tries):
        out, _, _ = ctx.exec(sid, CAPTURE, timeout_ms=10000)
        if (needle in out) == present:
            return out
        time.sleep(0.25)
    return out


@check("terminal.clear_drops_scrollback", "exec", kind="correctness", cost="light")
def terminal_clear_drops_scrollback(ctx):
    """60 lines of output plus a half-typed command, then the Clear command: the pane history holds no
    output line and the half-typed command is still on the prompt line."""
    sid, _ = ctx.create()
    out, rc, _ = ctx.exec(sid, "command -v tmux || { (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tmux"
                               " || apk add -q tmux) >/dev/null 2>&1; command -v tmux; }", timeout_ms=180000, check_rc=False)
    if rc != 0 or not out.strip():
        raise Skip("no tmux in this template: the terminal falls back to a plain shell, cleared in the browser")
    ctx.exec(sid, f"tmux new-session -d -s {SESSION} -x 120 -y 30 'bash --norc --noprofile -i'", timeout_ms=15000)
    ctx.exec(sid, f"tmux send-keys -t {SESSION} 'for i in $(seq 1 60); do echo PTLINE$i; done' Enter", timeout_ms=10000)
    before = _wait_for(ctx, sid, "PTLINE60", True)
    if "PTLINE60" not in before:
        raise Fail(f"the 60 output lines never reached the pane: {before[-200:]!r}")
    ctx.exec(sid, f"tmux send-keys -t {SESSION} -l 'echo halftyped'", timeout_ms=10000)
    _wait_for(ctx, sid, "halftyped", True)

    t0 = time.time()
    ctx.exec(sid, CLEAR_CMD, timeout_ms=10000)
    ctx.time("terminal_clear_exec", (time.time() - t0) * 1000)
    after = _wait_for(ctx, sid, "PTLINE", False)
    left = [ln for ln in after.splitlines() if "PTLINE" in ln]
    if left:
        raise Fail(f"{len(left)} output lines survived Clear in the pane history, first {left[0]!r}")
    if "halftyped" not in after:
        raise Fail(f"the half-typed command did not survive Clear: {after.strip()[-200:]!r}")
    ctx.metric("history_lines_after_clear", len([ln for ln in after.splitlines() if ln.strip()]))
