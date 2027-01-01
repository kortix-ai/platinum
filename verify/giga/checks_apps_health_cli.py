"""How an app is asked whether it is well, as `pt app` sets it. Beside checks_apps_health.py, which sees one asked on a real VM."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_health_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_health_cmd(ctx):
    """pt app set gives an app a health command, asks only whether its program runs with --health-path none, takes the command away again, and refuses both flags at once. The app has no port and no source: nothing is deployed, so this needs no VM."""
    line = "pg_isready -q"
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "access_mode": "none", "health_path": None})
        apps.made.append(a["id"])
        done, cmd = 0, ["sh", "-c", line]
        for flags, code_want, want in ((("--health-cmd", line), 0, (None, cmd)), (("--health-path", "/up"), 0, ("/up", cmd)), (("--health-cmd", "x", "--clear-health-cmd"), 1, ("/up", cmd)),
                                       (("--clear-health-cmd", "--health-path", "none"), 0, (None, None))):
            code, said = _pt(ctx, cli, "set", a["id"], *flags)
            b = apps.call("GET", f"/{a['id']}")
            now = (b["healthPath"], b["health_cmd"])
            if (code, now) != (code_want, want):
                raise Fail(f"pt app set {' '.join(flags)} exited {code}, want {code_want}; the app has {now}, want {want}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_health_cmd_steps", done)
