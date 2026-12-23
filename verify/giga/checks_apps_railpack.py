"""Which builder an app with no Dockerfile gets: nixpacks, or Railpack for an app its operator enrolled in the trial.

Enrolment is the control plane's PT_RAILPACK_TRIAL_APPS, a list of app ids. No API sets it, so a check cannot enrol
an app it makes. apps.railpack_not_enrolled runs wherever Apps can be turned on. apps.railpack_enrolled needs an app
of this org that is in the list, named by meta.railpack_app, and Skips on a target that names none. It changes that
app's source, so it takes only one made for it: its slug starts with giga-railpack.
"""
import os
import re

from checks_apps import DEPLOY_S, _until, apps_on
from core import Fail, Skip, check

# The apps are verify/giga/fixtures/railpack of this repository. A branch that changes them names itself here.
REPO, REF = "https://github.com/kortix-ai/platinum", os.environ.get("GIGA_RAILPACK_REF") or "main"
# What each builder says of itself in an app's log: Railpack's planner, BuildKit reading its plan, and nixpacks.
PLAN, BUILD, NIXPACKS = "\u2502 Railpack ", "load build definition from railpack-plan.json", " Nixpacks v"


def _source(name):
    return {"kind": "git", "repo": REPO, "ref": REF, "subdir": f"verify/giga/fixtures/railpack/{name}"}


def _log(apps, app, deployment):
    text, cursor = "", 0
    while True:
        b = apps.call("GET", f"/{app}/deployments/{deployment}/logs?cursor={cursor}")
        text += b["text"]
        if not b["text"] or b.get("cursor", cursor) == cursor:
            return re.sub(r"\x1b\[[0-9;]*m", "", text)
        cursor = b["cursor"]


def _serves(apps, app, name):
    """The app's URL answers as the fixture `name` does, and with which version."""
    code, body = _until(f"the {name} app to answer", lambda: (lambda r: r if r[0] == 200 else None)(apps.visit(app)), 60)
    if not body.startswith(f"railpack-fixture {name} "):
        raise Fail(f"the {name} app answered {body[:200]!r}")
    return body.split()[-1]


# The host agent's own words when the nixpacks branch finds no nixpacks binary (templates.go buildTemplateFromGit).
NO_NIXPACKS = "nixpacks is not installed on this host"


@check("apps.railpack_not_enrolled", "lifecycle", kind="correctness", cost="light", serial=True)
def railpack_not_enrolled(ctx):
    """An app nobody enrolled takes the nixpacks branch, as before Railpack, although its repository has a
    railpack.json: Railpack never runs for it. Where the host has nixpacks the app is built with nixpacks
    alone and answers. Where it has none (the load lane, and the prod host checked 2026-12-23: no installer
    ships it) the deploy's final error is the nixpacks branch's own "not installed". An enrolled app reaches
    that error only when railpackSuits() rejects its source, and the node fixture suits Railpack, so here it
    proves the not-enrolled routing; a not-enrolled app sent to Railpack instead ends with Railpack's own
    refusal (rootless build, egress guard) or Railpack in its log, and fails."""
    with apps_on(ctx) as apps:
        a = apps.create(_source("node"), port=8080)
        d = a["deployment"]["id"]
        end = apps.ended(a["id"], d)
        log = _log(apps, a["id"], d)
        if PLAN in log or BUILD in log:
            raise Fail(f"an app that is not enrolled reached Railpack: {log[:1000]!r}")
        if end["status"] == "live":
            _serves(apps, a, "node")
            if NIXPACKS not in log:
                raise Fail(f"an app that is not enrolled was not built with nixpacks alone: {log[:1000]!r}")
            ctx.metric("nixpacks_on_host", 1)
            return
        # The deployment's final error only: a deploy retries (buildRetry.ts), so an earlier attempt's line in the log
        # says nothing about how the last one ended.
        err = str(end.get("error") or end.get("errorMessage") or "")
        if NO_NIXPACKS in err:
            ctx.metric("nixpacks_on_host", 0)
            ctx.note(f"this target's host has no nixpacks: deployment #{end.get('seq')} took the nixpacks branch and "
                     f"stopped at its own error ({NO_NIXPACKS!r}), never Railpack. Serving it needs nixpacks on the host.")
            return
        raise Fail(f"deployment #{end.get('seq')} ended {end['status']}: {err[:300]}")


@check("apps.railpack_enrolled", "lifecycle", kind="correctness", cost="light", serial=True)
def railpack_enrolled(ctx):
    """An enrolled app is built with Railpack, Node and then Python, and answers. A deploy cancelled while Railpack
    builds ends cancelled, what serves goes on serving, and the next deploy goes live."""
    me = ctx.t.meta.get("railpack_app")
    if not me:
        raise Skip("no app of this org is enrolled here (meta.railpack_app): the Railpack path was not checked")
    with apps_on(ctx) as apps:
        app = apps.call("GET", f"/{me}")
        if not app["slug"].startswith("giga-railpack"):
            raise Fail(f"meta.railpack_app is {app['slug']!r}, not an app made for this check: nothing was changed")

        def deploy(name):
            """A release of the fixture `name`; an edit of the source may have queued one already."""
            b = apps.call("PATCH", f"/{me}", {"source": _source(name), "port": 8080})
            return (b.get("deployment") or apps.call("POST", f"/{me}/deploy", {})["deployment"])["id"]

        def built(name):
            d = deploy(name)
            apps.live(me, d)
            ctx.metric(f"railpack_{name}_version", _serves(apps, app, name))
            log = _log(apps, me, d)
            if PLAN not in log or BUILD not in log or NIXPACKS in log:
                raise Fail(f"the enrolled app's {name} release was not built with Railpack alone: {log[:1000]!r}")

        built("node")
        built("flask")
        late = deploy("node")
        _until("Railpack to build the release to cancel", lambda: BUILD in _log(apps, me, late), DEPLOY_S, 0.5)
        apps.call("POST", f"/{me}/deployments/{late}/cancel")
        d = apps.ended(me, late)
        if d["status"] != "cancelled":
            raise Fail(f"a deploy cancelled while Railpack builds ended {d['status']}: {d.get('error')}")
        _serves(apps, app, "flask")
        built("node")
        ctx.metric("railpack_releases_live", 3)
