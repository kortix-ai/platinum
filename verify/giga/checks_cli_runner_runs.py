"""pt runner runs and pt runner logs against the API's own answers. Reads only."""
from contextlib import contextmanager
import json
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


@contextmanager
def pt_runner(ctx):
    """run(*args) -> the finished `pt runner …`, from this revision's CLI."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, PLATINUM_OUTPUT="table", NO_COLOR="1")
    with _cli() as cli:
        def run(*args, codes=(0,)):
            p = subprocess.run([bun, "src/main.ts", "runner", *args], cwd=cli, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=90)
            if p.returncode not in codes:
                raise Fail(f"pt runner {' '.join(args)} exited {p.returncode}, not {codes}: {p.stderr[:200]}")
            return p
        yield run


def runners_off(code, body):
    """The API's answer when this target has no Runners: 503 runners_unconfigured, or 404 not_found."""
    body = body if isinstance(body, dict) else {}
    return (code == 404 and body.get("code") == "not_found") or (code == 503 and body.get("code") == "runners_unconfigured")


def api(ctx, path):
    """The API's answer to a runner read; a target without Runners has nothing to compare."""
    code, body, _ = ctx.req("GET", path)
    if runners_off(code, body):
        raise Skip(f"Runners is off on this target: {code} {body.get('code')}")
    if code != 200:
        raise Fail(f"GET {path} -> {code}: {str(body)[:200]}")
    return body


@check("cli.runner_runs", "meta", kind="correctness", cost="light")
def runner_runs(ctx):
    """pt runner runs lists the runs of the API, runs <run> its jobs, and logs a finished job's log or the reason there is none.
    On a target without Runners (the load lane: 503 runners_unconfigured) it says so: exit 1, nothing on stdout,
    the API's status and code on stderr, not a crash or an empty table."""
    path = "/v1/runners/runs?range=7d&limit=20"
    ids = lambda d: [r["id"] for r in d["rows"]]
    with pt_runner(ctx) as pt:
        code, body, _ = ctx.req("GET", path)
        if runners_off(code, body):
            p = pt("runs", "--range", "7d", "--limit", "20", codes=(1,))
            want = f"[{body.get('code')}]"
            if p.stdout.strip() or want not in p.stderr or f"({code})" not in p.stderr:
                raise Fail(f"with Runners off ({code} {body.get('code')}) pt runner runs does not say so: "
                           f"stdout={p.stdout[:120]!r} stderr={p.stderr[:200]!r}")
            ctx.metric("cli_runner_runs_listed", 0)
            ctx.note(f"Runners is off on this target ({code} {body.get('code')}): pt runner runs exits 1 with {want}")
            return
        before = api(ctx, path)
        table = pt("runs", "--range", "7d", "--limit", "20")
        shown = json.loads(pt("runs", "--range", "7d", "--limit", "20", "-o", "json").stdout)
        steady = [i for i in ids(before) if i in ids(api(ctx, path))]   # a run may start, or pass 7 days, meanwhile
        missing = [i for i in steady if i not in ids(shown) or str(i) not in table.stdout]
        if missing:
            raise Fail(f"pt runner runs leaves out {missing} of {steady}")
        ctx.metric("cli_runner_runs_listed", len(steady))
        if before["empty"] and not table.stderr:
            raise Fail("an empty list gives no reason")
        jobs = [r["id"] for r in api(ctx, "/v1/runners/runs?view=jobs&range=7d&limit=20")["rows"] if r["state"] in ("ok", "fail")]
        if not jobs:
            ctx.note("no finished job in the last 7 days: no log to read")
            return
        p = pt("logs", str(jobs[0]), "-o", "json", codes=(0, 1))
        if p.returncode:
            if "[log_" not in p.stderr and "[repo_not_linked]" not in p.stderr:
                raise Fail(f"pt runner logs gives no reason: {p.stderr[:200]}")
            ctx.note(f"job {jobs[0]} has no log: {p.stderr[:120]}")
            return
        log = json.loads(p.stdout)
        run = pt("runs", f"https://github.com/{log['repo']}/actions/runs/{log['run_id']}/job/{jobs[0]}").stdout
        if str(jobs[0]) not in run:
            raise Fail(f"pt runner runs {log['run_id']} does not show job {jobs[0]}")
        wrong = pt("logs", f"https://github.com/{log['repo']}/actions/runs/{log['run_id'] + 1}/job/{jobs[0]}", codes=(1,))
        if wrong.stdout or "as the URL says" not in wrong.stderr:
            raise Fail("a URL with another run is not refused")
        miss = pt("logs", str(jobs[0]), "--grep", "no line says this 7f3a91", codes=(1, 2))
        if (miss.returncode == 2) != log["truncated"]:
            raise Fail(f"a search without a match exits {miss.returncode} for truncated={log['truncated']}")
        ctx.metric("cli_runner_log_lines", log["text"].count("\n"))
