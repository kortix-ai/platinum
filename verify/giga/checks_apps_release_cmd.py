"""A command an app runs before each release serves (apps.release_cmd), as an organization that was granted Apps uses it."""
import tempfile
import time
from pathlib import Path

from checks_apps import DEPLOY_S, IMAGE, OVER, _named, _pt, _until, apps_on
from checks_cli_volume_labels import _cli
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


@check("apps.cli_release_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_release_cmd(ctx):
    """pt app deploy <folder> --release-cmd makes an app that runs the command before it is live, and changes the command
    of one that exists: a command that fails fails the deploy, and what was live stays. pt app cancel while a command runs
    says that it may have run."""
    slug = f"giga-relcli-{int(time.time())}"
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        (Path(tmp) / "Dockerfile").write_text(f"FROM {IMAGE}\nEXPOSE 80\n")
        deploy = lambda cmd, *more: _pt(ctx, cli, "deploy", tmp, "--app", slug, "--release-cmd", cmd, *more)
        code, said = deploy("echo giga-ran-$((40 + 2))", "--wait")
        a = _named(apps, slug)
        if code or not a or apps.visit(a)[0] != 200:
            raise Fail(f"pt app deploy --release-cmd --wait exited {code} and the app is {a and a['state']}: {said[-300:]}")
        releases = lambda: apps.call("GET", f"/{a['id']}/deployments")
        step = lambda d: next((s["status"] for s in d.get("steps", []) if s["name"] == "release"), None)
        first = releases()[0]
        log = apps.call("GET", f"/{a['id']}/deployments/{first['id']}/logs?cursor=0")["text"]
        if step(first) != "done" or "giga-ran-42" not in log:
            raise Fail(f"the release is live, its command's step is {step(first)}, and its log ends {log[-200:]!r}")

        code, said = deploy("exit 7", "--wait")
        serves = lambda: (apps.visit(a)[0], apps.call("GET", f"/{a['id']}")["currentDeploymentId"])
        if not code or "changes release_cmd" not in said or "exited 7" not in said or serves() != (200, first["id"]):
            raise Fail(f"a deploy whose command exits 7 exited {code}, and the app serves {serves()}, want (200, {first['id']}): {said[-300:]}")

        code, said = deploy("sleep 240")
        if code:
            raise Fail(f"pt app deploy --release-cmd exited {code}: {said[-300:]}")
        # The command is sent as soon as its VM runs; the API says so only once the deploy has ended.
        vm = lambda: [s for s in _sandboxes(ctx) if (s.get("metadata") or {}).get("app_id") == a["id"] and s["metadata"].get("app_release_cmd") and s.get("state") == "running"]
        _until("the third command's VM to run", vm, DEPLOY_S)
        time.sleep(5)
        code, said = _pt(ctx, cli, "cancel", a["id"])
        ctx.metric("apps_cli_release_cmd_steps", 3)
        if code or "had been sent, and may have run" not in said or serves() != (200, first["id"]):
            raise Fail(f"pt app cancel while the command runs exited {code}, and the app serves {serves()}: {said[-300:]}")


@check("apps.cli_set_release_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_set_release_cmd(ctx):
    """pt app set --release-cmd gives an app that has none a command, which runs before the release it makes is live;
    --clear-release-cmd takes it away, and the release after that runs none."""
    slug = f"giga-relset-{int(time.time())}"
    with _cli() as cli, apps_on(ctx) as apps:
        code, said = _pt(ctx, cli, "create", slug, "--image", IMAGE, "--port", "80", "--wait")
        a = _named(apps, slug)
        if code or not a:
            raise Fail(f"pt app create --wait exited {code}: {said[-300:]}")
        done = 0
        for flags, cmd, want in ((("--release-cmd", "echo giga-set-ran"), ["sh", "-c", "echo giga-set-ran"], "done"), (("--clear-release-cmd",), None, "skipped")):
            code, said = _pt(ctx, cli, "set", a["id"], *flags, "--wait")
            now, last = apps.call("GET", f"/{a['id']}"), apps.call("GET", f"/{a['id']}/deployments")[0]
            step = next((s["status"] for s in last["steps"] if s["name"] == "release"), None)
            log = apps.call("GET", f"/{a['id']}/deployments/{last['id']}/logs?cursor=0")["text"]
            if code or now["release_cmd"] != cmd or (last["status"], step, "giga-set-ran" in log) != ("live", want, want == "done"):
                raise Fail(f"pt app set {flags[0]} --wait exited {code}; the app has {now['release_cmd']}, release #{last['seq']} is {last['status']}, its command's step {step}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_set_release_cmd_steps", done)


def _sandboxes(ctx):
    code, b, _ = ctx.req("GET", "/v1/sandboxes?limit=500")
    if code != 200:
        raise Fail(f"GET /v1/sandboxes -> HTTP {code}: {str(b)[:160]}")
    return b if isinstance(b, list) else b.get("rows") or b.get("data") or b.get("sandboxes") or []
