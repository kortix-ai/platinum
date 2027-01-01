"""An app of its own for each pull request, live, once its owner turns previews on: made when one is opened, given its newest
commit, gone when it is closed, when they are turned off, or when the app it is a preview of is deleted while GitHub is
away, and back when somebody has it deployed by hand. And the one comment on it that says so, and what the API lists.

A copy of the control plane (cp_copy.py) gets a GitHub App of its own and a stand-in for GitHub that knows one pull
request, which the check opens, pushes to and closes by writing that down and sending the message GitHub would. The copy
never leads, and only a leader makes previews and comments: so the stand-in calls that part itself. Nobody can turn previews
on yet, so it also opens that switch (previewSwitch.ts), in the copy alone and when the check says so, and it says which
previews there are. The code cannot be built, so which commit is deployed is seen and not what it serves: that is
previewLife.int.test.ts.
"""
import re

from checks_apps import apps_on
from core import Fail, Skip, check
from cp_copy import refuse_production, with_copy

STANDIN = r"""
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
const G = process.env.GIGA_GITHUB_TOKEN!, LOG = process.env.GIGA_GITHUB_LOG!, ADDRESS = `https://github.com/${G}/web`, CONNECTION = `gc_${G}`;
// Of this run alone, the installation too: the row of a pull request stays for a day, and names the comment that the run before made.
const ID = 2_000_000_100 + parseInt(G.slice(5, 11), 16), INSTALL = ID;
Object.assign(process.env, { GITHUB_APP_ID: G, GITHUB_APP_SLUG: G, GITHUB_APP_CLIENT_ID: G, GITHUB_APP_CLIENT_SECRET: G, GITHUB_WEBHOOK_SECRET: G,
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  PT_PUBLIC_API_URL: process.env.PT_PUBLIC_API_URL || 'https://giga.test' }); // where GitHub would send the App's events
const sql = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
await sql`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${CONNECTION}, ${process.env.GIGA_ORG!}, 'github', 'github_app_installation', ${INSTALL})`;
// What the check wrote last: its app, and the pull request as it is now.
const now = () => JSON.parse(readFileSync(LOG, 'utf8') || '{}');
const comments: { id: number; body: string; performed_via_github_app: { id: string } }[] = [];
let leads = false, comment: any = null, previews: any = null;
setInterval(async () => {
  const { app, open } = now();
  if (!app) return;
  if (!leads) {
    leads = true;
    // Its git server is asked for a commit when an app is given a source, and there is none.
    await sql`UPDATE apps SET source = ${{ kind: 'git', repo: ADDRESS, connection_id: CONNECTION }}::jsonb WHERE id = ${app} AND org_id = ${process.env.GIGA_ORG!}`;
    // A control plane from before this has no such file, or does not clean up.
    const [it, says, may] = await Promise.all(['previewPass', 'previewComment', 'previewSwitch'].map((file) => import(`${process.cwd()}/src/apps/${file}`).catch(() => null)));
    previews = may?.SWITCH;
    if (says) { comment = says; says.COMMENT.stayMs = 0; }
    if (it) setInterval(() => { for (const f of [it.pass, it.cleanUp, says?.writeComments]) void f?.().catch(() => {}); }, 500);
  }
  if (previews) previews.open = !!open;
  if (comment) writeFileSync(`${LOG}.comments`, JSON.stringify(comments.map((c) => c.body)));
  const there = await sql`SELECT p.id, p.slug, p.deleted_at IS NOT NULL AS gone, (SELECT json_agg(json_build_array(left(d.commit->>'sha', 1), d.status) ORDER BY d.seq) FROM app_deployments d WHERE d.app_id = p.id) AS deploys
    FROM apps p WHERE p.preview_of = ${app} ORDER BY p.created_at`;
  writeFileSync(`${LOG}.new`, JSON.stringify(there));
  renameSync(`${LOG}.new`, `${LOG}.there`);
}, 250);
const real = globalThis.fetch, issues = `/repositories/${ID}/issues`;
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to)), { sha, state, away } = now();
  if (u.hostname !== 'api.github.com') return real(to, init);
  if (away) return Response.json({ message: 'Service Unavailable' }, { status: 503 });
  // The App may be told of the pull requests of the one repository, and comment on them.
  if (u.pathname === '/app') return Response.json({ events: ['pull_request'], permissions: { pull_requests: 'write' } });
  if (u.pathname === '/app/hook/config') return Response.json({ url: new URL('/v1/apps/github/webhook', process.env.PT_PUBLIC_API_URL).href, content_type: 'json' });
  if (u.pathname === `/repos/${G}/web/installation`) return Response.json({ id: INSTALL, suspended_at: null, permissions: { pull_requests: 'write' } });
  if (u.pathname === `/repos/${G}/web`) return Response.json({ id: ID });
  if (u.pathname === `/app/installations/${INSTALL}/access_tokens`) return Response.json({ token: G, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  if (u.pathname === `/repositories/${ID}/pulls/7`) return Response.json({ number: 7, state, title: 'giga', user: { login: 'giga' }, head: { ref: 'feature', sha, repo: { id: ID } }, base: { ref: 'main', repo: { id: ID, default_branch: 'main' } } });
  const c = u.pathname.startsWith(`${issues}/comments/`) ? comments[Number(u.pathname.split('/').at(-1)) - 1] : undefined, { body } = JSON.parse(init?.body ?? '{}');
  if (c) return Response.json(Object.assign(c, { body }));
  if (u.pathname === `${issues}/7/comments`) return Response.json(init.method !== 'POST' ? comments : comments[comments.push({ id: comments.length + 1, body, performed_via_github_app: { id: G } }) - 1]);
  // Whatever is not the check's it knows nothing of. That is no answer, so nothing is decided here of another organization's pull requests.
  return Response.json({ message: 'Service Unavailable' }, { status: 503 });
}, real);
"""

DRIVE = r"""
import hashlib, hmac
slug, app, a, b = 'giga-' + token[5:21], None, 'a' * 40, 'b' * 40
its_id = {'id': 2_000_000_100 + int(token[5:11], 16)}
def says(sha, state='open', away=False, can=True):
    open(log + '.w', 'w').write(json.dumps({'app': app, 'sha': sha, 'state': state, 'away': away, 'open': can}))
    os.replace(log + '.w', log)
def does(action, sha, state='open'):
    says(sha, state)
    raw = json.dumps({'action': action, 'number': 7, 'repository': its_id, 'installation': its_id, 'pull_request': {'state': state, 'head': {'repo': its_id}}}).encode()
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
def turns(on, **more):
    # Previews on or off, by its owner. Until the stand-in has opened the switch, which takes it a moment, the answer is that nobody can yet.
    for _ in range(40):
        code, b = call('PATCH', '/v1/apps/' + app, {'previews': {'enabled': on, **more}})
        if [code, (b or {}).get('reason')] != [409, 'not_yet']: break
        time.sleep(.25)
    return code
seen['told'] = {}
def tells(step, words):
    # How many comments there are once the first says this, and whether it does. A control plane that writes none has no such file.
    said = None
    for _ in range(60):
        try: said = json.load(open(log + '.comments'))
        except OSError: break
        except ValueError: pass
        if said and words in said[0]: break
        time.sleep(.25)
    seen['told'][step] = [len(said or []), bool(said) and words in said[0]]
seen['listed'] = {}
def lists(step, preview=None):
    # What the app has of pull requests: each with its newest commit, whether this is its preview, the commit that was deployed there last, and whether the address of its second port is given. Without a preview, whether it is held.
    code, its = call('GET', '/v1/apps/%s/previews' % app)
    seen['listed'][step] = code
    if code != 200: return
    seen['listed'][step] = [[p['number'], p['sha'][0]] + ([p['preview']['id'] == preview, p['preview']['deployment']['commit']['sha'][0], p['preview'].get('port_urls') == {'admin': p['preview']['url'].replace(p['preview']['slug'], p['preview']['slug'] + '--admin')}] if p['preview'] else [p['held']]) for p in its['pull_requests']]
    seen['said'] = [its[k] for k in ('enabled', 'runtime_env', 'missing', 'estimate')]
try:
    seen['app'] = call('GET', '/v1/apps/connections')[1]['github_app']['slug'] == token
    if seen['app']:
        code, made = call('POST', '/v1/apps', {'slug': slug, 'port': 80, 'ports': {'admin': 9000}, 'runtime_env': {'OWN': {'value': 'production'}}})
        if code not in (200, 201, 202): end('create answered %s %s' % (code, word(made)))
        app = made['id']
        says(a, can=False)
        until(lambda ps: ps is not None)
        offered = lambda: call('GET', '/v1/auth/me')[1]['features'].get('appPreviews', False)
        seen['closed_yet'] = [offered(), call('PATCH', '/v1/apps/' + app, {'previews': {'enabled': True}})[1].get('reason')]
        says(a)
        seen['on'] = [turns(True, runtime_env={'STAGE': {'value': 'preview'}, 'KEY': {'value': token, 'secret': True}}), offered()]
        does('opened', a)
        first = until(newest('a'))
        seen['opened'] = [[p['slug'], p['gone'], [d[0] for d in p['deploys']]] for p in first]
        if first:
            its = '/v1/apps/' + first[0]['id']
            shown = call('GET', its)[1]
            seen['env'], seen['url'] = {k: v.get('value') for k, v in shown['runtime_env'].items()}, shown['url'].rstrip('/')
            seen['of'] = shown.get('preview_of') == {'app_id': app, 'app_slug': slug, 'pull_request': 7}
            tells('opened', '| %s | `aaaaaaa` |' % slug)
            lists('opened', first[0]['id'])
            does('synchronize', b)
            pushed = until(newest('b'))
            tells('pushed', '| %s | `bbbbbbb` |' % slug)
            seen['pushed'] = [[p['id'] == first[0]['id'], [d[0] for d in p['deploys']], p['deploys'][0][1]] for p in pushed]
            lists('pushed', first[0]['id'])
            does('closed', b, 'closed')
            seen['closed'] = [[p['id'] == first[0]['id'], p['gone']] for p in until(lambda ps: all(p['gone'] for p in ps))]
            seen['after'] = call('GET', its)[0]
            lists('closed')
            tells('closed', 'This pull request is closed, so it has no previews.')
            does('reopened', b)
            seen['reopened'] = [p['id'] for p in until(newest('b')) if not p['gone']]
            tells('reopened', '| %s | `bbbbbbb` |' % slug)
            lists('reopened', seen['reopened'] and seen['reopened'][0])
            if seen['reopened']:
                call('DELETE', '/v1/apps/' + seen['reopened'][0])
                until(lambda ps: all(p['gone'] for p in ps))
                lists('deleted')
                seen['asked'] = call('POST', '/v1/apps/%s/previews/7/deploy' % app)[0]
                seen['by_hand'] = [p['id'] for p in until(newest('b')) if not p['gone']]
                lists('by hand', seen['by_hand'] and seen['by_hand'][0])
            if seen.get('by_hand'):
                seen['off'] = [turns(False), [p['gone'] for p in until(lambda ps: all(p['gone'] for p in ps)) if p['id'] in seen['by_hand']]]
                left = call('GET', '/v1/apps/%s/previews' % app)[1]
                seen['off'] += [left['enabled'], sorted(left['runtime_env'])]
                turns(True)
                call('POST', '/v1/apps/%s/previews/7/deploy' % app)
                seen['back'] = [p['id'] for p in until(newest('b')) if not p['gone']]
            says(b, away=True)
            if seen.get('back'):
                call('PATCH', '/v1/apps/' + app, {'access_mode': 'token', 'access_secret': token})
                for _ in range(60):
                    seen['access'] = call('GET', '/v1/apps/' + seen['back'][0])[1].get('access_mode')
                    if seen['access'] == 'token': break
                    time.sleep(.25)
                call('DELETE', '/v1/apps/' + app)
                seen['away'] = [p['gone'] for p in until(lambda ps: all(p['gone'] for p in ps)) if p['id'] in seen['back']]
finally:
    if app:
        does('closed', b, 'closed')
        until(lambda ps: all(p['gone'] for p in ps))
        call('DELETE', '/v1/apps/' + app)
    call('DELETE', '/v1/apps/connections/gc_' + token)
"""


@check("apps.github_previews", "lifecycle", kind="correctness", cost="light", serial=True)
def github_previews(ctx):
    """The owner of an app turns its previews on through the API, which says no while nobody can. From then on a pull request that is opened gets an app of its own, which says what it is a preview of, with the variables chosen for previews and none of the app's own; its next commit takes the place of the first there; and once it is closed the app is gone. One that a person deletes comes back when somebody has the pull request deployed by hand. Turned off, there is none left, and the variables are kept. One comment on it says which commit is there, from first to last, and the app lists it with that commit and the address of its second port, with what its previews are given, lack and cost. While GitHub answers nothing, the preview is opened by whoever may open the app it is of, and goes with that one."""
    refuse_production(ctx)
    with apps_on(ctx):
        org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
        seen = with_copy(ctx, STANDIN, DRIVE, env={"GIGA_ORG": org})
    if not seen["app"]:
        raise Skip("this target has a GitHub App of its own in its settings; its own leader makes the previews there")
    ctx.metrics["previews_made"] = len(seen["opened"])
    if seen["closed_yet"] != [False, "not_yet"]:
        raise Fail(f"nobody can turn previews on yet; whether the dashboard is told of them, and why the API says they cannot be: {seen['closed_yet']}")
    if seen["on"] != [200, True]:
        raise Fail(f"previews were turned on; the API answers {seen['on'][0]}, and whether the dashboard is told of them: {seen['on'][1]}")
    if len(seen["opened"]) != 1 or seen["opened"][0][1:] != [False, ["a"]] or not re.search("-pr-7-[0-9a-f]{8}$", seen["opened"][0][0]):
        raise Fail(f"a pull request was opened; the previews there are, each with its commits: {seen['opened']}")
    want = {"PT_PREVIEW_PR": "7", "PT_PREVIEW_URL": seen["url"], "STAGE": "preview", "KEY": None}  # KEY is secret, so no answer has its value
    if seen["env"] != want:
        raise Fail(f"the preview's variables are {seen['env']}, want {want}")
    ctx.metrics["previews_that_name_their_app"] = int(seen["of"])
    if not seen["of"]:
        raise Fail("asked for the preview, the API does not say which app and pull request it is of")
    if [p[:2] for p in seen["pushed"]] != [[True, ["a", "b"]]] or seen["pushed"][0][2] not in ("cancelled", "failed", "superseded"):
        raise Fail(f"a commit was pushed; the previews there are, whether each is the first one, its commits, and how the first ended: {seen['pushed']}")
    ctx.metrics["previews_left"] = sum(not gone for _, gone in seen["closed"])
    if seen["closed"] != [[True, True]] or seen["after"] != 404:
        raise Fail(f"the pull request was closed; whether each preview is the first one and is gone: {seen['closed']}; asked for it, the API answers {seen['after']}")
    if len(seen["reopened"]) != 1:
        raise Fail(f"the pull request was opened again; the previews there are: {seen['reopened']}")
    ctx.metrics["deployed_by_hand"] = len(seen["by_hand"])
    if [seen["asked"], len(seen["by_hand"])] != [202, 1] or seen["by_hand"] == seen["reopened"]:
        raise Fail(f"its preview {seen['reopened']} was deleted; to a deploy by hand the API answers {seen['asked']}, and the previews there are after it: {seen['by_hand']}")
    ctx.metrics["comments"] = max(n for n, _ in seen["told"].values())
    if any(t != [1, True] for t in seen["told"].values()):
        raise Fail(f"at each step, how many comments there are on the pull request, and whether the first says what is so: {seen['told']}")
    listed = {"opened": [[7, "a", True, "a", True]], "pushed": [[7, "b", True, "b", True]], "closed": [], "reopened": [[7, "b", True, "b", True]], "deleted": [[7, "b", True]], "by hand": [[7, "b", True, "b", True]]}
    ctx.metrics["steps_listed"] = sum(seen["listed"].get(step) == its for step, its in listed.items())
    if seen["listed"] != listed:
        raise Fail(f"at each step, the pull requests that the app lists, each with its newest commit, whether its preview is the one there is, the commit deployed there last, and whether the address of the preview's second port is given: {seen['listed']}")
    enabled, given, missing, cost = seen["said"]
    if [enabled, given, missing] != [True, {"STAGE": {"secret": False, "value": "preview"}, "KEY": {"secret": True}}, {"runtime_env": ["OWN"], "build_env": []}]:
        raise Fail(f"of its previews the app says whether they are on, what they are given and what they lack: {[enabled, given, missing]}")
    if not (cost["running_usd_per_hour"] > cost["asleep_usd_per_day"] / 24 >= 0 and cost["build_usd_per_minute"] >= 0):
        raise Fail(f"the app says that a preview costs {cost}")
    ctx.metrics["previews_left_once_off"] = seen["off"][1].count(False)
    if seen["off"] != [200, [True], False, ["KEY", "STAGE"]]:
        raise Fail(f"previews were turned off; what the API answers, whether the one there was is gone, whether they are on, and the variables chosen for them: {seen['off']}")
    if len(seen["back"]) != 1 or seen["back"] == seen["by_hand"]:
        raise Fail(f"previews were turned on again and one deployed by hand; there was {seen['by_hand']}, and there is {seen['back']}")
    ctx.metrics["previews_left_without_github"] = seen["away"].count(False)
    if seen["access"] != "token":
        raise Fail(f"GitHub was away and a token was asked for at the app; its preview is still {seen['access']}")
    if seen["away"] != [True]:
        raise Fail("GitHub was away and the app was deleted; its preview is still there")
