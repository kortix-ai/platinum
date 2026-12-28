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
    """A project is made, listed, renamed and deleted. Its name is taken in capitals too, and it is no app. With an app in it, it is not deleted; without, the app stays."""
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


@check("apps.project_env", "lifecycle", kind="correctness", cost="light", serial=True)
def project_env(ctx):
    """A variable that a project would share is refused as not available yet, on a create and on an edit, and nothing is made or changed."""
    with apps_on(ctx) as apps, _projects(apps) as make:
        name, seen = _name(ctx), 0
        p = make(name)
        for method, path, extra in (("PATCH", f"/{p['id']}", {}), ("POST", "", {"name": f"{name}-2"})):
            for env in ("runtime_env", "build_env"):
                code, b, _ = ctx.req(method, f"/v1/apps/projects{path}", {**extra, env: {"K": {"value": "v"}}}, retry_503=False)
                if code != 400 or "not available yet" not in str(b):
                    raise Fail(f"{method} with {env} -> HTTP {code}, want 400 and 'not available yet': {str(b)[:300]}")
                seen += 1
                ctx.metric("apps_project_env_refused", seen)
        if [q["name"] for q in apps.call("GET", "/projects") if q["name"].startswith(name)] != [name]:
            raise Fail("a refused create made a project")
