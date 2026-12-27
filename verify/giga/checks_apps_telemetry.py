"""An app's log as it is kept: read from its VMs, stored, and still there when they are gone.

The lines are looked for where an app's owner looks, GET /v1/apps/:id/logs/search. Where the API says nothing is kept
(404 telemetry_off, and no appsTelemetry in /v1/auth/me) a check passes on that answer (passes_without_store); it
Skips where the API's own description (/openapi.json) has no such route. Any other 404 is a fault.
"""
import time
import uuid
from urllib.parse import urlencode

from checks_apps import IMAGE, _until, apps_on
from checks_telemetry import NoStore, passes_without_store
from core import Fail, Skip, check

STORED_S = 90  # a line is read from its VM, stored, and found


def _missing(ctx, b):
    """Skip if this installation keeps no logs of apps, and says so in a second place too; else Fail."""
    if (b or {}).get("code") == "telemetry_off":
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        if code == 200 and not (me.get("features") or {}).get("appsTelemetry"):
            return NoStore("this installation has no store for the logs of apps (404 telemetry_off, as it should be)")
        return Fail(f"logs/search answers telemetry_off, and /v1/auth/me -> HTTP {code} does not agree: {str(me)[:200]}")
    code, spec, _ = ctx.req("GET", "/openapi.json", retry_503=False)
    paths = spec.get("paths") if code == 200 and isinstance(spec, dict) else None
    if paths and "/v1/apps/{id}" in paths and "/v1/apps/{id}/logs/search" not in paths:
        return Skip("this API is from before the search of kept logs: its /openapi.json has no such route")
    return Fail(f"GET logs/search -> HTTP 404, and /openapi.json (HTTP {code}) does not say that the route is missing: {str(b)[:200]}")


def _kept(ctx, app, q, **more):
    """The newest kept lines of this app that hold `q`."""
    code, b, _ = ctx.req("GET", f"/v1/apps/{app['id']}/logs/search?{urlencode({'q': q, **more})}", retry_503=False)
    if code == 404:
        raise _missing(ctx, b)
    if code == 503:  # the store is slow, or away: a line that stays away is what fails a check
        return []
    if code != 200:
        raise Fail(f"GET logs/search -> HTTP {code}: {str(b)[:200]}")
    return b["lines"]


def _app(ctx, apps, **extra):
    """An app that is live and prints each request, and an error for each file it has not got."""
    a = apps.create({"kind": "image", "image": IMAGE}, **extra)
    _kept(ctx, a, "")  # nothing is kept here: say so before anything is built
    apps.live(a["id"], a["deployment"]["id"])
    return a


def _word():
    return f"giga-{uuid.uuid4().hex[:12]}"


@check("apps.logs_outlive_vm", "lifecycle", kind="correctness", cost="light", serial=True)
@passes_without_store
def logs_outlive_vm(ctx):
    """What an app printed is found once its VM is gone, with the VM and release it came from and without the app's secrets."""
    with apps_on(ctx) as apps:
        secret = uuid.uuid4().hex
        a = _app(ctx, apps, runtime_env={"GIGA_SECRET": {"value": secret, "secret": True}})
        vm, word = apps.call("GET", f"/{a['id']}")["currentSandboxId"], _word()
        t0 = time.monotonic()
        apps.visit(a, f"/{word}/{secret}")
        _until(f"a kept line with {word}", lambda: _kept(ctx, a, word), STORED_S, 1)
        ctx.metric("apps_log_line_kept_s", round(time.monotonic() - t0, 1))
        d = apps.call("POST", f"/{a['id']}/deploy", {"source": {"kind": "image", "image": "nginx:1.26-alpine"}})["deployment"]
        apps.live(a["id"], d["id"])
        _until("the first VM to be deleted", lambda: ctx.req("GET", f"/v1/sandboxes/{vm}", retry_503=False)[0] == 404, 180, 3)
        lines = _until("the line of the VM that is gone", lambda: _kept(ctx, a, word, vm=vm, release=1), 30, 2)
        for l in lines:
            if (l["vm"], l["release"], l["source"]) != (vm, 1, "app"):
                raise Fail(f"a line of release 1 in {vm} is kept as {str(l)[:300]}")
            if secret in l["text"] or "[REDACTED]" not in l["text"]:
                raise Fail("a secret of the app is in its kept log")


@check("apps.last_log_lines", "lifecycle", kind="correctness", cost="light", serial=True)
@passes_without_store
def last_log_lines(ctx):
    """The last thing a release printed before it failed, and its VM was deleted, is kept."""
    with apps_on(ctx) as apps:
        word = _word()
        a = apps.create({"kind": "image", "image": IMAGE}, health_path=f"/{word}")  # it has no such file, and prints that at each look
        _kept(ctx, a, "")
        d = apps.ended(a["id"], a["deployment"]["id"])
        if d["status"] != "failed":
            raise Fail(f"a release whose health check answers 404 ended {d['status']}")
        log = apps.call("GET", f"/{a['id']}/deployments/{d['id']}/logs?cursor=0")
        printed = [l.strip() for l in str(log.get("text")).splitlines() if word in l and "open()" in l]
        if not printed:
            raise Fail(f"the release's own log does not show what the app printed: {str(log)[-300:]}")
        t0 = time.monotonic()
        _until("the last line the release printed to be kept", lambda: any(l["text"].strip() == printed[-1] for l in _kept(ctx, a, word, release=1)), STORED_S, 1)
        ctx.metric("apps_last_line_kept_s", round(time.monotonic() - t0, 1))


@check("apps.log_limits", "lifecycle", kind="correctness", cost="light", serial=True)
@passes_without_store
def log_limits(ctx):
    """An app that prints more than is read of it is told so in its log, keeps its newest lines, and holds up no other app's."""
    with apps_on(ctx) as apps:
        loud, calm = _app(ctx, apps), _app(ctx, apps)
        first, last, word = _word(), _word(), _word()
        flood = f"echo {first}; yes 'a line of an app that prints far too many of them' | head -c 60000000; echo; echo {last}"
        r = apps.call("POST", f"/{loud['id']}/exec", {"cmd": ["sh", "-c", f"({flood}) >> /var/log/pt-app.log"], "timeout_ms": 60_000})
        if r.get("exit_code") != 0:
            raise Fail(f"the app could not print: {str(r)[:300]}")
        t0 = time.monotonic()
        apps.visit(calm, f"/{word}")
        _until("the other app's line to be kept", lambda: _kept(ctx, calm, word), STORED_S, 1)
        ctx.metric("apps_log_line_kept_beside_a_flood_s", round(time.monotonic() - t0, 1))
        _until("the newest line of the app that prints too much", lambda: _kept(ctx, loud, last), STORED_S, 1)
        said = _until("its log to say that lines are left out", lambda: _kept(ctx, loud, "of lines are left out here"), STORED_S, 1)
        if any(l["source"] != "platform" for l in said):
            raise Fail(f"the lines that say so are not the platform's: {str(said)[:300]}")
        if _kept(ctx, calm, "of lines are left out here"):
            raise Fail("lines of the other app were left out")


@check("apps.platform_lines", "lifecycle", kind="correctness", cost="light", serial=True)
@passes_without_store
def platform_lines(ctx):
    """A release that went live and one that failed are lines in the app's log, once each, marked as the platform's and in its own words."""
    with apps_on(ctx) as apps:
        a = _app(ctx, apps)
        d = apps.call("POST", f"/{a['id']}/deploy", {"source": {"kind": "image", "image": "nginx:giga-no-such-tag"}})["deployment"]
        if apps.ended(a["id"], d["id"])["status"] != "failed":
            raise Fail("a release of an image that does not exist did not fail")
        for text, release in (("release 1 is live", 1), ("release 2 failed: the image could not be built or pulled", 2)):
            lines = _until(f"'{text}' in the log", lambda: _kept(ctx, a, text), STORED_S, 1)
            if len(lines) != 1 or (lines[0]["source"], lines[0]["release"]) != ("platform", release):
                raise Fail(f"'{text}' is kept as {str(lines)[:300]}")
