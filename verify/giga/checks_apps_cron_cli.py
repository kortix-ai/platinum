"""An app's cron jobs, as `pt app cron` sets them. Beside checks_apps_cron.py, which sees them run."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_cron", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_cron(ctx):
    """pt app cron makes a job, changes it, turns it off and deletes it; a schedule that cannot be read is refused, and so is a run of an app that has nothing live. The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        line, steps = """node clean.js "a b" $HOME""", 0
        for words, code_want, want in (
            (("add", a["id"], "nightly", "--schedule", "61 * * * *", "--cmd", "x"), 1, None),
            (("add", a["id"], "nightly", "--schedule", "30 3 * * *", "--cmd", line, "--timezone", "Asia/Kolkata"), 0, ("nightly", "30 3 * * *", "Asia/Kolkata", ["sh", "-c", line], 300, True)),
            (("set", a["id"], "nightly", "--schedule", "@hourly", "--timeout", "60", "--off"), 0, ("nightly", "@hourly", "Asia/Kolkata", ["sh", "-c", line], 60, False)),
            (("run", a["id"], "nightly"), 1, ("nightly", "@hourly", "Asia/Kolkata", ["sh", "-c", line], 60, False)),
            (("rm", a["id"], "nightly"), 0, None),
        ):
            code, said = _pt(ctx, cli, "cron", *words)
            now = [tuple(j[k] for k in ("name", "schedule", "timezone", "command", "timeout_s", "enabled")) for j in apps.call("GET", f"/{a['id']}/crons")["crons"]]
            if (code, now) != (code_want, [want] if want else []):
                raise Fail(f"pt app cron {' '.join(words)} exited {code}, want {code_want}; the app has {now}, want {want}: {said[-300:]}")
            steps += 1
        ctx.metric("apps_cli_cron_steps", steps)
