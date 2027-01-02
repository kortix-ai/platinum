"""A .env file set on an app with `pt app env --env-file`. Beside checks_apps.py, which sets variables one by one."""
import tempfile
from pathlib import Path

from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_env_file", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_env_file(ctx):
    """pt app env --env-file sets every variable of the file, as a secret but for those of --plain, keeps the ones the file does
    not name, and prints no value; a file with a broken line is refused by its number and changes nothing. The app has no
    source: nothing is deployed, so this needs no VM."""
    value = "giga-" + "not-a-secret"
    with _cli() as cli, apps_on(ctx) as apps, tempfile.TemporaryDirectory() as tmp:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80, "runtime_env": {"KEPT": {"value": "1"}}})
        apps.made.append(a["id"])
        good, bad = Path(tmp) / "good.env", Path(tmp) / "bad.env"
        good.write_text(f'# a shop\nexport API_KEY="{value}"\nLOG_LEVEL=info # quiet\n')
        bad.write_text(f"LOG_LEVEL=debug\n{value}\n")
        want = {"KEPT": {"secret": False, "value": "1"}, "API_KEY": {"secret": True}, "LOG_LEVEL": {"secret": False, "value": "info"}}
        done = 0
        for path, code_want, line in ((good, 0, "API_KEY (secret); LOG_LEVEL (plain)"), (bad, 1, "bad.env line 2: this is not KEY=value")):
            code, said = _pt(ctx, cli, "env", a["id"], "--env-file", str(path), "--plain", "LOG_LEVEL")
            now = apps.call("GET", f"/{a['id']}")["runtime_env"]
            if value in said:
                raise Fail(f"pt app env --env-file {path.name} printed a value of the file")
            if code != code_want or now != want or line not in said:
                raise Fail(f"pt app env --env-file {path.name} exited {code}, want {code_want}; the app has {now}, want {want}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_env_file_steps", done)
