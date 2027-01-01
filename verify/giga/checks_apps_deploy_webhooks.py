"""app.deploy_succeeded and app.deploy_failed, as an organization that has Apps uses them: Apps is turned on for this
org alone while a check runs (checks_apps.apps_on), and the target keeps its own settings.
"""
import secrets
import time

from checks_apps import IMAGE, _until, apps_on
from checks_apps_alerts import _failed_deploy
from checks_deep_account import Receiver, Undo, envelope, hide, new_webhook, sig_ok
from core import Fail, check

EVENTS = ["app.deploy_succeeded", "app.deploy_failed"]


@check("apps.deploy_webhook", "lifecycle", kind="correctness", cost="heavy", serial=True)
def deploy_webhook(ctx):
    """A deploy that goes live and one that fails each reach a webhook that asks for them, once, signed, with the app's address and the error the API shows. A deploy that was cancelled is not told, and a webhook for other events gets neither."""
    with apps_on(ctx) as apps, Undo(ctx) as undo:
        rcv, secret, tag = Receiver(ctx), hide("giga-" + secrets.token_hex(16)), ctx.run_id
        new_webhook(ctx, undo, rcv.at(f"deploys/{tag}"), EVENTS, secret)
        new_webhook(ctx, undo, rcv.at(f"other/{tag}"), ["template.state_updated"])
        got = lambda path: [r for r in rcv.records() if r["path"].startswith(f"/{path}/{tag}") and r["h"].get("x-pt-event", "").startswith("app.")]

        app = apps.create({"kind": "image", "image": IMAGE})
        aid, good = app["id"], app["deployment"]["id"]
        apps.live(aid, good)
        t = time.monotonic()
        _until("the call of the good deploy", lambda: got("deploys"), 60, 0.5)
        ctx.metrics["succeeded_after_s"] = round(time.monotonic() - t, 1)

        bad = _failed_deploy(apps, aid, ctx)
        t = time.monotonic()
        _until("the call of the failed deploy", lambda: len(got("deploys")) >= 2, 60, 0.5)
        ctx.metrics["failed_after_s"] = round(time.monotonic() - t, 1)

        # Its image is not on any host yet, so there is time to cancel it.
        gone = apps.call("POST", f"/{aid}/deploy", {"source": {"kind": "image", "image": "nginx:1.26-alpine"}})["deployment"]["id"]
        apps.call("POST", f"/{aid}/deployments/{gone}/cancel")
        if (ended := apps.ended(aid, gone))["status"] != "cancelled":
            raise Fail(f"a deploy cancelled right away ended {ended['status']}")
        time.sleep(35)  # longer than the worker waits before it asks again

        calls = got("deploys")
        ctx.metrics["calls"] = len(calls)
        said = [(r["h"]["x-pt-event"], envelope(r)["data"]["deployment_id"]) for r in calls]
        if said != [(EVENTS[0], good), (EVENTS[1], bad)]:
            raise Fail(f"{good} went live, {bad} failed and {gone} was cancelled; the webhook got {said}")
        if not all(sig_ok(r, secret) for r in calls):
            raise Fail("a call is not signed with the webhook's secret")
        first, second = (envelope(r)["data"] for r in calls)
        url, error = apps.call("GET", f"/{aid}")["url"], apps.call("GET", f"/{aid}/deployments/{bad}")["error"]
        if (first["app_id"], first["url"], first["trigger"], first["error"]) != (aid, url, "create", None):
            raise Fail(f"the good deploy of {url} says {first}")
        if (second["app_id"], second["url"], second["error"]) != (aid, url, error) or not error:
            raise Fail(f"the API says {error} of the failed deploy, and the webhook {second}")
        if got("other"):
            raise Fail("a webhook for template events heard of a deploy")
