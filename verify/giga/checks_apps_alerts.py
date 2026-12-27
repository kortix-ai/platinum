"""An app's alerts (/v1/apps/:id/alerts), as an organization that has Apps uses them: Apps is turned on for
this org alone while a check runs (checks_apps.apps_on), and the target keeps its own settings.
"""
import time

from checks_apps import apps_on
from core import Fail, check


def _empty_app(apps, ctx):
    """An app with nothing deployed: it needs no host."""
    app = apps.call("POST", "", {"slug": f"giga-{ctx.run_id[-6:].lower()}-al-{int(time.time()) % 100000}", "port": 80})["id"]
    apps.made.append(app)
    return app


def _alerts(apps, app):
    return {a["kind"]: a for a in apps.call("GET", f"/{app}/alerts")["alerts"]}


@check("apps.alert_settings", "lifecycle", kind="correctness", cost="light", serial=True)
def alert_settings(ctx):
    """An app starts with "app is down" and "deploy failed" on. A change to one is kept and leaves the other as it was, a reset undoes it, and a field or an alert that does not exist is refused."""
    with apps_on(ctx) as apps:
        app = _empty_app(apps, ctx)
        first = _alerts(apps, app)
        on = {k: (a["on"], a["is_default"], a["for_minutes"]) for k, a in first.items()}
        if on.get("app_down") != (True, True, 2) or on.get("deploy_failed") != (True, True, None):
            raise Fail(f"a new app's alerts are {on}")
        changed = apps.call("PUT", f"/{app}/alerts/app_down", {"for_minutes": 10, "email": False})
        now = _alerts(apps, app)
        if now["app_down"] != changed or (changed["for_minutes"], changed["email"], changed["on"], changed["is_default"]) != (10, False, True, False):
            raise Fail(f"asked for 10 minutes without mail, answered {changed}, reads {now['app_down']}")
        if now["deploy_failed"] != first["deploy_failed"]:
            raise Fail(f"a change to app_down changed deploy_failed: {now['deploy_failed']}")
        apps.call("DELETE", f"/{app}/alerts/app_down")
        if _alerts(apps, app) != first:
            raise Fail(f"after the reset the alerts are {_alerts(apps, app)}, and were {first}")
        refused = {
            "a stretch nobody offers": ctx.req("PUT", f"/v1/apps/{app}/alerts/app_down", {"for_minutes": 3})[0],
            "a field deploy_failed does not have": ctx.req("PUT", f"/v1/apps/{app}/alerts/deploy_failed", {"for_minutes": 5})[0],
            "an unknown filter": ctx.req("GET", f"/v1/apps/{app}/alerts?kind=app_down")[0],
            "an unknown alert": ctx.req("PUT", f"/v1/apps/{app}/alerts/nope", {"on": True})[0],
        }
        ctx.metrics["refused"] = sum(v in (400, 404) for v in refused.values())
        if list(refused.values()) != [400, 400, 400, 404]:
            raise Fail(f"answered {refused}")
