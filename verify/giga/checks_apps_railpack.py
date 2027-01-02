"""An app that has no Dockerfile is built by Railpack, from a repository and from an uploaded folder.

A host builds with Railpack when its agent says so (metadata.railpackV, host-agent build_railpack.go), and until every
host is rolled the control plane picks one that does. On a target where none does (not rolled, or not set up for rootless
builds behind the build egress guard) there is no Railpack to check, and these Skip saying so. They never read a
missing builder off a failed deploy: where a host has it, an app built any other way fails the check.
"""
import os
import re
import secrets
import tempfile
import time
from pathlib import Path

from checks_agents import _operator_key
from checks_apps import DEPLOY_S, _folder, _named, _pt, _until, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, Skip, check

# The apps are verify/giga/fixtures/railpack of this repository. A branch that changes them names itself here.
REPO, REF = "https://github.com/kortix-ai/platinum", os.environ.get("GIGA_RAILPACK_REF") or "main"
# What each builder says of itself in an app's log: Railpack's planner, BuildKit reading its plan, and nixpacks.
PLAN, BUILD, NIXPACKS = "\u2502 Railpack ", "load build definition from railpack-plan.json", " Nixpacks v"

# A folder with no Dockerfile.
NODE = {"package.json": '{"name":"f","version":"1.0.0","engines":{"node":"22.x"},"scripts":{"start":"node index.js"}}',
        "index.js": 'require("http").createServer((_, r) => r.end(`railpack-fixture folder ${process.version}\\n`)).listen(process.env.PORT)'}


def need_hosts(ctx, key, name, does):
    """The ready general hosts whose agent says of itself, with metadata.`key`, what `does` names. Skip if there is none."""
    code, rows, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers={"Authorization": f"Bearer {_operator_key(ctx)}"})
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(rows)[:160]}")
    ready = [h for h in rows if h.get("state") == "ready" and h.get("pool") in (None, "", "general")
             and str((h.get("metadata") or {}).get("cordoned", "")) != "true"]
    able = [h for h in ready if (h.get("metadata") or {}).get(key)]
    ctx.metric("hosts_ready", len(ready))
    ctx.metric(f"hosts_with_{name}", len(able))
    if not able:
        raise Skip(f"none of the {len(ready)} ready hosts {does} (metadata.{key}): not rolled, or not set up for it")
    return able


def _need_railpack(ctx):
    need_hosts(ctx, "railpackV", "railpack", "builds with Railpack")


def _repo(name):
    return {"kind": "git", "repo": REPO, "ref": REF, "subdir": f"verify/giga/fixtures/railpack/{name}"}


def _log(apps, app, deployment):
    text, cursor = "", 0
    while True:
        b = apps.call("GET", f"/{app}/deployments/{deployment}/logs?cursor={cursor}")
        text += b["text"]
        if not b["text"] or b.get("cursor", cursor) == cursor:
            return re.sub(r"\x1b\[[0-9;]*m", "", text)
        cursor = b["cursor"]


def _answer(apps, app, path="/"):
    return _until(f"{path} of the app to answer", lambda: (lambda r: r if r[0] == 200 else None)(apps.visit(app, path)), 60)[1]


def _built(apps, app, deployment, name):
    """The release is live, Railpack and nothing else built it, and it answers as the fixture `name` does. Its log."""
    apps.live(app["id"], deployment)
    log = _log(apps, app["id"], deployment)
    if PLAN not in log or BUILD not in log or NIXPACKS in log:
        raise Fail(f"the {name} app was not built by Railpack alone: {log[:1000]!r}")
    # What served before may still answer for a moment.
    body = _until(f"the {name} app to answer as itself", lambda: (lambda b: b if b.startswith(f"railpack-fixture {name} ") else None)(_answer(apps, app)), 60)
    apps.ctx.metric(f"railpack_{name}_version", body.split()[-1])
    return log


def _release(apps, app, change):
    """The release an edit queues, or one asked for when the edit queued none."""
    b = apps.call("PATCH", f"/{app['id']}", change)
    return (b.get("deployment") or apps.call("POST", f"/{app['id']}/deploy", {})["deployment"])["id"]


@check("apps.railpack_builds", "lifecycle", kind="correctness", cost="light", serial=True)
def railpack_builds(ctx):
    """A Node repository with no Dockerfile, nobody enrolled it: Railpack builds it with its build variables, whose
    secret value is not in the log, and it answers. A deploy cancelled while Railpack builds ends cancelled, and what
    serves goes on serving."""
    with apps_on(ctx) as apps:
        _need_railpack(ctx)
        mode, secret = secrets.token_hex(4), secrets.token_hex(20)
        a = apps.create(_repo("node"), port=8080, build_env={"FIXTURE_MODE": {"value": mode}, "FIXTURE_SECRET": {"value": secret, "secret": True}})
        log = _built(apps, a, a["deployment"]["id"], "node")
        if secret in log:
            raise Fail("the value of a secret build variable is in the build log")
        got, want = _answer(apps, a, "/built").strip(), f"mode={mode} secret={len(secret)}"
        if got != want:
            raise Fail(f"a build step saw {got!r}, not the app's build variables {want!r}")
        late = _release(apps, a, {"build_env": {"FIXTURE_MODE": {"value": "late"}}})
        _until("Railpack to build the release to cancel", lambda: BUILD in _log(apps, a["id"], late), DEPLOY_S, 0.5)
        apps.call("POST", f"/{a['id']}/deployments/{late}/cancel")
        d = apps.ended(a["id"], late)
        if d["status"] != "cancelled":
            raise Fail(f"a deploy cancelled while Railpack builds ended {d['status']}: {d.get('error')}")
        if _answer(apps, a, "/built").strip() != want:
            raise Fail("a cancelled deploy changed what is served")


@check("apps.railpack_languages", "lifecycle", kind="correctness", cost="heavy", serial=True)
def railpack_languages(ctx):
    """The languages Railpack is relied on for: Flask with a requirements.txt, FastAPI with a pyproject.toml and its
    uv.lock, Go modules with a command below cmd/, and Spring Boot with Maven, on a port that is not its own default.
    Each is built, boots and answers."""
    with apps_on(ctx) as apps:
        _need_railpack(ctx)
        a = apps.create(_repo("flask"), port=8080, ram_mb=1024)
        _built(apps, a, a["deployment"]["id"], "flask")
        for name in ("fastapi", "go"):
            _built(apps, a, _release(apps, a, {"source": _repo(name)}), name)
        _built(apps, a, _release(apps, a, {"source": _repo("maven"), "port": 9191}), "maven")


@check("apps.railpack_layouts", "lifecycle", kind="correctness", cost="heavy", serial=True)
def railpack_layouts(ctx):
    """Next.js, Python with Poetry, a Python app with a package.json beside it, which Railpack builds as Python, and
    Spring Boot with Gradle, in a module and in a project that has none, on a port that is not its own default. Each is
    built, boots and answers."""
    with apps_on(ctx) as apps:
        _need_railpack(ctx)
        a = apps.create(_repo("mixed"), port=8080, ram_mb=1024)
        _built(apps, a, a["deployment"]["id"], "mixed")
        for name in ("poetry", "next"):
            _built(apps, a, _release(apps, a, {"source": _repo(name)}), name)
        for name in ("gradle", "gradleroot"):
            _built(apps, a, _release(apps, a, {"source": _repo(name), "port": 9191}), name)


@check("apps.railpack_folder", "lifecycle", kind="correctness", cost="light", serial=True)
def railpack_folder(ctx):
    """An uploaded folder with no Dockerfile is built by Railpack. One with a nixpacks.toml is refused, naming the
    file, and never built without it. A Dockerfile goes before both."""
    legacy = {**NODE, "nixpacks.toml": '[start]\ncmd = "node other.js"\n'}
    dockerfile = 'FROM nginx:1.27-alpine\nRUN echo "railpack-fixture dockerfile 1" > /usr/share/nginx/html/index.html && sed -i "s/listen  *80;/listen 8080;/" /etc/nginx/conf.d/default.conf\n'
    with apps_on(ctx) as apps:
        _need_railpack(ctx)
        a = apps.create(_folder(ctx, NODE), port=8080)
        _built(apps, a, a["deployment"]["id"], "folder")
        refused = _release(apps, a, {"source": _folder(ctx, legacy)})
        d = apps.ended(a["id"], refused)
        if d["status"] != "failed" or "nixpacks.toml" not in str(d.get("error")):
            raise Fail(f"a folder with a nixpacks.toml ended {d['status']}: {d.get('error')}")
        log = _log(apps, a["id"], refused)
        if PLAN in log or NIXPACKS in log:
            raise Fail(f"a folder with a nixpacks.toml was built: {log[:1000]!r}")
        own = _release(apps, a, {"source": _folder(ctx, {**legacy, "Dockerfile": dockerfile})})
        apps.live(a["id"], own)
        if PLAN in _log(apps, a["id"], own):
            raise Fail("a folder with a Dockerfile was planned by Railpack")
        _until("the Dockerfile's app to answer", lambda: _answer(apps, a).startswith("railpack-fixture dockerfile"), 60)


@check("apps.cli_railpack_folder", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_railpack_folder(ctx):
    """pt app deploy <folder> takes a folder with no Dockerfile, says that Railpack builds it, and the app answers."""
    slug = f"giga-railpack-{int(time.time())}"
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        _need_railpack(ctx)
        for name, text in NODE.items():
            (Path(tmp) / name).write_text(text)
        code, said = _pt(ctx, cli, "deploy", tmp, "--app", slug, "--port", "8080", "--wait")
        a = _named(apps, slug)
        if code or not a or "Railpack builds the folder" not in said:
            raise Fail(f"pt app deploy <folder with no Dockerfile> exited {code}: {said[-300:]}")
        _built(apps, a, apps.call("GET", f"/{a['id']}/deployments")[0]["id"], "folder")
