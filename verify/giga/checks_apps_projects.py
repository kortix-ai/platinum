"""Projects, which group an organization's apps. Nothing here deploys anything, or needs a VM."""
import contextlib

from checks_apps import _name, apps_on
from core import Fail, check


@contextlib.contextmanager
def _projects(apps):
    """Makes projects, and deletes them after the check, also one that failed with apps in it: those are taken out first."""
    made = []

    def make(name):
        p = apps.call("POST", "/projects", {"name": name})
        made.append(p["id"])
        return p
    try:
        yield make
    finally:
        for p in made:
            _, left, _ = apps.ctx.req("GET", f"/v1/apps/projects/{p}", retry_503=False)
            for a in (left or {}).get("apps", []):
                apps.ctx.req("PATCH", f"/v1/apps/{a['id']}", {"project_id": None}, retry_503=False)
            apps.ctx.req("DELETE", f"/v1/apps/projects/{p}", retry_503=False)


@check("apps.projects", "lifecycle", kind="correctness", cost="light", serial=True)
def projects(ctx):
    """A project is made, listed, renamed and deleted. Its name is taken in capitals too, and it is no app. It shares no variables yet, and says so. With an app in it, it is not deleted; without, the app stays."""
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
        code, b, _ = ctx.req("PATCH", f"/v1/apps/projects/{p['id']}", {"runtime_env": {"K": {"value": "v"}}}, retry_503=False)
        step("it shares no variables yet", code == 400 and "not available yet" in str(b), (code, b))
        step("the list of apps does not have it", p["id"] not in [a["id"] for a in apps.call("GET", "")], p["id"])
        a = apps.call("POST", "", {"slug": name, "port": 80, "project_id": p["id"]})
        apps.made.append(a["id"])
        inside = apps.call("GET", f"/projects/{p['id']}")["apps"]
        step("an app made in the project is in it", a["project_id"] == p["id"] and [x["id"] for x in inside] == [a["id"]], (a, inside))
        code, b, _ = ctx.req("DELETE", f"/v1/apps/projects/{p['id']}", retry_503=False)
        step("a project with an app is not deleted", code == 409 and b.get("code") == "project_has_apps", (code, b))
        apps.call("PATCH", f"/{a['id']}", {"project_id": None})
        apps.call("DELETE", f"/projects/{p['id']}")
        code, b, _ = ctx.req("GET", f"/v1/apps/projects/{p['id']}", retry_503=False)
        step("a deleted project is gone", code == 404, (code, b))
        step("the app that was in it is not", apps.call("GET", f"/{a['id']}")["project_id"] is None, a)


@check("apps.project_deploy", "lifecycle", kind="correctness", cost="light", serial=True)
def project_deploy(ctx):
    """Deploying a project deploys the apps that an edit waits for: none in an empty project, and none that was never deployed."""
    with apps_on(ctx) as apps, _projects(apps) as make:
        name, none = _name(ctx), {"deployments": [], "refused": []}
        p = make(name)
        path = f"/projects/{p['id']}"
        got = [apps.call("POST", f"{path}/deploy")]
        a = apps.call("POST", "", {"slug": name, "port": 80, "project_id": p["id"]})
        apps.made.append(a["id"])
        got.append(apps.call("POST", f"{path}/deploy"))
        ctx.metric("apps_project_deploys_answered", len(got))
        if got != [none, none] or apps.call("GET", f"/{a['id']}/deployments"):
            raise Fail(f"nothing waits for a deploy, but: {str(got)[:300]}")
        apps.call("PATCH", f"/{a['id']}", {"project_id": None})
        code, b, _ = ctx.req("POST", "/v1/apps/projects/prj_nope/deploy", retry_503=False)
        if code != 404 or b.get("code") != "project_not_found":
            raise Fail(f"a project that is not there -> HTTP {code}: {str(b)[:300]}")
