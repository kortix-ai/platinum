"""An app's release command as an SDK user sets it. Beside checks_apps.py, whose rules hold here too."""
import json
import time

from checks_apps import IMAGE, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

SDK_RELEASE_CMD = """
const { Platinum } = await import(process.argv[2]);
const [, , , image, slug] = process.argv;
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const stepOf = (d) => d.steps.find((s) => s.name === 'release')?.status;
const ok = ['sh', '-c', 'echo ran'];
const a = await pt.apps.create({ slug, port: 80, source: { kind: 'image', image }, release_cmd: ok }, { waitForLive: true });
say('create', { status: a.deployment?.status, kept: JSON.stringify(a.release_cmd) === JSON.stringify(ok), ran: stepOf((await pt.apps.get(a.id)).deployments[0]) });
const bad = await pt.apps.update(a.id, { release_cmd: ['sh', '-c', 'exit 7'] }, { waitForLive: true }).then(() => null, (e) => e);
say('fails', { status: bad?.deployment?.status, may_have_run: bad?.deployment?.release_cmd_may_have_run });
const none = await pt.apps.update(a.id, { release_cmd: null }, { waitForLive: true });
say('cleared', { status: none.deployment?.status, release_cmd: none.release_cmd, ran: stepOf((await pt.apps.get(a.id)).deployments[0]) });
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_release_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_release_cmd(ctx):
    """This revision's TypeScript SDK gives an app a release command, which runs before it is live; one that fails is an error that says it may have run; null takes it away."""
    slug = f"giga-sdkr-{int(time.time())}"
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_RELEASE_CMD, IMAGE, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
        want = {"create": {"status": "live", "kept": True, "ran": "done"}, "fails": {"status": "failed", "may_have_run": True},
                "cleared": {"status": "live", "release_cmd": None, "ran": "skipped"}}
        ctx.metric("apps_sdk_ts_release_cmd_steps", sum(saw.get(k) == v for k, v in want.items()))
        if code or saw != want:
            raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
