"""Visit-free guest work: Dev or loopback only, with Apps already granted.

Unlike apps_on(), this check never changes shared flags or organization grants.
Offline detector tests are not physical guest evidence; a prerequisite Skip is
not a passing runtime observation.
"""
import secrets
import time
from urllib.parse import urlsplit

from checks_apps import Apps, IMAGE, _until
from core import Fail, Skip, check


def _exec(apps, app, script):
    out = apps.call("POST", f"/{app['id']}/exec", {"cmd": ["sh", "-c", script], "timeout_ms": 10_000})
    if out.get("exit_code") != 0:
        raise Fail(f"heartbeat exec failed: {str(out)[:200]}")
    return out.get("stdout", "")


def _vm(ctx, sid):
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", retry_503=False)
    if code != 200 or not isinstance(row, dict):
        raise Fail(f"VM metadata -> HTTP {code}")
    return row


def _witness(text, identity, elapsed):
    lines = text.splitlines()
    if not lines or lines[0] != identity:
        raise Fail("heartbeat process/boot identity changed or missing")
    try:
        ticks = [int(x) for x in lines[1:]]
    except ValueError as exc:
        raise Fail("malformed guest heartbeat timestamps") from exc
    gaps = [b - a for a, b in zip(ticks, ticks[1:])]
    if (len(ticks) < elapsed / 3 or not gaps or min(gaps) <= 0 or max(gaps) > 8
            or ticks[-1] - ticks[0] < elapsed - 10):
        raise Fail(f"guest heartbeat did not cover {elapsed:.1f}s continuously: {len(ticks)} samples")


def _cleanup(apps, owned):
    errors = []
    for aid in apps.made:
        try:
            apps.call("DELETE", f"/{aid}", ok=(200, 202, 204, 404))
        except Exception as exc:
            errors.append(f"{aid}: {exc}")
    for path in [f"/v1/apps/{aid}" for aid in apps.made] + list(owned):
        try:
            def gone():
                code, row, _ = apps.ctx.req("GET", path, retry_503=False)
                if code == 404:
                    return True
                if code != 200:
                    raise Fail(f"{path} -> HTTP {code}")
                return row.get("state") in ("deleted", "deprecated")
            _until(f"cleanup {path}", gone, 180, 2)
        except Exception as exc:
            errors.append(f"{path}: {exc}")
    if errors:
        raise Fail("Apps cleanup incomplete: " + "; ".join(errors))


@check("apps.idle_guest_continuity", "lifecycle", kind="correctness", cost="light", serial=True, needs=("fleet",))
def idle_guest_continuity(ctx):
    """A detached heartbeat keeps ticking in the same always-on VM without visits; a one-minute control sleeps and a visit wakes it."""
    target = urlsplit(ctx.t.api)
    if (target.username or target.password or target.query or target.fragment
            or target.path not in ("", "/")
            or not ((target.scheme == "https" and target.netloc == "api-dev.platinum.dev")
                    or (target.scheme in ("http", "https") and target.hostname in ("localhost", "127.0.0.1", "::1")))):
        raise Skip("idle guest proof only runs on exact HTTPS Dev or a loopback local stack")
    code, _, _ = ctx.req("GET", "/v1/apps", retry_503=False)
    if code == 404:
        raise Skip("Apps unavailable (404); shared flag and org grant unchanged")
    if code != 200:
        raise Fail(f"Apps prerequisite -> HTTP {code}")
    # Two apps plus their transient image-build VMs; reserve before dispatch.
    ctx.reserve(4)
    apps, owned, pair = Apps(ctx), set(), []
    try:
        for ttl in (None, 1):
            slug = f"pdev-idle-{secrets.token_hex(5)}"
            app = apps.create({"kind": "image", "image": IMAGE}, slug=slug, name=slug,
                              sleep_after_minutes=ttl, cpu=1, ram_mb=512, disk_gb=2)
            release = apps.live(app["id"], app["deployment"]["id"])
            if release.get("templateId"):
                owned.add(f"/v1/templates/{release['templateId']}")
            row = apps.call("GET", f"/{app['id']}")
            sid = row["currentSandboxId"]
            owned.add(f"/v1/sandboxes/{sid}")
            _until("VM idle policy synchronized", lambda: _vm(ctx, sid).get("autoStopMinutes") == (ttl or 0), 60, 2)
            pair.append((row, _vm(ctx, sid)))
        awake, control = [item[0] for item in pair]
        # Exercise 0 as well as null at the real route boundary; both mean always-on.
        changed = apps.call("PATCH", f"/{awake['id']}", {"sleep_after_minutes": 0})
        if changed.get("sleep_after_minutes") is not None:
            raise Fail("zero idle setting did not normalize to always-on")
        for bad in (-1, 1441, 1.5, "5"):
            apps.call("PATCH", f"/{awake['id']}", {"sleep_after_minutes": bad}, ok=(400,))
        if apps.call("GET", f"/{awake['id']}").get("sleep_after_minutes") is not None:
            raise Fail("invalid idle setting changed the policy")
        nonce = secrets.token_hex(8)
        file = f"/tmp/pdev-idle-{nonce}"
        # A separate session survives foreground exec's process-group teardown.
        # The launcher ends in <10s, so no in-flight exec can keep the idle VM awake.
        identity = _exec(apps, awake,
            f"nonce={nonce}; setsid nohup sh -c 'echo \"$1 $(cat /proc/sys/kernel/random/boot_id) $$\" > \"$2\"; "
            'i=0; while [ "$i" -lt 600 ]; do date +%s >> "$2"; i=$((i+1)); sleep 2; done\''
            f" sh $nonce {file} </dev/null >/dev/null 2>&1 & sleep 1; head -n 2 {file}").splitlines()
        if len(identity) != 2 or not identity[0].startswith(nonce + " "):
            raise Fail("detached guest heartbeat did not start")
        # Make the comparison's idle epoch explicit with a short, completed exec.
        _exec(apps, control, "true")
        control_idle = time.monotonic()
        baseline = _vm(ctx, awake["currentSandboxId"])
        if not baseline.get("startedAt"):
            raise Fail("missing VM start identity")
        begin = time.monotonic()
        slept = False
        while time.monotonic() - begin <= 300:
            for app in (awake, control):
                row = apps.call("GET", f"/{app['id']}")
                if (row.get("currentSandboxId"), row.get("currentDeploymentId")) != (app.get("currentSandboxId"), app.get("currentDeploymentId")):
                    raise Fail("app VM or deployment replaced during idle observation")
                vm = _vm(ctx, row["currentSandboxId"])
                expected = None if app is awake else 1
                if row.get("sleep_after_minutes") != expected or vm.get("autoStopMinutes") != (expected or 0):
                    raise Fail("app requested or effective idle policy drifted")
                if app is awake and (vm.get("state") != "running" or vm.get("startedAt") != baseline["startedAt"]):
                    raise Fail("always-on VM stopped or restarted during idle observation")
                if app is control:
                    asleep = row.get("state") == "sleeping" and vm.get("state") == "stopped"
                    # Five seconds admits metadata/transport rounding, not an immediate stop.
                    if vm.get("state") != "running" and time.monotonic() - control_idle < 55:
                        raise Fail("one-minute control stopped before its idle interval")
                    if slept and not asleep:
                        raise Fail("control woke without a visitor")
                    slept = slept or asleep
            elapsed = time.monotonic() - begin
            if slept and elapsed >= 90:
                break
            time.sleep(5)
        if not slept:
            raise Fail("one-minute control never slept without visits")
        _witness(_exec(apps, awake, f"cat {file}"), identity[0], elapsed)
        ctx.metric("apps_idle_observed_s", round(elapsed, 1))
        if (apps.call("GET", f"/{control['id']}")["state"] != "sleeping"
                or _vm(ctx, control["currentSandboxId"])["state"] != "stopped"):
            raise Fail("control woke before the intentional visit")
        if apps.visit(control)[0] != 200:
            raise Fail("visit did not wake the one-minute control")
        _until("control running after visit", lambda: apps.call("GET", f"/{control['id']}")["state"] == "running", 60, 2)
    finally:
        _cleanup(apps, owned)
