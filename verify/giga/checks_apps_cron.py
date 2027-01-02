"""An app's cron jobs: a command on a schedule, each time in a VM of its own."""
import time

from checks_apps import IMAGE, apps_on
from core import Fail, check

OVER_S = 300


@check("apps.cron", "lifecycle", kind="correctness", cost="light", serial=True)
def cron(ctx):
    """A job that is due runs by its schedule, in a VM that is not the app's, sees the app's variables and leaves its output. Asked for while it runs, it does not run twice. One that fails says how, one that takes too long is ended, and none runs once the app is stopped."""
    with apps_on(ctx) as apps:
        done = 0

        def ok():
            nonlocal done
            done += 1
            ctx.metric("apps_cron_steps", done)

        a = apps.create({"kind": "image", "image": IMAGE}, runtime_env={"GREETING": {"value": "hello from the app"}}, cpu=1, ram_mb=512, disk_gb=2)
        apps.live(a["id"], a["deployment"]["id"])
        crons, vm = f"/{a['id']}/crons", apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        for bad in ({"schedule": "61 * * * *"}, {"timezone": "Mars/Olympus"}):
            code, b, _ = ctx.req("POST", f"/v1/apps{crons}", {"name": "bad", "schedule": "@daily", "command": ["true"], **bad}, retry_503=False)
            if code != 400 or b.get("code") != "bad_schedule":
                raise Fail(f"a job with {bad} -> HTTP {code}, want 400 bad_schedule: {str(b)[:300]}")
        ok()

        def over(job, run=None):
            """Its run, once it is over: this one, or the first there is."""
            end = time.monotonic() + OVER_S
            while time.monotonic() < end:
                for r in reversed(apps.call("GET", f"{crons}/{job}/runs")["runs"]):
                    if r["status"] != "running" and (run is None or r["id"] == run):
                        return apps.call("GET", f"{crons}/{job}/runs/{r['id']}")
                time.sleep(2)
            raise Fail(f"after {OVER_S} s no run of the job is over: {apps.call('GET', crons)}")

        # Once, two minutes from now: so this holds whatever the shortest interval of a job is.
        due = time.gmtime(time.time() + 120)
        timed = apps.call("POST", crons, {"name": "greet", "schedule": f"{due.tm_min} {due.tm_hour} * * *", "command": ["sh", "-c", 'echo "$GREETING"; echo oops >&2']})
        r = over(timed["id"])
        if (r["status"], r["exit_code"], r["output"]) != ("succeeded", 0, "hello from the app\noops\n"):
            raise Fail(f"the job that was due: {r}")
        if apps.call("GET", f"/{a['id']}")["currentSandboxId"] != vm:
            raise Fail("the app's own VM was replaced by a run")
        apps.call("PATCH", f"{crons}/{timed['id']}", {"enabled": False})
        ok()

        slow = apps.call("POST", crons, {"name": "slow", "schedule": "@yearly", "command": ["sh", "-c", "echo begun; sleep 100"], "timeout_s": 10})
        first = apps.call("POST", f"{crons}/{slow['id']}/run")
        code, b, _ = ctx.req("POST", f"/v1/apps{crons}/{slow['id']}/run", retry_503=False)
        if code != 409 or b.get("code") != "cron_not_run":
            raise Fail(f"asked for while it runs -> HTTP {code}, want 409 cron_not_run: {str(b)[:300]}")
        r = over(slow["id"], first["id"])
        if (r["status"], r["output"]) != ("timed_out", "begun\n"):
            raise Fail(f"a job that takes longer than its 10 s: {r}")
        ok()

        fails = apps.call("POST", crons, {"name": "fails", "schedule": "@yearly", "command": ["sh", "-c", "echo no; exit 7"]})
        r = over(fails["id"], apps.call("POST", f"{crons}/{fails['id']}/run")["id"])
        if (r["status"], r["exit_code"], r["output"]) != ("failed", 7, "no\n"):
            raise Fail(f"a job that exits 7: {r}")
        ok()

        apps.call("POST", f"/{a['id']}/stop")
        code, b, _ = ctx.req("POST", f"/v1/apps{crons}/{fails['id']}/run", retry_503=False)
        if code != 409:
            raise Fail(f"a job of a stopped app -> HTTP {code}, want 409: {str(b)[:300]}")
        ok()
        apps.call("DELETE", f"{crons}/{slow['id']}")
        if [j["name"] for j in apps.call("GET", crons)["crons"]] != ["fails", "greet"]:
            raise Fail("a deleted job is still listed")
        ok()
