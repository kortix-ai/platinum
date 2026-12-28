"""Projects, which group an organization's apps. None of this deploys anything, so it needs no VM."""
import contextlib

from checks_apps import _name, apps_on
from core import Fail, check


@contextlib.contextmanager
def _projects(apps):
    """Makes projects, and deletes them after the check."""
    made = []

    def make(name):
        p = apps.call("POST", "/projects", {"name": name})
        made.append(p["id"])
        return p
    try:
        yield make
    finally:
        for p in made:
            apps.ctx.req("DELETE", f"/v1/apps/projects/{p}", retry_503=False)


@check("apps.projects", "lifecycle", kind="correctness", cost="light", serial=True)
def projects(ctx):
    """A project is made, listed, renamed and deleted. Its name is taken in capitals too, it is no app, and no app can be put in it yet."""
    with apps_on(ctx) as apps, _projects(apps) as make:
        name, done = _name(ctx), 0

        def step(what, ok, said):
            nonlocal done
            if not ok:
                raise Fail(f"{what}: {str(said)[:300]}")
            done += 1
            ctx.metric("apps_project_steps", done)

        p = make(name)
        step("a new project has its name", p["name"] == name, p)
        code, b, _ = ctx.req("POST", "/v1/apps/projects", {"name": name.upper()}, retry_503=False)
        step("the same name in capitals is refused", code == 409 and b.get("code") == "project_name_taken", (code, b))
        apps.call("PATCH", f"/projects/{p['id']}", {"name": f"{name}-2"})
        step("the list has its new name", f"{name}-2" in [q["name"] for q in apps.call("GET", "/projects") if q["id"] == p["id"]], p["id"])
        step("the list of apps does not have it", p["id"] not in [a["id"] for a in apps.call("GET", "")], p["id"])
        code, b, _ = ctx.req("POST", "/v1/apps", {"slug": name, "port": 80, "project_id": p["id"]}, retry_503=False)
        if code == 201:
            apps.made.append(b["id"])
        step("an app in a project is refused, as not available yet", code == 400 and "not available yet" in str(b), (code, b))
        apps.call("DELETE", f"/projects/{p['id']}")
        code, b, _ = ctx.req("GET", f"/v1/apps/projects/{p['id']}", retry_503=False)
        step("a deleted project is gone", code == 404, (code, b))
