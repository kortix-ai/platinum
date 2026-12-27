"""What a commit on GitHub shows of the deploy that was made from it, live. Beside checks_apps_github.py, for the way back.

A copy of the control plane (cp_copy.py) gets a GitHub App of its own and a stand-in for GitHub that keeps the statuses it
is sent, and loses the first one that says how a deploy ended. The copy never leads, and only a leader tells GitHub: so
the stand-in calls that part itself, with shorter waits. The repository cannot be built, so the deploy is ended by a
cancel, or by its build where a host is quicker. Against GitHub itself: verify/apps_github_live.py.
"""
from checks_apps import apps_on
from core import Fail, Skip, check
from cp_copy import refuse_production, with_copy

STANDIN = r"""
import { appendFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
const G = process.env.GIGA_GITHUB_TOKEN!, REPO = `${G}/web`, INSTALL = 2_000_000_002, ID = 4242, SHA = '3'.repeat(40);
Object.assign(process.env, { GITHUB_APP_ID: G, GITHUB_APP_SLUG: G, GITHUB_APP_CLIENT_ID: G, GITHUB_APP_CLIENT_SECRET: G,
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const sql = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
await sql`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${'gc_' + G}, ${process.env.GIGA_ORG!}, 'github', 'github_app_installation', ${INSTALL})`;
await sql.end();
const line = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
// The server is up by the time an app is made. A control plane from before this has no such file.
let telling: Promise<void> | undefined;
const tell = async () => {
  const { CommitStatuses, STATUS } = await import(`${process.cwd()}/src/apps/commitStatus`);
  Object.assign(STATUS, { paceMs: 100, againMs: 3_000 });
  const leader = new CommitStatuses();
  setInterval(() => void leader.pass(), 500);
};
let shown: any = null, lost = false;
const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to)), h = new Headers(init?.headers), p = u.pathname, host = h.get('host') ?? u.hostname;
  if (host === 'github.com' && p === `/${REPO}/info/refs`) return new Response(`${line('# service=git-upload-pack\n')}0000${line(`${SHA} HEAD\0symref=HEAD:refs/heads/main\n`)}${line(`${SHA} refs/heads/main\n`)}0000`);
  if (host !== 'api.github.com') return real(to, init);
  if (p === `/app/installations/${INSTALL}/access_tokens`) return Response.json({ token: G, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  if (p === `/repos/${REPO}`) { telling ??= tell().catch(() => {}); return Response.json({ id: ID }); }
  if (p === `/repositories/${ID}/commits/${SHA}`) return Response.json({ sha: SHA, commit: { message: 'giga' }, author: { login: 'giga' } });
  if (p === `/repositories/${ID}/commits/${SHA}/status`) return Response.json({ statuses: shown ? [shown] : [], total_count: shown ? 1 : 0 });
  if (p === `/repositories/${ID}/statuses/${SHA}` && init.method === 'POST') {
    const s = JSON.parse(init.body), kept = lost || s.state === 'pending';
    appendFileSync(process.env.GIGA_GITHUB_LOG!, JSON.stringify([kept, s.state, s.description, s.context]) + '\n');
    if (!kept) { lost = true; return Response.json({ message: 'Bad Gateway' }, { status: 502 }); }
    shown = s;
    return Response.json(s, { status: 201 });
  }
  return Response.json({ message: 'Not Found' }, { status: 404 });
}, real);
"""

DRIVE = r"""
slug, app = 'giga-' + token[5:21], None
sent = lambda: [json.loads(x) for x in open(log)]
kept = lambda: [x[1:] for x in sent() if x[0]]
def until(what, s):
    for _ in range(s * 4):
        if what(): return True
        time.sleep(.25)
    return False
try:
    seen['app'] = call('GET', '/v1/apps/connections')[1]['github_app']['slug'] == token
    if seen['app']:
        code, b = call('POST', '/v1/apps', {'slug': slug, 'port': 80, 'source': {'kind': 'git', 'repo': 'https://github.com/%s/web' % token, 'connection_id': 'gc_' + token}})
        if code not in (200, 201, 202): end('create answered %s %s' % (code, word(b)))
        app, first = b['id'], '/v1/apps/%s/deployments/%s' % (b['id'], b['deployment']['id'])
        until(lambda: kept(), 20)
        call('POST', first + '/cancel')
        until(lambda: call('GET', first)[1]['status'] in ('failed', 'cancelled'), 20)
        ended = call('GET', first)[1]
        until(lambda: any(x[0] != 'pending' for x in kept()), 15)
        seen.update(ended=[ended['status'], (ended.get('error') or {}).get('code')], kept=kept(), lost=[x[1] for x in sent() if not x[0]], context='platinum/' + slug)
finally:
    if app: call('DELETE', '/v1/apps/' + app)
    call('DELETE', '/v1/apps/connections/gc_' + token)
"""

# How a deploy that was not built ends, and what its commit then shows.
ENDS = {"cancelled": ["error", "Cancelled"], "build_failed": ["failure", "The build failed"]}


@check("apps.github_status", "lifecycle", kind="correctness", cost="light", serial=True)
def github_status(ctx):
    """A commit of a connected GitHub repository shows that it is deploying, and then how the deploy ended, under the app's name. The second is lost on the way and arrives all the same."""
    refuse_production(ctx)
    with apps_on(ctx):
        org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
        seen = with_copy(ctx, STANDIN, DRIVE, env={"GIGA_ORG": org})
    if not seen["app"]:
        raise Skip("this target has a GitHub App of its own in its settings; verify/apps_github_live.py checks a real one")
    want = [["pending", "Deploying", seen["context"]], [*ENDS.get(seen["ended"][1], ["?", "?"]), seen["context"]]]
    ctx.metrics["states_shown"] = sum(a == b for a, b in zip(seen["kept"], want))
    if seen["kept"] != want or seen["lost"] != [want[1][0]]:
        raise Fail(f"the deploy ended {seen['ended']}; the commit showed {seen['kept']}, want {want}; lost on the way: {seen['lost']}")
