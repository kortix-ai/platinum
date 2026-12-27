"""An app's traces as a CLI user sees them. The requests come from checks_apps_observe.py, whose rules hold here too."""
from checks_apps import _pt, _until, apps_on
from checks_apps_observe import STORED_S, Tracing, _needs_store
from checks_cli_volume_labels import _cli
from checks_telemetry import passes_without_store
from core import Fail, check


@check("apps.cli_traces", "lifecycle", kind="correctness", cost="light", serial=True)
@passes_without_store
def cli_traces(ctx):
    """pt app traces lists a request an app told of, and not under a filter it does not match; pt app trace shows its steps, each under the one that began it."""
    with _cli() as cli, apps_on(ctx) as apps:
        empty, _ = _needs_store(ctx, apps, "traces")

        def pt(*args, want=0):
            code, said = _pt(ctx, cli, *args, PLATINUM_OUTPUT="table")
            if code != want:
                raise Fail(f"pt app {' '.join(args)} exited {code}, wanted {want}, and said {said[-300:]!r}")
            return said

        if "no requests with traces" not in pt("traces", empty["id"]):
            raise Fail("an app that never ran is not said to have no traces")
        p = Tracing(ctx, apps, empty)
        trace, app = p.request(), p.app["id"]
        _until(f"trace {trace}", lambda: trace in pt("traces", app), STORED_S, 1)
        listed = pt("traces", app, "--slow", "500ms", "--errors", "--route", "GET /giga/:id")
        row = next((r.split() for r in listed.splitlines() if trace in r), [])
        if row[2:] != ["GET", "/giga/:id", "503", "1.00s", "2", trace]:
            raise Fail(f"the request that was sent is listed as {listed[-300:]!r}")
        if trace in pt("traces", app, "--slow", "5s"):
            raise Fail("a request of one second is listed among those of five")
        steps = [r.rstrip() for r in pt("trace", app, trace).splitlines()]
        at = next((i for i, r in enumerate(steps) if r.startswith("GET /giga/:id")), None)
        if at is None or len(steps) < at + 2 or not steps[at].endswith("failed") or not steps[at + 1].startswith("  SELECT giga"):
            raise Fail(f"its steps are shown as {steps}")
        if "no trace of this app" not in pt("trace", app, "0" * 32, want=1):
            raise Fail("a trace that is not there is not said to be missing")
        ctx.metric("apps_cli_trace_steps", len(steps) - at)
        return p.how
