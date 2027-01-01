"""A push that touches only files outside the paths an owner named does not deploy the app. Beside checks_apps_github.py.

A copy of the control plane (cp_copy.py) gets a stand-in for GitHub with one made-up repository, whose branch is where
the check last said. Its code cannot be fetched, so no release of it would go live. The stand-in has the database say that
one did, as a push is left out only for an app that runs what came before. A push that deploys is seen by the release it
queues. That a release is built and served is apps.port_from_dockerfile's to show.
"""
from checks_apps import apps_on
from core import Fail, check
from cp_copy import refuse_production, with_copy

STANDIN = r"""
import { readFileSync } from 'node:fs';
const REPO = `/${process.env.GIGA_GITHUB_TOKEN}/mono`, sql = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
const line = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s, real = globalThis.fetch;
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to)), host = new Headers(init?.headers).get('host') ?? u.hostname;
  if (host === 'github.com' && u.pathname === `${REPO}/info/refs`) {
    const at = readFileSync(process.env.GIGA_GITHUB_LOG!, 'utf8') || '1', sha = at[0]!.repeat(40);
    if (at.endsWith('live')) await sql`UPDATE app_deployments SET status = 'live' WHERE source->>'repo' = ${'https://github.com' + REPO} AND status <> 'live'`;
    return new Response(`${line('# service=git-upload-pack\n')}0000${line(`${sha} HEAD\0symref=HEAD:refs/heads/main\n`)}${line(`${sha} refs/heads/main\n`)}0000`);
  }
  return host === 'api.github.com' ? Response.json({ message: 'Not Found' }, { status: 404 }) : real(to, init);
}, real);
"""

DRIVE = r"""
import hashlib, hmac
app = None
def push(before, after, files, forced=False):
    open(log, 'w').write(after + ' live')
    raw = json.dumps({'ref': 'refs/heads/main', 'before': before * 40, 'after': after * 40, 'forced': forced, 'repository': {'id': 1, 'default_branch': 'main'},
                      'commits': [{'id': after * 40, 'added': [], 'removed': [], 'modified': files}]}).encode()
    r = urllib.request.Request('http://127.0.0.1:%d%s' % (port, hook['path']), method='POST', data=raw, headers={
        'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + hmac.new(hook['secret'].encode(), raw, hashlib.sha256).hexdigest()})
    try:
        with urllib.request.urlopen(r, timeout=20) as x: b = json.loads(x.read())
    except urllib.error.HTTPError as e: return e.code
    return 'deployed' if b.get('deploying') else 'left out'
try:
    code, b = call('POST', '/v1/apps', {'slug': 'giga-' + token[5:21], 'port': 80, 'source': {'kind': 'git', 'repo': 'https://github.com/' + token + '/mono'}, 'watch_paths': ['apps/web']})
    if code not in (200, 201, 202): end('create answered %s %s' % (code, word(b)))
    app = b['id']
    now = call('GET', '/v1/apps/' + app)[1]
    hook = now['git_webhook']
    seen['paths'] = now.get('watch_paths')
    seen['outside'] = push('1', '2', ['docs/a.md', 'apps/website/b.ts'])
    now = call('GET', '/v1/apps/' + app)[1]
    seen['shown'], seen['releases'] = (now.get('skipped_push') or {}).get('sha', '')[:1], len(now['deployments'])
    seen['inside'] = push('2', '3', ['docs/a.md', 'apps/web/page.tsx'])
finally:
    if app: call('DELETE', '/v1/apps/' + app)
"""


@check("apps.watch_paths", "lifecycle", kind="correctness", cost="light", serial=True)
def watch_paths(ctx):
    """An app that watches apps/web is not deployed by a push that changes docs and apps/website, which it then shows as left out, and is by one that changes a file in apps/web."""
    refuse_production(ctx)
    with apps_on(ctx):
        seen = with_copy(ctx, STANDIN, DRIVE)
    ctx.metrics["pushes_left_out"] = int(seen["outside"] == "left out")
    want = {"paths": ["apps/web"], "outside": "left out", "shown": "2", "releases": 1, "inside": "deployed"}
    if seen != want:
        raise Fail(f"the app and two pushes: {seen}, want {want}")
