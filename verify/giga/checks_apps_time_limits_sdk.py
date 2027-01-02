"""How long an app may take to start, and its release command to run, as an SDK user sets it. Beside checks_apps_time_limits.py, which sees both kept on real VMs."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_TIME_LIMITS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const kept = async (id) => { const a = await pt.apps.get(id); return { start: a.start_timeout_minutes, release: a.release_timeout_minutes }; };
const a = await pt.apps.create({ slug: process.argv[3], port: 80, start_timeout_minutes: 10 });
say('create', await kept(a.id));
const r = await pt.apps.update(a.id, { start_timeout_minutes: 15, release_timeout_minutes: 30 });
say('update', { ...await kept(a.id), deploys: r.redeploy_queued });
say('refused', { status: await pt.apps.update(a.id, { release_timeout_minutes: 31 }).then(() => 200, (e) => e.status), ...await kept(a.id) });
await pt.apps.update(a.id, { start_timeout_minutes: null, release_timeout_minutes: null });
say('usual', await kept(a.id));
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_time_limits", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_time_limits(ctx):
    """This revision's TypeScript SDK gives an app minutes to start and its release command minutes to run, on a create and on an edit, which deploys nothing; more than the most there is, is refused, and null goes back to the usual time."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_TIME_LIMITS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    most = {"start": 15, "release": 30}
    want = {"create": {"start": 10, "release": None}, "update": {**most, "deploys": False}, "refused": {"status": 400, **most}, "usual": {"start": None, "release": None}}
    ctx.metric("apps_sdk_ts_time_limits_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
