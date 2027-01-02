"""How long an app may take to start, and its release command to run (/v1/apps), as an organization that was granted Apps uses it."""
from datetime import datetime

from checks_apps import IMAGE, apps_on
from core import Fail, check


def _took(d, name):
    """The seconds that a step of a release took."""
    s = next(s for s in d["steps"] if s["name"] == name)
    at = lambda k: datetime.fromisoformat(s[k].replace("Z", "+00:00"))
    return round((at("finished_at") - at("started_at")).total_seconds(), 1)


@check("apps.time_limits", "lifecycle", kind="correctness", cost="light", serial=True)
def time_limits(ctx):
    """An app that is given one minute to start, and one for its release command, is given that and not the usual three
    and five: a release that hangs in either ends after a minute, names the field that gives it more, and leaves what
    serves as it was. Setting them deploys nothing, and more than the most there is, is refused."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, cpu=1, ram_mb=512, disk_gb=2)
        first = apps.live(a["id"], a["deployment"]["id"])
        for field, most in (("start_timeout_minutes", 15), ("release_timeout_minutes", 30)):
            code, b, _ = ctx.req("PATCH", f"/v1/apps/{a['id']}", {field: most + 1}, retry_503=False)
            if code != 400:
                raise Fail(f"{field} of {most + 1} -> HTTP {code}, want 400: {str(b)[:200]}")
        b = apps.call("PATCH", f"/{a['id']}", {"start_timeout_minutes": 1, "release_timeout_minutes": 1})
        if b.get("redeploy_queued") or (b.get("start_timeout_minutes"), b.get("release_timeout_minutes")) != (1, 1):
            raise Fail(f"setting both to 1 left them {b.get('start_timeout_minutes')!r} and {b.get('release_timeout_minutes')!r}, and queued a deploy: {b.get('redeploy_queued')!r}")

        for what, edit, step, field in (
            ("release command", {"release_cmd": ["sleep", "1200"]}, "release", "release_timeout_minutes"),
            ("start", {"release_cmd": None, "start_cmd": ["sleep", "1200"]}, "health", "start_timeout_minutes"),
        ):
            d = apps.ended(a["id"], apps.call("PATCH", f"/{a['id']}", edit)["deployment"]["id"])
            error = d.get("error") or {}
            if d["status"] != "failed" or error.get("step") != step or field not in str(error.get("hint")):
                raise Fail(f"a {what} that hangs ended its release {d['status']}: {error}")
            took = _took(d, step)
            ctx.metric(f"apps_time_limits_{step}_s", took)
            # A start counts from when its VM runs, and the time of the command from when it was sent.
            if not 55 <= took <= 110:
                raise Fail(f"a {what} that hangs was given {took} s, want the minute the app has")
            now = apps.call("GET", f"/{a['id']}")
            if apps.visit(a)[0] != 200 or now["currentDeploymentId"] != first["id"]:
                raise Fail(f"after a {what} that hung, release #{first['seq']} is no longer what serves")
