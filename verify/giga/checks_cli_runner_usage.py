"""pt runner usage and pt runner repos ls against the API's own answers. Reads only: sync, enable and disable write."""
import json

from checks_cli_runner_runs import api, pt_runner
from core import Fail, check


@check("cli.runner_usage", "meta", kind="correctness", cost="light")
def runner_usage(ctx):
    """pt runner usage gives the API's total for a month, and repos ls every repository with its switch."""
    with pt_runner(ctx) as pt:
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
