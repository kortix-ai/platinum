"""An app's alerts (/v1/apps/:id/alerts), as an organization that has Apps uses them: Apps is turned on for
this org alone while a check runs (checks_apps.apps_on), and the target keeps its own settings.
"""
import ast
import secrets
import time
from pathlib import Path

from checks_apps import IMAGE, _name, _until, apps_on
from checks_deep_account import Receiver, Undo, envelope, hide, new_webhook, sig_ok
from core import Fail, check


def _empty_app(apps, ctx):
    """An app with nothing deployed: it needs no host."""
    app = apps.call("POST", "", {"slug": _name(ctx), "port": 80})["id"]
    apps.made.append(app)
    return app


def _alerts(apps, app):
    return {a["kind"]: a for a in apps.call("GET", f"/{app}/alerts")["alerts"]}


# The kinds of alert of this revision, as the SDKs have them: their models are generated from the API's spec
# (apps/api/src/openapi/registry.ts, beside apps/alertRules.ts), and openapi-codegen.yml fails a pull request that leaves
# them stale. The Python models are read, not imported: they need pydantic, which the bench has not, and the bench's tree
# has the SDKs but not the spec. /openapi.json leaves Apps out.
MODELS = Path(__file__).resolve().parents[2] / "packages/sdk-py/platinum/_generated/models.py"
# Kinds that are there for good: one of them gone is a change an SDK user sees.
KINDS_KEPT = {"app_down", "cpu", "deploy_failed", "disk", "memory"}


def alert_kinds():
    """The kinds an alert of an app may have in this revision (AppAlert.kind), sorted: an app that is neither a static site nor
    a preview has one alert of each. A check that lists them reads them here, so a kind the API adds with its SDKs does not
    fail it (memory, #5492, failed apps.sdk_ts_alerts on every gate after it), and one they name but the API does not answer
    with, or one the API answers with that they do not name, still does."""
    try:
        tree = ast.parse(MODELS.read_text(encoding="utf-8"))
    except (OSError, SyntaxError, UnicodeDecodeError) as e:
        raise Fail(f"the kinds of alert of this revision are not readable in {MODELS}: {type(e).__name__}")
    classes = {c.name: c for c in tree.body if isinstance(c, ast.ClassDef)}
    kind = next((s.annotation for s in getattr(classes.get("AppAlert"), "body", ())
                 if isinstance(s, ast.AnnAssign) and getattr(s.target, "id", None) == "kind"), None)
    kinds = [s.value.value for s in getattr(classes.get(getattr(kind, "id", None)), "body", ())
             if isinstance(s, ast.Assign) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str)]
    if not kinds:
        raise Fail(f"{MODELS} has no AppAlert whose kind is an enum")
    if gone := sorted(KINDS_KEPT - set(kinds)):
        raise Fail(f"this revision has no more alerts {gone}: its SDKs name {sorted(kinds)}")
    return sorted(kinds)


@check("apps.alert_settings", "lifecycle", kind="correctness", cost="light", serial=True)
def alert_settings(ctx):
    """An app starts with "app is down" and "deploy failed" on, and CPU, memory and disk off. A change to one is kept and leaves the other as it was, a reset undoes it, and a field or an alert that does not exist is refused."""
    with apps_on(ctx) as apps:
        app = _empty_app(apps, ctx)
        first = _alerts(apps, app)
        on = {k: (a["on"], a["is_default"], a["for_minutes"]) for k, a in first.items()}
        if on.get("app_down") != (True, True, 2) or on.get("deploy_failed") != (True, True, None):
            raise Fail(f"a new app's alerts are {on}")
        if (off := {k: (first[k]["on"], first[k]["threshold"], first[k]["unit"]) for k in ("cpu", "memory", "disk")}) != {"cpu": (False, 90, "%"), "memory": (False, 90, "%"), "disk": (False, 80, "%")}:
            raise Fail(f"a new app's CPU, memory and disk alerts are {off}")
        changed = apps.call("PUT", f"/{app}/alerts/app_down", {"for_minutes": 10, "email": False})
        now = _alerts(apps, app)
        if now["app_down"] != changed or (changed["for_minutes"], changed["email"], changed["on"], changed["is_default"]) != (10, False, True, False):
            raise Fail(f"asked for 10 minutes without mail, answered {changed}, reads {now['app_down']}")
        if now["deploy_failed"] != first["deploy_failed"]:
            raise Fail(f"a change to app_down changed deploy_failed: {now['deploy_failed']}")
        apps.call("DELETE", f"/{app}/alerts/app_down")
        if _alerts(apps, app) != first:
            raise Fail(f"after the reset the alerts are {_alerts(apps, app)}, and were {first}")
        refused = {
            "a stretch nobody offers": ctx.req("PUT", f"/v1/apps/{app}/alerts/app_down", {"for_minutes": 3})[0],
            "a field deploy_failed does not have": ctx.req("PUT", f"/v1/apps/{app}/alerts/deploy_failed", {"for_minutes": 5})[0],
            "a limit over 100%": ctx.req("PUT", f"/v1/apps/{app}/alerts/cpu", {"threshold": 101})[0],
            "an unknown filter": ctx.req("GET", f"/v1/apps/{app}/alerts?kind=app_down")[0],
            "an unknown alert": ctx.req("PUT", f"/v1/apps/{app}/alerts/nope", {"on": True})[0],
        }
        ctx.metrics["refused"] = sum(v in (400, 404) for v in refused.values())
        if list(refused.values()) != [400, 400, 400, 400, 404]:
            raise Fail(f"answered {refused}")


PAGE = "/usr/share/nginx/html/index.html"
WAIT_S = 240  # one minute down, seen every 30 s, by checks every 10 s; a slow lane takes longer


def _event(apps, app, kind):
    return next((e for e in apps.call("GET", f"/{app}/alerts")["events"] if e["kind"] == kind), None)


@check("apps.alert_app_down", "lifecycle", kind="correctness", cost="heavy", serial=True)
def alert_app_down(ctx):
    """An app whose page is gone raises one "app is down" alert after the minute its owner chose, and the alert ends once the app has answered for a minute again. A stop raises none."""
    with apps_on(ctx) as apps:
        app = apps.create({"kind": "image", "image": IMAGE})
        aid = app["id"]
        apps.live(aid, app["deployment"]["id"])
        apps.call("PUT", f"/{aid}/alerts/app_down", {"for_minutes": 1, "email": False})  # nobody is mailed by a check
        _until("the first good check", lambda: _alerts(apps, aid)["app_down"]["state"] == "ok", 120, 5)
        if _event(apps, aid, "app_down"):
            raise Fail("an app that answers has an app_down event")

        run = lambda line: apps.call("POST", f"/{aid}/exec", {"cmd": ["sh", "-c", line]})
        t = time.monotonic()
        # Whatever restarts the VM meanwhile finds the page gone too: it is a file on its disk.
        if run(f"mv {PAGE} {PAGE}.kept && sync")["exit_code"] != 0:
            raise Fail("could not take the page away")
        fired = _until("the alert", lambda: _event(apps, aid, "app_down"), WAIT_S, 3)
        ctx.metrics["fired_after_s"] = round(time.monotonic() - t, 1)
        if ctx.metrics["fired_after_s"] < 60 or not fired["detail"] or fired["resolved_at"]:
            raise Fail(f"after {ctx.metrics['fired_after_s']} s, asked for 60: {fired}")

        t = time.monotonic()
        _until("the page to be put back", lambda: ctx.req("POST", f"/v1/apps/{aid}/exec", {"cmd": ["sh", "-c", f"mv {PAGE}.kept {PAGE} || test -f {PAGE}"]}, retry_503=False)[0] == 200, WAIT_S, 3)
        over = _until("the alert to end", lambda: (e := _event(apps, aid, "app_down")) and e["resolved_at"] and e, WAIT_S, 3)
        ctx.metrics["over_after_s"] = round(time.monotonic() - t, 1)
        if (over["id"], over["resolution"]) != (fired["id"], "recovered"):
            raise Fail(f"the alert that fired was {fired['id']}, the one that ended is {over}")

        apps.call("POST", f"/{aid}/stop")
        time.sleep(100)
        ctx.metrics["events"] = len(apps.call("GET", f"/{aid}/alerts")["events"])
        if ctx.metrics["events"] != 1:
            raise Fail(f"{ctx.metrics['events']} events after one outage and a stop")


def _failed_deploy(apps, app, ctx, n=1):
    """A release of an image that does not exist, once it has failed."""
    bad = apps.call("POST", f"/{app}/deploy", {"source": {"kind": "image", "image": f"nginx:no-such-tag-{n}-{ctx.run_id[-6:].lower()}"}})["deployment"]["id"]
    d = apps.ended(app, bad)
    if d["status"] != "failed":
        raise Fail(f"an image that does not exist ended {d['status']}")
    return bad


@check("apps.alert_deploy_failed", "lifecycle", kind="correctness", cost="heavy", serial=True)
def alert_deploy_failed(ctx):
    """A deploy that fails raises one "deploy failed" alert that names the release and why, once and not again, and it ends when a newer release is live."""
    with apps_on(ctx) as apps:
        app = apps.create({"kind": "image", "image": IMAGE})
        aid = app["id"]
        apps.live(aid, app["deployment"]["id"])
        apps.call("PUT", f"/{aid}/alerts/deploy_failed", {"email": False})  # nobody is mailed by a check
        t = time.monotonic()
        bad = _failed_deploy(apps, aid, ctx)
        ctx.metrics["deploy_failed_after_s"] = round(time.monotonic() - t, 1)
        t = time.monotonic()
        fired = _until("the alert", lambda: _event(apps, aid, "deploy_failed"), 90, 2)
        ctx.metrics["alert_after_s"] = round(time.monotonic() - t, 1)
        if fired["ref"] != bad or not fired["detail"] or fired["resolved_at"]:
            raise Fail(f"release {bad} failed and the alert is {fired}")
        time.sleep(65)  # two more looks
        good = apps.call("POST", f"/{aid}/deploy", {"source": {"kind": "image", "image": IMAGE}})["deployment"]["id"]
        apps.live(aid, good)
        over = _until("the alert to end", lambda: (e := _event(apps, aid, "deploy_failed")) and e["resolved_at"] and e, 90, 2)
        events = apps.call("GET", f"/{aid}/alerts")["events"]
        ctx.metrics["events"] = len(events)
        if (over["id"], over["resolution"], len(events)) != (fired["id"], "recovered", 1):
            raise Fail(f"one release failed, and after a good one there are {events}")


@check("apps.alert_email", "lifecycle", kind="correctness", cost="heavy", serial=True)
def alert_email(ctx):
    """An alert says on its own record who was mailed: nobody when its owner turned mail off, and nobody where mail is not set up. Where it is, the second half is left out, so no mail is ever sent by this check."""
    with apps_on(ctx) as apps:
        aid = _empty_app(apps, ctx)
        apps.call("PUT", f"/{aid}/alerts/deploy_failed", {"email": False})
        mailed = lambda ref: next((n for e in apps.call("GET", f"/{aid}/alerts")["events"] if e["ref"] == ref for n in e["notices"] if n["channel"] == "email"), None)
        bad = _failed_deploy(apps, aid, ctx)
        off = _until("the alert to be looked at", lambda: mailed(bad), 90, 2)
        if (off["of"], off["to"], off["sent"], off["skipped"]) != ("fired", 0, 0, "off"):
            raise Fail(f"mail was off, and the alert says {off}")
        ctx.metrics["mail_set_up"] = int(apps.call("GET", f"/{aid}/alerts")["channels"]["email"])
        if ctx.metrics["mail_set_up"]:
            return
        apps.call("PUT", f"/{aid}/alerts/deploy_failed", {"email": True})
        worse = _failed_deploy(apps, aid, ctx, 2)
        none = _until("the second alert to be looked at", lambda: mailed(worse), 90, 2)
        if (none["to"], none["sent"], none["skipped"]) != (0, 0, "no_mail"):
            raise Fail(f"mail is not set up, and the alert says {none}")


@check("apps.alert_webhook", "lifecycle", kind="correctness", cost="heavy", serial=True)
def alert_webhook(ctx):
    """A deploy that fails, and the good one after it, reach a webhook that asks for app alerts: one app.alert_fired and one app.alert_resolved, both signed. When the alert is turned off while it fires, the webhook hears that it is over too, and why. A webhook for other events gets neither."""
    with apps_on(ctx) as apps, Undo(ctx) as undo:
        rcv, secret, tag = Receiver(ctx), hide("giga-" + secrets.token_hex(16)), ctx.run_id
        new_webhook(ctx, undo, rcv.at(f"alerts/{tag}"), ["app.alert_fired", "app.alert_resolved"], secret)
        new_webhook(ctx, undo, rcv.at(f"other/{tag}"), ["template.state_updated"])
        got = lambda path: [r for r in rcv.records() if r["path"].startswith(f"/{path}/{tag}") and r["h"].get("x-pt-event", "").startswith("app.")]

        aid = _empty_app(apps, ctx)
        apps.call("PUT", f"/{aid}/alerts/deploy_failed", {"email": False})  # nobody is mailed by a check
        bad = _failed_deploy(apps, aid, ctx)
        t = time.monotonic()
        _until("the call", lambda: got("alerts"), 90, 1)
        ctx.metrics["called_after_s"] = round(time.monotonic() - t, 1)
        good = apps.call("POST", f"/{aid}/deploy", {"source": {"kind": "image", "image": IMAGE}})["deployment"]["id"]
        apps.live(aid, good)
        _until("the second call", lambda: len(got("alerts")) >= 2, 90, 1)
        time.sleep(35)  # another look, and another round of retries
        calls = got("alerts")
        ctx.metrics["calls"] = len(calls)
        said = [(r["h"]["x-pt-event"], envelope(r)["data"]["ref"], bool(envelope(r)["data"]["resolved_at"])) for r in calls]
        if said != [("app.alert_fired", bad, False), ("app.alert_resolved", bad, True)]:
            raise Fail(f"release {bad} failed and {good} went live; the webhook got {said}")
        if len({envelope(r)["data"]["alert_id"] for r in calls}) != 1 or not all(sig_ok(r, secret) for r in calls):
            raise Fail("the two calls name two alerts, or one is not signed with the webhook's secret")
        bad = _failed_deploy(apps, aid, ctx, 2)
        _until("the third call", lambda: len(got("alerts")) >= 3, 90, 1)
        apps.call("PUT", f"/{aid}/alerts/deploy_failed", {"on": False})
        _until("the fourth call", lambda: len(got("alerts")) >= 4, 90, 1)
        ends = [(d["ref"], d["resolution"]) for d in (envelope(r)["data"] for r in got("alerts")[2:])]
        if ends != [(bad, None), (bad, "off")]:
            raise Fail(f"release {bad} failed and the alert was turned off; the webhook got {ends}")
        if got("other"):
            raise Fail("a webhook for template events got an alert")


@check("apps.alert_usage", "lifecycle", kind="correctness", cost="heavy", serial=True)
def alert_usage(ctx):
    """An app that burns its CPU raises one alert after the minute its owner chose, with the percentage, and it ends once the CPU rests. A disk over its limit raises one too, and it ends when the limit is raised."""
    with apps_on(ctx) as apps:
        app = apps.create({"kind": "image", "image": IMAGE})
        aid = app["id"]
        apps.live(aid, app["deployment"]["id"])
        for kind, limit in (("cpu", 50), ("disk", 1)):
            apps.call("PUT", f"/{aid}/alerts/{kind}", {"on": True, "threshold": limit, "for_minutes": 1, "email": False})  # nobody is mailed by a check
        t = time.monotonic()
        # setsid: the work outlives the exec that starts it.
        burn = "echo 'while :; do :; done' > /tmp/burn; for i in $(seq $(nproc)); do setsid timeout 400 sh /tmp/burn </dev/null >/dev/null 2>&1 & done; sleep 1"
        apps.call("POST", f"/{aid}/exec", {"cmd": ["sh", "-c", burn]})
        if apps.call("POST", f"/{aid}/exec", {"cmd": ["pgrep", "-f", "^sh /tmp/burn"]})["exit_code"] != 0:
            raise Fail("could not start the work")
        cpu = _until("the CPU alert", lambda: _event(apps, aid, "cpu"), WAIT_S, 3)
        ctx.metrics["cpu_fired_after_s"] = round(time.monotonic() - t, 1)
        ctx.metrics["cpu_pct"] = cpu["value"]
        if ctx.metrics["cpu_fired_after_s"] < 60 or cpu["limit"] != 50 or not 50 < cpu["value"] <= 101:
            raise Fail(f"after {ctx.metrics['cpu_fired_after_s']} s, asked for 60 s over 50%: {cpu}")
        disk = _until("the disk alert", lambda: _event(apps, aid, "disk"), WAIT_S, 3)
        ctx.metrics["disk_pct"] = disk["value"]
        apps.call("PUT", f"/{aid}/alerts/disk", {"threshold": 100})
        apps.call("POST", f"/{aid}/exec", {"cmd": ["pkill", "-f", "^sh /tmp/burn"]})
        t = time.monotonic()
        over = [_until(f"the {k} alert to end", lambda: (e := _event(apps, aid, k)) and e["resolved_at"] and e, 2 * WAIT_S, 3) for k in ("cpu", "disk")]
        ctx.metrics["over_after_s"] = round(time.monotonic() - t, 1)
        if [(e["id"], e["resolution"]) for e in over] != [(cpu["id"], "recovered"), (disk["id"], "recovered")]:
            raise Fail(f"{cpu['id']} and {disk['id']} fired, and ended as {over}")


@check("apps.alert_memory", "lifecycle", kind="correctness", cost="heavy", serial=True)
def alert_memory(ctx):
    """An app whose files fill the VM's cache raises no memory alert; one whose programs take the memory raises one after the minute its owner chose, with the percentage, and it ends once the memory is given back."""
    with apps_on(ctx) as apps:
        app = apps.create({"kind": "image", "image": IMAGE}, cpu=1, ram_mb=1024, disk_gb=4)
        aid = app["id"]
        apps.live(aid, app["deployment"]["id"])
        run = lambda line: apps.call("POST", f"/{aid}/exec", {"cmd": ["sh", "-c", line], "timeout_ms": 60_000})
        apps.call("PUT", f"/{aid}/alerts/memory", {"on": True, "threshold": 40, "for_minutes": 1, "email": False})  # nobody is mailed by a check
        # On the disk: /tmp is in memory in a VM.
        cached = run("dd if=/dev/zero of=/big bs=1M count=900 2>/dev/null; cat /big >/dev/null; awk '/^MemFree|^MemTotal/{print $2}' /proc/meminfo")
        total, free = (int(x) for x in cached["stdout"].split())
        ctx.metrics["not_free_with_cache_pct"] = round(100 * (1 - free / total), 1)
        if ctx.metrics["not_free_with_cache_pct"] <= 45:
            raise Fail(f"a file of 900 MB left {free} of {total} kB free: too little cache to say anything about the alert")
        time.sleep(100)
        now = _alerts(apps, aid)["memory"]
        if now["state"] == "no_data":
            # No VM of this target reports its own memory (sandboxes.metadata.vmMem): what ships here is an alert that never
            # guesses. The host's number counts the file cache, so it is over the limit once the programs hold memory too,
            # and still no alert may fire. A Skip here failed every release gate from #5492 on (apps.alert_memory: skip).
            run("mount -o remount,size=90% /dev/shm; dd if=/dev/zero of=/dev/shm/held bs=1M count=600 2>/dev/null")
            time.sleep(100)
            now, fired = _alerts(apps, aid)["memory"], _event(apps, aid, "memory")
            seen = [p for p in apps.call("GET", f"/{aid}/metrics?range=1h")["points"] if p.get("mem_mb") is not None and p.get("mem_limit_mb")]
            run("rm -f /dev/shm/held")
            if now["state"] != "no_data" or fired:
                raise Fail(f"no VM reports its own memory, and with 600 MB held the alert is {now}, event {fired}")
            if any("mem_own_mb" in p for p in seen):
                # A VM did report its own memory, so no_data means the alerts are not being judged at all.
                raise Fail(f"the app's points carry the VM's own memory and the alert still says no_data: {seen[-1]}")
            if seen:
                ctx.metrics["host_mem_pct"] = round(100 * seen[-1]["mem_mb"] / seen[-1]["mem_limit_mb"], 1)
                if ctx.metrics["host_mem_pct"] <= 40:
                    raise Fail(f"600 MB held and 900 MB cached, and the host's number is {seen[-1]}: the run proves nothing")
            ctx.note("no VM of this target reports its own memory: proved the alert stays no_data and never fires on the host's number; "
                     "the firing path runs where VMs report it")
            return f"no VM reports its own memory: the alert stayed no_data with the host at {ctx.metrics.get('host_mem_pct')}% of {seen[-1]['mem_limit_mb'] if seen else '?'} MB"
        if now["state"] != "ok" or _event(apps, aid, "memory"):
            raise Fail(f"with {ctx.metrics['not_free_with_cache_pct']}% of the memory not free, most of it file cache, the alert is {now}")
        t = time.monotonic()
        # A file in memory is no cache: nothing but its end gives it back.
        run("mount -o remount,size=90% /dev/shm; dd if=/dev/zero of=/dev/shm/held bs=1M count=600 2>/dev/null")
        fired = _until("the memory alert", lambda: _event(apps, aid, "memory"), WAIT_S, 3)
        ctx.metrics["memory_fired_after_s"] = round(time.monotonic() - t, 1)
        ctx.metrics["memory_pct"] = fired["value"]
        if ctx.metrics["memory_fired_after_s"] < 60 or fired["limit"] != 40 or not 40 < fired["value"] <= 100:
            raise Fail(f"after {ctx.metrics['memory_fired_after_s']} s, asked for 60 s over 40%: {fired}")
        run("rm /dev/shm/held")
        over = _until("the memory alert to end", lambda: (e := _event(apps, aid, "memory")) and e["resolved_at"] and e, 2 * WAIT_S, 3)
        if (over["id"], over["resolution"]) != (fired["id"], "recovered"):
            raise Fail(f"{fired['id']} fired, and ended as {over}")
