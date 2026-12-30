"""How many VMs an app runs on, as `pt app` sets it. Beside checks_apps_vms.py, which sees them run."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_set_replicas", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_set_replicas(ctx):
    """pt app set --replicas changes how many VMs an app has, and a number that cannot be is refused and changes nothing.
    The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        done = 0
        for n, code_want, want in (("1", 0, 1), ("2", 0, 2), ("11", 1, 2), ("0", 1, 2), ("1", 0, 1)):
            code, said = _pt(ctx, cli, "set", a["id"], "--replicas", n)
            now = apps.call("GET", f"/{a['id']}")["replicas"]
            if (code, now) != (code_want, want):
                raise Fail(f"pt app set --replicas {n} exited {code}, want {code_want}; the app has {now}, want {want}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_set_replicas_steps", done)
