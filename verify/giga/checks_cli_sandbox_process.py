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
