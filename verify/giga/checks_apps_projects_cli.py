"""Projects as `pt app` handles them. Beside checks_apps_projects.py, which asks the API itself."""
from checks_apps import _name, _pt, apps_on
from checks_apps_projects import _projects
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_project", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_project(ctx):
    """pt app project renames a project and sets what it shares, pt app set puts an app in it and takes it out, a project with an app
    is not deleted and one without is. The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps, _projects(apps) as make:
        name = _name(ctx)
        p, a = make(name)["id"], apps.call("POST", "", {"slug": name, "port": 80})["id"]
        apps.made.append(a)
        done = 0

        def pt(want, *words):
            nonlocal done
            code, said = _pt(ctx, cli, *words)
            if code != want:
                raise Fail(f"pt app {' '.join(words)} exited {code}, want {want}: {said[-300:]}")
            done += 1
            ctx.metric("apps_cli_project_steps", done)

        pt(0, "project", "rename", p, f"{name}-2")
        pt(0, "project", "env", p, "--set", "MODE=a", "--secret", "TOKEN=shh")
        pt(0, "set", a, "--project", p)
        got = apps.call("GET", f"/projects/{p}")
        if got["name"] != f"{name}-2" or got["runtime_env"] != {"MODE": {"secret": False, "value": "a"}, "TOKEN": {"secret": True}} or [x["id"] for x in got["apps"]] != [a]:
            raise Fail(f"the project is not what pt was told: {str(got)[:300]}")
        pt(0, "project", "deploy", p)
        pt(1, "project", "rm", p)
        pt(0, "set", a, "--clear-project")
        pt(0, "project", "rm", p)
        if p in [q["id"] for q in apps.call("GET", "/projects")]:
            raise Fail("the project is still there")
