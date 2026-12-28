"""The previews of an app as an SDK user reads them. Beside checks_apps.py, whose rules hold here too."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_PREVIEWS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const a = await pt.apps.create({ slug: process.argv[3], port: 80 });
say('list', await pt.apps.previews.list(a.id).then((p) => ({ on: p.enabled, total: p.total, listed: p.pull_requests.length, priced: p.estimate.running_usd_per_hour >= 0 }), (e) => ({ code: e.code })));
say('deploy', await pt.apps.previews.deploy(a.id, 7).then(() => ({ queued: true }), (e) => ({ code: e.code, reason: e.body.reason })));
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_previews", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_previews(ctx):
    """This revision's TypeScript SDK reads the previews of an app that has none turned on, with what one would cost, and is told why a pull request of it is not deployed; where previews are not available yet it is told that."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_PREVIEWS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    here = {"list": {"on": False, "total": 0, "listed": 0, "priced": True}, "deploy": {"code": "no_preview", "reason": "off"}}
    elsewhere = {step: {"code": "region_unsupported"} for step in here}
    ctx.metric("apps_sdk_ts_previews_steps", len(saw))
    if code or saw not in (here, elsewhere):
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
