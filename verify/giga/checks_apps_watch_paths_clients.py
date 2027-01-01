"""The folders and files a push must change, set from the terminal and by an agent. Beside checks_apps_watch_paths.py, which pushes."""
from checks_apps import _name, _pt, apps_on
from checks_apps_mcp import _mcp
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.clients_watch_paths", "lifecycle", kind="correctness", cost="light", serial=True)
def clients_watch_paths(ctx):
    """pt app set and the MCP's app_deploy each change an app's watch paths and empty them, app_get shows them, a pattern is refused and changes nothing, and none of it deploys. The app has no release: this needs no VM and no repository."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        apps.call("PATCH", f"/{a['id']}", {"source": {"kind": "git", "repo": "https://github.com/octocat/Hello-World"}})
        kept = lambda: apps.call("GET", f"/{a['id']}")["watch_paths"]
        done = 0
        for args, code_want, want in ((("--watch-path", "apps/web/", "--watch-path", "go.mod"), 0, ["apps/web", "go.mod"]),
                                      (("--watch-path", "*.ts"), 1, ["apps/web", "go.mod"]), (("--clear-watch-paths",), 0, [])):
            code, said = _pt(ctx, cli, "set", a["id"], *args)
            if (code, kept()) != (code_want, want):
                raise Fail(f"pt app set {' '.join(args)} exited {code}, want {code_want}; the app has {kept()}, want {want}: {said[-300:]}")
            done += 1
        for given, want in ((["docs"], ["docs"]), ([], [])):
            err, text, r = _mcp(ctx, "app_deploy", app_id=a["id"], watch_paths=given)
            _, _, now = _mcp(ctx, "app_get", app_id=a["id"])
            if err or r.get("deployment") or (kept(), now.get("watch_paths")) != (want, want):
                raise Fail(f"app_deploy with watch_paths {given}: {text[:300]}; the app has {kept()} and app_get shows {now.get('watch_paths')}")
            done += 1
        if apps.call("GET", f"/{a['id']}/deployments"):
            raise Fail("an edit of the watch paths alone made a release")
        ctx.metric("apps_clients_watch_paths_steps", done)
