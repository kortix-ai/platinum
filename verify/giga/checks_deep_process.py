"""Exec, managed processes, PTY and the terminal WebSocket in depth, plus the toolbox process
surface (/toolbox/{id}/process/* and /api/daytona/toolbox/{id}/process/*: execute, code-run,
sessions) and its info routes (home/work dir, version, metrics, ports, proxy URL).

Managed processes need an in-VM agent that knows proc_start. A target whose default template
predates it names a newer one in meta.proc_template (dev: pt-celld); a check that still meets
409 managed_procs_unsupported skips rather than fails, because that is a template's age, not
a platform bug.
"""
from __future__ import annotations

import base64
import contextlib
import json
import os
import re
import socket
import ssl
import time
import urllib.parse
import uuid

import gutil as g
from checks_deep_files import _box, _fields, _http, _j, _refused, _surfaces
from core import Fail, Skip, check, clock


def _exec(ctx, sid, body, timeout=90):
    code, b, _, ms = _http(ctx, "POST", f"/v1/sandboxes/{sid}/exec", js=body, timeout=timeout)
    j = _j(b)
    return code, ((j.get("result") or j) if isinstance(j, dict) else {}), ms, b


def _pstart(ctx, sid, body):
    code, b, _, ms = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes", js=body)
    j = _j(b) or {}
    if code == 409 and j.get("code") == "managed_procs_unsupported":
        raise Skip(f"template {ctx.t.meta.get('proc_template') or ctx.t.template} predates managed processes")
    if code != 201:
        raise Fail(f"POST /processes {str(body.get('cmd'))[:60]} -> HTTP {code}: {b[:200]!r}")
    _fields(j, {"handle": str, "pid": int, "pty": bool}, "POST /processes")
    ctx.time("process_start", ms)
    return j["handle"]


def _pget(ctx, sid, h, wait_ms=None):
    code, b, _, ms = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h}" + (f"?wait_ms={wait_ms}" if wait_ms else ""),
                           timeout=(wait_ms or 0) / 1000 + 30)
    if code != 200:
        raise Fail(f"GET /processes/{h} -> HTTP {code}: {b[:160]!r}")
    j = _j(b)
    _fields(j, {"handle": str, "pid": int, "cmd": list, "running": bool, "exit_code": int, "pty": bool}, "GET process")
    return j


def _plogs(ctx, sid, h, qs=""):
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h}/logs{qs}")
    if code != 200:
        raise Fail(f"logs {h}{qs} -> HTTP {code}: {b[:160]!r}")
    j = _j(b)
    _fields(j, {"stdout": str, "stderr": str, "stdout_offset": int, "stderr_offset": int, "stdout_dropped": int,
                "stderr_dropped": int, "running": bool, "exit_code": int}, "process logs")
    return j


def _sse(ctx, path, timeout=30):
    """[(event, data)] from a finite SSE response."""
    code, b, hd, ms = _http(ctx, "GET", path, headers={"Accept": "text/event-stream"}, timeout=timeout)
    if code != 200:
        raise Fail(f"SSE {path.split('?')[0]} -> HTTP {code}: {b[:160]!r}")
    out, ev = [], None
    for line in b.decode("utf-8", "replace").split("\n"):
        if line.startswith("event:"):
            ev = line[6:].strip()
        elif line.startswith("data:"):
            out.append((ev, line[5:].strip()))
    return out, ms


# ---------------------------------------------------------------- exec

@check("exec.deep.contract_identity_codes", "exec")
def exec_contract(ctx):
    """exec's result fields; runs as root in / with HOME; exit codes 0/1/127/137 reported as such;
    unicode output round-trips; invalid UTF-8 output is not a 500; GET /logs answers its contract;
    bad bodies -> 400 with a code; an unknown sandbox -> 404; p50 of 10 small execs."""
    sid = _box(ctx)
    code, r, ms, raw = _exec(ctx, sid, {"cmd": "whoami; id -u; pwd; echo $HOME", "timeout_ms": 10000})
    if code != 200:
        raise Fail(f"exec -> HTTP {code}: {raw[:160]!r}")
    _fields(r, {"stdout": str, "exit_code": int}, "exec result")
    ident = r["stdout"].split()
    if ident[:3] != ["root", "0", "/"]:
        raise Fail(f"identity {r['stdout']!r}, wanted root, uid 0, cwd /")
    broken = []
    for cmd, want in (("true", (0,)), ("false", (1,)), ("no-such-cmd-xyz", (127,)), ("exit 255", (255,)),
                      ("kill -9 $$", (137, -1))):
        code, r, _, raw = _exec(ctx, sid, {"cmd": cmd, "timeout_ms": 10000})
        if code != 200 or r.get("exit_code") not in want:
            raise Fail(f"exec {cmd!r} -> HTTP {code} exit_code {r.get('exit_code')!r}, wanted one of {want}")
        if cmd.startswith("kill"):
            ctx.metric("signal_death_exit_code", r.get("exit_code"))  # -1: which signal is not reported
    text = "héllo 世界 🚀 ‮"
    code, r, _, _ = _exec(ctx, sid, {"cmd": ["printf", "%s", text], "timeout_ms": 10000})
    if r.get("stdout") != text:
        raise Fail(f"unicode stdout {r.get('stdout')!r}, wanted {text!r}")
    code, r, _, raw = _exec(ctx, sid, {"cmd": "printf '\\377\\376\\000bin\\n'", "timeout_ms": 10000})
    if code != 200 or "bin" not in str(r.get("stdout")):
        raise Fail(f"invalid UTF-8 stdout -> HTTP {code}: {raw[:120]!r}")
    code, r, _, _ = _exec(ctx, sid, {"cmd": ["sh", "-c", "env"], "timeout_ms": 10000})
    if "PATH=" not in str(r.get("stdout")):
        raise Fail(f"exec env has no PATH: {str(r.get('stdout'))[:160]!r}")
    for i in range(10):
        _, _, ms, _ = _exec(ctx, sid, {"cmd": ["true"], "timeout_ms": 10000})
        ctx.time("exec_true_rtt", ms)
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/logs?tail=5")
    _fields(_j(b), {"source": str, "path": str, "sources": list, "exists": bool, "lines": list, "truncated": bool}, "GET /logs")
    for body, want, what in (({"timeout_ms": 5000}, 400, "no cmd"), ({"cmd": "true", "timeout_ms": -5}, 400, "negative timeout"),
                             ({"cmd": [], "timeout_ms": 5000}, 400, "empty argv"), ({"cmd": 42}, 400, "cmd not a string/array")):
        code, _, _, raw = _exec(ctx, sid, body)
        try:
            _refused(code, raw, want, f"exec {what}")
        except Fail as e:
            broken.append(str(e)[:140])
    code, _, _, raw = _exec(ctx, "sbx_00000000000000000000000000", {"cmd": "true"})
    try:
        _refused(code, raw, 404, "exec on an unknown sandbox")
    except Fail as e:
        broken.append(str(e)[:140])
    if broken:
        raise Fail(" | ".join(broken))


@check("exec.deep.home_is_users_home", "exec")
def exec_home(ctx):
    """exec and managed processes see HOME as the user's home from passwd (root -> /root), the
    same dir the toolbox user-home-dir reports; HOME=/ sends ~, git --global, pip --user to /."""
    sid = _box(ctx)
    out, _, _ = ctx.exec(sid, "echo \"$HOME\"; awk -F: -v u=\"$(id -un)\" '$1==u{print $6}' /etc/passwd")
    home, pw = (out.split() + ["", ""])[:2]
    code, b, _, _ = _http(ctx, "GET", f"/toolbox/{sid}/user-home-dir")
    tb = (_j(b) or {}).get("dir")
    if home != pw or home != tb:
        raise Fail(f"exec HOME={home!r}, passwd home {pw!r}, toolbox user-home-dir {tb!r}")


@check("exec.deep.timeout_returns_and_reaps", "exec")
def exec_timeout_reaps(ctx):
    """An exec past its timeout_ms returns within seconds as a failure; whether the timed-out
    process is reaped is recorded (docs promise only the return)."""
    sid = _box(ctx)
    t0 = clock()
    code, r, _, raw = _exec(ctx, sid, {"cmd": ["sh", "-c", "echo $$ > /root/to.pid; exec sleep 45"], "timeout_ms": 1500}, timeout=60)
    el = (clock() - t0) * 1000
    ctx.time("exec_timeout_1500_wall", el)
    if el > 8000:
        raise Fail(f"a 1.5 s exec timeout returned after {el / 1000:.1f}s")
    if code == 200 and r.get("exit_code") == 0:
        raise Fail(f"sleep 45 under a 1.5 s timeout reported success: {raw[:160]!r}")
    if code not in (200, 504) or (code == 504 and (_j(raw) or {}).get("code") != "exec_timeout"):
        raise Fail(f"timed-out exec -> HTTP {code}: {raw[:160]!r}")
    time.sleep(2)
    out, _, _ = ctx.exec(sid, "p=$(cat /root/to.pid 2>/dev/null); [ -n \"$p\" ] && kill -0 $p 2>/dev/null && echo alive || echo reaped",
                         check_rc=False)
    ctx.metric("timed_out_exec_process", out.strip())
    if "alive" in out:
        ctx.note("a timed-out exec leaves its process running in the guest")


# ---------------------------------------------------------------- managed processes

@check("process.deep.lifecycle_contract", "exec")
def process_lifecycle(ctx):
    """POST /processes with cwd+env -> 201 {handle,pid,pty}; GET; logs (offsets, base64); stdin;
    wait_ms returns at exit with exit_code; list; DELETE ends a running one; a well-formed unknown
    handle -> 404, a malformed one -> 400; a binary that does not exist -> 4xx with a code."""
    sid = _box(ctx)
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "echo start; echo E1 >&2; pwd; echo \"$FOO\"; read x; echo got:$x; exit 7"],
                           "cwd": "/tmp", "env": {"FOO": "bar baz"}, "timeout_ms": 60000})
    g.until(lambda: _plogs(ctx, sid, h)["stdout_offset"] >= 19, 15, 0.3, "first output")
    p = _pget(ctx, sid, h)
    if not p["running"] or p["cmd"][0] != "sh":
        raise Fail(f"a process waiting on stdin is {p}")
    lg = _plogs(ctx, sid, h)
    if lg["stdout"] != "start\n/tmp\nbar baz\n" or lg["stderr"] != "E1\n":
        raise Fail(f"cwd/env/streams wrong: stdout={lg['stdout']!r} stderr={lg['stderr']!r}")
    code, b, _, ms = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/stdin", js={"data": "aGkK", "encoding": "base64"})
    ctx.time("process_stdin", ms)
    if code != 200 or (_j(b) or {}).get("written") != 3:
        raise Fail(f"stdin base64 -> HTTP {code}: {b[:120]!r}")
    t0 = clock()
    p = _pget(ctx, sid, h, wait_ms=10000)
    ctx.time("process_wait_exit", (clock() - t0) * 1000)
    if p["running"] or p["exit_code"] != 7:
        raise Fail(f"after stdin the process should exit 7: {p}")
    lg = _plogs(ctx, sid, h, "?stdout_offset=6")
    if lg["stdout"] != "/tmp\nbar baz\ngot:hi\n" or lg["stdout_offset"] != 26:
        raise Fail(f"logs from offset 6 -> {lg['stdout']!r} offset {lg['stdout_offset']}")
    lg = _plogs(ctx, sid, h, "?encoding=base64")
    if base64.b64decode(lg["stdout"]) != b"start\n/tmp\nbar baz\ngot:hi\n" or lg.get("encoding") != "base64":
        raise Fail(f"base64 logs -> {lg['stdout'][:60]!r}")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes")
    procs = (_j(b) or {}).get("procs")
    if code != 200 or not isinstance(procs, list) or h not in [x.get("handle") for x in procs]:
        raise Fail(f"list -> HTTP {code}, {h} missing")
    h2 = _pstart(ctx, sid, {"cmd": ["sleep", "300"]})
    code, b, _, ms = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/processes/{h2}")
    ctx.time("process_delete", ms)
    if code != 200 or (_j(b) or {}).get("ok") is not True:
        raise Fail(f"DELETE running process -> HTTP {code}: {b[:160]!r}")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h2}?wait_ms=5000", timeout=30)
    if code == 200 and (_j(b) or {}).get("running"):
        raise Fail("a DELETEd process is still running after 5 s")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/p_0000000000000000")
    _refused(code, b, 404, "GET a well-formed unknown handle")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/not-a-handle")
    _refused(code, b, 400, "GET a malformed handle")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes", js={"cmd": ["/no/such/binary"]})
    _refused(code, b, range(400, 500), "start a binary that does not exist")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes", js={"cmd": []})
    _refused(code, b, 400, "start an empty argv")


@check("process.deep.stream_sse", "exec")
def process_stream(ctx):
    """GET /processes/{h}/stream delivers stdout/stderr/exit events with offsets, in order, for a
    process that prints over time; reconnecting from an offset delivers only the rest."""
    sid = _box(ctx)
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "for i in 1 2 3 4; do echo tick$i; sleep 0.5; done; echo bye >&2; exit 3"]})
    evs, ms = _sse(ctx, f"/v1/sandboxes/{sid}/processes/{h}/stream?max_seconds=20", timeout=40)
    ctx.time("stream_to_exit", ms)
    out = "".join(json.loads(d)["data"] for e, d in evs if e == "stdout")
    err = "".join(json.loads(d)["data"] for e, d in evs if e == "stderr")
    ex = [json.loads(d) for e, d in evs if e == "exit"]
    if out != "tick1\ntick2\ntick3\ntick4\n" or err != "bye\n":
        raise Fail(f"stream stdout {out!r} stderr {err!r}")
    if len(ex) != 1 or ex[0].get("exit_code") != 3 or evs[-1][0] != "exit":
        raise Fail(f"stream exit events {ex}, last event {evs[-1][0] if evs else None}")
    for e, d in evs:
        if e in ("stdout", "stderr"):
            _fields(json.loads(d), {"type": str, "data": str, "offset": int}, f"stream {e} event")
    evs, _ = _sse(ctx, f"/v1/sandboxes/{sid}/processes/{h}/stream?stdout_offset=12&stderr_offset=4&max_seconds=5")
    rest = "".join(json.loads(d)["data"] for e, d in evs if e == "stdout")
    if rest != "tick3\ntick4\n" or any(e == "stderr" for e, _ in evs):
        raise Fail(f"stream from offset 12 -> stdout {rest!r}, stderr events {[d for e, d in evs if e == 'stderr']}")
    evs, _ = _sse(ctx, f"/v1/sandboxes/{sid}/processes/{h}/stream?encoding=base64&max_seconds=5")
    b64 = b"".join(base64.b64decode(json.loads(d)["data"]) for e, d in evs if e == "stdout")
    if b64 != b"tick1\ntick2\ntick3\ntick4\n":
        raise Fail(f"base64 stream -> {b64!r}")


@check("process.deep.signals_and_timeout", "exec")
def process_signals(ctx):
    """signal TERM reaches a trap (exit 3), KILL ends anything (137/-9), group:true takes the
    children too, a bad signal is a 400, timeout_ms ends a process with timed_out:true."""
    sid = _box(ctx)
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "trap 'echo TERM; exit 3' TERM; while :; do sleep 0.2; done"]})
    time.sleep(0.8)
    code, b, _, ms = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/signal", js={"signal": "TERM"})
    ctx.time("process_signal", ms)
    if code != 200 or (_j(b) or {}).get("signal") != 15:
        raise Fail(f"signal TERM -> HTTP {code}: {b[:120]!r}")
    p = _pget(ctx, sid, h, wait_ms=5000)
    if p["running"] or p["exit_code"] != 3 or "TERM" not in _plogs(ctx, sid, h)["stdout"]:
        raise Fail(f"TERM trap did not run: {p}")
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "trap '' TERM; while :; do sleep 0.2; done"]})
    time.sleep(0.5)
    _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/signal", js={"signal": 9})
    p = _pget(ctx, sid, h, wait_ms=5000)
    if p["running"]:
        raise Fail("SIGKILL (as a number) did not end the process")
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "sleep 300 & echo $! > /root/child.pid; wait"]})
    g.until(lambda: ctx.exec(sid, "cat /root/child.pid 2>/dev/null", check_rc=False)[0].strip(), 10, 0.3, "child pid")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/signal", js={"signal": "SIGKILL", "group": True})
    if code != 200:
        raise Fail(f"group signal -> HTTP {code}: {b[:120]!r}")
    time.sleep(1)
    out, _, _ = ctx.exec(sid, "kill -0 $(cat /root/child.pid) 2>/dev/null && echo alive || echo gone", check_rc=False)
    if "gone" not in out:
        raise Fail("signal with group:true left the child running")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/signal", js={"signal": "BOGUS"})
    _refused(code, b, 400, "an unknown signal name")
    t0 = clock()
    h = _pstart(ctx, sid, {"cmd": ["sleep", "60"], "timeout_ms": 1500})
    p = _pget(ctx, sid, h, wait_ms=15000)
    ctx.time("process_timeout_1500_wall", (clock() - t0) * 1000)
    if p["running"] or not p.get("timed_out"):
        raise Fail(f"timeout_ms=1500 on sleep 60: {p}")


@check("process.deep.pty_resize_input", "exec")
def process_pty(ctx):
    """pty:true honours cols/rows at start, resize changes what the program sees, stdin reaches it,
    and ^C (\\x03) interrupts the foreground program the way a terminal does."""
    sid = _box(ctx)
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "stty size; read x; stty size; echo got:$x; sleep 300; echo after-int"],
                           "pty": True, "cols": 100, "rows": 30})
    g.until(lambda: "30 100" in _plogs(ctx, sid, h)["stdout"], 10, 0.3, "initial stty size 30 100")
    code, b, _, ms = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/resize", js={"cols": 132, "rows": 43})
    ctx.time("pty_resize", ms)
    if code != 200 or (_j(b) or {}).get("cols") != 132:
        raise Fail(f"resize -> HTTP {code}: {b[:120]!r}")
    _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/stdin", js={"data": "hello\n"})
    g.until(lambda: "43 132" in _plogs(ctx, sid, h)["stdout"], 10, 0.3, "resized stty size 43 132")
    if "got:hello" not in _plogs(ctx, sid, h)["stdout"]:
        raise Fail(f"pty stdin not echoed back: {_plogs(ctx, sid, h)['stdout'][-120:]!r}")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/resize", js={"cols": 0, "rows": 0})
    _refused(code, b, 400, "resize to 0x0")
    h2 = _pstart(ctx, sid, {"cmd": ["sh", "-c", "read x; echo $x"], "pty": False})
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h2}/stdin", js={"data": "closed-test", "close": True})
    if code != 200 or (_j(b) or {}).get("closed") is not True:
        raise Fail(f"stdin close:true -> HTTP {code}: {b[:120]!r}")
    p = _pget(ctx, sid, h2, wait_ms=5000)
    if p["running"] or "closed-test" not in _plogs(ctx, sid, h2)["stdout"]:
        raise Fail("closing stdin did not deliver EOF to read")


@check("process.deep.ctrl_c_and_sigint_interrupt", "exec")
def process_sigint(ctx):
    """^C typed into a PTY interrupts the foreground program and signal INT ends a process: guest
    processes must not start with SIGINT/SIGHUP ignored (a REPL or dev server could not be stopped)."""
    sid = _box(ctx)
    broken = []
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "sleep 300; echo after"], "pty": True})
    time.sleep(0.8)
    _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/stdin", js={"data": "\x03"})
    if _pget(ctx, sid, h, wait_ms=5000)["running"]:
        broken.append("^C on a pty did not interrupt the foreground sleep")
    h = _pstart(ctx, sid, {"cmd": ["sleep", "300"]})
    _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/signal", js={"signal": "INT"})
    if _pget(ctx, sid, h, wait_ms=5000)["running"]:
        broken.append("signal INT did not end sleep")
    out, _, _ = ctx.exec(sid, "grep SigIgn /proc/self/status", check_rc=False)
    ctx.metric("exec_sigign", out.strip())
    if broken:
        raise Fail("; ".join(broken) + f" [exec {out.strip()}, 0x3 = SIGHUP+SIGINT ignored]")


@check("process.deep.output_volume_pagination", "exec")
def process_volume(ctx):
    """A process writing 4 MiB of stdout: paginating /logs by offset+limit reassembles it exactly,
    or the gap is accounted for in stdout_dropped (never silently lost); timed."""
    sid = _box(ctx)
    n = 4 * 1024 * 1024
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", f"head -c {n} /dev/zero | tr '\\0' 'x'; echo; echo done >&2"]})
    p = _pget(ctx, sid, h, wait_ms=30000)
    if p["running"]:
        raise Fail("4 MiB writer did not finish in 30 s")
    got, off, dropped, t0, pages = 0, 0, 0, clock(), 0
    while pages < 400:
        lg = _plogs(ctx, sid, h, f"?stdout_offset={off}&limit=262144")
        pages += 1
        dropped = max(dropped, lg["stdout_dropped"])
        if not lg["stdout"]:
            break
        if set(lg["stdout"]) - {"x", "\n"}:
            raise Fail(f"page at {off} holds foreign bytes")
        got += len(lg["stdout"])
        if lg["stdout_offset"] <= off:
            raise Fail(f"logs offset did not advance from {off}")
        off = lg["stdout_offset"]
    ctx.time("logs_paginate_4mib", (clock() - t0) * 1000)
    ctx.metric("pages", pages)
    ctx.metric("stdout_dropped", dropped)
    if got + dropped != n + 1:
        raise Fail(f"read {got} B + dropped {dropped} != written {n + 1} B (silent loss)")


@check("process.deep.concurrent_and_background", "exec")
def process_concurrent(ctx):
    """10 processes started at once get distinct handles and their own output; a background HTTP
    server process keeps running across execs and shows up in the toolbox port list."""
    sid = _box(ctx)
    handles = g.parallel(10, lambda i: _pstart(ctx, sid, {"cmd": ["sh", "-c", f"echo n{i}"]}))
    if len(set(handles)) != 10:
        raise Fail(f"10 concurrent starts gave {len(set(handles))} distinct handles")
    for i, h in enumerate(handles):
        _pget(ctx, sid, h, wait_ms=10000)
        if _plogs(ctx, sid, h)["stdout"] != f"n{i}\n":
            raise Fail(f"process {i} output {_plogs(ctx, sid, h)['stdout']!r}")
    h = _pstart(ctx, sid, {"cmd": ["python3", "-m", "http.server", "8123", "--bind", "0.0.0.0"], "cwd": "/root"})
    g.until(lambda: "200" in ctx.exec(sid, "python3 -c \"import urllib.request as u;print(u.urlopen('http://127.0.0.1:8123/',timeout=2).status)\"",
                                      check_rc=False)[0], 20, 0.5, "background server up")
    for _ in range(5):
        ctx.exec(sid, "true")
    if not _pget(ctx, sid, h)["running"]:
        raise Fail("background server died across execs")
    for name, T in _surfaces(sid):
        code, b, _, _ = _http(ctx, "GET", f"{T}/port")
        if code != 200 or 8123 not in ((_j(b) or {}).get("ports") or []):
            raise Fail(f"{name} /port -> HTTP {code} {b[:120]!r}, 8123 missing")
        code, b, _, _ = _http(ctx, "GET", f"{T}/port/8123/in-use")
        if code != 200 or (_j(b) or {}).get("isInUse") is not True:
            raise Fail(f"{name} /port/8123/in-use -> HTTP {code} {b[:120]!r}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/port/8124/in-use")
        if code != 200 or (_j(b) or {}).get("isInUse") is not False:
            raise Fail(f"{name} /port/8124/in-use -> HTTP {code} {b[:120]!r}")


@check("process.deep.across_stop_start", "exec", cost="heavy")
def process_stop_start(ctx):
    """docs/processes.md: stopping ends managed processes. While stopped, exec and /processes answer
    409 sandbox_not_running; after start the old handle is gone or not running (never a 500) and
    new processes work."""
    sid = _box(ctx)
    h = _pstart(ctx, sid, {"cmd": ["sleep", "600"]})
    g.stop(ctx, sid)
    code, _, _, raw = _exec(ctx, sid, {"cmd": "true"})
    _refused(code, raw, 409, "exec on a stopped sandbox")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes", js={"cmd": ["true"]})
    _refused(code, b, 409, "start a process on a stopped sandbox")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h}")
    if code >= 500 or code == 0:
        raise Fail(f"GET a handle on a stopped sandbox -> HTTP {code}: {b[:160]!r}")
    g.start(ctx, sid)
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h}")
    ctx.metric("old_handle_after_start", code)
    if code >= 500 or (code == 200 and (_j(b) or {}).get("running")):
        p = _j(b) or {}
        out, _, _ = ctx.exec(sid, "pgrep -x sleep >/dev/null && echo alive || echo gone", check_rc=False)
        if code >= 500 or "alive" not in out:
            raise Fail(f"old handle after stop->start -> HTTP {code} running={p.get('running')} (sleep {out.strip()})")
        ctx.note("the managed process survived stop->start (memory snapshot resume)")
    h2 = _pstart(ctx, sid, {"cmd": ["sh", "-c", "echo fresh"]})
    _pget(ctx, sid, h2, wait_ms=10000)
    if _plogs(ctx, sid, h2)["stdout"] != "fresh\n":
        raise Fail("a new process after start has the wrong output")


# ---------------------------------------------------------------- terminal WebSocket

def _ws_connect(ctx, path, headers=None, timeout=20):
    """Minimal RFC 6455 client: (status, socket, leftover bytes)."""
    u = urllib.parse.urlparse(ctx.t.api + path)
    port = u.port or (443 if u.scheme == "https" else 80)
    sock = socket.create_connection((u.hostname, port), timeout=timeout)
    if u.scheme == "https":
        sock = ssl.create_default_context().wrap_socket(sock, server_hostname=u.hostname)
    key = base64.b64encode(os.urandom(16)).decode()
    target = u.path + (f"?{u.query}" if u.query else "")
    req = (f"GET {target} HTTP/1.1\r\nHost: {u.hostname}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: giga-eval/1\r\n"
           + "".join(f"{k}: {v}\r\n" for k, v in (headers or {}).items()) + "\r\n")
    sock.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf += chunk
    head, _, rest = buf.partition(b"\r\n\r\n")
    try:
        status = int(head.split(b" ", 2)[1])
    except (IndexError, ValueError):
        status = 0
    ctx.calls.append(("GET", path.split("?")[0], status))
    return status, sock, rest


def _ws_send(sock, data: bytes, opcode=0x2):
    mask = os.urandom(4)
    n = len(data)
    head = bytes([0x80 | opcode])
    if n < 126:
        head += bytes([0x80 | n])
    elif n < 65536:
        head += bytes([0x80 | 126]) + n.to_bytes(2, "big")
    else:
        head += bytes([0x80 | 127]) + n.to_bytes(8, "big")
    sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def _ws_read_until(sock, rest, needle: bytes, timeout):
    """Read frames until needle shows up in the payload stream; returns (found, payload, closed)."""
    buf, payload, end = rest, b"", time.time() + timeout
    sock.settimeout(1.0)
    while time.time() < end:
        while len(buf) >= 2:
            op, n, i = buf[0] & 0x0F, buf[1] & 0x7F, 2
            if n == 126:
                if len(buf) < 4:
                    break
                n, i = int.from_bytes(buf[2:4], "big"), 4
            elif n == 127:
                if len(buf) < 10:
                    break
                n, i = int.from_bytes(buf[2:10], "big"), 10
            if len(buf) < i + n:
                break
            data, buf = buf[i:i + n], buf[i + n:]
            if op == 0x8:
                return needle in payload, payload, True
            if op == 0x9:
                _ws_send(sock, data, 0xA)
            elif op in (0x0, 0x1, 0x2):
                payload += data
            if needle in payload:
                return True, payload, False
        try:
            chunk = sock.recv(65536)
        except (socket.timeout, ssl.SSLError):
            continue
        if not chunk:
            return needle in payload, payload, True
        buf += chunk
    return needle in payload, payload, False


@check("pty.terminal_websocket", "exec")
def terminal_ws(ctx):
    """GET /terminal upgrades with a Bearer key (and with ?token=), runs what is typed and streams
    the output back; a plain GET is 426; no key is 401; an unknown sandbox is 404."""
    sid = _box(ctx)
    t0 = clock()
    status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{sid}/terminal", {"Authorization": f"Bearer {ctx.t.key}"})
    if status != 101:
        raise Fail(f"terminal upgrade -> HTTP {status}: {rest[:160]!r}")
    try:
        _ws_send(sock, b"echo PT_$((6*7))_OK\n")
        found, payload, closed = _ws_read_until(sock, rest, b"PT_42_OK", 20)
        ctx.time("terminal_first_output", (clock() - t0) * 1000)
        if not found:
            raise Fail(f"terminal never printed PT_42_OK (closed={closed}): {payload[-200:]!r}")
        _ws_send(sock, b"stty size\n")
        found, payload, _ = _ws_read_until(sock, b"", b"24 80", 10)
        if not found:
            ctx.note(f"terminal size is not the documented 80x24: {payload[-80:]!r}")
    finally:
        try:
            _ws_send(sock, b"", 0x8)
            sock.close()
        except OSError:
            pass
    status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{sid}/terminal?token={urllib.parse.quote(ctx.t.key)}")
    try:
        if status != 101:
            raise Fail(f"terminal with ?token= -> HTTP {status}: {rest[:160]!r}")
        _ws_send(sock, b"echo TOKEN_$((1+1))\n")
        if not _ws_read_until(sock, rest, b"TOKEN_2", 15)[0]:
            raise Fail("terminal opened with ?token= printed nothing")
    finally:
        sock.close()
    status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{sid}/terminal")
    sock.close()
    if status != 401:
        raise Fail(f"terminal upgrade without a key -> HTTP {status}")


def _ends_with_its_shell(ctx, sid, auth):
    """Does a terminal of this sandbox close when its shell ends, though a job still holds it? An agent in the guest that
    knows the size of a terminal does that too, and one from before keeps it open until the job is over."""
    status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{sid}/terminal", auth)
    with contextlib.closing(sock):
        if status != 101:
            raise Fail(f"terminal upgrade -> HTTP {status}: {rest[:160]!r}")
        _ws_send(sock, b"sleep 60 & seq 3000; exit\n")
        # No text ends it: what is waited for is the close.
        _, payload, closed = _ws_read_until(sock, rest, b"\0never", 15)
    if closed and b"\n3000\r\n" not in payload:
        raise Fail(f"a terminal closed before all that its shell wrote had arrived: {payload[-120:]!r}")
    return closed


@check("pty.terminal_size", "exec", kind="correctness", cost="light")
def terminal_size(ctx):
    """/terminal?rows=50&cols=180 opens a shell of that size, without a word typed for it; a size that no window has is a
    400. A terminal closes with its shell, also while a job in the background holds it, and with all its output. Skips
    only where the guest's agent is from before both."""
    sid, auth = _box(ctx), {"Authorization": f"Bearer {ctx.t.key}"}
    for bad in ("rows=0", "cols=1001", "rows=wide"):
        status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{sid}/terminal?{bad}", auth)
        sock.close()
        if status != 400:
            raise Fail(f"a terminal with ?{bad} -> HTTP {status}, want 400")
    status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{sid}/terminal?rows=50&cols=180", auth)
    with contextlib.closing(sock):
        if status != 101:
            raise Fail(f"a terminal with a size -> HTTP {status}: {rest[:160]!r}")
        _ws_send(sock, b'echo "is $(stty size) wide"\n')
        found, payload, _ = _ws_read_until(sock, rest, b" wide\r\n", 20)
        size = re.search(rb"is (\d+ \d+) wide", payload)
    if not size:
        raise Fail(f"the terminal did not say its size: {payload[-200:]!r}")
    ends = _ends_with_its_shell(ctx, sid, auth)
    if size[1] == b"24 80" and not ends:
        raise Skip("this sandbox runs an agent from before a terminal had a size; it starts every one at 80x24")
    if size[1] != b"50 180":
        raise Fail(f"a terminal of 50 rows and 180 columns was asked for, and it is {size[1].decode()}, "
                   "in a guest whose agent knows sizes: the host's agent is older, or the size was lost on the way")
    if not ends:
        raise Fail("a terminal stayed open for 15 s after its shell had ended, for a job in the background")


def _ws_close_of(sock, rest):
    """(close code, reason) the server sends right after an upgrade, or None."""
    sock.settimeout(5)
    buf = rest
    try:
        while len(buf) < 4:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
    except (socket.timeout, ssl.SSLError, OSError):
        pass
    if len(buf) >= 4 and buf[0] & 0x0F == 0x8:
        n = buf[1] & 0x7F
        return int.from_bytes(buf[2:4], "big"), buf[4:2 + n].decode("utf-8", "replace")
    return None


@check("pty.terminal_refusals_are_http", "exec")
def terminal_refusals(ctx):
    """/terminal refuses before upgrading, like every other route: no Upgrade header -> 426 and an
    unknown sandbox -> 404, not a 101 followed by a close frame. A stopped sandbox is recorded."""
    sid = _box(ctx)
    broken = []
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/terminal")
    try:
        _refused(code, b, 426, "terminal without an upgrade")
    except Fail as e:
        broken.append(str(e)[:140])
    for target, want, what in (("sbx_00000000000000000000000000", 404, "unknown sandbox"), (sid, 409, "stopped sandbox")):
        if what == "stopped sandbox":
            g.stop(ctx, sid)
        status, sock, rest = _ws_connect(ctx, f"/v1/sandboxes/{target}/terminal", {"Authorization": f"Bearer {ctx.t.key}"})
        close = _ws_close_of(sock, rest) if status == 101 else None
        sock.close()
        ctx.metric(f"{what.split()[0]}_status", status)
        if status != want and what == "unknown sandbox":
            broken.append(f"terminal on a {what} -> HTTP {status}" + (f", then close {close}" if close else ""))
        elif status != want:
            ctx.note(f"terminal on a {what} -> HTTP {status}" + (f", then close {close}" if close else ""))
    if broken:
        raise Fail(" | ".join(broken))


# ---------------------------------------------------------------- toolbox process surface

@check("toolbox.process.execute_and_code_run", "exec")
def toolbox_execute(ctx):
    """process/execute: {exitCode, result, artifacts.stdout}, cwd, env and envs, timeout (seconds)
    honoured; code-run python and bash with argv; bad bodies 400 — same answers on both surfaces."""
    sid = _box(ctx)
    answers, broken = {}, []
    for name, T in _surfaces(sid):
        code, b, _, ms = _http(ctx, "POST", f"{T}/process/execute",
                               js={"command": "echo $FOO; pwd; echo err >&2; exit 3", "cwd": "/tmp", "env": {"FOO": "z y"}, "timeout": 10})
        ctx.time(f"{name}_execute", ms)
        j = _j(b)
        _fields(j, {"exitCode": int, "result": str, "artifacts": dict}, f"{name} execute")
        if code != 200 or j["exitCode"] != 3 or j["result"] != "z y\n/tmp\nerr\n" or j["artifacts"].get("stdout") != "z y\n/tmp\n":
            raise Fail(f"{name} execute -> HTTP {code}: {j}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/execute", js={"command": "echo $BAR", "envs": {"BAR": "envs-ok"}})
        if (_j(b) or {}).get("result") != "envs-ok\n":
            raise Fail(f"{name} execute with envs -> {b[:120]!r}")
        t0 = clock()
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/execute", js={"command": "sleep 30", "timeout": 2}, timeout=60)
        el = clock() - t0
        ctx.time(f"{name}_execute_timeout_2s_wall", el * 1000)
        if el > 10 or (code == 200 and (_j(b) or {}).get("exitCode") == 0):
            raise Fail(f"{name} execute timeout=2 on sleep 30 -> HTTP {code} after {el:.1f}s: {b[:120]!r}")
        if code >= 500 and code != 504:
            raise Fail(f"{name} execute timeout -> HTTP {code}: {b[:120]!r}")
        code, b, _, ms = _http(ctx, "POST", f"{T}/process/code-run",
                               js={"code": "import sys,os; print(sys.argv[1:], os.environ.get('K'))", "language": "python",
                                   "argv": ["a b", "c"], "envs": {"K": "v"}})
        ctx.time(f"{name}_code_run_python", ms)
        if code != 200 or (_j(b) or {}).get("result") != "['a b', 'c'] v\n":
            raise Fail(f"{name} code-run python argv/envs -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/code-run", js={"code": "raise SystemExit(4)", "language": "python"})
        if (_j(b) or {}).get("exitCode") != 4:
            raise Fail(f"{name} code-run exit code -> {b[:120]!r}")
        for path, body, what in ((f"{T}/process/code-run", {"language": "python"}, "code-run without code"),):
            code, b, _, _ = _http(ctx, "POST", path, js=body)
            try:
                _refused(code, b, 400, f"{name} {what}")
            except Fail as e:
                broken.append(str(e)[:160])
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/code-run", js={"code": "x", "language": "cobol-77"})
        if code >= 500 or code == 0:
            raise Fail(f"{name} code-run unknown language -> HTTP {code}: {b[:120]!r}")
        answers[name] = j["result"]
    if answers["toolbox"] != answers["daytona"]:
        raise Fail(f"execute differs between surfaces: {answers}")
    if broken:
        raise Fail(" | ".join(broken))


@check("toolbox.process.execute_requires_command", "exec")
def toolbox_execute_requires_command(ctx):
    """process/execute without a command (or with an empty one) is a 400, not a shell run of nothing."""
    sid = _box(ctx)
    broken = []
    for name, T in _surfaces(sid):
        for body in ({"cwd": "/tmp"}, {"command": ""}):
            code, b, _, _ = _http(ctx, "POST", f"{T}/process/execute", js=body)
            try:
                _refused(code, b, 400, f"{name} execute {body}")
            except Fail as e:
                broken.append(str(e)[:140])
    if broken:
        raise Fail(" | ".join(broken))


@check("toolbox.process.sessions", "exec")
def toolbox_sessions(ctx):
    """Sessions keep shell state between commands (export, cd); sync exec returns output+exitCode,
    async exec is pollable to an exitCode with logs; list/get/delete; duplicate id 409, bad id 400,
    unknown session/command 404 — on both surfaces."""
    sid = _box(ctx)
    for name, T in _surfaces(sid):
        sess = f"giga-{name}-{uuid.uuid4().hex[:6]}"
        code, b, _, ms = _http(ctx, "POST", f"{T}/process/session", js={"sessionId": sess})
        ctx.time(f"{name}_session_create", ms)
        if code == 409 and (_j(b) or {}).get("code") == "managed_procs_unsupported":
            raise Skip("template predates managed processes (sessions run on them)")
        if code != 200 or (_j(b) or {}).get("sessionId") != sess:
            raise Fail(f"{name} session create -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/session", js={"sessionId": sess})
        _refused(code, b, 409, f"{name} duplicate session id")
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/session", js={"sessionId": "bad id/!"})
        _refused(code, b, 400, f"{name} invalid session id")
        code, b, _, ms = _http(ctx, "POST", f"{T}/process/session/{sess}/exec", js={"command": "export Q=1; cd /tmp; echo one", "runAsync": False})
        ctx.time(f"{name}_session_exec_sync", ms)
        j = _j(b) or {}
        if code != 200 or j.get("output") != "one\n" or j.get("exitCode") != 0 or not j.get("cmdId"):
            raise Fail(f"{name} sync session exec -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/session/{sess}/exec", js={"command": "echo $Q $(pwd); sleep 1; echo two; (exit 5)", "runAsync": True})
        cid = (_j(b) or {}).get("cmdId")
        if code != 200 or not cid:
            raise Fail(f"{name} async session exec -> HTTP {code}: {b[:160]!r}")

        def done():
            c, bb, _, _ = _http(ctx, "GET", f"{T}/process/session/{sess}/command/{cid}")
            return (_j(bb) or {}).get("exitCode") is not None and _j(bb)

        cmd = g.until(done, 20, 0.5, f"{name} async command exitCode")
        if cmd.get("exitCode") != 5:
            raise Fail(f"{name} async command {cmd}")
        code, b, hd, _ = _http(ctx, "GET", f"{T}/process/session/{sess}/command/{cid}/logs")
        if code != 200 or b != b"1 /tmp\ntwo\n":
            raise Fail(f"{name} command logs (shell state kept?) -> HTTP {code}: {b[:120]!r}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/process/session/{sess}")
        ids = [c.get("id") for c in (_j(b) or {}).get("commands", [])]
        if code != 200 or len(ids) != 2 or ids[-1] != cid:
            raise Fail(f"{name} get session -> HTTP {code}: {b[:200]!r}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/process/session")
        if code != 200 or sess not in [s.get("sessionId") for s in (_j(b) or [])]:
            raise Fail(f"{name} list sessions -> HTTP {code}, {sess} missing")
        code, b, _, _ = _http(ctx, "GET", f"{T}/process/session/{sess}/command/cmd_999")
        _refused(code, b, 404, f"{name} unknown command id")
        code, b, _, _ = _http(ctx, "DELETE", f"{T}/process/session/{sess}")
        if code != 200:
            raise Fail(f"{name} delete session -> HTTP {code}: {b[:120]!r}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/process/session/{sess}")
        _refused(code, b, 404, f"{name} session after delete")
        code, b, _, _ = _http(ctx, "POST", f"{T}/process/session/{sess}/exec", js={"command": "true"})
        _refused(code, b, 404, f"{name} exec in a deleted session")


@check("toolbox.info_routes", "exec")
def toolbox_info(ctx):
    """user-home-dir, work-dir, version, system/metrics (cpuCount and memTotal match the sandbox's
    shape), port listing, port in-use validation, toolbox-proxy-url — both surfaces."""
    sid = _box(ctx)
    cpu, ram, disk = ctx.t.shape
    for name, T in _surfaces(sid):
        for route, field in (("user-home-dir", "dir"), ("work-dir", "dir"), ("version", "version")):
            code, b, _, ms = _http(ctx, "GET", f"{T}/{route}")
            ctx.time(f"{name}_{route}", ms)
            if code != 200 or not isinstance((_j(b) or {}).get(field), str) or not _j(b)[field]:
                raise Fail(f"{name} {route} -> HTTP {code}: {b[:120]!r}")
        if _j(_http(ctx, "GET", f"{T}/user-home-dir")[1])["dir"] != "/root":
            raise Fail(f"{name} user-home-dir is not /root")
        t0 = clock()
        m = g.until(lambda: (lambda j: j if isinstance(j, dict) and isinstance(j.get("memUsed"), int) else None)(
            _j(_http(ctx, "GET", f"{T}/system/metrics")[1])), 60, 2, f"{name} system/metrics with memUsed")
        ctx.time(f"{name}_metrics_first_sample", (clock() - t0) * 1000)
        _fields(m, {"timestamp": str, "timestampUnix": int, "cpuCount": int, "memTotal": int, "memUsed": int,
                    "diskTotal": int, "diskUsed": int}, f"{name} system/metrics")
        if m["cpuCount"] != cpu or abs(m["memTotal"] - ram * 1024 * 1024) > ram * 1024 * 1024 * 0.15 or m["memUsed"] > m["memTotal"]:
            raise Fail(f"{name} metrics vs shape {cpu}c/{ram}MB: {m}")
        if m["diskTotal"] < disk * 1024 ** 3 * 0.8 or m["diskUsed"] > m["diskTotal"]:
            raise Fail(f"{name} metrics disk vs {disk} GB: {m}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/port")
        if code != 200 or not isinstance((_j(b) or {}).get("ports"), list):
            raise Fail(f"{name} port -> HTTP {code}: {b[:120]!r}")
        for bad in ("0", "99999", "abc"):
            code, b, _, _ = _http(ctx, "GET", f"{T}/port/{bad}/in-use")
            _refused(code, b, 400, f"{name} port/{bad}/in-use")
    for path, suffix in ((f"/sandbox/{sid}/toolbox-proxy-url", "/toolbox"), (f"/api/daytona/sandbox/{sid}/toolbox-proxy-url", "/api/daytona/toolbox")):
        code, b, _, _ = _http(ctx, "GET", path)
        url = (_j(b) or {}).get("url") or ""
        if code != 200 or not url.endswith(suffix):
            raise Fail(f"{path} -> HTTP {code}: {b[:120]!r}")
        code, b, _, _ = _http(ctx, "GET", path.replace(sid, "sbx_00000000000000000000000000"))
        if code != 404:
            ctx.note(f"{path.split(sid)[0]}<unknown>/toolbox-proxy-url -> HTTP {code} (the proxy URL is not per sandbox)")
