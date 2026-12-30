"""A health check that nothing answers says where the app does listen."""
from checks_apps import IMAGE, apps_on
from core import Fail, check


@check("apps.wrong_port_named", "lifecycle", kind="correctness", cost="light", serial=True)
def wrong_port_named(ctx):
    """nginx, which listens on 80, in an app that is set to 3000: the deploy fails and says both ports, and the app goes live once it is set to the one that was named."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, port=3000)
        e = apps.ended(a["id"], a["deployment"]["id"]).get("error") or {}
        if e.get("code") != "health_failed" or e.get("message") != "the app listens on port 80, but it is set to 3000" or e.get("listens_on") != 80:
            raise Fail(f"an app set to a port it does not listen on failed with {e}")
        d = apps.call("PATCH", f"/{a['id']}", {"port": e["listens_on"]})["deployment"]
        apps.live(a["id"], d["id"])
        ctx.metric("apps_wrong_port_named", e["listens_on"])
