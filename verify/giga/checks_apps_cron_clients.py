"""An app's cron jobs over the hosted MCP endpoint and in the TypeScript SDK. Beside checks_apps_cron.py, which sees them run."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_apps_mcp import _mcp
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_CRONS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const code = (e) => ({ code: e.code });
const a = await pt.apps.create({ slug: process.argv[3], port: 80 }), { crons } = pt.apps;
const job = await crons.create(a.id, { name: 'nightly', schedule: '30 3 * * *', command: ['node', "it's", '$HOME'] });
say('create', { kept: JSON.stringify((await crons.list(a.id))[0].command) === JSON.stringify(['node', "it's", '$HOME']), on: job.enabled });
say('update', { next: (await crons.update(a.id, job.id, { enabled: false })).next_run_at });
say('refused', await crons.create(a.id, { name: 'bad', schedule: '61 * * * *', command: ['x'] }).then(() => ({}), code));
say('run', await crons.run(a.id, job.id).then(() => ({}), code));
await crons.delete(a.id, job.id);
say('deleted', { left: (await crons.list(a.id)).length, runs: await crons.runs(a.id, job.id).then(() => '', (e) => e.code) });
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_crons", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_crons(ctx):
    """This revision's TypeScript SDK makes a cron job of an app, word for word, turns it off and deletes it; a schedule that cannot be read is refused, and so is a run of an app that has nothing live."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_CRONS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    want = {"create": {"kept": True, "on": True}, "update": {"next": None}, "refused": {"code": "bad_schedule"}, "run": {"code": "cron_not_run"}, "deleted": {"left": 0, "runs": "cron_not_found"}}
    ctx.metric("apps_sdk_ts_crons_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")


@check("apps.mcp_crons", "mcp", kind="correctness", cost="light", serial=True)
def mcp_crons(ctx):
    """Over MCP a cron job of an app is made, shown, turned off and deleted, and a schedule that cannot be read says so."""
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        me, job = a["id"], {"name": "nightly", "command": ["node", "clean.js"]}
        err, text, _ = _mcp(ctx, "app_cron_set", app_id=me, schedule="61 * * * *", **job)
        if not err or "cannot be read" not in text:
            raise Fail(f"a bad schedule answered {text[:300]}")
        err, text, r = _mcp(ctx, "app_cron_set", app_id=me, schedule="30 3 * * *", **job)
        if err:
            raise Fail(f"app_cron_set: {text[:300]}")
        cron = r["cron"]["cron_id"]
        err, text, r = _mcp(ctx, "app_cron_set", app_id=me, cron_id=cron, enabled=False)
        seen = _mcp(ctx, "app_crons", app_id=me)[2].get("crons")
        if err or [(c["name"], c["enabled"], c["command"]) for c in seen] != [("nightly", False, ["node", "clean.js"])]:
            raise Fail(f"turned off, app_crons shows {str(seen)[:300]}: {text[:200]}")
        err, text, _ = _mcp(ctx, "app_cron_delete", app_id=me, cron_id=cron)
        if err or apps.call("GET", f"/{me}/crons")["crons"]:
            raise Fail(f"app_cron_delete: {text[:300]}")
        ctx.metric("apps_mcp_crons_steps", 4)
