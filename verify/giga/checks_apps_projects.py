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
    """A project's variables are stored, edited and shown as an app's are: a secret is never shown and stays when an edit does not name it, a merge changes what it names only, and too much is refused. An app in the project keeps its own apart."""
    with apps_on(ctx) as apps, _projects(apps) as make:
        name, secret, done = _name(ctx), f"shh-{ctx.run_id}", 0

        def step(what, ok, said):
            nonlocal done
            if not ok:
                raise Fail(f"{what}: {str(said)[:300]}")
            done += 1
            ctx.metric("apps_project_env_steps", done)

        p = make(name)
        path = f"/projects/{p['id']}"
        got = apps.call("PATCH", path, {"runtime_env": {"TOKEN": {"value": secret, "secret": True}, "MODE": {"value": "a"}}, "build_env": {"ARG": {"value": "b"}}})
        step("a project shares a secret and a plain variable", got["runtime_env"] == {"TOKEN": {"secret": True}, "MODE": {"secret": False, "value": "a"}} and "ARG" in got["build_env"], got["runtime_env"])
        got = apps.call("PATCH", path, {"env_mode": "merge", "runtime_env": {"MORE": {"value": "c"}}})
        step("a merge leaves the others", sorted(got["runtime_env"]) == ["MODE", "MORE", "TOKEN"] and "ARG" in got["build_env"], got["runtime_env"])
        got = apps.call("PATCH", path, {"runtime_env": {"MODE": {"value": "d"}}})
        step("a replace keeps the secret it does not name", sorted(got["runtime_env"]) == ["MODE", "TOKEN"], got["runtime_env"])
        a = apps.call("POST", "", {"slug": name, "port": 80, "project_id": p["id"], "runtime_env": {"OWN": {"value": "e"}}})
        apps.made.append(a["id"])
        step("an app in it has its own only", sorted(apps.call("GET", f"/{a['id']}")["runtime_env"]) == ["OWN"], a["runtime_env"])
        code, b, _ = ctx.req("PATCH", f"/v1/apps{path}", {"env_mode": "merge", "runtime_env": {"BIG": {"value": "x" * 40000}}, "build_env": {"BIG": {"value": "x" * 40000}}}, retry_503=False)
        step("more than a project can share is refused", code == 400 and b.get("code") == "project_env_too_large", (code, b))
        shown = str([apps.call("GET", path), apps.call("GET", "/projects"), apps.call("GET", f"/{a['id']}")])
        step("the secret is in no answer", secret not in shown, "an answer has the secret's value")
        apps.call("PATCH", f"/{a['id']}", {"project_id": None})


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
        apps.call("PATCH", path, {"runtime_env": {"K": {"value": "v"}}})
        got.append(apps.call("POST", f"{path}/deploy"))
        ctx.metric("apps_project_deploys_answered", len(got))
        if got != [none, none] or apps.call("GET", f"/{a['id']}/deployments"):
            raise Fail(f"nothing waits for a deploy, but: {str(got)[:300]}")
        apps.call("PATCH", f"/{a['id']}", {"project_id": None})
        code, b, _ = ctx.req("POST", "/v1/apps/projects/prj_nope/deploy", retry_503=False)
        if code != 404 or b.get("code") != "project_not_found":
            raise Fail(f"a project that is not there -> HTTP {code}: {str(b)[:300]}")
