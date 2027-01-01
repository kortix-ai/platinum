"""Where app logs are sent, as a CLI user sets it. Beside checks_apps.py and checks_apps_log_targets.py, whose rules hold
here too: nothing is sent by this check, so `pt app log-target test` is in packages/cli/test/app-log-target.test.ts alone.
"""
from contextlib import ExitStack

from checks_apps import _name, _pt, apps_on
from checks_apps_telemetry import _missing
from checks_cli_volume_labels import _cli
from core import Fail, check

TOKEN, IN_THE_URL = "Bearer giga=the token", "giga-in-the-url"


@check("apps.cli_log_target", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_log_target(ctx):
    """pt app log-target: add takes the address and a header's value from a pipe and shows neither, a value on the command line is refused, set keeps the headers from going to a new address unseen, ls shows it, rm ends it."""
    with _cli() as cli, apps_on(ctx) as apps, ExitStack() as after:
        code, before, _ = ctx.req("GET", "/v1/apps/log-targets", retry_503=False)
        if code == 404 and before.get("code") == "telemetry_off":
            raise _missing(ctx, before)
        if code != 200 or len(before["log_targets"]) >= before["limit"]:
            raise Fail(f"GET /v1/apps/log-targets -> HTTP {code}: {str(before)[:300]}; this check needs one free place")
        app = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(app["id"])
        ran = []

        def pt(*args, stdin="", want=0, says=()):
            code, said = _pt(ctx, cli, "log-target", *args, stdin=stdin)
            for secret in (TOKEN, IN_THE_URL):
                shown, said = secret in said, said.replace(secret, "<secret>")
                if shown:
                    raise Fail(f"pt app log-target {args[0]} shows a secret it was given: {said[-300:]!r}")
            if code != want or any(w not in said for w in says):
                raise Fail(f"pt app log-target {args[0]} exited {code}, wanted {want} and {says}, and said {said[-300:]!r}")
            ran.append(args[0])

        def there():
            """The targets of this app, as the API has them."""
            return [t for t in ctx.req("GET", "/v1/apps/log-targets", retry_503=False)[1]["log_targets"] if t["app_id"] == app["id"]]

        def is_now(host, headers):
            now = there()
            if [(t["host"], t["header_names"], t["format"]) for t in now] != [(host, headers, "jsonl")]:
                raise Fail(f"after {ran[-1]} the target is {str(now)[:300]}, wanted {host} with {headers}")
            return now[0]["id"]

        new = ("add", "--app", app["id"], "--format", "jsonl")
        pt(*new, "--url", "https://1.1.1.1/", "--header", f"authorization: {TOKEN}", want=1, says=["the name of a header alone"])
        if there():
            raise Fail("a refused add left a target")
        pt(*new, "--url", "-", "--header", "authorization", "--debug", stdin=f"https://1.1.1.1/{IN_THE_URL}\n{TOKEN}\n", says=["go to 1.1.1.1"])
        target = is_now("1.1.1.1", ["authorization"])
        after.callback(ctx.req, "DELETE", f"/v1/apps/log-targets/{target}", retry_503=False)
        pt("ls", says=[target, "nothing sent yet"])
        pt("set", target, "--url", "https://1.0.0.1/", want=1, says=["needs its headers again", "--clear-headers"])
        is_now("1.1.1.1", ["authorization"])
        pt("set", target, "--url", "https://1.0.0.1/", "--header", "x-key", stdin=TOKEN, says=["sends to 1.0.0.1", "x-key"])
        is_now("1.0.0.1", ["x-key"])
        pt("rm", target, says=[f"removed {target}"])
        if there():
            raise Fail("the target is still there after pt app log-target rm")
        pt("rm", target, want=1, says=["there is no such log target"])
        ctx.metric("apps_cli_log_target_commands", len(ran))
