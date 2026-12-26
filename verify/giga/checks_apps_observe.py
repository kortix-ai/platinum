"""What an app's saved logs and metrics answer (/v1/apps/:id/logs/search and the routes beside it).

They are kept in a store of their own that an installation may not have. Where there is none, every one of these
routes says so (404 telemetry_off), /v1/auth/me does not name the feature, and there is nothing more to check: Skip.
"""
import time
import uuid

from checks_apps import IMAGE, _until, apps_on
from core import Fail, Skip, check

STORED_S = 90  # a line is read from its VM, stored, and found


def _needs_store(ctx, apps, path):
    """An app with nothing deployed, and Skip where this installation keeps nothing of it."""
    a = apps.call("POST", "", {"slug": f"giga-obs-{ctx.run_id[-6:].lower()}-{int(time.time()) % 100000}", "port": 80})
    apps.made.append(a["id"])
    code, b, _ = ctx.req("GET", f"/v1/apps/{a['id']}/{path}", retry_503=False)
    said = (ctx.req("GET", "/v1/auth/me", retry_503=False)[1].get("features") or {}).get("appsTelemetry") is True
    if code == 404 and (b or {}).get("code") == "telemetry_off":
        if said:
            raise Fail(f"/v1/auth/me says appsTelemetry, and GET {path} answers telemetry_off")
        raise Skip("this installation has no store for logs and metrics of apps (404 telemetry_off, as it should be)")
    if code != 200 or not said:
        raise Fail(f"GET {path} of a new app -> HTTP {code}, appsTelemetry={said}: {str(b)[:200]}")
    return b


@check("apps.logs_search", "lifecycle", kind="correctness", cost="light", serial=True)
def logs_search(ctx):
    """A line an app printed is found by its text once its VM is gone, and only by what it says."""
    with apps_on(ctx) as apps:
        if _needs_store(ctx, apps, "logs/search")["lines"]:
            raise Fail("an app that never ran has lines")
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        word = f"giga-{uuid.uuid4().hex[:12]}"
        apps.visit(a, f"/{word}")  # the image prints each request, and an error for a file it has not got

        def found(query):
            return apps.call("GET", f"/{a['id']}/logs/search?{query}")["lines"]
        t0 = time.monotonic()
        _until(f"a line with {word}", lambda: found(f"q={word}"), STORED_S, 2)
        ctx.metric("apps_log_line_found_s", round(time.monotonic() - t0, 1))
        again = apps.call("POST", f"/{a['id']}/deploy", {"source": {"kind": "image", "image": "nginx:1.26-alpine"}})
        apps.live(a["id"], again["deployment"]["id"])
        _until("the first VM to be deleted", lambda: ctx.req("GET", f"/v1/sandboxes/{vm}", retry_503=False)[0] == 404, 180, 3)
        lines = found(f"q={word}&vm={vm}&release=1")
        if not lines or any(word not in l["text"] or l["vm"] != vm or l["release"] != 1 for l in lines):
            raise Fail(f"the line of a VM that is gone: {str(lines)[:300]}")
        if found(f"q={word}-not") or found(f"q={word}&release=2"):
            raise Fail("lines were found that do not match what was asked")
        code, b, _ = ctx.req("GET", f"/v1/apps/{a['id']}/logs/search?levl=error", retry_503=False)
        if code != 400:
            raise Fail(f"an unknown parameter -> HTTP {code}: {str(b)[:160]}")


@check("apps.logs_tail", "lifecycle", kind="correctness", cost="light", serial=True)
def logs_tail(ctx):
    """A live view gives a line an app prints within seconds, once, and never one from before it began."""
    with apps_on(ctx) as apps:
        _needs_store(ctx, apps, "logs/search")
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        before, word = (f"giga-{uuid.uuid4().hex[:12]}" for _ in range(2))
        apps.visit(a, f"/{before}")
        _until(f"a line with {before}", lambda: apps.call("GET", f"/{a['id']}/logs/search?q={before}")["lines"], STORED_S, 2)
        tail, got = apps.call("GET", f"/{a['id']}/logs/search")["tail"], []

        def news():
            nonlocal tail
            r = apps.call("GET", f"/{a['id']}/logs/search?tail={tail}")
            tail = r["tail"]
            got.extend(r["lines"])
            return any(word in l["text"] for l in got)
        t0 = time.monotonic()
        apps.visit(a, f"/{word}")
        _until(f"{word} to come in", news, STORED_S, 1)
        ctx.metric("apps_log_line_live_s", round(time.monotonic() - t0, 1))
        for _ in range(6):  # what it read again must not come again
            time.sleep(2)
            news()
        ids = [l["id"] for l in got]
        if len(ids) != len(set(ids)):
            raise Fail(f"{len(ids) - len(set(ids))} of {len(ids)} lines came twice")
        if any(before in l["text"] for l in got):
            raise Fail("a line from before the view began came in")
