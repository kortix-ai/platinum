"""How an app is asked whether it is well. Until the API takes a health command, what it says of one."""
from checks_apps import IMAGE, _name, apps_on
from core import Fail, check

READY = ["pg_isready", "-q"]


@check("apps.health_cmd_refused", "lifecycle", kind="correctness", cost="light", serial=True)
def health_cmd_refused(ctx):
    """A health command on a create, an edit or a deploy is refused as not available yet, and nothing is made or deployed; asking for none is taken."""
    with apps_on(ctx) as apps:
        slug, seen = _name(ctx), 0

        def refused(what, method, path, body):
            nonlocal seen
            code, b, _ = ctx.req(method, f"/v1/apps{path}", body, retry_503=False)
            if method == "POST" and not path and isinstance(b, dict) and b.get("id"):
                apps.made.append(b["id"])
            if code != 400 or "not available yet" not in str(b):
                raise Fail(f"{what} with a health command -> HTTP {code}, want 400 and that it is not available yet: {str(b)[:300]}")
            seen += 1
            ctx.metric("apps_health_cmd_refused", seen)

        refused("a create", "POST", "", {"slug": slug, "port": 80, "health_cmd": READY})
        if any(a["slug"] == slug for a in apps.call("GET", "")):
            raise Fail("a refused create made an app")
        a = apps.call("POST", "", {"slug": slug, "port": 80, "health_cmd": None})
        apps.made.append(a["id"])
        refused("an edit", "PATCH", f"/{a['id']}", {"health_cmd": READY})
        refused("a deploy", "POST", f"/{a['id']}/deploy", {"source": {"kind": "image", "image": IMAGE}, "health_cmd": READY})
        if apps.call("GET", f"/{a['id']}/deployments"):
            raise Fail("a refused edit or deploy made a release")
