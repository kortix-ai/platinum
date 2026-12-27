"""Who may connect the GitHub App to an organization, live: someone who administers every repository the installation holds.

A copy of the control plane (cp_copy.py) gets a GitHub App of its own and a stand-in for GitHub that knows one installation
with two repositories, someone who administers both, and someone who only reads the second. The person signed in to Platinum
is real: an account made here, with Apps for its own organization, and deleted at the end.

Where sign-ups are closed (the pre-prod lane) no person can be made, and that is the rule this target ships: only a person
connects. There the copy is asked by the target's key, which has no user, and must refuse to start an install
(400 user_required); the check passes on that and notes that who comes back from GitHub was not checked.
"""
import contextlib
import secrets

from checks_agents import _grant, _operator_key
from checks_apps import apps_on
from checks_referrals import PASSWORD, _req, _sign_up
from core import Fail, Skip, check
from cp_copy import refuse_production, with_copy

STANDIN = r"""
import { generateKeyPairSync } from 'node:crypto';
const G = process.env.GIGA_GITHUB_TOKEN!, INSTALL = 2_000_000_001;
Object.assign(process.env, { GITHUB_APP_ID: G, GITHUB_APP_SLUG: G, GITHUB_APP_CLIENT_ID: G, GITHUB_APP_CLIENT_SECRET: G,
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const both = (admin: boolean) => Response.json({ total_count: 2, repositories: [
  { id: 1, full_name: `${G}/web`, permissions: { admin: true } }, { id: 2, full_name: `${G}/api`, permissions: { admin } }] });
const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to)), p = u.pathname, sent = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
  // The code that a person comes back with is their token too.
  if (u.hostname === 'github.com' && p === '/login/oauth/access_token') return Response.json({ access_token: JSON.parse(init.body).code });
  if (u.hostname !== 'api.github.com') return real(to, init);
  if (p === '/user/installations') return Response.json({ installations: [{ id: INSTALL }] });
  if (p === `/user/installations/${INSTALL}/repositories`) return both(sent === 'admin');
  if (p === '/installation/repositories' && sent === G) return both(true);
  if (p === `/app/installations/${INSTALL}/access_tokens`) return Response.json({ token: G, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  if (p === `/app/installations/${INSTALL}`) return Response.json({ account: { login: 'giga', type: 'Organization' } });
  return Response.json({ message: 'Not Found' }, { status: 404 });
}, real);
"""

DRIVE = r"""
def person(path, method='GET'):
    r = urllib.request.Request('http://127.0.0.1:%d%s' % (port, path), method=method, headers={'authorization': 'Bearer ' + A['session']})
    try:
        with urllib.request.urlopen(r, timeout=20) as x: return x.status, x.read().decode()
    except urllib.error.HTTPError as e: return e.code, 'null'
connections = lambda: [x['id'] for x in json.loads(person('/v1/apps/connections')[1])['connections']]
seen['app'], seen['came_back'] = call('GET', '/v1/apps/connections')[1]['github_app']['slug'] == token, []
if seen['app']:
    try:
        for who in ('reader', 'admin', 'reader'):
            to = json.loads(person('/v1/apps/github/install')[1])['url']
            state = urllib.parse.parse_qs(urllib.parse.urlsplit(to).query)['state'][0]
            code = person('/v1/apps/github/callback?' + urllib.parse.urlencode({'installation_id': 2_000_000_001, 'setup_action': 'install', 'code': who, 'state': state}))[0]
            seen['came_back'].append([who, code, len(connections())])
    finally:
        for x in connections(): person('/v1/apps/connections/' + x, 'DELETE')
"""

# Sign-ups closed: the key, which has no user, asks the copy (with its GitHub App) to start an install.
KEY_ONLY = r"""
seen['app'] = call('GET', '/v1/apps/connections')[1]['github_app']['slug'] == token
seen['key_install'] = list(call('GET', '/v1/apps/github/install'))
"""


def _signups_closed(ctx):
    status, cfg, _, _ = _req(ctx, "GET", "/v1/auth/config")
    return status == 200 and isinstance(cfg, dict) and cfg.get("signupsOpen") is False


@contextlib.contextmanager
def signed_in(ctx):
    """The session of a new account whose organization has Apps."""
    if _signups_closed(ctx):
        raise Skip(f"sign-ups are closed on {ctx.t.name}, and who connects is a person")
    status, b, _ = _sign_up(ctx, f"giga-github-{secrets.token_hex(4)}@example.com")
    session = b.get("token") if status == 200 and isinstance(b, dict) else None
    if not session:
        raise Fail(f"sign-up -> {status}, and no session")
    try:
        status, me, _, _ = _req(ctx, "GET", "/v1/auth/me", token=session)
        if status != 200 or not (me or {}).get("orgId"):
            raise Fail(f"GET /v1/auth/me as the new account -> {status} {str(me)[:160]}")
        _grant(ctx, _operator_key(ctx), me["orgId"], {"set": {"apps": 1}})
        try:
            yield session
        finally:
            _grant(ctx, _operator_key(ctx), me["orgId"], {"unset": ["apps"]})
    finally:
        status, b, _, _ = _req(ctx, "POST", "/api/auth/delete-user", {"password": PASSWORD}, token=session)
        if status != 200:
            raise Fail(f"the account made here is left: POST /api/auth/delete-user -> {status} {str(b)[:160]}")


@check("apps.github_connect", "lifecycle", kind="correctness", cost="light", serial=True)
def github_connect(ctx):
    """An installation of the GitHub App is connected by someone who administers every repository it holds, and not by someone who does not. Once connected it stays, whoever finishes its install again."""
    refuse_production(ctx)
    if _signups_closed(ctx):
        status, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        if status != 200 or not isinstance(me, dict) or me.get("userId") is not None:
            raise Skip(f"sign-ups are closed on {ctx.t.name}, who connects is a person, and this target's key has one (or /v1/auth/me -> {status})")
        with apps_on(ctx):
            seen = with_copy(ctx, STANDIN, KEY_ONLY)
        if not seen["app"]:
            raise Skip("this target has a GitHub App of its own in its settings")
        code, b = seen["key_install"]
        if code != 400 or (b or {}).get("code") != "user_required":
            raise Fail(f"a key with no user asked to start an install of the GitHub App: HTTP {code} {str(b)[:160]}, want 400 user_required")
        ctx.note(f"sign-ups are closed on {ctx.t.name}, so no person was made here: a key with no user was refused the install "
                 "(400 user_required); who comes back from GitHub was not checked")
        return
    with apps_on(ctx), signed_in(ctx) as session:
        seen = with_copy(ctx, STANDIN, DRIVE, session=session)
    if not seen["app"]:
        raise Skip("this target has a GitHub App of its own in its settings")
    # Who came back from GitHub, how they were answered, and the connections after it.
    want = [["reader", 403, 0], ["admin", 200, 1], ["reader", 200, 1]]
    ctx.metrics["answers_as_ruled"] = sum(a == b for a, b in zip(seen["came_back"], want))
    if seen["came_back"] != want:
        raise Fail(f"who came back, the answer and the connections after it: {seen['came_back']}, want {want}")
