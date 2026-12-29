"""A push GitHub sends to its App deploys the app built from that repository, renamed or not. Beside checks_apps.py, whose rules hold here too.

No target has a GitHub account with an App installed, so a copy of the control plane (cp_copy.py) gets a GitHub App of
its own and a stand-in for GitHub that knows one made-up repository. The repository's code cannot be fetched, so the
releases it queues end failed at their build: this check is about which commit is queued for which app, and that a build
is started with a token as long as GitHub's own. That the commit is then built and served is apps.build_variables and
githubFlow.int.test.ts, and against GitHub itself verify/apps_github_live.py.
"""
from checks_apps import apps_on
from core import Fail, Skip, check
from cp_copy import refuse_production, with_copy

# The App's settings, one connection as an install leaves it, and GitHub's answers about the one repository, which the
# check renames by writing that down. The git server is dialled by address, so its name is in the Host header.
STANDIN = r"""
import { createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
const G = process.env.GIGA_GITHUB_TOKEN!, REPO = `${G}/web`, RENAMED = `${G}/site`, ID = 4243, INSTALL = 2_000_000_000, keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
Object.assign(process.env, { GITHUB_APP_ID: G, GITHUB_APP_SLUG: G, GITHUB_APP_CLIENT_ID: G, GITHUB_APP_CLIENT_SECRET: G, GITHUB_WEBHOOK_SECRET: G,
  GITHUB_APP_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) });
// An installation token as GitHub mints them: ghs_<app id>_<JWT>, some 520 characters.
const TOKEN = `ghs_4242_${[Buffer.from('{"alg":"RS256","typ":"JWT"}'), randomBytes(98), randomBytes(256)].map((b) => b.toString('base64url')).join('.')}`;
const sql = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
await sql`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${'gc_' + G}, ${process.env.GIGA_ORG!}, 'github', 'github_app_installation', ${INSTALL})`;
await sql.end();
const ours = (jwt: string) => { const [h, p, s] = jwt.split('.'); return !!s && createVerify('RSA-SHA256').update(`${h}.${p}`).verify(keys.publicKey, s, 'base64url'); };
const line = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
let head = '1'; // The branch moves to '2' once the app's first deploy has read it, and to '3' with the new name.
const renamed = () => readFileSync(process.env.GIGA_GITHUB_LOG!, 'utf8') === 'renamed';
const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to)), h = new Headers(init?.headers), sent = (h.get('authorization') ?? '').replace(/^Bearer /, ''), host = h.get('host') ?? u.hostname;
  if (host === 'github.com' && u.pathname === `/${REPO}/info/refs` && renamed()) return new Response(null, { status: 301, headers: { location: `/${RENAMED}/info/refs${u.search}` } });
  if (host === 'github.com' && u.pathname === `/${renamed() ? RENAMED : REPO}/info/refs`) {
    const sha = (renamed() ? '3' : head).repeat(40);
    head = '2';
    return new Response(`${line('# service=git-upload-pack\n')}0000${line(`${sha} HEAD\0symref=HEAD:refs/heads/main\n`)}${line(`${sha} refs/heads/main\n`)}0000`);
  }
  if (host !== 'api.github.com') return real(to, init);
  // It asks to set statuses, which this account has not accepted yet.
  if (u.pathname === '/app' && ours(sent)) return Response.json({ events: ['push'], permissions: { contents: 'read', statuses: 'write' } });
  if (u.pathname === '/app/hook/config' && ours(sent)) return Response.json({ url: new URL('/v1/apps/github/webhook', process.env.PT_PUBLIC_API_URL ||= 'https://giga.test').href, content_type: 'json' });
  if (u.pathname === `/repos/${REPO}/installation` && ours(sent)) return Response.json({ id: INSTALL, suspended_at: null, permissions: { contents: 'read' }, html_url: `https://github.com/settings/installations/${INSTALL}` });
  if (u.pathname === `/app/installations/${INSTALL}/access_tokens` && ours(sent)) return Response.json({ token: TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  if (u.pathname === `/repos/${REPO}` && sent === TOKEN) return Response.json({ id: ID });
  if (u.pathname.startsWith(`/repositories/${ID}/commits/`) && sent === TOKEN) return Response.json({ sha: u.pathname.split('/').at(-1), commit: { message: 'giga' }, author: { login: 'giga' } });
  return Response.json({ message: 'Not Found' }, { status: 404 });
}, real);
"""

DRIVE = r"""
import hashlib, hmac
one, two, three, repo, app = '1' * 40, '2' * 40, '3' * 40, token + '/web', None
def deliver(full_name=repo, installation=2_000_000_000, secret=token, moved=(one, two), number=4243):
    raw = json.dumps({'ref': 'refs/heads/main', 'before': moved[0], 'after': moved[1], 'deleted': False, 'installation': {'id': installation},
                      'repository': {'id': number, 'full_name': full_name, 'default_branch': 'main'}, 'commits': []}).encode()
    r = urllib.request.Request('http://127.0.0.1:%d/v1/apps/github/webhook' % port, method='POST', data=raw, headers={
        'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()})
    try:
        with urllib.request.urlopen(r, timeout=20) as x: return x.status, json.loads(x.read())
    except urllib.error.HTTPError as e: return e.code, None
try:
    code, b = call('GET', '/v1/apps/connections')
    seen['app'] = b['github_app']['slug'] == token
    if seen['app']:
        code, b = call('POST', '/v1/apps', {'slug': 'giga-' + token[5:21], 'port': 80, 'source': {'kind': 'git', 'repo': 'https://github.com/' + repo, 'connection_id': 'gc_' + token}})
        if code not in (200, 201, 202): end('create answered %s %s' % (code, word(b)))
        app, first = b['id'], '/v1/apps/%s/deployments/%s' % (b['id'], b['deployment']['id'])
        # A build that was let in has a template, however it ends. One refused for its token ends the release with none.
        for _ in range(90):
            made = call('GET', first)[1]
            if made.get('templateId') or made['status'] in ('failed', 'cancelled'): break
            time.sleep(.5)
        seen['build'] = [bool(made.get('templateId')), made['status'], (made.get('error') or {}).get('code')]
        said = call('GET', '/v1/apps/' + app)[1]
        seen['by_app'], seen['access'] = said['git_webhook'].get('via_github_app'), said.get('github_access')
        seen['unsigned'] = deliver(secret='guessed')[0]
        seen['others'] = [deliver(full_name=token + '/other', number=4244), deliver(installation=1)]
        told = lambda code, b: [code, [[x['app'] == app, x.get('deploying')] for x in (b or {}).get('apps', [])]]
        seen['push'] = told(*deliver())
        open(log, 'w').write('renamed')
        seen['renamed'] = told(*deliver(full_name=token + '/site', moved=(two, three)))
        seen['deployments'] = [[x['trigger'], (x.get('commit') or {}).get('sha', '')[:1]] for x in reversed(call('GET', '/v1/apps/%s/deployments' % app)[1])]
finally:
    if app: call('DELETE', '/v1/apps/' + app)
    call('DELETE', '/v1/apps/connections/gc_' + token)
"""


@check("apps.github_push", "lifecycle", kind="correctness", cost="light", serial=True)
def github_push(ctx):
    """A push signed for the GitHub App queues its commit for the app built from that repository, also after the repository was renamed; one for another repository or installation, or with another signature, queues nothing. The build is started with the App's token, as long as GitHub mints them. The app says that the GitHub App is set up to send its pushes, and which permission the account has yet to accept, and where."""
    refuse_production(ctx)
    with apps_on(ctx):
        org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
        seen = with_copy(ctx, STANDIN, DRIVE, env={"GIGA_ORG": org})
    if not seen["app"]:
        raise Skip("this target has a GitHub App of its own in its settings; verify/apps_github_live.py checks a real one")
    ctx.metrics["said_by_app"] = int(seen["by_app"] is True)
    if seen["by_app"] is not True:
        raise Fail(f"the GitHub App is set up to send the pushes, and git_webhook.via_github_app is {seen['by_app']}")
    want = {"pushes": "yes", "commit_statuses": "no", "pull_requests": "no", "approve_url": "https://github.com/settings/installations/2000000000"}
    ctx.metrics["access_said"] = sum((seen["access"] or {}).get(k) == v for k, v in want.items())
    if seen["access"] != want:
        raise Fail(f"github_access is {seen['access']}, want {want}")
    ctx.metrics["build_started"] = int(seen["build"][0])
    if not seen["build"][0]:
        raise Fail(f"the first release started no build with the App's token: status and error code {seen['build'][1:]}")
    ctx.metrics.update(push_deployments=sum(t == "push" for t, _ in seen["deployments"]))
    if seen["push"] != [200, [[True, True]]] or seen["deployments"][:2] != [["create", "1"], ["push", "2"]]:
        raise Fail(f"the push answered {seen['push']} and the app has {seen['deployments']}")
    if seen["renamed"] != [200, [[True, True]]] or seen["deployments"][2:] != [["push", "3"]]:
        raise Fail(f"a push after the repository was renamed answered {seen['renamed']} and the app has {seen['deployments']}")
    if seen["unsigned"] != 401 or seen["others"] != [[200, {"ok": True, "apps": []}]] * 2:
        raise Fail(f"a push that is not the app's: unsigned {seen['unsigned']}, another repository and installation {seen['others']}")
