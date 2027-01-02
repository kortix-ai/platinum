"""Projects as an agent handles them over the hosted MCP endpoint. Beside checks_apps_projects.py, which asks the API itself."""
from checks_apps import _name, _named, apps_on
from checks_apps_mcp import _mcp
from core import Fail, check


@check("apps.mcp_projects", "mcp", kind="correctness", cost="light", serial=True)
def mcp_projects(ctx):
    """Over MCP a project is made and given variables, whose values no tool shows, and an app is put in it and taken out; a project with an
    app is not deleted, and one without is. The app has no source: nothing is deployed, so this needs no VM."""
    with apps_on(ctx) as apps:
        slug, done, p = _name(ctx), 0, None

        def step(tool, ok, **args):
            nonlocal done
            err, text, r = _mcp(ctx, tool, **args)
            if not ok(err, text, r):
                raise Fail(f"{tool} answered {text[:300]} {str(r)[:200]}")
            done += 1
            ctx.metric("apps_mcp_project_steps", done)
            return r

        try:
            p = step("app_project_save", lambda err, t, r: not err and r.get("created"), name=slug)["project_id"]
            step("app_project_env", lambda err, t, r: not err and r["keys"] == {"MODE": "plain", "TOKEN": "secret"} and "gigaplain" not in t,
                 project_id=p, set={"MODE": "gigaplain", "TOKEN": {"value": "gigasecret", "secret": True}})
            a = step("app_deploy", lambda err, t, r: not err, slug=slug, port=80, project_id=p)["app_id"]
            _named(apps, slug)
            step("app_project_get", lambda err, t, r: not err and [x["app_id"] for x in r["apps"]] == [a] and "gigaplain" not in t, project_id=p)
            step("app_project_deploy", lambda err, t, r: not err and "nothing to deploy" in t, project_id=p)
            step("app_project_delete", lambda err, t, r: err and "still has apps" in t, project_id=p)
            step("app_deploy", lambda err, t, r: not err and "nothing was deployed" in t, app_id=a, project_id=None)
            step("app_project_delete", lambda err, t, r: not err and r["deleted"], project_id=p)
        finally:
            if p:
                ctx.req("DELETE", f"/v1/apps/projects/{p}", retry_503=False)
