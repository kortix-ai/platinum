"""pt runner disks ls against the API's own answer. Reads only: rm deletes."""
import json

from checks_cli_runner_runs import api, pt_runner, runners_off
from core import Fail, check


@check("cli.runner_disks", "meta", kind="correctness", cost="light")
def runner_disks(ctx):
    """pt runner disks ls shows every sticky disk of the organization."""
    with pt_runner(ctx) as pt:
        # On a target without Runners (the load lane: 503 runners_unconfigured) the command must say so: exit 1, nothing on
        # stdout, the API's status and code on stderr, as cli.runner_runs asserts. A Skip here failed the release gate's
        # feature accounting (2026-12-25, 73201f615).
        code, body, _ = ctx.req("GET", '/v1/runners/sticky')
        if runners_off(code, body):
            p = pt("disks", "ls", codes=(1,))
            want = f"[{body.get('code')}]"
            if p.stdout.strip() or want not in p.stderr or f"({code})" not in p.stderr:
                raise Fail(f"with Runners off ({code} {body.get('code')}) pt runner disks ls does not say so: "
                           f"stdout={p.stdout[:120]!r} stderr={p.stderr[:200]!r}")
            ctx.metric("cli_runner_disks_listed", 0)
            ctx.note(f"Runners is off on this target ({code} {body.get('code')}): pt runner disks ls exits 1 with {want}")
            return
        before = {d["id"] for d in api(ctx, "/v1/runners/sticky")["disks"]}
        table = pt("disks", "ls").stdout
        listed = {d["id"] for d in json.loads(pt("disks", "ls", "-o", "json").stdout)["disks"]}
        steady = before & {d["id"] for d in api(ctx, "/v1/runners/sticky")["disks"]}
        missing = [i for i in steady if i not in listed or i not in table]
        if missing:
            raise Fail(f"pt runner disks ls leaves out {missing}")
        ctx.metric("cli_runner_disks_listed", len(steady))
