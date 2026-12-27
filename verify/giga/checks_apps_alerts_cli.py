"""An app's alerts as a CLI user sees and sets them. Beside checks_apps.py, whose rules hold here too."""
from checks_apps import IMAGE, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_alert", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_alert(ctx):
    """pt app alert: app_down and deploy_failed are on from the start, CPU and disk are off with their limit in percent, set changes only what is given, a kind that is none is refused by name, reset puts the default back."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        # The settings alone: how each stands moves by itself while the app deploys.
        is_now = lambda: {r["kind"]: {k: r[k] for k in ("on", "is_default", "for_minutes", "email", "webhook")} for r in apps.call("GET", f"/{a['id']}/alerts")["alerts"]}

        def pt(*args, want=0, says=()):
            code, said = _pt(ctx, cli, "alert", *args)
            if code != want or any(w not in said for w in says):
                raise Fail(f"pt app alert {' '.join(args)} exited {code}, wanted {want} and {says}, and said {said[-300:]!r}")

        pt("ls", a["id"], says=["app_down", "deploy_failed", "above 90%, 10m", "above 80%, 10m"])
        was = is_now()
        if not (was["app_down"]["on"] and was["deploy_failed"]["on"]) or any(r["on"] for k, r in was.items() if k not in ("app_down", "deploy_failed")):
            raise Fail(f"a new app has these alerts on: {[k for k, r in was.items() if r['on']]}")
        pt("set", a["id"], "app-down", "--for", "10m", "--email", "off", says=["app_down is on (10m)"])
        pt("set", a["id"], "app_down", "--off", says=["app_down is off"])
        now = is_now()
        if now != {**was, "app_down": {"on": False, "is_default": False, "for_minutes": 10, "email": False, "webhook": True}}:
            raise Fail(f"two changes to app_down left {now}")
        pt("set", a["id"], "app_dwon", "--on", want=1, says=["no such alert"])
        pt("reset", a["id"], "app_down", says=["app_down is on"])
        back = is_now()
        ctx.metric("apps_cli_alert_back_to_default", int(back == was))
        if back != was:
            raise Fail(f"after reset the alerts are {back}, and were {was}")
