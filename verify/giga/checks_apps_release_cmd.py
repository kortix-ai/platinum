"""A command an app runs before each release serves (apps.release_cmd), as an organization that was granted Apps uses it."""
import time

from checks_apps import DEPLOY_S, IMAGE, OVER, _until, apps_on
from checks_deep_volumes import _VOL, Vols
from core import Fail, Skip, check


def _shared_volume(ctx, vols, so_far):
    """A new shared volume, deleted with the others: its name, and what the API said. Skips where no host serves them."""
    name = f"giga-app-sfs-{int(time.time())}"
    code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, "type": "sharedfs"}, retry_503=False)
    if code == 503 and "sharedfs_unavailable" in str(b):
        raise Skip(f"no host on {ctx.t.name} serves shared volumes ({so_far})")
    if code != 201:
        raise Fail(f"create shared volume {name} -> {code}: {str(b)[:160]}")
    vols.names.append(b.get("id") or name)
    return name, b


@check("apps.release_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def release_cmd(ctx):
    """A release command writes a file on the app's volume before the release serves, once. One that fails, and one that
    is cancelled while it runs, leave what serves as it was; the cancel ends the command and says it may have run."""
    def writes(line, then="true"):
        return ["sh", "-c", f"echo {line} >> /data/ran; echo giga-said-{line}; {then}"]

    with _VOL:
        vols = Vols(ctx)
        try:
            with apps_on(ctx) as apps:
                name, _ = _shared_volume(ctx, vols, "nothing was checked: the command's file is read from one")
                t0 = time.monotonic()
                # The app itself must not run beside its migration.
                a = apps.create({"kind": "image", "image": IMAGE}, volumes={"/data": {"volume": name}},
                                release_cmd=writes("one", "! pgrep nginx"))
                first = apps.live(a["id"], a["deployment"]["id"])
                vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
                ran = lambda: ctx.exec(vm, "cat /data/ran 2>/dev/null", check_rc=False)[0].split()
                step = lambda d: next((s["status"] for s in d.get("steps", []) if s["name"] == "release"), None)
                if ran() != ["one"] or step(first) != "done":
                    raise Fail(f"the release is live, its command's step is {step(first)}, and the file it writes has {ran()}, want ['one']")

                asked = lost = 0

                def serves():
                    nonlocal asked, lost
                    asked += 1
                    lost += apps.visit(a)[0] != 200

                def edit(cmd):
                    return apps.call("PATCH", f"/{a['id']}", {"release_cmd": cmd})["deployment"]["id"]

                def over(d):
                    serves()
                    return next((x for x in apps.call("GET", f"/{a['id']}/deployments") if x["id"] == d and x["status"] in OVER), None)

                bad = edit(writes("two", "exit 7"))
                d = _until("the release whose command fails", lambda: over(bad), DEPLOY_S)
                error = d.get("error") or {}
                if (d["status"], step(d), error.get("code")) != ("failed", "failed", "release_failed") or "exited 7" not in str(error.get("message")):
                    raise Fail(f"a command that exits 7 ended its release {d['status']}: {error}")
                if d.get("release_cmd_may_have_run") is not True:
                    raise Fail("a failed release whose command ran does not say release_cmd_may_have_run")
                log = apps.call("GET", f"/{a['id']}/deployments/{bad}/logs?cursor=0")["text"]
                if "giga-said-two" not in log or "[release] exited 7" not in log:
                    raise Fail(f"the log of the failed release ends {log[-200:]!r}")

                late = edit(writes("three", "sleep 240; echo late >> /data/ran"))
                _until("the third command to run", lambda: serves() or "three" in ran(), DEPLOY_S)
                said = apps.call("POST", f"/{a['id']}/deployments/{late}/cancel")
                if said.get("release_cmd_may_have_run") is not True:
                    raise Fail(f"a cancel while the command runs says {said}, without release_cmd_may_have_run")

                def left():
                    code, b, _ = ctx.req("GET", "/v1/sandboxes?limit=500")
                    if code != 200:
                        raise Fail(f"GET /v1/sandboxes -> HTTP {code}: {str(b)[:160]}")
                    rows = b if isinstance(b, list) else b.get("rows") or b.get("data") or b.get("sandboxes") or []
                    return [s["id"] for s in rows if (s.get("metadata") or {}).get("app_release_cmd") and s["metadata"].get("app_id") == a["id"]]

                _until("the VM of the cancelled command to go", lambda: serves() or not left(), 60)
                d = over(late)
                if not d or d["status"] != "cancelled":
                    raise Fail(f"the cancelled release is {d and d['status']}")
                now = apps.call("GET", f"/{a['id']}")
                ctx.metric("apps_release_cmd_runs", len(ran()))
                ctx.metric("apps_release_cmd_requests", asked)
                ctx.metric("apps_release_cmd_lost", lost)
                ctx.metric("apps_release_cmd_s", round(time.monotonic() - t0, 1))
                if ran() != ["one", "two", "three"]:
                    raise Fail(f"three commands were sent, each once, and the file on the volume has {ran()}")
                if lost or now["currentSandboxId"] != vm or now["currentDeploymentId"] != first["id"]:
                    raise Fail(f"{lost} of {asked} requests failed, and release #{first['seq']} is no longer what serves: {now['currentDeploymentId']}")
        finally:
            vols.cleanup()
