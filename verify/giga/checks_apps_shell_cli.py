"""`pt app shell`, as an organization that was granted Apps uses it. Beside checks_apps_shell.py, which reads the socket itself."""
from checks_apps import IMAGE, _cli, _pt, apps_on
from core import Fail, check


@check("apps.cli_shell", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_shell(ctx):
    """pt app shell says which release and VM it opened, runs what is typed there with the app's variables, and ends with
    the shell. Of an app that is stopped it says why there is no shell."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, runtime_env={"GIGA_SAYS": {"value": "giga"}})
        first = apps.live(a["id"], a["deployment"]["id"])
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        code, said = _pt(ctx, cli, "shell", a["id"], stdin='echo "$GIGA_SAYS-$((6*7))"\nexit\n')
        if code or f"in release {first['seq']}, VM {vm}" not in said or "giga-42" not in said:
            raise Fail(f"pt app shell exited {code}, want release {first['seq']}, VM {vm} and giga-42: {said[-500:]}")
        apps.call("POST", f"/{a['id']}/stop")
        code, said = _pt(ctx, cli, "shell", a["id"], stdin="exit\n")
        if not code or "stopped" not in said:
            raise Fail(f"pt app shell of a stopped app exited {code}: {said[-300:]}")
        ctx.metric("apps_cli_shell", 1)
