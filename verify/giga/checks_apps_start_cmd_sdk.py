"""The command an app starts with, as an SDK user sets it. Beside checks_apps_start_cmd.py, which sees it start one on a real VM."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_START_CMD = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const first = ['node', 'server.js'], words = ['node', '', ' a  b ', "it's", '$HOME `id`', 'two\\nlines', '-x', 'é'];
const kept = async (id, want) => ({ kept: JSON.stringify((await pt.apps.get(id)).start_cmd) === JSON.stringify(want) });
const a = await pt.apps.create({ slug: process.argv[3], port: 80, start_cmd: first });
say('create', await kept(a.id, first));
await pt.apps.update(a.id, { start_cmd: words });
say('update', await kept(a.id, words));
say('refused', await pt.apps.update(a.id, { start_cmd: ['-x'] }).then(() => ({}), (e) => ({ status: e.status, why: e.message.includes('the program to run') })));
await pt.apps.update(a.id, { start_cmd: null });
say('cleared', await kept(a.id, null));
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_start_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_start_cmd(ctx):
    """This revision's TypeScript SDK gives an app the command it starts with, word for word, on a create and on an edit; one that names no program is refused, and null goes back to the image's own."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_START_CMD, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    want = {"create": {"kept": True}, "update": {"kept": True}, "refused": {"status": 400, "why": True}, "cleared": {"kept": True}}
    ctx.metric("apps_sdk_ts_start_cmd_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
