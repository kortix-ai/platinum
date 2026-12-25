"""pt runner rightsize and pt runner resources against the API's own answers. Reads only."""
import json

from checks_cli_runner_runs import api, pt_runner, runners_off
from core import Fail, check


@check("cli.runner_rightsize", "meta", kind="correctness", cost="light")
def runner_rightsize(ctx):
    """pt runner rightsize lists every job the API judged, and resources gives the advice for one. On a target without
    Runners (the load lane: 503 runners_unconfigured) it says so: exit 1, nothing on stdout, the API's status and code."""
    with pt_runner(ctx) as pt:
        code, body, _ = ctx.req("GET", "/v1/runners/rightsize?days=14")
        if runners_off(code, body):
            p = pt("rightsize", "--days", "14", codes=(1,))
            want = f"[{body.get('code')}]"
            if p.stdout.strip() or want not in p.stderr or f"({code})" not in p.stderr:
                raise Fail(f"with Runners off ({code} {body.get('code')}) pt runner rightsize does not say so: "
                           f"stdout={p.stdout[:120]!r} stderr={p.stderr[:200]!r}")
            ctx.metric("cli_runner_rightsize_jobs", 0)
            ctx.note(f"Runners is off on this target ({code} {body.get('code')}): pt runner rightsize exits 1 with {want}")
            return
        want = api(ctx, "/v1/runners/rightsize?days=14")["groups"]
        got = pt("rightsize", "--days", "14")
        rows = json.loads(pt("rightsize", "-o", "json").stdout)["groups"]
        if abs(len(rows) - len(want)) > 2:   # a job may finish, or pass 14 days, meanwhile
            raise Fail(f"pt runner rightsize lists {len(rows)} jobs, the API {len(want)}")
        if not want and "no job was measured" not in got.stderr:
            raise Fail("an empty list gives no reason")
        ctx.metric("cli_runner_rightsize_jobs", len(rows))
        jobs = api(ctx, "/v1/runners/runs?view=jobs&range=7d&limit=1")["rows"]
        if not jobs:
            ctx.note("no job in the last 7 days: no resources to read")
            return
        r = api(ctx, f"/v1/runners/jobs/{jobs[0]['id']}/resources")
        shown = pt("resources", str(jobs[0]["id"]))
        if r["job"]["repo"] not in shown.stdout or (not r["points"] and "no samples" not in shown.stderr):
            raise Fail(f"pt runner resources {jobs[0]['id']} shows {shown.stdout[:200]!r}")
        ctx.metric("cli_runner_resource_samples", len(r["points"]))
