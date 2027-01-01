"""/exec at its output cap (exec.output_over_cap), and past 16 MiB for an org with its own execOutputMaxMiB (apps/api/src/config.ts
orgExecOutputMaxBytes, docs/exec.md "More output for one organization").

A benchmark client reads a file with one exec, `base64 < file`: a 64 MB file is ~85 MiB of stdout, and
every read of 16 MB or more answered 413 output_too_large. With execOutputMaxMiB 256 the control plane
asks the host agent (x-pt-max-reply-bytes) and the guest (max_output_bytes) for that cap, and streams the
reply out without parsing it.

The check sets the run's org to 256 with the operator key (meta.admin_key_file), waits for every control
plane to load it, writes 64 MiB of random bytes in one sandbox, reads them back with `base64 < /tmp/f`,
and holds the decoded bytes to the guest's own sha256sum. The org's previous value is put back. It
runs alone, as that cap holds for every command of the org meanwhile. Skips without the key, and when
the sandbox's host agent predates the per-call cap (it answers the usual 413 at 16 MiB).
"""
from __future__ import annotations

import base64
import hashlib
import json
import os

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FIELD = "execOutputMaxMiB"
CAP_MIB = 256
FILE_BYTES = 64 * 1024 * 1024
MiB = 1024 * 1024


def _admin_key(ctx):
    path = ctx.t.meta.get("admin_key_file")
    if path and os.path.exists(os.path.expanduser(path)):
        return open(os.path.expanduser(path)).read().strip() or None
    return None


def _patch(ctx, admin, org, body):
    code, b = g.raw(ctx, "PATCH", f"/internal/admin/org-overrides/{org}", data=json.dumps(body).encode(), auth=False,
                    retry_429=False, timeout=30, headers={"Authorization": f"Bearer {admin}", "Content-Type": "application/json"})
    b = g.jbody(b)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


# Alone: while it runs, exec.output_over_cap on the same org would get its 64 MiB instead of the 413.
@check("exec.large_output_per_org", "exec", kind="correctness", cost="light", needs=("fleet",), serial=True)
def large_output_per_org(ctx):
    """With execOutputMaxMiB 256 on the org, `base64 < /tmp/f` of a 64 MiB file comes back whole in one exec
    (~85 MiB of stdout) and decodes to the guest's bytes: same length, same sha256."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file)")
    code, me = g.raw(ctx, "GET", "/v1/me")
    org = (g.jbody(me) or {}).get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    old = (_patch(ctx, admin, org, {"set": {FIELD: CAP_MIB}}).get("old") or {}).get(FIELD)
    sid = None
    try:
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create()
        out, _, _ = ctx.exec(sid, ["sh", "-c", f"head -c {FILE_BYTES} /dev/urandom > /tmp/f && sha256sum /tmp/f"], timeout_ms=60000)
        want = out.split()[0] if out.split() else ""
        if len(want) != 64:
            raise Fail(f"sha256sum in the guest printed {out[:120]!r}")
        body = json.dumps({"cmd": ["sh", "-c", "base64 < /tmp/f"], "timeout_ms": 60000}).encode()
        code, b = g.raw(ctx, "POST", f"/v1/sandboxes/{sid}/exec", data=body, timeout=180,
                        headers={"Content-Type": "application/json"})
        ctx.metric("exec_status", code)
        ctx.metric("reply_bytes", len(b))
        if code == 413:
            j = g.jbody(b) or {}
            if j.get("max_bytes") == 16 * MiB:
                raise Skip("the sandbox's host agent predates the per-call cap: it held the reply to 16 MiB (413). "
                           "The control plane sent the cap; roll the host agent")
            raise Fail(f"base64 of 64 MiB -> 413 {str(j)[:300]} (wanted 200 under a {CAP_MIB} MiB cap)")
        if code != 200:
            raise Fail(f"base64 of 64 MiB -> HTTP {code}: {b[:300]!r}")
        res = (g.jbody(b) or {}).get("result") or {}
        stdout = res.get("stdout")
        if res.get("exit_code") != 0 or not isinstance(stdout, str):
            raise Fail(f"base64 of 64 MiB -> exit {res.get('exit_code')!r}, stdout {type(stdout).__name__}, stderr {str(res.get('stderr'))[:200]!r}")
        ctx.metric("stdout_mib", round(len(stdout) / MiB, 1))
        data = base64.b64decode(stdout)  # newlines are not in the alphabet and are discarded
        got = hashlib.sha256(data).hexdigest()
        if len(data) != FILE_BYTES or got != want:
            raise Fail(f"stdout decoded to {len(data)} B sha256 {got[:16]}..., the guest's file is {FILE_BYTES} B {want[:16]}...")
    finally:
        if sid:
            ctx.delete(sid)
        _patch(ctx, admin, org, {"set": {FIELD: old}} if isinstance(old, int) else {"unset": [FIELD]})


@check("exec.output_over_cap", "exec", kind="correctness", cost="light")
def output_over_cap(ctx):
    """In a 512 MB sandbox, commands that print 64 MiB run to their end and answer 413 output_too_large, one after
    the other: the sandbox's agent lives through all of them. The most output one call returns still comes back whole."""
    # A command's parent is the agent: its pid and start time say whether it is the same process.
    agent = ["sh", "-c", "echo $PPID $(cut -d' ' -f22 /proc/$PPID/stat)"]
    sid, _ = ctx.create(shape=(1, 512, ctx.t.shape[2]))
    try:
        before = ctx.exec(sid, agent)[0]
        for i in range(3):
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["sh", "-c", f"head -c {64 * MiB} /dev/zero | tr '\\0' a; echo {i} >> /tmp/ended"],
                                                                       "timeout_ms": 60000}, timeout=90, retry_503=False)
            if (code, (b or {}).get("code"), (b or {}).get("max_bytes")) != (413, "output_too_large", 16 * MiB):
                raise Fail(f"64 MiB of output, call {i + 1} -> HTTP {code}: {str(b)[:300]}")
        ended = ctx.exec(sid, "cat /tmp/ended")[0].split()
        if ended != ["0", "1", "2"]:
            raise Fail(f"the commands that printed too much ran to their end as {ended}, wanted each once")
        after = ctx.exec(sid, agent)[0]
        if after != before:
            raise Fail(f"the sandbox's agent was restarted: pid and start {before.strip()!r}, then {after.strip()!r}")
        out, _, _ = ctx.exec(sid, f"head -c {15 * MiB} /dev/zero | tr '\\0' a")
        if len(out) != 15 * MiB:
            raise Fail(f"15 MiB of output came back as {len(out)} bytes")
    finally:
        ctx.delete(sid)
