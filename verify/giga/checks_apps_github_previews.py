"""An app of its own for each pull request, live: made when one is opened, given its newest commit, gone when it is closed,
or when the app it is a preview of is deleted while GitHub is away.

A copy of the control plane (cp_copy.py) gets a GitHub App of its own and a stand-in for GitHub that knows one pull
request, which the check opens, pushes to and closes by writing that down and sending the message GitHub would. The copy
never leads, and only a leader makes previews: so the stand-in calls that part itself. It also turns previews on for the
check's app, which nothing else does yet, and says which there are. The code cannot be built, so which commit is
deployed is seen and not what it serves: that is previewLife.int.test.ts.
"""
import re

from checks_apps import apps_on
from core import Fail, Skip, check
from cp_copy import refuse_production, with_copy

STANDIN = r"""
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
const G = process.env.GIGA_GITHUB_TOKEN!, LOG = process.env.GIGA_GITHUB_LOG!, ADDRESS = `https://github.com/${G}/web`, ID = 4245, INSTALL = 2_000_000_003, CONNECTION = `gc_${G}`;
Object.assign(process.env, { GITHUB_APP_ID: G, GITHUB_APP_SLUG: G, GITHUB_APP_CLIENT_ID: G, GITHUB_APP_CLIENT_SECRET: G, GITHUB_WEBHOOK_SECRET: G,
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const sql = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
await sql`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${CONNECTION}, ${process.env.GIGA_ORG!}, 'github', 'github_app_installation', ${INSTALL})`;
// What the check wrote last: its app, and the pull request as it is now.
const now = () => JSON.parse(readFileSync(LOG, 'utf8') || '{}');
let leads = false;
setInterval(async () => {
  const { app } = now();
  if (!app) return;
  if (!leads) {
    leads = true;
    const previews = { on_since: new Date(Date.now() - 60_000).toISOString(), on_by: null, repo: { repositoryId: ID, installationId: INSTALL }, address: ADDRESS, connection_id: CONNECTION, runtime_env: { STAGE: { value: 'preview' } }, build_env: {} };
    await sql`UPDATE apps SET source = ${{ kind: 'git', repo: ADDRESS, connection_id: CONNECTION }}::jsonb, previews = ${previews}::jsonb WHERE id = ${app} AND org_id = ${process.env.GIGA_ORG!}`;
    // A control plane from before this has no such file, or does not clean up.
    const it = await import(`${process.cwd()}/src/apps/previewPass`).catch(() => null);
    if (it) setInterval(() => { for (const f of [it.pass, it.cleanUp]) void f?.().catch(() => {}); }, 500);
  }
  const there = await sql`SELECT p.id, p.slug, p.deleted_at IS NOT NULL AS gone, (SELECT json_agg(json_build_array(left(d.commit->>'sha', 1), d.status) ORDER BY d.seq) FROM app_deployments d WHERE d.app_id = p.id) AS deploys
    FROM apps p WHERE p.preview_of = ${app} ORDER BY p.created_at`;
  writeFileSync(`${LOG}.new`, JSON.stringify(there));
  renameSync(`${LOG}.new`, `${LOG}.there`);
}, 250);
const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to)), { sha, state, away } = now();
  if (u.hostname !== 'api.github.com') return real(to, init);
  if (away) return Response.json({ message: 'Service Unavailable' }, { status: 503 });
  if (u.pathname === `/app/installations/${INSTALL}/access_tokens`) return Response.json({ token: G, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  if (u.pathname === `/repositories/${ID}/pulls/7`) return Response.json({ number: 7, state, title: 'giga', user: { login: 'giga' }, head: { ref: 'feature', sha, repo: { id: ID } }, base: { ref: 'main', repo: { id: ID, default_branch: 'main' } } });
  return Response.json({ message: 'Not Found' }, { status: 404 });
}, real);
"""

DRIVE = r"""
import hashlib, hmac
slug, app, a, b = 'giga-' + token[5:21], None, 'a' * 40, 'b' * 40
def says(sha, state='open', away=False):
    open(log + '.w', 'w').write(json.dumps({'app': app, 'sha': sha, 'state': state, 'away': away}))
    os.replace(log + '.w', log)
def does(action, sha, state='open'):
    says(sha, state)
    raw = json.dumps({'action': action, 'number': 7, 'repository': {'id': 4245}, 'installation': {'id': 2_000_000_003}, 'pull_request': {'state': state, 'head': {'repo': {'id': 4245}}}}).encode()
    r = urllib.request.Request('http://127.0.0.1:%d/v1/apps/github/webhook' % port, method='POST', data=raw, headers={
        'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=' + hmac.new(token.encode(), raw, hashlib.sha256).hexdigest()})
    with urllib.request.urlopen(r, timeout=20) as x: return x.status
def there():
    try: return json.load(open(log + '.there'))
    except OSError: return None
def until(what, s=25):
    for _ in range(s * 4):
        if what(there()): break
        time.sleep(.25)
    return there() or []
newest = lambda sha: lambda ps: any(not p['gone'] and (p['deploys'] or [['']])[-1][0] == sha for p in ps)
try:
    seen['app'] = call('GET', '/v1/apps/connections')[1]['github_app']['slug'] == token
    if seen['app']:
        code, made = call('POST', '/v1/apps', {'slug': slug, 'port': 80, 'runtime_env': {'OWN': {'value': 'production'}}})
        if code not in (200, 201, 202): end('create answered %s %s' % (code, word(made)))
        app = made['id']
        says(a)
        until(lambda ps: ps is not None)
        does('opened', a)
        first = until(newest('a'))
        seen['opened'] = [[p['slug'], p['gone'], [d[0] for d in p['deploys']]] for p in first]
        if first:
            its = '/v1/apps/' + first[0]['id']
            shown = call('GET', its)[1]
            seen['env'], seen['url'] = {k: v.get('value') for k, v in shown['runtime_env'].items()}, shown['url'].rstrip('/')
            does('synchronize', b)
            pushed = until(newest('b'))
            seen['pushed'] = [[p['id'] == first[0]['id'], [d[0] for d in p['deploys']], p['deploys'][0][1]] for p in pushed]
            does('closed', b, 'closed')
            seen['closed'] = [[p['id'] == first[0]['id'], p['gone']] for p in until(lambda ps: all(p['gone'] for p in ps))]
            seen['after'] = call('GET', its)[0]
            does('reopened', b)
            seen['reopened'] = [p['id'] for p in until(newest('b')) if not p['gone']]
            says(b, away=True)
            if seen['reopened']:
                call('PATCH', '/v1/apps/' + app, {'access_mode': 'token', 'access_secret': token})
                for _ in range(60):
                    seen['access'] = call('GET', '/v1/apps/' + seen['reopened'][0])[1].get('access_mode')
                    if seen['access'] == 'token': break
                    time.sleep(.25)
                call('DELETE', '/v1/apps/' + app)
                seen['away'] = [p['gone'] for p in until(lambda ps: all(p['gone'] for p in ps)) if p['id'] in seen['reopened']]
finally:
    if app:
        does('closed', b, 'closed')
        until(lambda ps: all(p['gone'] for p in ps))
        call('DELETE', '/v1/apps/' + app)
    call('DELETE', '/v1/apps/connections/gc_' + token)
"""


@check("apps.github_previews", "lifecycle", kind="correctness", cost="light", serial=True)
def github_previews(ctx):
    """A pull request that is opened gets an app of its own, with the variables chosen for previews and none of the app's own; its next commit takes the place of the first there; and once it is closed the app is gone. While GitHub answers nothing, it is opened by whoever may open the app it is of, and goes with that one."""
    refuse_production(ctx)
    with apps_on(ctx):
        org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
        seen = with_copy(ctx, STANDIN, DRIVE, env={"GIGA_ORG": org})
    if not seen["app"]:
        raise Skip("this target has a GitHub App of its own in its settings; its own leader makes the previews there")
    ctx.metrics["previews_made"] = len(seen["opened"])
    if len(seen["opened"]) != 1 or seen["opened"][0][1:] != [False, ["a"]] or not re.search("-pr-7-[0-9a-f]{8}$", seen["opened"][0][0]):
        raise Fail(f"a pull request was opened; the previews there are, each with its commits: {seen['opened']}")
    want = {"PT_PREVIEW_PR": "7", "PT_PREVIEW_URL": seen["url"], "STAGE": "preview"}
    if seen["env"] != want:
        raise Fail(f"the preview's variables are {seen['env']}, want {want}")
    if [p[:2] for p in seen["pushed"]] != [[True, ["a", "b"]]] or seen["pushed"][0][2] not in ("cancelled", "failed", "superseded"):
        raise Fail(f"a commit was pushed; the previews there are, whether each is the first one, its commits, and how the first ended: {seen['pushed']}")
    ctx.metrics["previews_left"] = sum(not gone for _, gone in seen["closed"])
    if seen["closed"] != [[True, True]] or seen["after"] != 404:
        raise Fail(f"the pull request was closed; whether each preview is the first one and is gone: {seen['closed']}; asked for it, the API answers {seen['after']}")
    if len(seen["reopened"]) != 1:
        raise Fail(f"the pull request was opened again; the previews there are: {seen['reopened']}")
    ctx.metrics["previews_left_without_github"] = seen["away"].count(False)
    if seen["access"] != "token":
        raise Fail(f"GitHub was away and a token was asked for at the app; its preview is still {seen['access']}")
    if seen["away"] != [True]:
        raise Fail("GitHub was away and the app was deleted; its preview is still there")
