"""An app's saved logs, visits and traces, and one of its VMs, as an SDK user reads them. The rows come from
checks_apps_observe.py, whose rules hold here too."""
import json
import uuid

from checks_apps import _sdk, _until, apps_on
from checks_apps_observe import STORED_S, Printing, Tracing, _needs_store
from checks_apps_vms import _two
from checks_cli_volume_labels import _cli
from core import Fail, check

START = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const no = (e) => ({ status: e.status, code: e.code });
"""
READS = START + """
const [, , , app, vm, word, traced, trace] = process.argv, until = new Date().toISOString();
const all = await pt.apps.logsSearch(app, { q: word, vm, release: 1, until });
const one = await pt.apps.logsSearch(app, { q: word, until, limit: 1 }), next = await pt.apps.logsSearch(app, { q: word, until, limit: 1, cursor: one.older });
say('search', { of_the_app: all.lines.length > 1 && all.lines.every((l) => l.text.includes(word) && l.vm === vm), pages: [one, next].map((p) => all.lines.findIndex((l) => l.id === p.lines[0].id)) });
const live = await pt.apps.logsSearch(app, { tail: (await pt.apps.logsSearch(app)).tail });
say('tail', { more: live.more, goes_on: typeof live.tail });
say('summary', { as_searched: (await pt.apps.logsSummary(app, { q: word, vm, release: 1, until })).total === all.lines.length, none: (await pt.apps.logsSummary(app, { q: word, release: 2, until })).total });
say('requests', { points: (await pt.apps.requests(app, { range: '1h' })).points.length, release_2: (await pt.apps.requests(app, { release: 2 })).total.requests });
const asked = { route: 'GET /giga/:id', errors: true, min_ms: 500, sort: 'slow' };
say('traces', { found: (await pt.apps.traces(traced, asked)).traces.map((t) => t.id === trace), slower: (await pt.apps.traces(traced, { ...asked, min_ms: 5000 })).traces.length });
say('trace', { steps: (await pt.apps.trace(traced, trace)).spans.map((s) => s.name), missing: await pt.apps.trace(traced, '0'.repeat(32)).then(() => ({}), no) });
say('telemetry', { signals: (await pt.apps.telemetry(app)).signals.map((s) => s.signal).sort() });
say('no such filter', await pt.apps.logsSearch(app, { levl: 'error' }).then(() => ({}), no));
"""


@check("apps.sdk_ts_observe", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_observe(ctx):
    """This revision's TypeScript SDK finds the lines an app printed page by page, counts as many, follows new ones, and reads its visits, a request it traced with each step, and what is kept of it."""
    with _cli() as cli, apps_on(ctx) as apps:
        empty, _ = _needs_store(ctx, apps, "logs/search")
        p, t, word = Printing(ctx, apps, empty), Tracing(ctx, apps, empty), f"giga-{uuid.uuid4().hex[:12]}"
        for n in (1, 2):
            p.say(f"{word}-{n}")
        trace = t.request()
        for n in (1, 2):
            _until(f"a line with {word}-{n}", lambda: apps.call("GET", f"/{p.app['id']}/logs/search?q={word}-{n}")["lines"], STORED_S, 2)
        _until(f"trace {trace}", lambda: [x for x in apps.call("GET", f"/{t.app['id']}/traces")["traces"] if x["id"] == trace and x["spans"] == 2], STORED_S, 1)
        code, saw, err = _sdk(cli, ctx, READS, p.app["id"], p.vm, word, t.app["id"], trace)
    ctx.metric("apps_sdk_ts_observe_steps", len(saw))
    want = {"search": {"of_the_app": True, "pages": [0, 1]}, "tail": {"more": False, "goes_on": "string"}, "summary": {"as_searched": True, "none": 0},
            "requests": {"points": 60, "release_2": 0}, "traces": {"found": [True], "slower": 0},
            "trace": {"steps": ["GET /giga/:id", "SELECT giga"], "missing": {"status": 404, "code": "trace_not_found"}},
            "telemetry": {"signals": ["logs", "requests", "samples"]}, "no such filter": {"status": 400, "code": "bad_request"}}
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:900]}: {err}")
    return p.how


ONE_VM = START + """
const [, , , app, ...vms] = process.argv;
// Each leaves a file in its own disk, so that a command finds the one of the VM it says it ran in.
for (const vm of vms) {
  const x = await pt.apps.exec(app, { cmd: ['sh', '-c', `echo ${vm} | tee /tmp/${vm}`], vm }), l = await pt.apps.logs(app, { vm, lines: 5 });
  say(vm, { ran_in: x.vm, said: x.stdout.trim(), others: x.other_vms, log_of: l.vm });
}
const any = await pt.apps.exec(app, { cmd: ['sh', '-c', 'ls /tmp; rm -f /tmp/sbx_*'] });
say('any', { ran_where_it_says: any.stdout.split('\\n').includes(any.vm) });
say('not its own', { exec: await pt.apps.exec(app, { cmd: ['true'], vm: 'sbx_none' }).then(() => ({}), no), logs: await pt.apps.logs(app, { vm: 'sbx_none' }).then(() => ({}), no) });
"""


@check("apps.sdk_ts_choose_vm", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_choose_vm(ctx):
    """This revision's TypeScript SDK runs a command in each VM of an app with two, and reads the log of each; a VM that is not the app's is refused."""
    with _cli() as cli, apps_on(ctx) as apps:
        a, vms = _two(ctx, apps)
        code, saw, err = _sdk(cli, ctx, ONE_VM, a["id"], *vms)
    ctx.metric("apps_sdk_ts_choose_vm_steps", len(saw))
    gone = {"status": 404, "code": "vm_not_found"}
    want = {vm: {"ran_in": vm, "said": vm, "others": 1, "log_of": vm} for vm in vms} | {"any": {"ran_where_it_says": True}, "not its own": {"exec": gone, "logs": gone}}
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:600]}: {err}")
