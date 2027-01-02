"""The range of VMs of an app, as `pt app` sets it. Beside checks_apps_autoscale.py, which has the rules of a range."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_set_replicas_range", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_set_replicas_range(ctx):
    """pt app set --replicas gives an app a range of VMs, another that keeps its percent, or a number, which ends the range; a range the wrong way round is refused and changes nothing. The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        for n, (flags, code_want, want) in enumerate((
            (("--replicas", "2-4", "--replicas-cpu", "50"), 0, (2, {"min": 2, "max": 4, "cpu": 50})),
            (("--replicas", "1-5"), 0, (2, {"min": 1, "max": 5, "cpu": 50})),
            (("--replicas", "5-1"), 1, (2, {"min": 1, "max": 5, "cpu": 50})),
            (("--replicas", "3"), 0, (3, None)),
        )):
            code, said = _pt(ctx, cli, "set", a["id"], *flags)
            now = apps.call("GET", f"/{a['id']}")
            if (code, now["replicas"], now["autoscale"]) != (code_want, *want):
                raise Fail(f"pt app set {' '.join(flags)} exited {code}, want {code_want}; the app has {now['replicas']} VM(s) and the range {now['autoscale']}, want {want}: {said[-300:]}")
            ctx.metric("apps.cli_set_replicas_range_steps", n + 1)
