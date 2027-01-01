"""Exec, run-code and managed processes (verify/e2e-deep.sh J 37-39; feature-matrix run-code;
e2e-30 12-13; incident-reliability processes)."""
from __future__ import annotations

import json
import os
import time

import gutil as g
from core import Fail, Skip, check, request_pause


def _exec_raw(ctx, sid, body, timeout=90):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", body, timeout=timeout)
    res = (b.get("result") or b) if isinstance(b, dict) else {}
    return code, res, ms


@check("exec.exit_code_and_streams", "exec")
def exit_code_streams(ctx):
    """A non-zero exit is reported as such; stdout and stderr come back separately (e2e-deep 38-39)."""
    sid, _ = ctx.create()
    code, r, _ = _exec_raw(ctx, sid, {"cmd": ["sh", "-c", "exit 42"], "timeout_ms": 5000})
    rc = r.get("exit_code", r.get("exitCode"))
    if code != 200 or rc != 42:
        raise Fail(f"exit 42 -> HTTP {code} exit_code={rc!r}")
    code, r, _ = _exec_raw(ctx, sid, {"cmd": ["sh", "-c", "echo OUT; echo ERR >&2"], "timeout_ms": 5000})
    if not str(r.get("stdout", "")).startswith("OUT") or not str(r.get("stderr", "")).startswith("ERR"):
        raise Fail(f"streams mixed or lost: stdout={str(r.get('stdout'))[:40]!r} stderr={str(r.get('stderr'))[:40]!r}")


# Long commands over one /exec are an org setting, off by default (flags.exec_long_stream; one org:
# limits.org_overrides[org].execLongStream). The check turns it on for its own org.
LONG_FIELD = "execLongStream"
CONFIG_SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
RESTORE_SETTLE_S = 25  # after the restore, so the serial checks that follow do not run under the setting


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _org_override(ctx, admin, org, body):
    code, b = g.raw(ctx, "PATCH", f"/internal/admin/org-overrides/{org}", data=json.dumps(body).encode(),
                    headers={"Authorization": f"Bearer {admin}", "Content-Type": "application/json"},
                    auth=False, retry_429=False, timeout=30)
    b = g.jbody(b)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


@check("exec.long_command_streams", "exec", cost="heavy", needs=("fleet",))
def long_command_streams(ctx):
    """With long commands on for the org, a command past the edge's ~90 s header cut runs to its end
    over one /exec: `sleep 100; echo done` at timeout_ms 150000 answers 200, x-pt-exec-streamed: 1,
    keepalive whitespace, then stdout `done` and exit 0. Off (the default) it is clamped to 85 s and
    times out. The operator key turns the org's execLongStream on and puts it back after; Skip without
    it. Heavy tier, in parallel: its sleep needs no host to itself, and a check of the same org that runs while
    the setting is on sees what it would without it: only an exec asking for more than 85 s is streamed, it
    still answers 200 with the same JSON after keepalive whitespace (gutil.jbody parses through it), and no
    check asserts the 85 s clamp. Serial in the light tier it added ~3 min to every PR's lane run."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file) to turn on long commands "
                   f"({LONG_FIELD}) for this org")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    old = _org_override(ctx, admin, org, {"set": {LONG_FIELD: True}}).get("old") or {}
    ctx.note(f"{LONG_FIELD} set for {org} (was {old.get(LONG_FIELD, 'unset')!r})")
    failed = False
    try:
        settle_until = time.monotonic() + CONFIG_SETTLE_S
        sid, _ = ctx.create()
        request_pause(ctx, max(0.0, settle_until - time.monotonic()))
        hdrs = {}
        t0 = time.time()
        code, body = g.raw(ctx, "POST", f"/v1/sandboxes/{sid}/exec",
                           data=json.dumps({"cmd": "sleep 100; echo done", "timeout_ms": 150000}).encode(),
                           headers={"Content-Type": "application/json"}, timeout=200, response_headers=hdrs)
        el = time.time() - t0
        ctx.time("long_exec_wall", el * 1000)
        if code != 200:
            raise Fail(f"sleep 100 at timeout_ms=150000 -> HTTP {code} after {el:.1f}s: {body[:200]!r}")
        if hdrs.get("x-pt-exec-streamed") != "1":
            raise Fail(f"no x-pt-exec-streamed: 1 header (got {hdrs.get('x-pt-exec-streamed')!r}) after {el:.1f}s: "
                       f"{body[:200]!r}")
        if not body[:1].isspace():
            raise Fail(f"a streamed answer must open with keepalive whitespace: {body[:40]!r}")
        b = g.jbody(body)
        if not isinstance(b, dict):
            raise Fail(f"the streamed body is not one JSON value: {body[:200]!r}")
        r = b.get("result") or {}
        if r.get("exit_code") != 0 or str(r.get("stdout", "")).strip() != "done":
            raise Fail(f"after {el:.1f}s: exit_code={r.get('exit_code')!r} stdout={str(r.get('stdout'))[:60]!r} "
                       f"error={b.get('error')!r} code={b.get('code')!r} timeout_ms={b.get('timeout_ms')!r}")
        if b.get("timeout_ms_clamped"):
            raise Fail(f"timeout_ms 150000 was clamped to {b.get('timeout_ms')}")
        if el < 99:
            raise Fail(f"answered in {el:.1f}s, before `sleep 100` could have finished")
        ctx.metric("keepalive_bytes", len(body) - len(body.lstrip()))
    except BaseException:
        failed = True
        raise
    finally:
        # A failed restore must not replace the check's own failure: it is recorded and the original
        # propagates. With nothing else wrong, a setting left on is the failure.
        try:
            _org_override(ctx, admin, org, {"set": {LONG_FIELD: old[LONG_FIELD]}} if LONG_FIELD in old
                          else {"unset": [LONG_FIELD]})
        except Exception as e:  # noqa: BLE001
            ctx.metric("restore_failed", str(e)[:300])
            ctx.note(f"restoring {LONG_FIELD} for {org} failed: {e}")
            if not failed:
                raise
        else:
            request_pause(ctx, RESTORE_SETTLE_S)


@check("exec.timeout_honoured", "exec")
def timeout_honoured(ctx):
    """sleep 60 with timeout_ms=2000 returns within a few seconds, marked as a timeout or non-zero (e2e-deep 37)."""
    sid, _ = ctx.create()
    t0 = time.time()
    code, r, _ = _exec_raw(ctx, sid, {"cmd": ["sleep", "60"], "timeout_ms": 2000}, timeout=40)
    el = time.time() - t0
    ctx.time("timeout_exec_wall", el * 1000)
    if el > 8:
        raise Fail(f"a 2 s exec timeout took {el:.1f}s to return")
    rc = r.get("exit_code", r.get("exitCode"))
    if rc == 0 and not r.get("timed_out"):
        raise Fail(f"sleep 60 under a 2 s timeout reported success: {str(r)[:160]}")


@check("exec.argv_and_string_forms", "exec")
def argv_and_string(ctx):
    """cmd as an argv array and as a shell string both run, with the same output."""
    sid, _ = ctx.create()
    _, r1, ms1 = _exec_raw(ctx, sid, {"cmd": ["echo", "a b"], "timeout_ms": 5000})
    _, r2, ms2 = _exec_raw(ctx, sid, {"cmd": "echo 'a b'", "timeout_ms": 5000})
    ctx.time("exec_rtt", ms1)
    ctx.time("exec_rtt", ms2)
    if str(r1.get("stdout")).strip() != "a b" or str(r2.get("stdout")).strip() != "a b":
        raise Fail(f"argv -> {str(r1.get('stdout'))[:30]!r}, string -> {str(r2.get('stdout'))[:30]!r}")


@check("exec.large_output", "exec")
def large_output(ctx):
    """1 MiB of stdout comes back whole, or is marked truncated; never silently cut."""
    sid, _ = ctx.create()
    code, r, ms = _exec_raw(ctx, sid, {"cmd": "head -c 1048576 /dev/zero | tr '\\0' 'x'", "timeout_ms": 30000})
    ctx.time("exec_1mib", ms)
    out = str(r.get("stdout") or "")
    if code != 200:
        raise Fail(f"1 MiB exec -> HTTP {code}")
    if len(out) != 1048576 and not (r.get("truncated") or r.get("stdout_truncated")):
        raise Fail(f"1 MiB stdout came back as {len(out)} bytes with no truncation flag")
    ctx.metric("stdout_bytes", len(out))


@check("exec.concurrent_execs", "exec")
def concurrent(ctx):
    """10 concurrent execs on one sandbox each return their own output."""
    sid, _ = ctx.create()
    res = g.parallel(10, lambda i: _exec_raw(ctx, sid, {"cmd": f"echo n{i}", "timeout_ms": 20000}, timeout=60))
    bad = [i for i, (code, r, _) in enumerate(res) if code != 200 or str(r.get("stdout")).strip() != f"n{i}"]
    for _, _, ms in res:
        ctx.time("exec_rtt_concurrent", ms)
    if bad:
        raise Fail(f"{len(bad)}/10 concurrent execs wrong: {bad[:5]}")


@check("exec.run_code_python_and_bash", "exec")
def run_code(ctx):
    """run-code python prints 42; run-code bash with a background child returns promptly (feature-matrix)."""
    sid, _ = ctx.create()
    g.need(ctx, sid, "python3")
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/run-code", {"language": "python", "code": "print(6*7)"}, timeout=90)
    ctx.time("run_code_python", ms)
    if code != 200 or "42" not in str(b):
        raise Fail(f"run-code python -> {code}: {str(b)[:160]}")
    t0 = time.time()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/run-code", {"lang": "bash", "code": "(sleep 60 &) ; echo bg-ok"}, timeout=90)
    if code != 200 or "bg-ok" not in str(b):
        raise Fail(f"run-code bash with a background child -> {code}: {str(b)[:160]}")
    if time.time() - t0 > 20:
        raise Fail(f"run-code bash waited {time.time() - t0:.0f}s on its background child")


@check("exec.managed_process_lifecycle", "exec")
def managed_process(ctx):
    """POST /processes starts a tracked process; GET lists it; DELETE ends it (incident-reliability)."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": ["sleep", "300"], "timeout_ms": 120000})
    handle = (b or {}).get("handle") if isinstance(b, dict) else None
    if code not in (200, 201) or not handle:
        raise Fail(f"POST /processes -> {code}: {str(b)[:160]}")
    code, lst, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/processes")
    if code != 200 or handle not in str(lst):
        raise Fail(f"GET /processes -> {code}, handle {handle} not listed")
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/processes/{handle}")
    if code not in (200, 202, 204):
        raise Fail(f"DELETE /processes/{handle} -> {code}: {str(b)[:160]}")
    out, _, _ = ctx.exec(sid, "pgrep -x sleep >/dev/null && echo alive || echo gone", check_rc=False)
    ctx.metric("after_delete", out.strip())


@check("exec.rtt", "exec", kind="perf", cost="light")
def exec_rtt(ctx):
    """Steady-state round trip of the op users call most: exec on a running box, plus a small
    file read. Start-kind timings are too noisy on a shared fleet to show a +300 ms exec path
    (MUTATION.md: latency_exec_300 was missed); 30 sequential execs on one warm box are not."""
    sid, _ = ctx.create()
    ctx.wait_state(sid, {"running"}, timeout=180)
    for _ in range(5):  # warm the agent connection and the API's sandbox cache
        ctx.exec(sid, "true")
    for _ in range(30):
        out, _, ms = ctx.exec(sid, "echo rtt")
        if out.strip() != "rtt":
            raise Fail(f"exec answered {out[:60]!r}, wanted 'rtt'")
        ctx.time("exec_rtt", ms)
    g.put_file(ctx, sid, "/root/giga-rtt.txt", b"r" * 64)
    for _ in range(10):
        t0 = time.perf_counter()
        _, body = g.get_file(ctx, sid, "/root/giga-rtt.txt")
        ctx.time("file_read_rtt", (time.perf_counter() - t0) * 1000.0)
        if body != b"r" * 64:
            raise Fail(f"small file read back {body[:20]!r}")
