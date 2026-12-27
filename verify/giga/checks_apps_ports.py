"""The other ports of an app (<slug>--<name>). Until the API takes them, what it says of them and which names it keeps free."""
from checks_apps import _name, apps_on
from core import Fail, check

ASKED = {"admin": 9000}


@check("apps.port_names", "lifecycle", kind="correctness", cost="light", serial=True)
def port_names(ctx):
    """No new app gets a name with "--", which is for the other ports of an app. Ports on a create, an edit or a deploy are refused as not available yet, and nothing is made or deployed; asking for none is taken."""
    with apps_on(ctx) as apps:
        slug = _name(ctx)
        seen = 0

        def refused(what, method, path, body, why):
            nonlocal seen
            code, b, _ = ctx.req(method, f"/v1/apps{path}", body, retry_503=False)
            if method == "POST" and not path and isinstance(b, dict) and b.get("id"):
                apps.made.append(b["id"])
            if code != 400 or why not in str(b):
                raise Fail(f"{what} -> HTTP {code}, want 400 and {why!r}: {str(b)[:300]}")
            seen += 1
            ctx.metric("apps_port_names_refused", seen)

        refused(f"an app named {slug}--admin", "POST", "", {"slug": f"{slug}--admin", "port": 80}, "other ports of an app")
        refused("a create with ports", "POST", "", {"slug": slug, "port": 80, "ports": ASKED}, "not available yet")
        if any(a["slug"].startswith(slug) for a in apps.call("GET", "")):
            raise Fail("a refused create made an app")
        a = apps.call("POST", "", {"slug": slug, "port": 80, "ports": None})
        apps.made.append(a["id"])
        refused("an edit with ports", "PATCH", f"/{a['id']}", {"ports": ASKED}, "not available yet")
        refused("a deploy with ports", "POST", f"/{a['id']}/deploy", {"source": {"kind": "image", "image": "nginx:1.27-alpine"}, "ports": ASKED}, "not available yet")
        if apps.call("GET", f"/{a['id']}/deployments"):
            raise Fail("a refused edit or deploy made a release")
