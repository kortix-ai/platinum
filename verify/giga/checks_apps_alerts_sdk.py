"""The alerts of an app as an SDK user sets them. Beside checks_apps.py, whose rules hold here too."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_apps_alerts import alert_kinds
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM, and nothing is measured that could go off.
SDK_ALERTS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const rule = ({ on, threshold, for_minutes, is_default }) => ({ on, threshold, for_minutes, is_default });
const a = await pt.apps.create({ slug: process.argv[3], port: 80 });
const { alerts } = await pt.apps.alerts.list(a.id);
say('list', { kinds: alerts.map((x) => x.kind).sort(), changed: alerts.filter((x) => !x.is_default).length });
say('set', rule(await pt.apps.alerts.set(a.id, 'cpu', { on: true, threshold: 80, for_minutes: 5 })));
say('off', rule(await pt.apps.alerts.set(a.id, 'cpu', { on: false })));
say('reset', { as_before: JSON.stringify(rule(await pt.apps.alerts.reset(a.id, 'cpu'))) === JSON.stringify(rule(alerts.find((x) => x.kind === 'cpu'))) });
say('no such field', await pt.apps.alerts.set(a.id, 'deploy_failed', { threshold: 5 }).then(() => ({}), (e) => ({ status: e.status })));
say('no such alert', await pt.apps.alerts.reset(a.id, 'no_such_alert').then(() => ({}), (e) => ({ status: e.status })));
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_alerts", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_alerts(ctx):
    """This revision's TypeScript SDK lists an app's alerts, one of each kind the API names, changes one a field at a time,
    turns it off and puts it back to its default, and is told about a field or an alert that is not there."""
    slug, kinds = _name(ctx), alert_kinds()
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_ALERTS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    ctx.metric("apps_sdk_ts_alerts_steps", len(saw))
    if code or saw != {"list": {"kinds": kinds, "changed": 0},
                       "set": {"on": True, "threshold": 80, "for_minutes": 5, "is_default": False},
                       "off": {"on": False, "threshold": 80, "for_minutes": 5, "is_default": False},
                       "reset": {"as_before": True}, "no such field": {"status": 400}, "no such alert": {"status": 404}}:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
