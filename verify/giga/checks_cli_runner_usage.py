"""pt runner usage and pt runner repos ls against the API's own answers. Reads only: sync, enable and disable write."""
import json

from checks_cli_runner_runs import api, pt_runner, runners_off
from core import Fail, check


@check("cli.runner_usage", "meta", kind="correctness", cost="light")
def runner_usage(ctx):
    """pt runner usage gives the API's total for a month, and repos ls every repository with its switch."""
    with pt_runner(ctx) as pt:
        # On a target without Runners (the load lane: 503 runners_unconfigured) the command must say so: exit 1, nothing on
        # stdout, the API's status and code on stderr, as cli.runner_runs asserts. A Skip here failed the release gate's
        # feature accounting (2026-12-25, 73201f615).
        code, body, _ = ctx.req("GET", '/v1/runners/usage?range=1d')
        if runners_off(code, body):
            p = pt("usage", "--range", "1d", codes=(1,))
            want = f"[{body.get('code')}]"
            if p.stdout.strip() or want not in p.stderr or f"({code})" not in p.stderr:
                raise Fail(f"with Runners off ({code} {body.get('code')}) pt runner usage does not say so: "
                           f"stdout={p.stdout[:120]!r} stderr={p.stderr[:200]!r}")
            ctx.metric("cli_runner_usage_jobs", 0)
            ctx.metric("cli_runner_repos_listed", 0)
            ctx.note(f"Runners is off on this target ({code} {body.get('code')}): pt runner usage exits 1 with {want}")
            return
        month = api(ctx, "/v1/runners/usage?range=1d")["end"][:7]
        want = api(ctx, f"/v1/runners/usage?period={month}")["total"]["jobs"]
        got = json.loads(pt("usage", "--period", month, "-o", "json").stdout)["total"]["jobs"]
        after = api(ctx, f"/v1/runners/usage?period={month}")["total"]["jobs"]
        if not want <= got <= after:
            raise Fail(f"pt runner usage counts {got} jobs in {month}, the API {want} to {after}")
        if "total" not in pt("usage", "--period", month, "--by", "label").stdout:
            raise Fail("pt runner usage prints no total")
        repos = api(ctx, "/v1/runners/repos")["repos"]
        lines = [line.split() for line in pt("repos", "ls").stdout.splitlines()[1:]]
        shown = {line[0]: line[1] for line in lines if len(line) > 1}
        for r in repos:
            if shown.get(r["full_name"]) != ("yes" if r["enabled"] else "no"):
                raise Fail(f"pt runner repos ls shows {r['full_name']} as {shown.get(r['full_name'])}, enabled is {r['enabled']}")
        ctx.metric("cli_runner_usage_jobs", got)
        ctx.metric("cli_runner_repos_listed", len(repos))
