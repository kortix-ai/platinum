"""Templates (/v1/apps/templates): programs that are ready to run as an app, as an organization that was granted Apps uses them."""
from urllib.parse import urlsplit

from checks_apps import _name, apps_on
from core import Fail, check


@check("apps.templates_list", "lifecycle", kind="correctness", cost="light", serial=True)
def templates_list(ctx):
    """The list names every template once, each with the image it runs, pinned, its size, who may open it and what a deploy
    has to be given. Nothing is deployed, so this needs no VM."""
    with apps_on(ctx) as apps:
        said = apps.call("GET", "/templates")["templates"]
        if not said or len({t["id"] for t in said}) != len(said):
            raise Fail(f"the list is empty or names a template twice: {[t['id'] for t in said]}")
        for t in said:
            tag = t["image"].rsplit("/", 1)[-1]
            if not (("@sha256:" in tag or ":" in tag) and t["port"] and t["ram_mb"] and t["access_mode"] in ("public", "password", "token") and all(a["key"] and a["ask"] for a in t["asks"])):
                raise Fail(f"a template nobody could deploy as it is: {t}")
        ctx.metric("apps_templates_listed", len(said))


@check("apps.template_deploy", "lifecycle", kind="correctness", cost="light", serial=True)
def template_deploy(ctx):
    """An app from a template that asks for nothing runs on a real VM and answers at its address; what it needs and was not
    given is said before anything is made, and so is a template that is not there."""
    with apps_on(ctx) as apps:
        said = apps.call("GET", "/templates")["templates"]
        t = min((t for t in said if not t["asks"] and t["access_mode"] == "public"), key=lambda t: t["ram_mb"])
        had = len(apps.call("GET", ""))
        for path, body, ok in ((t["id"], {"slug": _name(ctx), "env": {"NOT_ASKED": "x"}}, 400), ("nothing", {"slug": _name(ctx)}, 404)):
            apps.call("POST", f"/templates/{path}/deploy", body, ok=(ok,))
        if len(apps.call("GET", "")) != had:
            raise Fail("a deploy that was refused left an app")
        a = apps.call("POST", f"/templates/{t['id']}/deploy", {"slug": _name(ctx)})
        apps.made.append(a["id"])
        apps.live(a["id"], a["deployment"]["id"])
        code, body = apps.visit(a, t["health_path"])
        if code != 200 or not body:
            raise Fail(f"{t['id']} is live, and its address {urlsplit(a['url']).netloc} answers {code}")
        if a["source"] != {"kind": "image", "image": t["image"]} or a["access_mode"] != t["access_mode"]:
            raise Fail(f"the app is not what the template says: {a['source']}, {a['access_mode']}")
        ctx.metric("apps_template_deployed", 1)
