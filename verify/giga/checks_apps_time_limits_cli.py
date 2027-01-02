"""How long an app may take to start, and its release command to run, as `pt app` sets it. Beside checks_apps_time_limits.py, which sees both kept on real VMs."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_set_time_limits", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_set_time_limits(ctx):
    """pt app set --start-timeout and --release-timeout give an app minutes, more than the most there is changes nothing,
    and 0 goes back to the usual time. The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        done = 0
        for start, release, code_want, want in (("10", "30", 0, [10, 30]), ("16", "30", 1, [10, 30]), ("0", "0", 0, [None, None])):
            code, said = _pt(ctx, cli, "set", a["id"], "--start-timeout", start, "--release-timeout", release)
            now = apps.call("GET", f"/{a['id']}")
            has = [now["start_timeout_minutes"], now["release_timeout_minutes"]]
            if (code, has) != (code_want, want):
                raise Fail(f"pt app set --start-timeout {start} --release-timeout {release} exited {code}, want {code_want}; the app has {has}, want {want}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_set_time_limits_steps", done)
