"""The range of VMs of an app, as an SDK user sets it. Beside checks_apps_autoscale.py, which has its rules."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_AUTOSCALE = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = async (step, id) => { const a = await pt.apps.get(id); console.log(JSON.stringify({ step, replicas: a.replicas, autoscale: a.autoscale })); };
const a = await pt.apps.create({ slug: process.argv[3], port: 80, autoscale: { min: 2, max: 4 } });
await say('create', a.id);
await pt.apps.update(a.id, { autoscale: { min: 1, max: 3, cpu: 50 } });
await say('update', a.id);
const no = await pt.apps.update(a.id, { replicas: 3 }).then(() => null, (e) => e);
console.log(JSON.stringify({ step: 'refused', status: no?.status, code: no?.code }));
await pt.apps.update(a.id, { autoscale: null, replicas: 1 });
await say('off', a.id);
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_autoscale", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_autoscale(ctx):
    """This revision's TypeScript SDK gives an app a range of VMs on a create and on an edit, reads it back, is refused a number while it is on, and turns it off with one."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_AUTOSCALE, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    want = {"create": {"replicas": 2, "autoscale": {"min": 2, "max": 4, "cpu": 70}}, "update": {"replicas": 2, "autoscale": {"min": 1, "max": 3, "cpu": 50}},
            "refused": {"status": 409, "code": "autoscale_on"}, "off": {"replicas": 1, "autoscale": None}}
    ctx.metric("apps_sdk_ts_autoscale_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
