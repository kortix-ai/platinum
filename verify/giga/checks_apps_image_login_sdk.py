"""The login of an app's image, as an SDK user gives it. Beside checks_apps_image_login.py, which has the API's rules."""
import json
import secrets

from checks_apps import _name, _named, _sdk, apps_on
from checks_apps_image_login import IMAGE
from checks_cli_volume_labels import _cli
from core import Fail, check

SDK_IMAGE_LOGIN = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const [slug, image, one, two] = process.argv.slice(3), seen = [];
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const login = async (id) => { const app = await pt.apps.get(id); seen.push(JSON.stringify(app)); return { user: app.source.username ?? null, stored: app.source.has_token ?? false }; };
const a = await pt.apps.create({ slug, port: 80, source: { kind: 'image', image: image + ':1', username: 'robot', token: one } });
seen.push(JSON.stringify(a));
say('create', await login(a.id));
await pt.apps.deploy(a.id, { source: { kind: 'image', image: image + ':2' } });
say('kept', await login(a.id));
await pt.apps.update(a.id, { source: { kind: 'image', image: image + ':2', username: 'other', token: two } });
say('update', await login(a.id));
say('refused', await pt.apps.update(a.id, { source: { kind: 'image', image: image + ':2', token: one } }).then(() => ({}), (e) => { seen.push(String(e.message)); return { status: e.status }; }));
await pt.apps.update(a.id, { source: { kind: 'image', image: image + ':2', token: null } });
say('removed', await login(a.id));
await pt.apps.delete(a.id);
say('secret', { said: seen.some((s) => s.includes(one) || s.includes(two)) });
"""


@check("apps.sdk_ts_image_login", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_image_login(ctx):
    """This revision's TypeScript SDK gives an image's login on a create and an edit; a deploy without one keeps it, a
    password without a user name is refused, null removes it, and no answer says a password. No image is pulled."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_IMAGE_LOGIN, slug, IMAGE, *(f"giga-{secrets.token_hex(12)}" for _ in range(2)))
        _named(apps, slug)  # still there only if the flow stopped half way
    robot, other, none = ({"user": u, "stored": u is not None} for u in ("robot", "other", None))
    want = {"create": robot, "kept": robot, "update": other, "refused": {"status": 400}, "removed": none, "secret": {"said": False}}
    ctx.metric("apps_sdk_ts_image_login_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
