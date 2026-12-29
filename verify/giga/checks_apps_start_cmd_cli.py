"""The command an app starts with, as `pt app` sets it. Beside checks_apps_start_cmd.py, which sees it start one on a real VM."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_set_start_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_set_start_cmd(ctx):
    """pt app set --start-cmd gives an app the command it starts with, --clear-start-cmd goes back to the image's own, and
    both at once is refused and changes nothing. The app has no source: nothing is deployed, so this needs no VM."""
    line = """node worker.js --name "a b" 'it''s' $HOME"""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        done = 0
        for flags, code_want, cmd in ((("--start-cmd", line), 0, ["sh", "-c", line]), (("--start-cmd", "x", "--clear-start-cmd"), 1, ["sh", "-c", line]), (("--clear-start-cmd",), 0, None)):
            code, said = _pt(ctx, cli, "set", a["id"], *flags)
            now = apps.call("GET", f"/{a['id']}")["start_cmd"]
            if (code, now) != (code_want, cmd):
                raise Fail(f"pt app set {' '.join(flags)} exited {code}, want {code_want}; the app has {now}, want {cmd}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_set_start_cmd_steps", done)
