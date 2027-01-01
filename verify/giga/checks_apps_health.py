"""How an app that is not asked over HTTP is seen to be well: by a command of its own, or by whether its program runs."""
from checks_apps import IMAGE, _name, apps_on
from core import Fail, check

SAYS_NO = ["sh", "-c", "echo not ready; exit 3"]


@check("apps.health_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def health_cmd(ctx):
    """An app with no address and no port goes live, as its program runs. A release whose program ends fails and says so, and so does one whose health command says no; the one before goes on in the same VM. One whose command says yes goes live, though it prints more than is read of it. An app with an address still needs a port."""
    with apps_on(ctx) as apps:
        done = 0

        def ok():
            nonlocal done
            done += 1
            ctx.metric("apps_health_cmd_steps", done)

        source, slug = {"kind": "image", "image": IMAGE}, _name(ctx)
        code, b, _ = ctx.req("POST", "/v1/apps", {"slug": slug, "source": source}, retry_503=False)
        if code == 201:
            apps.made.append(b["id"])
        if code != 400 or "port" not in str(b):
            raise Fail(f"an app with an address and no port -> HTTP {code}, want 400 for its port: {str(b)[:300]}")
        ok()
        a = apps.call("POST", "", {"slug": slug, "source": source, "access_mode": "none", "cpu": 1, "ram_mb": 512, "disk_gb": 2})
        apps.made.append(a["id"])
        apps.live(a["id"], a["deployment"]["id"])
        now = lambda: apps.call("GET", f"/{a['id']}")
        seen = now()
        if (seen["state"], seen["healthPath"], seen["health_cmd"], seen["url"]) != ("running", None, None, ""):
            raise Fail(f"an app with no address and no port is {[seen[k] for k in ('state', 'healthPath', 'health_cmd', 'url')]}")
        ok()
        vm = seen["currentSandboxId"]
        for edit, why in (({"start_cmd": ["true"]}, "the program ended"), ({"start_cmd": None, "health_cmd": SAYS_NO}, "exited 3: not ready")):
            d = apps.ended(a["id"], apps.call("PATCH", f"/{a['id']}", edit)["deployment"]["id"])
            said = (d.get("error") or {}).get("message") or ""
            if d["status"] != "failed" or why not in said:
                raise Fail(f"with {edit} the release ended {d['status']}, want failed because {why!r}: {said}")
            seen = now()
            if (seen["state"], seen["currentSandboxId"]) != ("running", vm):
                raise Fail(f"after a release that failed the app is {seen['state']} in {seen['currentSandboxId']}, want running in {vm}")
            ok()
        yes = ["sh", "-c", "yes | head -c 200000"]
        apps.live(a["id"], apps.call("PATCH", f"/{a['id']}", {"health_cmd": yes})["deployment"]["id"])
        seen = now()
        if seen["health_cmd"] != yes or seen["currentSandboxId"] == vm:
            raise Fail(f"with a health command that says yes the app has {seen['health_cmd']} and runs in {seen['currentSandboxId']}, before {vm}")
        ok()
