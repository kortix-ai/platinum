"""Projects, which group an organization's apps. Only apps.project_release deploys anything, and needs VMs."""
import contextlib

from checks_apps import IMAGE, _name, apps_on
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


@check("apps.project_release", "lifecycle", kind="correctness", cost="light", serial=True)
def project_release(ctx):
    """What a project shares is in each release of its apps, and the app's own value wins. An edit of it waits: the project is then deployed, each app once, and one call more deploys nothing. A rollback runs with what its release was made with, says what is not shared any more, and leaves the app only its own."""
    with apps_on(ctx) as apps, _projects(apps) as make:
        name, done = _name(ctx), 0

        def step(what, got, want):
            nonlocal done
            if got != want:
                raise Fail(f"{what}: {str(got)[:300]}, want {str(want)[:300]}")
            done += 1
            ctx.metric("apps_project_release_steps", done)

        def env(app, d):
            r = apps.call("GET", f"/{app}/deployments/{d}")
            return {k: v.get("value", "secret") for k, v in r["env_snapshot"].items()}, (r["project_env"] or {}).get("runtime_env")

        p = make(name)
        path, plain = f"/projects/{p['id']}", lambda **kv: {k: {"value": v} for k, v in kv.items()}
        apps.call("PATCH", path, {"runtime_env": {**plain(K="1", LEVEL="info"), "TOKEN": {"value": f"shh-{ctx.run_id}", "secret": True}}})
        made = []
        for n, own in enumerate(({}, {"LEVEL": "debug"})):
            a = apps.call("POST", "", {"slug": f"{name}-{n}", "source": {"kind": "image", "image": IMAGE}, "port": 80, "cpu": 1, "ram_mb": 512, "disk_gb": 2, "project_id": p["id"], "runtime_env": plain(**own)})
            apps.made.append(a["id"])
            made.append((a["id"], a["deployment"]["id"]))
        for a, d in made:
            apps.live(a, d)
        (one, first), (two, other) = made
        step("the first release of an app", env(one, first), ({"K": "1", "LEVEL": "info", "TOKEN": "secret"}, ["K", "LEVEL", "TOKEN"]))
        step("one with its own value", env(two, other), ({"K": "1", "LEVEL": "debug", "TOKEN": "secret"}, ["K", "TOKEN"]))
        got = apps.call("PATCH", path, {"env_mode": "merge", "runtime_env": {**plain(K="2"), "TOKEN": None}})
        step("who waits for the edit", sorted(a["id"] for a in got["apps"] if a["changes_not_deployed"]), sorted([one, two]))
        went = {d["app_id"]: d["deployment"]["id"] for d in apps.call("POST", f"{path}/deploy")["deployments"]}
        step("who is deployed", sorted(went), sorted([one, two]))
        for a in (one, two):
            apps.live(a, went[a])
        step("the release after it", env(one, went[one]), ({"K": "2", "LEVEL": "info"}, ["K", "LEVEL"]))
        step("a second deploy", apps.call("POST", f"{path}/deploy"), {"deployments": [], "refused": []})
        back = apps.call("POST", f"/{one}/rollback", {"to_release": 1})
        apps.live(one, back["deployment"]["id"])
        step("the rollback", (env(one, back["deployment"]["id"])[0], back.get("no_longer_shared")), ({"K": "1", "LEVEL": "info", "TOKEN": "secret"}, {"runtime_env": ["TOKEN"], "build_env": []}))
        now = apps.call("GET", f"/{one}")
        step("the app after it", (now["runtime_env"], now["changes_not_deployed"]), ({}, True))
