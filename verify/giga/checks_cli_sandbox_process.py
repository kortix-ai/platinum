"""pt sandbox ps and pt sandbox logs, against the background processes of a real sandbox."""
from contextlib import contextmanager
import json
import os
import shutil
import subprocess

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


@check("cli.sandbox_logs", "exec", kind="correctness", cost="light")
def sandbox_logs(ctx):
    """pt sandbox logs prints a process's two streams apart, the last lines of them, and the boot log."""
    sid = _box(ctx)
    h = _pstart(ctx, sid, {"cmd": ["sh", "-c", "echo one; echo two; echo oops >&2; echo from-boot >> /var/log/pt-app.log"]})
    g.until(lambda: not _pget(ctx, sid, h)["running"], 15, 0.3, "the process to exit")
    with _pt(ctx) as pt:
        whole, last = pt("logs", sid, "--process", h), pt("logs", sid, "--process", h, "--tail", "1")
        boot = pt("logs", sid, "--tail", "2000")
        pt("logs", sid, "--process", "p_0000000000000000", code=1)
    if (whole.stdout, whole.stderr) != ("one\ntwo\n", "oops\n"):
        raise Fail(f"pt sandbox logs --process printed {whole.stdout!r} and {whole.stderr!r}")
    if last.stdout != "two\n":
        raise Fail(f"--tail 1 printed {last.stdout!r}")
    if "from-boot" not in boot.stdout.splitlines():
        raise Fail(f"pt sandbox logs lacks the line in the boot log: {boot.stdout[-200:]!r}")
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
