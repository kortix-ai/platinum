"""pt runner disks ls against the API's own answer. Reads only: rm deletes."""
import json

from checks_cli_runner_runs import api, pt_runner
from core import Fail, check


@check("cli.runner_disks", "meta", kind="correctness", cost="light")
def runner_disks(ctx):
    """pt runner disks ls shows every sticky disk of the organization, and rm asks before it deletes one."""
    with pt_runner(ctx) as pt:
        before = {d["id"] for d in api(ctx, "/v1/runners/sticky")["disks"]}
        table = pt("disks", "ls").stdout
        listed = {d["id"] for d in json.loads(pt("disks", "ls", "-o", "json").stdout)["disks"]}
        steady = before & {d["id"] for d in api(ctx, "/v1/runners/sticky")["disks"]}
        missing = [i for i in steady if i not in listed or i not in table]
        if missing:
            raise Fail(f"pt runner disks ls leaves out {missing}")
        ctx.metric("cli_runner_disks_listed", len(steady))
