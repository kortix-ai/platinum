"""The command an app starts with, as `pt app` sets it. Beside checks_apps_start_cmd.py, which sees it start one on a real VM."""
import tempfile
from pathlib import Path

from checks_apps import IMAGE, _name, _named, _pt, apps_on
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


@check("apps.cli_config_cmds", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_config_cmds(ctx):
    """start_cmd and release_cmd in a folder's platinum.toml: the image's own command would end at once, so the app answers
    only if it starts with the one of the file, and the release command ran before it. The same file again changes nothing."""
    slug, start, release = _name(ctx), "exec nginx -g 'daemon off;'", "test -f /usr/share/nginx/html/index.html && echo giga-released"
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        src = Path(tmp)
        (src / "Dockerfile").write_text(f'FROM {IMAGE}\nCMD ["false"]\n')
        (src / "platinum.toml").write_text(f'name = "{slug}"\nport = 80\nstart_cmd = "{start}"\nrelease_cmd = "{release}"\n')
        for n in (1, 2):
            code, said = _pt(ctx, cli, "deploy", str(src), "--wait")
            a = _named(apps, slug)
            if code or not a:
                raise Fail(f"deploy {n} of the folder exited {code}: {said[-300:]}")
            now, last = apps.call("GET", f"/{a['id']}"), apps.call("GET", f"/{a['id']}/deployments")[0]
            ran = next((s["status"] for s in last["steps"] if s["name"] == "release"), None)
            got = now["start_cmd"], now["release_cmd"], ran, apps.visit(a)[0], "changes" in said
            if got != (["sh", "-c", start], ["sh", "-c", release], "done", 200, False):
                raise Fail(f"after deploy {n}: start command, release command, its step, a visit and whether the deploy said it changes something are {got}")
            ctx.metric("apps_cli_config_cmds_deploys", n)
