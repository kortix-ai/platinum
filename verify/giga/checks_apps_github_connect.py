"""Who may connect the GitHub App to an organization, live: someone who administers every repository the installation holds.

A copy of the control plane (cp_copy.py) gets a GitHub App of its own and a stand-in for GitHub that knows one installation
with two repositories, someone who administers both, and someone who only reads the second. The person signed in to Platinum
is real: an account made here, with Apps for its own organization, and both are deleted at the end. It signs up through a copy
too, one that takes sign-ups, so the check runs where the target takes none, and the target goes on taking none.
"""
import contextlib
import secrets

from checks_agents import _grant, _operator_key
from checks_apps import apps_on
from checks_referrals import _req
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
seen['app'], seen['came_back'] = call('GET', '/v1/apps/connections')[1]['github_app']['slug'] == token, []
if seen['app']:
    for who in ('reader', 'admin', 'reader'):
        to = json.loads(person('/v1/apps/github/install')[1])['url']
        state = urllib.parse.parse_qs(urllib.parse.urlsplit(to).query)['state'][0]
        code = person('/v1/apps/github/callback?' + urllib.parse.urlencode({'installation_id': 2_000_000_001, 'setup_action': 'install', 'code': who, 'state': state}))[0]
        seen['came_back'].append([who, code, len(json.loads(person('/v1/apps/connections')[1])['connections'])])
"""

# The copy that the account is made through takes anyone, and is reached from its own box alone (cp_copy.py). It sends no mail.
TAKES_ANYONE = {"PT_SIGNUP_MODE": "open", "PT_SIGNUP_DOMAIN_ALLOWLIST": "", "RESEND_API_KEY": "", "MAILTRAP_API_TOKEN": ""}
SIGN_UP = r"""
r = urllib.request.Request('http://127.0.0.1:%d/api/auth/sign-up/email' % port, data=json.dumps(A['person']).encode(), headers={'content-type': 'application/json'})
try:
    with urllib.request.urlopen(r, timeout=20) as x: seen['status'] = x.status
except urllib.error.HTTPError as e: seen['status'] = e.code
"""


def _sign_ups(ctx):
    """What the target itself says about signing up."""
    status, b, _, _ = _req(ctx, "GET", "/v1/auth/config")
    if status != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/auth/config -> {status}")
    return b


@contextlib.contextmanager
def signed_in(ctx):
    """The session of a new account whose organization has Apps. However this ends, all of it is taken away again through the
    target itself, as a copy may have died. No error holds the password or the session."""
    before, session, org = _sign_ups(ctx), None, None
    if before.get("signupsPaused"):
        raise Skip(f"sign-ups are paused on {ctx.t.name} (flags.signups_paused), and a copy reads the same flag")
    login = {"email": f"giga-github-{secrets.token_hex(4)}@example.com", "password": secrets.token_urlsafe(24)}

    def ask(method, path, body=None):
        status, b, _, _ = _req(ctx, method, path, body, token=session)
        if status != 200 or not isinstance(b, dict):
            raise Fail(f"{method} {path} as the account made here -> {status}")
        return b

    def as_before():
        if (now := _sign_ups(ctx).get("signupsOpen")) is not before.get("signupsOpen"):
            raise Fail(f"GET /v1/auth/config said signupsOpen {before.get('signupsOpen')} before this check, and says {now}")

    def disconnect():
        for x in ask("GET", "/v1/apps/connections")["connections"]:
            ask("DELETE", f"/v1/apps/connections/{x['id']}")

    with contextlib.ExitStack() as after:  # from the last to the first, each of them whatever became of the others
        after.callback(as_before)
        try:
            made = with_copy(ctx, "", SIGN_UP, env=TAKES_ANYONE, person={**login, "name": "Giga GitHub"})["status"]
        finally:
            # The target knows whether there is an account, also when the copy died on the way.
            status, b, _, _ = _req(ctx, "POST", "/api/auth/sign-in/email", login)
            session = b.get("token") if status == 200 and isinstance(b, dict) else None
            if session:
                after.callback(ask, "POST", "/api/auth/delete-user", {"password": login["password"]})
                org = ask("GET", "/v1/auth/me").get("orgId")
                if org:
                    after.callback(ask, "POST", "/api/auth/organization/delete", {"organizationId": org})
            elif status != 401:
                raise Fail(f"an account may be left: POST /api/auth/sign-in/email -> {status}")
        if not org:
            raise Fail(f"signing up to a copy that takes sign-ups -> {made}, and there is no account with an organization")
        key = _operator_key(ctx)
        after.callback(_grant, ctx, key, org, {"unset": ["apps"]})
        _grant(ctx, key, org, {"set": {"apps": 1}})
        after.callback(disconnect)
        yield session


@check("apps.github_connect", "lifecycle", kind="correctness", cost="light", serial=True)
def github_connect(ctx):
    """An installation of the GitHub App is connected by someone who administers every repository it holds, and not by someone who does not. Once connected it stays, whoever finishes its install again."""
    refuse_production(ctx)
    with apps_on(ctx), signed_in(ctx) as session:
        seen = with_copy(ctx, STANDIN, DRIVE, session=session)
    if not seen["app"]:
        raise Skip("this target has a GitHub App of its own in its settings")
    # Who came back from GitHub, how they were answered, and the connections after it.
    want = [["reader", 403, 0], ["admin", 200, 1], ["reader", 200, 1]]
    ctx.metrics["answers_as_ruled"] = sum(a == b for a, b in zip(seen["came_back"], want))
    if seen["came_back"] != want:
        raise Fail(f"who came back, the answer and the connections after it: {seen['came_back']}, want {want}")
