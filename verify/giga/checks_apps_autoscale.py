"""The range of VMs of an app, as its owner sets it. No VM here: that the platform moves within it by load is
apps/autoscale.int.test.ts and the simulation in apps/autoscale.test.ts."""
from checks_apps import _name, apps_on
from core import Fail, check


@check("apps.autoscale_range", "lifecycle", kind="correctness", cost="light", serial=True)
def autoscale_range(ctx):
    """An app takes a range of VMs, starts at its smallest and shows it; its number of VMs cannot be set by hand while it is on, and turning it off keeps the number. A range that makes no sense is refused. The app has no source: nothing is deployed, so this needs no VM."""
    steps = (
        ({"autoscale": {"min": 2, "max": 4}}, 200, (2, {"min": 2, "max": 4, "cpu": 70})),
        ({"replicas": 3}, 409, (2, {"min": 2, "max": 4, "cpu": 70})),
        ({"autoscale": {"min": 3, "max": 5, "cpu": 50}}, 200, (3, {"min": 3, "max": 5, "cpu": 50})),
        ({"autoscale": {"min": 4, "max": 2}}, 400, (3, {"min": 3, "max": 5, "cpu": 50})),
        ({"autoscale": {"min": 1, "max": 11}}, 400, (3, {"min": 3, "max": 5, "cpu": 50})),
        ({"autoscale": None}, 200, (3, None)),
        ({"autoscale": {"min": 1, "max": 2}}, 200, (2, {"min": 1, "max": 2, "cpu": 70})),
        ({"autoscale": None, "replicas": 1}, 200, (1, None)),
    )
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        for n, (body, want_code, want) in enumerate(steps):
            code, b, _ = ctx.req("PATCH", f"/v1/apps/{a['id']}", body, retry_503=False)
            now = apps.call("GET", f"/{a['id']}")
            if (code, now["replicas"], now.get("autoscale", "none known")) != (want_code, *want):
                raise Fail(f"PATCH {body} -> HTTP {code}, want {want_code}; the app has {now['replicas']} VM(s) and the range {now.get('autoscale', 'none known')}, want {want}: {str(b)[:200]}")
            if code == 409 and b.get("code") != "autoscale_on":
                raise Fail(f"PATCH {body} was refused with {str(b)[:200]}")
            ctx.metric("apps_autoscale_range_steps", n + 1)
