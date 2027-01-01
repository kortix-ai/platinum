"""Where app logs are sent, as an SDK user sets it. Beside checks_apps.py and checks_apps_log_targets.py, whose rules hold here
too: nothing is sent by this check, so `logTargets.test` is in packages/sdk-ts/test/apps-log-targets.test.ts alone."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_apps_telemetry import _missing
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_LOG_TARGETS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL }), to = pt.apps.logTargets;
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const a = await pt.apps.create({ slug: process.argv[3], port: 80 });
const shown = ({ host, header_names, status }) => ({ host, header_names, status }), no = (e) => ({ code: e.code });
const headers = { authorization: 'Bearer giga-the-token' };
say('ours', await to.create({ format: 'jsonl', url: `https://${new URL(a.url).hostname}/`, headers, app_id: a.id }).then(shown, no));
const t = await to.create({ format: 'jsonl', url: 'https://1.1.1.1/giga-in-the-url', headers, app_id: a.id });
try {
  say('create', shown(t));
  say('moved', await to.update(t.id, { url: 'https://1.0.0.1/' }).then(shown, no));
  const now = await to.update(t.id, { url: 'https://1.0.0.1/', headers: { 'x-key': 'giga-the-token' } });
  say('update', shown(now));
  const all = await to.list();
  say('list', { same: JSON.stringify(all.log_targets.find((x) => x.id === t.id)) === JSON.stringify(now), told: JSON.stringify([t, now, all]).includes('giga-') });
} finally { say('delete', await to.delete(t.id)); }
say('gone', { left: (await to.list()).log_targets.some((x) => x.id === t.id) });
await pt.apps.delete(a.id);
"""
WANTED = {
    "ours": {"code": "bad_url"},
    "create": {"host": "1.1.1.1", "header_names": ["authorization"], "status": "no_data"},
    "moved": {"code": "headers_required"},
    "update": {"host": "1.0.0.1", "header_names": ["x-key"], "status": "no_data"},
    "list": {"same": True, "told": False},
    "delete": {"ok": True},
    "gone": {"left": False},
}


@check("apps.sdk_ts_log_targets", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_log_targets(ctx):
    """This revision's TypeScript SDK sets where the logs of an app go, changes and deletes it, is told why an app's own address or a new address without the headers is refused, and is never answered the token."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, before, _ = ctx.req("GET", "/v1/apps/log-targets", retry_503=False)
        if code == 404 and before.get("code") == "telemetry_off":
            raise _missing(ctx, before)
        if code != 200 or len(before["log_targets"]) >= before["limit"]:
            raise Fail(f"GET /v1/apps/log-targets -> HTTP {code}: {str(before)[:300]}; this check needs one free place")
        code, saw, err = _sdk(cli, ctx, SDK_LOG_TARGETS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    ctx.metric("apps_sdk_ts_log_targets_steps", len(saw))
    if code or saw != WANTED:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:600]}: {err}")
