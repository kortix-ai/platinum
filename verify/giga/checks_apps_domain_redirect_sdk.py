"""Where a hostname of an app sends its visitors, as the TypeScript SDK sets it. Beside apps.domain_redirect, which holds the API's refusals."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# Neither hostname can ever verify (apps.domain_added), so the redirect is refused with the API's reason.
SDK_REDIRECT = """
const { Platinum } = await import(process.argv[2]);
const slug = process.argv[3], pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL }).apps;
const say = (step, o) => console.log(JSON.stringify({ step, ...o }));
const { id } = await pt.create({ slug, port: 80 });
const [one, two] = [await pt.domains.add(id, `${slug}-a.example.com`), await pt.domains.add(id, `${slug}-b.example.com`)];
await pt.domains.update(id, one.id, { redirect_to: two.hostname }).then(() => say('refused', { code: null }), (e) => say('refused', { status: e.status, code: e.code }));
say('off', { to: (await pt.domains.update(id, one.id, { redirect_to: null })).redirect_to });
say('listed', { to: (await pt.domains.list(id)).map((d) => d.redirect_to) });
await pt.delete(id);
"""


@check("apps.sdk_ts_domain_redirect", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_domain_redirect(ctx):
    """This revision's TypeScript SDK asks for a redirect to a hostname that is not proved and gets the API's reason; null leaves the hostname serving the app, and the list says so."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_REDIRECT, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    want = {"refused": {"status": 409, "code": "redirect_not_serving"}, "off": {"to": None}, "listed": {"to": [None, None]}}
    ctx.metric("apps_sdk_ts_domain_redirect_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
