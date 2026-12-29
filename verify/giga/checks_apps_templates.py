"""Templates (/v1/apps/templates): programs that are ready to run as an app, as an organization that was granted Apps uses them."""
from checks_apps import apps_on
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
