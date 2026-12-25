"""pt sandbox ps and pt sandbox logs, against the background processes of a real sandbox."""
from contextlib import contextmanager
import json
import os
import shutil
import subprocess
import time

import gutil as g
from checks_cli_volume_labels import _cli
from checks_deep_files import _box
from checks_deep_process import _pget, _pstart
from core import Fail, Skip, check


@contextmanager
def _pt(ctx):
    """run(*args) -> the finished `pt sandbox …`, from this revision's CLI."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, PLATINUM_OUTPUT="table", NO_COLOR="1")
    with _cli() as cli:
        def run(*args, code=0):
            p = subprocess.run([bun, "src/main.ts", "sandbox", *args], cwd=cli, env=env, capture_output=True, text=True, timeout=60)
            if p.returncode != code:
                raise Fail(f"pt sandbox {args[0]} exited {p.returncode}, not {code}: {p.stderr[:200]}")
            return p
        yield run


@check("cli.sandbox_ps", "exec", kind="correctness", cost="light")
def sandbox_ps(ctx):
    """pt sandbox ps shows a running and an exited process, each with how it stands and its command."""
    sid = _box(ctx)
    ended = _pstart(ctx, sid, {"cmd": ["sh", "-c", "exit 3"]})
    alive = _pstart(ctx, sid, {"cmd": ["sleep", "120"]})
    g.until(lambda: not _pget(ctx, sid, ended)["running"], 15, 0.3, "the process to exit")
    with _pt(ctx) as pt:
        lines = pt("ps", sid).stdout.splitlines()
        records = {p["handle"]: p for p in json.loads(pt("ps", sid, "-o", "json").stdout)}
    for handle, status, command in ((ended, "exited 3", "sh -c exit 3"), (alive, "running", "sleep 120")):
        if not any(handle in line and status in line and command in line for line in lines):
            raise Fail(f"pt sandbox ps has no line with {handle}, {status!r} and {command!r}: {lines}")
        if handle not in records:
            raise Fail(f"pt sandbox ps -o json lacks {handle}")
    ctx.metric("cli_processes_listed", len(lines) - 1)


def _wait_boot_log(ctx, sid, timeout=15, step=0.5):
    """Until /var/log/pt-app.log exists (the init has opened it), at most `timeout` s; a template whose init never
    opens it is appended to anyway."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if ctx.exec(sid, "test -e /var/log/pt-app.log", check_rc=False)[1] == 0:
            return True
        time.sleep(step)
    return False


@check("cli.sandbox_logs", "exec", kind="correctness", cost="light")
def sandbox_logs(ctx):
    """pt sandbox logs prints a process's two streams apart, the last lines of them, and the boot log: the lines the
    API's own GET /v1/sandboxes/:id/logs answers, including one this check appended. A template whose process user may
    not write /var/log/pt-app.log (root-owned; the load lane's template runs as a user without sudo) cannot take the
    appended line, so there the boot log the CLI prints is held to the API's lines alone, and the note says why."""
    sid = _box(ctx)
    # A sandbox answers running before its init has started the boot app with `>/var/log/pt-app.log`
    # (template-from-docker.sh pt-app-launch), which truncates the file: an append made in between is wiped
    # (lane, 2026-12-24: the file appeared 8 ms after running). Append once the file exists.
    _wait_boot_log(ctx, sid)
    _, rc, _ = ctx.exec(sid, "echo from-boot >> /var/log/pt-app.log 2>/dev/null || sudo -n sh -c 'echo from-boot >> /var/log/pt-app.log' 2>/dev/null",
                        check_rc=False)
    appended = rc == 0
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "echo one; echo two; echo oops >&2"]})
    g.until(lambda: not _pget(ctx, sid, h)["running"], 15, 0.3, "the process to exit")
    code, api, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/logs?tail=2000")
    if code != 200 or not isinstance(api, dict):
        raise Fail(f"GET /v1/sandboxes/{sid}/logs -> {code}: {str(api)[:160]}")
    want = list(api.get("lines") or [])
    with _pt(ctx) as pt:
        whole, last = pt("logs", sid, "--process", h), pt("logs", sid, "--process", h, "--tail", "1")
        # No log file at all: the CLI says so and exits 1 (sandbox.ts logs).
        boot = pt("logs", sid, "--tail", "2000", code=0 if api.get("exists") else 1)
        pt("logs", sid, "--process", "p_0000000000000000", code=1)
    if (whole.stdout, whole.stderr) != ("one\ntwo\n", "oops\n"):
        raise Fail(f"pt sandbox logs --process printed {whole.stdout!r} and {whole.stderr!r}")
    if last.stdout != "two\n":
        raise Fail(f"--tail 1 printed {last.stdout!r}")
    if not api.get("exists") and "missing" not in boot.stderr:
        raise Fail(f"with no boot log file pt sandbox logs said {boot.stderr[:200]!r}")
    if boot.stdout.splitlines() != want:
        raise Fail(f"pt sandbox logs printed {boot.stdout[-200:]!r}, the API's boot log is {want[-5:]!r}")
    if appended and "from-boot" not in want:
        raise Fail(f"the boot log lacks the line appended to it: {want[-5:]!r}")
    if not appended:
        ctx.note("this template's process user cannot write /var/log/pt-app.log: the boot log is held to the API's lines")
    ctx.metric("cli_logs_read", 3)


@check("cli.sandbox_logs_follow", "exec", kind="correctness", cost="light")
def sandbox_logs_follow(ctx):
    """pt sandbox logs --follow prints what a process writes after the command began, says what was lost before it, and ends when it exits."""
    sid = _box(ctx)
    # 8 s of silence: the CLI is reading before the first late line.
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "echo first; sleep 8; for i in 1 2 3; do echo late$i; sleep 0.5; done; exit 3"]})
    with _pt(ctx) as pt:
        r = pt("logs", sid, "--process", h, "--follow")
        # One line longer than the buffer: its end is printed, and the rest is counted.
        long = _pstart(ctx, sid, {"cmd": ["sh", "-c", "head -c 400000 /dev/zero | tr '\\0' x"]})
        g.until(lambda: not _pget(ctx, sid, long)["running"], 15, 0.3, "the process to exit")
        cut = pt("logs", sid, "--process", long, "--follow", "--tail", "1")
        events = [json.loads(line) for line in pt("logs", sid, "--process", long, "--follow", "--tail", "1", "-o", "json").stdout.splitlines()]
    lost = 400_000 - len(cut.stdout)
    if lost <= 0 or f"{lost} bytes of stdout are no longer kept" not in cut.stderr:
        raise Fail(f"--tail 1 --follow printed {len(cut.stdout)} of 400000 bytes and said {cut.stderr!r}")
    if [e["type"] for e in events] != ["gap", "stdout", "exit"] or events[0]["dropped"] != lost:
        raise Fail(f"-o json lacks the gap of {lost} bytes: {[(e['type'], e.get('dropped')) for e in events]}")
    if r.stdout != "first\nlate1\nlate2\nlate3\n":
        raise Fail(f"--follow printed {r.stdout!r}")
    if "process exited 3" not in r.stderr:
        raise Fail(f"--follow did not say how the process ended: {r.stderr!r}")
    ctx.metric("cli_followed_lines", len(r.stdout.splitlines()))
