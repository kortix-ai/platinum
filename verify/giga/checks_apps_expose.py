"""The port of an app whose owner gave none: the one its Dockerfile exposes."""
import os

from checks_apps import _name, _named, _pt, _until, apps_on
from checks_apps_mcp import _mcp
from checks_cli_volume_labels import _cli
from core import Fail, check

# verify/giga/fixtures/expose of this repository. A branch that changes it names itself here.
SOURCE = {"kind": "git", "repo": "https://github.com/kortix-ai/platinum", "ref": os.environ.get("GIGA_EXPOSE_REF") or "main",
          "subdir": "verify/giga/fixtures/expose", "dockerfile": "Dockerfile"}


@check("apps.port_from_dockerfile", "lifecycle", kind="correctness", cost="light", serial=True)
def port_from_dockerfile(ctx):
    """An app made from a repository without a port, whose Dockerfile runs nginx and has EXPOSE 80, goes live on 80 and answers; its log says where the port is from."""
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "source": SOURCE})
        apps.made.append(a["id"])
        d = apps.live(a["id"], a["deployment"]["id"])
        port = apps.call("GET", f"/{a['id']}")["port"]
        if port != 80:
            raise Fail(f"its Dockerfile has EXPOSE 80, and the app's port is {port}")
        log = apps.call("GET", f"/{a['id']}/deployments/{d['id']}/logs?cursor=0")["text"]
        if "[platinum] The app's port is 80, from EXPOSE in its Dockerfile." not in log:
            raise Fail(f"the log does not say where the port is from: {log[-600:]!r}")
        _until("the app to answer", lambda: apps.visit(a)[0] == 200, 60)
        ctx.metric("apps_port_from_dockerfile", port)


@check("apps.clients_no_port", "lifecycle", kind="correctness", cost="light", serial=True)
def clients_no_port(ctx):
    """pt app create makes an app from that repository without a port, which goes live on its Dockerfile's 80; an agent's app_deploy makes one too; and both ask for the port of an app from an image and make none."""
    with _cli() as cli, apps_on(ctx) as apps:
        slug, other = _name(ctx), _name(ctx)
        code, said = _pt(ctx, cli, "create", slug, "--repo", SOURCE["repo"], "--branch", SOURCE["ref"], "--subdir", SOURCE["subdir"], "--wait")
        a = _named(apps, slug)
        if code or not a or a["port"] != 80:
            raise Fail(f"pt app create without a port exited {code}; the app is {a and a['port']}, want one on 80: {said[-300:]}")
        err, text, r = _mcp(ctx, "app_deploy", slug=other, source=SOURCE)
        if not _named(apps, other) or err or not r.get("deployment"):
            raise Fail(f"app_deploy of a repository without a port: {text[:300]}")
        slug, other = _name(ctx), _name(ctx)
        code, said = _pt(ctx, cli, "create", slug, "--image", "nginx:1.27-alpine")
        err, text, _ = _mcp(ctx, "app_deploy", slug=other, source={"kind": "image", "image": "nginx:1.27-alpine"})
        if _named(apps, slug) or _named(apps, other) or not code or not err or "port" not in said or "port" not in text:
            raise Fail(f"an image without a port: pt exited {code} with {said[-150:]!r}, app_deploy said {text[:150]!r}")
        ctx.metric("apps_clients_no_port", 2)
