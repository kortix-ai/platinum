"""pt runner tests summary, flaky and quarantined against the API's own answers. Reads only: quarantine and unquarantine write."""
import json
import re

from checks_cli_runner_runs import api, pt_runner
from core import Fail, check


@check("cli.runner_tests", "meta", kind="correctness", cost="light")
def runner_tests(ctx):
    """pt runner tests summary gives the API's counts, and flaky and quarantined its lists."""
    with pt_runner(ctx) as pt:
        s = api(ctx, "/v1/runners/tests/summary?days=14")
        shown = pt("tests", "summary", "--days", "14").stdout
        for label, key in (("tests, last 14 days", "tests"), ("flaky tests, right now", "flaky"), ("quarantined tests, right now", "quarantined")):
            m = re.search(rf"^{label}\s+(\d+)\s*$", shown, re.M)
            if not m or abs(int(m[1]) - s["kpis"][key]) > 2:   # results may arrive meanwhile
                raise Fail(f"pt runner tests summary shows {label} as {m and m[1]}, the API {s['kpis'][key]}")
        marked = {t["id"] for t in api(ctx, "/v1/runners/tests/quarantine")["tests"] if t["quarantined_at"]}
        listed = {t["id"] for t in json.loads(pt("tests", "quarantined", "-o", "json").stdout)}
        if marked != listed:
            raise Fail(f"pt runner tests quarantined lists {sorted(listed)[:5]}, the API {sorted(marked)[:5]}")
        flaky = json.loads(pt("tests", "flaky", "-o", "json").stdout)
        if abs(len(flaky) - len(s["flakiest"])) > 2:
            raise Fail(f"pt runner tests flaky lists {len(flaky)}, the API {len(s['flakiest'])}")
        ctx.metric("cli_runner_tests_recorded", s["kpis"]["tests"])
        ctx.metric("cli_runner_tests_quarantined", len(listed))
