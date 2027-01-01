"""Where an organization's app logs are sent (/v1/apps/log-targets), as its owner sets it. Beside checks_apps.py, whose
rules hold here too.

Nothing is sent by this check: its targets are of an app that has no VM. What arrives at a target is in
apps/api/src/telemetry/logs.int.test.ts; from here it would need a receiver outside the platform.
"""
from contextlib import ExitStack

from checks_apps import _name, apps_on
from checks_apps_telemetry import _missing
from core import Fail, check

SECRETS = ("giga-the-token", "giga-in-the-url")
NO_RECEIVER = "https://1.1.1.1/giga-in-the-url"


@check("apps.log_targets", "lifecycle", kind="correctness", cost="light", serial=True)
def log_targets(ctx):
    """An owner names an address for the logs of one app: it is kept, shown without its token, changed only with its headers, and gone with the app. An app's own address and a private one are refused in plain words."""
    with apps_on(ctx) as apps, ExitStack() as after:
        def ask(method, path="", body=None):
            return ctx.req(method, f"/v1/apps/log-targets{path}", body, retry_503=False)[:2]

        code, before = ask("GET")
        if code == 404 and before.get("code") == "telemetry_off":
            raise _missing(ctx, before)
        if code != 200 or len(before["log_targets"]) >= before["limit"]:
            raise Fail(f"GET /v1/apps/log-targets -> HTTP {code}: {str(before)[:300]}; this check needs one free place")
        app = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(app["id"])
        new = {"format": "otlp", "app_id": app["id"], "headers": {"authorization": SECRETS[0]}}

        refused = {why: ask("POST", body={**new, "url": url}) for why, url in {
            "an app here": app["url"].replace("http://", "https://").rsplit(":", 1)[0] if app["url"].count(":") > 1 else app["url"].replace("http://", "https://"),
            "a private address": "https://10.0.0.1/", "no TLS": NO_RECEIVER.replace("https", "http"), "another port": "https://1.1.1.1:8443/"}.items()}
        if any(code != 400 or b.get("code") != "bad_url" for code, b in refused.values()):
            raise Fail(f"addresses nothing can be sent to were answered {str(refused)[:600]}")
        if "app or a sandbox" not in refused["an app here"][1]["error"]:
            raise Fail(f"the address of an app is refused without saying why: {refused['an app here'][1]['error']}")

        code, t = ask("POST", body={**new, "url": NO_RECEIVER})
        if code != 201:
            raise Fail(f"a public address was answered HTTP {code}: {str(t)[:300]}")
        after.callback(ask, "DELETE", f"/{t['id']}")
        code, moved = ask("PATCH", f"/{t['id']}", {"url": "https://1.0.0.1/"})
        if (code, moved.get("code")) != (400, "headers_required"):
            raise Fail(f"a new address without the headers was answered HTTP {code}: {str(moved)[:300]}")
        code, changed = ask("PATCH", f"/{t['id']}", {"url": "https://1.0.0.1/giga-in-the-url", "headers": {"x-key": SECRETS[0]}})
        listed = next((x for x in ask("GET")[1]["log_targets"] if x["id"] == t["id"]), None)
        if code != 200 or listed != changed or (changed["host"], changed["header_names"], changed["app_id"], changed["status"]) != ("1.0.0.1", ["x-key"], app["id"], "no_data"):
            raise Fail(f"changed: HTTP {code} {str(changed)[:300]}; listed: {str(listed)[:300]}")
        if any(s in str([t, changed, listed, moved, refused]) for s in SECRETS):
            raise Fail("an answer shows the token, or the whole address")

        apps.call("DELETE", f"/{app['id']}")
        left = [x["id"] for x in ask("GET")[1]["log_targets"]]
        ctx.metric("apps_log_targets_refused", len(refused))
        if t["id"] in left:
            raise Fail("the app is deleted, and its log target is still there")
