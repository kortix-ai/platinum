"""The other port of an app, as an SDK user sets it. Beside checks_apps_ports.py, which visits one on a real VM."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_PORTS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const kept = async (id, name, port) => {
  const a = await pt.apps.get(id), own = a.url.replace('.', `--${name}.`);
  return { kept: JSON.stringify([a.ports, a.port_urls]) === JSON.stringify(name ? [{ [name]: port }, { [name]: own }] : [{}, {}]) };
};
const a = await pt.apps.create({ slug: process.argv[3], port: 80, ports: { admin: 9000 } });
say('create', await kept(a.id, 'admin', 9000));
await pt.apps.update(a.id, { ports: { site: 3211 } });
say('update', await kept(a.id, 'site', 3211));
say('refused', await pt.apps.update(a.id, { ports: { site: 80 } }).then(() => ({}), (e) => ({ status: e.status, why: e.message.includes('main port') })));
await pt.apps.update(a.id, { ports: null });
say('cleared', await kept(a.id));
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_ports", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_ports(ctx):
    """This revision's TypeScript SDK gives an app another port, on a create and on an edit, and reads its address; the main port is refused, and null takes it off."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_PORTS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    want = {"create": {"kept": True}, "update": {"kept": True}, "refused": {"status": 400, "why": True}, "cleared": {"kept": True}}
    ctx.metric("apps_sdk_ts_ports_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
