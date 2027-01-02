"""The app tools of the hosted MCP endpoint, as an agent uses them (packages/mcp/src/appTools.ts). Beside
checks_apps.py, whose rules hold here too: Apps is turned on for this org alone, and put back after."""
import secrets
import time

from checks_apps import DEPLOY_S, IMAGE, _name, _named, apps_on
from checks_apps_image_login import IMAGE as IMAGE_ASKS
from checks_deep_volumes import _VOL, Vols
from core import Fail, check


def _mcp(ctx, tool, **args):
    """One call of an app tool of the target's hosted MCP endpoint, as (is it an error, its text, its data)."""
    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}
    code, b, _ = ctx.req("POST", "/mcp?toolsets=apps&permissions=read,exec,write,manage", msg, timeout=DEPLOY_S, retry_503=False,
                         headers={"Accept": "application/json, text/event-stream"})
    r = b.get("result") if code == 200 and isinstance(b, dict) else None
    if not r:
        raise Fail(f"POST /mcp {tool} -> HTTP {code}: {str(b)[:300]}")
    return bool(r.get("isError")), "\n".join(c.get("text", "") for c in r["content"]), r.get("structuredContent") or {}


@check("apps.mcp", "mcp", kind="correctness", cost="light", serial=True)
def mcp_tools(ctx):
    """An agent deploys an app and runs a command in it over MCP; renaming it, also while it is stopped, deploys and starts nothing."""
    with apps_on(ctx) as apps:
        slug = f"giga-mcp-{ctx.run_id[-6:].lower()}-{int(time.time()) % 100000}"
        err, text, a = _mcp(ctx, "app_deploy", slug=slug, port=80, source={"kind": "image", "image": IMAGE}, wait=True)
        if a.get("app_id"):
            apps.made.append(a["app_id"])
        if err or (a.get("deployment") or {}).get("status") != "live":
            raise Fail(f"app_deploy, waited, answered {text[:300]}")
        me = a["app_id"]
        if apps.visit(a)[0] != 200:
            raise Fail(f"app_deploy says it is live and its URL answers {apps.visit(a)}")
        err, text, r = _mcp(ctx, "app_exec", app_id=me, cmd=["sh", "-c", "echo https://u:gigapass@h/x; exit 7"])
        if err or (r.get("exit_code"), r.get("stdout")) != (7, "https://[redacted]@h/x\n"):
            raise Fail(f"app_exec answered {text[:300]}")
        for state, act in (("running", None), ("stopped", "stop")):
            if act:
                err, text, _ = _mcp(ctx, "app_lifecycle", app_id=me, action=act)
                if err:
                    raise Fail(f"app_lifecycle {act}: {text[:300]}")
            err, text, r = _mcp(ctx, "app_deploy", app_id=me, name=f"renamed while {state}")
            time.sleep(5)  # a start or a release that should not be would show by now
            now, releases = apps.call("GET", f"/{me}"), len(apps.call("GET", f"/{me}/deployments"))
            if err or r.get("deployment") or (now["name"], now["state"], releases) != (f"renamed while {state}", state, 1):
                raise Fail(f"a name alone, on a {state} app: {text[:200]}; now {now['name']!r}, {now['state']}, {releases} releases")
        err, text, _ = _mcp(ctx, "app_exec", app_id=me, cmd=["true"])
        if not err or "the app is stopped" not in text:
            raise Fail(f"app_exec on a stopped app answered {text[:300]}")
        err, text, _ = _mcp(ctx, "app_delete", app_id=me)
        if err or ctx.req("GET", f"/v1/apps/{me}", retry_503=False)[0] != 404:
            raise Fail(f"app_delete: {text[:300]}")


@check("apps.mcp_volumes", "mcp", kind="correctness", cost="light", serial=True)
def mcp_volumes(ctx):
    """Over MCP an app gets a volume read-only and shows it; a writable mount of one that is not shared is refused, and says what to do."""
    with _VOL:
        vols = Vols(ctx)
        try:
            with apps_on(ctx) as apps:
                name, _ = vols.make("app-mcp")
                made = {"slug": f"giga-mcpv-{int(time.time())}", "port": 80, "source": {"kind": "image", "image": IMAGE}}
                err, text, _ = _mcp(ctx, "app_deploy", **made, volumes={"/data": name})
                _named(apps, made["slug"])  # accepted after all: deleted with the others
                if not err or "mount this one with read_only" not in text:
                    raise Fail(f"a writable mount of a volume that is not shared: {text[:300]}")
                err, text, a = _mcp(ctx, "app_deploy", **made, volumes={"/data": {"volume": name, "read_only": True}}, wait=True)
                _named(apps, made["slug"])
                if err or (a.get("deployment") or {}).get("status") != "live":
                    raise Fail(f"app_deploy with a volume, waited, answered {text[:300]}")
                _, text, r = _mcp(ctx, "app_exec", app_id=a["app_id"], cmd=["sh", "-c", "touch /data/x"])
                _, shown, now = _mcp(ctx, "app_get", app_id=a["app_id"])
                if "read-only file system" not in text.lower() or (now.get("volumes") or {}).get("/data", {}).get("read_only") is not True:
                    raise Fail(f"a write to the read-only mount: {text[:200]}; app_get shows {now.get('volumes')}")
        finally:
            vols.cleanup()


@check("apps.mcp_release_cmd", "mcp", kind="correctness", cost="light", serial=True)
def mcp_release_cmd(ctx):
    """Over MCP an app gets a command that runs before it is live, and shows it; one that fails is an error that says it may have run, and what was live stays."""
    cmd = ["sh", "-c", "echo giga-mcp-ran"]
    with apps_on(ctx) as apps:
        made = {"slug": f"giga-mcpr-{int(time.time())}", "port": 80, "source": {"kind": "image", "image": IMAGE}}
        err, text, a = _mcp(ctx, "app_deploy", **made, release_cmd=cmd, wait=True)
        _named(apps, made["slug"])
        if err or (a.get("deployment") or {}).get("status") != "live":
            raise Fail(f"app_deploy with a release command, waited, answered {text[:300]}")
        me, first = a["app_id"], a["deployment"]["id"]
        _, _, now = _mcp(ctx, "app_get", app_id=me)
        log = apps.call("GET", f"/{me}/deployments/{first}/logs?cursor=0")["text"]
        if now.get("release_cmd") != cmd or "giga-mcp-ran" not in log:
            raise Fail(f"app_get shows {now.get('release_cmd')}, want {cmd}; the release's log ends {log[-200:]!r}")
        err, text, _ = _mcp(ctx, "app_deploy", app_id=me, release_cmd=["sh", "-c", "exit 7"], wait=True)
        serves = apps.call("GET", f"/{me}")["currentDeploymentId"]
        if not err or "Its release command may have run" not in text or serves != first or apps.visit(a)[0] != 200:
            raise Fail(f"a release command that exits 7 answered {text[:300]}; the app serves {serves}, want {first}")


@check("apps.mcp_start_cmd", "mcp", kind="correctness", cost="light", serial=True)
def mcp_start_cmd(ctx):
    """Over MCP an app is made with the command it starts with, word for word, and shows it; one made without it shows none, and one that names no program makes no app. The apps have no source: nothing is deployed, so this needs no VM."""
    words = ["node", "", " a  b ", "it's", "$HOME `id`", "two\nlines", "-x"]
    with apps_on(ctx) as apps:
        done = 0
        for given, want in (({"start_cmd": words}, words), ({}, None)):
            slug = _name(ctx)
            err, text, a = _mcp(ctx, "app_deploy", slug=slug, port=80, **given)
            _named(apps, slug)
            if err:
                raise Fail(f"app_deploy of a new app with {given} answered {text[:300]}")
            _, _, shown = _mcp(ctx, "app_get", app_id=a["app_id"])
            kept = apps.call("GET", f"/{a['app_id']}")["start_cmd"]
            if (shown.get("start_cmd", "not shown"), kept) != (want, want):
                raise Fail(f"app_get shows {shown.get('start_cmd', 'no start_cmd')} and the API has {kept}, want {want}")
            done += 1
        slug = _name(ctx)
        err, text, _ = _mcp(ctx, "app_deploy", slug=slug, port=80, start_cmd=["-x"])
        if not err or "the program to run" not in text or _named(apps, slug):
            raise Fail(f"app_deploy with a start command that names no program answered {text[:300]}")
        ctx.metric("apps_mcp_start_cmd_steps", done + 1)


@check("apps.mcp_replicas", "mcp", kind="correctness", cost="light", serial=True)
def mcp_replicas(ctx):
    """Over MCP an app is given more VMs and one again, app_get shows how many, and nothing is deployed. The app has no source, so this needs no VM."""
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        for n in (2, 1):
            err, text, r = _mcp(ctx, "app_deploy", app_id=a["id"], replicas=n)
            _, _, now = _mcp(ctx, "app_get", app_id=a["id"])
            if err or r.get("deployment") or now.get("replicas") != n:
                raise Fail(f"app_deploy with replicas {n}: {text[:300]}; app_get shows {now.get('replicas')}")


@check("apps.mcp_ports", "mcp", kind="correctness", cost="light", serial=True)
def mcp_ports(ctx):
    """Over MCP an app is made with a port beside its main one and shows its address; one made without shows none, and one whose other port is the main one is not made. The apps have no source: nothing is deployed, so this needs no VM."""
    with apps_on(ctx) as apps:
        done = 0
        for given, want in (({"ports": {"admin": 9000}}, {"admin": 9000}), ({}, {})):
            slug = _name(ctx)
            err, text, a = _mcp(ctx, "app_deploy", slug=slug, port=80, **given)
            _named(apps, slug)
            if err:
                raise Fail(f"app_deploy of a new app with {given} answered {text[:300]}")
            _, _, shown = _mcp(ctx, "app_get", app_id=a["app_id"])
            urls = {name: a["url"].replace(".", f"--{name}.", 1) for name in want}
            kept = apps.call("GET", f"/{a['app_id']}")["ports"]
            if (shown.get("ports"), shown.get("port_urls"), kept) != (want, urls, want):
                raise Fail(f"app_get shows {shown.get('ports')} at {shown.get('port_urls')} and the API has {kept}, want {want} at {urls}")
            done += 1
        slug = _name(ctx)
        err, text, _ = _mcp(ctx, "app_deploy", slug=slug, port=80, ports={"admin": 80})
        if not err or _named(apps, slug):
            raise Fail(f"app_deploy with the main port as the other one answered {text[:300]}")
        ctx.metric("apps_mcp_ports_steps", done + 1)


@check("apps.mcp_autoscale", "mcp", kind="correctness", cost="light", serial=True)
def mcp_autoscale(ctx):
    """Over MCP an app is given a range of VMs and shows it; a number is refused while the range is on, and ends it when sent with autoscale: null. The app has no source: nothing is deployed, so this needs no VM."""
    with apps_on(ctx) as apps:
        slug = _name(ctx)
        err, text, a = _mcp(ctx, "app_deploy", slug=slug, port=80, autoscale={"min": 2, "max": 4})
        _named(apps, slug)
        if err:
            raise Fail(f"app_deploy of a new app with a range answered {text[:300]}")
        on = {"min": 2, "max": 4, "cpu": 70}
        for n, (edit, refused, want) in enumerate((({}, False, (2, on)), ({"replicas": 3}, True, (2, on)), ({"autoscale": None, "replicas": 3}, False, (3, None)))):
            if edit:
                err, text, _ = _mcp(ctx, "app_deploy", app_id=a["app_id"], **edit)
                if err != refused or (refused and "autoscale: null" not in text):
                    raise Fail(f"app_deploy with {edit} answered {text[:300]}")
            _, _, shown = _mcp(ctx, "app_get", app_id=a["app_id"])
            if (shown.get("replicas"), shown.get("autoscale", "not shown")) != want:
                raise Fail(f"after {edit} app_get shows {shown.get('replicas')} VM(s) and the range {shown.get('autoscale', 'not shown')}, want {want}")
            ctx.metric("apps_mcp_autoscale_steps", n + 1)


@check("apps.mcp_image_login", "mcp", kind="correctness", cost="light", serial=True)
def mcp_image_login(ctx):
    """Over MCP an app gets the login of its image's registry; app_get says who it signs in as, a password without a user
    name is refused, null removes the login, and no answer says a password. No image is pulled."""
    token, said = f"giga-{secrets.token_hex(12)}", []
    with apps_on(ctx) as apps:
        def ask(tool, **args):
            err, text, data = _mcp(ctx, tool, **args)
            said.append(text + str(data))
            return err, text, data

        slug, image = _name(ctx), {"kind": "image", "image": f"{IMAGE_ASKS}:1"}
        err, text, a = ask("app_deploy", slug=slug, port=80, source={**image, "username": "robot", "token": token})
        _named(apps, slug)
        if err:
            raise Fail("app_deploy with a login was refused")
        shown = f"image {IMAGE_ASKS}:1 (signs in as robot, its password is stored)"
        if shown not in ask("app_get", app_id=a["app_id"])[1]:
            raise Fail("app_get does not say who the app signs in as")
        if not ask("app_deploy", app_id=a["app_id"], source={**image, "token": token})[0]:
            raise Fail("a password without a user name was taken")
        # Without the image: the one the app has is kept, and nothing is deployed.
        err, text, gone = ask("app_deploy", app_id=a["app_id"], source={"kind": "image", "token": None})
        if err or gone.get("deployment") or "signs in as" in ask("app_get", app_id=a["app_id"])[1]:
            raise Fail("token: null did not remove the login")
        ctx.metric("apps_mcp_image_login_steps", 4)
    if any(token in s for s in said):
        raise Fail("an answer says the password")


@check("apps.mcp_time_limits", "mcp", kind="correctness", cost="light", serial=True)
def mcp_time_limits(ctx):
    """Over MCP an app is made with the minutes it may take to start, and its release command to run, and shows them; one made without has the usual ones, and more than the most there is makes no app. The apps have no source: nothing is deployed, so this needs no VM."""
    fields = ("start_timeout_minutes", "release_timeout_minutes")
    with apps_on(ctx) as apps:
        done = 0
        for want in ({"start_timeout_minutes": 15, "release_timeout_minutes": 30}, dict.fromkeys(fields)):
            slug = _name(ctx)
            err, text, a = _mcp(ctx, "app_deploy", slug=slug, port=80, **{k: v for k, v in want.items() if v})
            _named(apps, slug)
            if err:
                raise Fail(f"app_deploy of a new app with {want} answered {text[:300]}")
            _, _, shown = _mcp(ctx, "app_get", app_id=a["app_id"])
            kept = apps.call("GET", f"/{a['app_id']}")
            if [{k: x.get(k, "not shown") for k in fields} for x in (shown, kept)] != [want, want]:
                raise Fail(f"app_get shows {({k: shown.get(k, 'not shown') for k in fields})} and the API has {({k: kept.get(k) for k in fields})}, want {want}")
            done += 1
        slug = _name(ctx)
        err, text, _ = _mcp(ctx, "app_deploy", slug=slug, port=80, start_timeout_minutes=16)
        if not err or _named(apps, slug):
            raise Fail(f"app_deploy with 16 minutes to start answered {text[:300]}")
        ctx.metric("apps_mcp_time_limits_steps", done + 1)
