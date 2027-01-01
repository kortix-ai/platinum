"""The sandbox terminal's Clear control (#3245, apps/web/components/tabs/lib.ts clearPane).

The tabs workspace keeps each terminal in a tmux session inside the sandbox, so Clear runs there over
the exec API: Ctrl+L to the pane (the shell redraws its prompt and keeps a half-typed line), then the
pane history is dropped. tmux files the cleared screen into history, so the reverse order leaves the
old output in scrollback. This check drives that exact command on a live sandbox and reads the pane
the way the terminal's scrollback view does (capture-pane from the start of history).

The sandbox comes from a template built for this check (debian:12-slim plus the tmux package), not
the target's default: whether a default template ships tmux, or can install it at run time, differs
per target (the load lane's kortix-twin could not), and what is under test is the Clear command.
"""
from __future__ import annotations

import hashlib
import json
import time
import urllib.parse

import gutil as g
from core import Fail, check

SESSION = "ptclear"
# Kept in step with clearPane in apps/web/components/tabs/lib.ts (user-less form).
CLEAR_CMD = f"tmux send-keys -t {SESSION} C-l 2>/dev/null; sleep 0.2; tmux clear-history -t {SESSION} 2>/dev/null; true"
CAPTURE = f"tmux capture-pane -p -J -S - -t {SESSION}"

TMUX_SPEC = {"base_image": "debian:12-slim", "steps": [{"op": "apt", "packages": ["tmux"]}],
             "size_mb": 1024, "default_cpu": 1, "default_ram_mb": 1024, "default_disk_gb": 10}
# Named after the spec: every run on a target reuses one build, and a spec change builds anew.
TMUX_TEMPLATE = "giga-tmux-" + hashlib.sha256(json.dumps(TMUX_SPEC, sort_keys=True).encode()).hexdigest()[:8]


def _tmux_rows(ctx):
    code, b, _ = ctx.req("GET", "/v1/templates?name=" + urllib.parse.quote(TMUX_TEMPLATE))
    if code != 200:
        raise Fail(f"GET /v1/templates?name={TMUX_TEMPLATE} -> {code}: {str(b)[:200]}")
    rows = b if isinstance(b, list) else (b or {}).get("templates") or (b or {}).get("data") or []
    return [t for t in rows if isinstance(t, dict) and t.get("name") == TMUX_TEMPLATE
            and t.get("state") not in ("failed", "deprecated")]


def _tmux_template(ctx):
    """TMUX_TEMPLATE, ready: adopted when this org already has it, else built from TMUX_SPEC and kept."""
    live = _tmux_rows(ctx)
    if not live:
        code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {"name": TMUX_TEMPLATE, **TMUX_SPEC}, timeout=120)
        if code == 409:  # a concurrent run started the same build
            live = _tmux_rows(ctx)
        elif code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"from-spec {TMUX_TEMPLATE} -> {code}: {str(b)[:300]}")
        else:
            live = [b]
    if not live or not live[0].get("id"):
        raise Fail(f"from-spec {TMUX_TEMPLATE} -> 409 and no such template to adopt")
    tid, t0 = live[0]["id"], time.time()

    def ready():
        code, b, _ = ctx.req("GET", f"/v1/templates/{tid}", timeout=30)
        st = (b or {}).get("state") if code == 200 and isinstance(b, dict) else None
        if st in ("failed", "deprecated"):
            raise Fail(f"template {TMUX_TEMPLATE} ({tid}) ended {st}: {str((b or {}).get('buildLogs') or '')[-400:]}")
        return st == "ready"
    g.until(ready, 900, 5, f"template {TMUX_TEMPLATE} build")
    ctx.time("tmux_template_ready", (time.time() - t0) * 1000)
    return TMUX_TEMPLATE


def _wait_for(ctx, sid, needle, present, tries=20):
    out = ""
    for _ in range(tries):
        out, _, _ = ctx.exec(sid, CAPTURE, timeout_ms=10000)
        if (needle in out) == present:
            return out
        time.sleep(0.25)
    return out


@check("terminal.clear_drops_scrollback", "exec", kind="correctness", cost="light", needs=("fleet",))
def terminal_clear_drops_scrollback(ctx):
    """60 lines of output plus a half-typed command, then the Clear command: the pane history holds no
    output line and the half-typed command is still on the prompt line."""
    sid, _ = ctx.create(template=_tmux_template(ctx))
    out, rc, _ = ctx.exec(sid, "command -v tmux", check_rc=False)
    if rc != 0 or not out.strip():
        raise Fail(f"template {TMUX_TEMPLATE} has no tmux on PATH")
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
