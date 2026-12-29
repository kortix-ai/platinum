"""What the platform says of the ports an app listens on: of its main one when nothing answers there, and of its other one when nothing listens there."""
from checks_apps import IMAGE, _name, _until, apps_on
from core import Fail, Skip, check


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


@check("apps.closed_port_noted", "lifecycle", kind="correctness", cost="light", serial=True)
def closed_port_noted(ctx):
    """nginx, which listens on 80 alone, in an app whose other port is 9000: the release is live and its log says that nothing listens on 9000. With the port moved to one that nginx also listens on, the next release says nothing."""
    both = ["sh", "-c", "sed 's/80;/9001;/' /etc/nginx/conf.d/default.conf > /etc/nginx/conf.d/b.conf && exec nginx -g 'daemon off;'"]
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80, "source": {"kind": "image", "image": IMAGE}, "start_cmd": both, "ports": {"admin": 9000}}, ok=(201, 202, 400))
        if "ports: not available yet" in str(a.get("error")):
            raise Skip("this API gives an app no other port yet")
        apps.made.append(a["id"])
        log = lambda d: apps.call("GET", f"/{a['id']}/deployments/{d}/logs")["text"]
        first = a["deployment"]["id"]
        apps.live(a["id"], first)
        _until("the release's log to say that nothing listens on port 9000", lambda: "Nothing listened on port 9000 (admin)" in log(first), 60)
        now = apps.call("GET", f"/{a['id']}/deployments")[0]
        if (now["id"], now["status"], now["error"]) != (first, "live", None):
            raise Fail(f"after the note the release is {now['status']}, with the error {now['error']}")
        ctx.metric("apps_closed_port_noted", 1)
        d = apps.call("PATCH", f"/{a['id']}", {"ports": {"admin": 9001}})["deployment"]["id"]
        apps.live(a["id"], d)
        try:
            _until("a note", lambda: "[ports]" in log(d), 45)
        except Fail:
            return
        raise Fail(f"a release whose other port is open says {log(d)[-300:]!r}")
