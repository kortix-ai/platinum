"""The repository picker's API over a GitHub account of thousands. Beside checks_apps.py, whose rules hold here too.

No target has a GitHub account to list, so the check starts one more copy of the running control plane on its own box,
with the same code, environment and database and a port of its own, and gives it one more answer to fetch: api.github.com,
for the made-up token of this check alone. Everything else that copy does goes where it always goes. The copy ends with
the check, and after two minutes whatever happens. Skipped on production, and where there is no shell to the control plane.

The copy has the control plane's secrets, so it listens on loopback alone, and what it logs or answers in an error is never
printed. This check's own key reaches the box on stdin.
"""
import json
import shlex
import urllib.parse

from chaos import cp_run
from checks_apps import apps_on
from core import Fail, Skip, check

HAS, NEEDLE = 2400, 2351

# Bun loads this before the server. GitHub pages as it does: 100 at most, and a Link header that names the next and the
# last page. Its search answers with a repository the token was never given. Every listener is put on loopback, unshared.
STANDIN = r"""
import { appendFileSync } from 'node:fs';
const serve = Bun.serve;
Bun.serve = ((o: any) => serve.call(Bun, { ...o, hostname: '127.0.0.1', reusePort: false })) as any;
const real = globalThis.fetch, rows = Array.from({ length: @HAS@ }, (_, i) => `giga/${i + 1 === @NEEDLE@ ? 'Hidden-Needle' : `r${i + 1}`}`);
const repo = (full_name: string) => ({ full_name, private: true, default_branch: 'main', clone_url: `https://github.com/${full_name}.git` });
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to));
  if (u.hostname !== 'api.github.com' || new Headers(init?.headers).get('authorization') !== 'Bearer ' + process.env.GIGA_GITHUB_TOKEN) return real(to, init);
  appendFileSync(process.env.GIGA_GITHUB_LOG!, u.pathname + u.search + '\n');
  if (u.pathname === '/user') return Response.json({ login: 'giga' });
  if (u.pathname === '/search/repositories') return Response.json({ total_count: 1, items: [repo('stranger/hidden-needle')] });
  if (u.pathname !== '/user/repos') return Response.json({ message: 'Not Found' }, { status: 404 });
  const per = Math.min(100, Number(u.searchParams.get('per_page') ?? 30)), page = Number(u.searchParams.get('page') ?? 1), last = Math.ceil(rows.length / per);
  const at = (n: number, rel: string) => { const l = new URL(u); l.searchParams.set('page', String(n)); return `<${l}>; rel="${rel}"`; };
  return Response.json(rows.slice((page - 1) * per, page * per).map(repo), { headers: page < last ? { link: `${at(page + 1, 'next')}, ${at(last, 'last')}` } : {} });
}, real);
"""

# On the control plane's box: start the copy, use its API as a client does, print what was seen, end it.
DRIVE = r"""
import json, os, re, secrets, shutil, signal, socket, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
A = json.load(sys.stdin)
def end(why): print('ENDED ' + why, flush=True); sys.exit(1)
# The place and the kind of what went wrong, never its text.
sys.excepthook = lambda kind, e, tb: print('ENDED %s at line %d' % (kind.__name__, tb.tb_lineno), flush=True)
word = lambda b: b['error'] if isinstance(b, dict) and re.fullmatch('[a-z0-9_]{1,60}', str(b.get('error'))) else ''
def sh(*c): return subprocess.run(c, capture_output=True, text=True).stdout.strip()
pid = sh('systemctl', 'show', '-p', 'MainPID', '--value', A['unit'])
if not pid.isdigit() or pid == '0':
    pid = (re.findall(r'pid=(\d+)', sh('ss', '-ltnpH', 'sport = :%d' % A['port'])) or [''])[0]
if not pid: end('no control plane process found')
read = lambda f: [x for x in open('/proc/%s/%s' % (pid, f)).read().split('\0') if x]
env = dict(x.split('=', 1) for x in read('environ') if '=' in x)
if re.search(r'//([^/]*\.)?api\.platinum\.dev(?![^:/])', env.get('PT_PUBLIC_API_URL', '')): end('this is production')
socks = [socket.create_server(('127.0.0.1', 0)) for _ in range(2)]
port, health = [s.getsockname()[1] for s in socks]
[s.close() for s in socks]
d = tempfile.mkdtemp(prefix='giga-repos-')
log, token = d + '/asked', 'giga-' + secrets.token_hex(16)
open(log, 'w').close()
open(d + '/github.ts', 'w').write(A['standin'])
for k in ('NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID', 'PT_WORKER_STORAGE_PORT'): env.pop(k, None)
env.update(PORT=str(port), PT_HEALTH_PORT=str(health), BUN_OPTIONS='--preload=' + d + '/github.ts', GIGA_GITHUB_TOKEN=token, GIGA_GITHUB_LOG=log)
out = open(d + '/log', 'w')
p = subprocess.Popen(['timeout', '-k', '5', '120'] + read('cmdline'), cwd=os.readlink('/proc/%s/cwd' % pid), env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
def call(method, path, body=None):
    r = urllib.request.Request('http://127.0.0.1:%d%s' % (port, path), method=method, data=None if body is None else json.dumps(body).encode(),
                               headers={'authorization': 'Bearer ' + A['key'], 'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(r, timeout=20) as x: return x.status, json.loads(x.read() or b'null')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except ValueError: return e.code, None
asked = lambda: len(open(log).read().splitlines())
def walk(at, q=''):
    names, sizes, cursor, n = [], [], None, asked()
    for _ in range(40):
        code, b = call('GET', at + '?' + urllib.parse.urlencode({**({'q': q} if q else {}), **({'cursor': cursor} if cursor else {})}))
        if code != 200: return {'error': [code, word(b)]}
        names += [r['full_name'] for r in b['repos']]; sizes.append(len(b['repos'])); cursor = b.get('next_cursor')
        if not cursor: break
    return {'names': names, 'sizes': sizes, 'ended': not cursor, 'asked': asked() - n}
seen, cid = {}, None
try:
    for _ in range(120):
        if p.poll() is not None: end('the copy exited with %s' % p.returncode)
        try:
            if call('GET', '/v1/apps/connections')[0] == 200: break
        except OSError: pass
        time.sleep(.5)
    else: end('the copy did not answer')
    own = [x for x in sh('ps', '-o', 'pid=', '-g', str(p.pid)).split()]
    at = [x.split()[3] for x in sh('ss', '-ltnpH').splitlines() if any('pid=%s,' % o in x for o in own)]
    if '127.0.0.1:%d' % port not in at or [x for x in at if not x.startswith('127.0.0.1:')]: end('the copy listens on %s' % at)
    code, b = call('POST', '/v1/apps/connections', {'token': token, 'name': 'giga repos'})
    if code != 201: end('connect answered %s %s' % (code, word(b)))
    cid, at = b['id'], '/v1/apps/connections/%s/repos' % b['id']
    n, t = asked(), time.time()
    code, b = call('GET', at)
    seen['first'] = {'code': code, 'repos': len(b.get('repos') or []) if isinstance(b, dict) else 0, 'asked': asked() - n, 'ms': round((time.time() - t) * 1000)}
    seen['all'] = walk(at)
    seen['search'] = walk(at, 'hidden-needle')
    seen['bad_cursor'] = call('GET', at + '?cursor=0')[0]
    seen['removed'] = [call('DELETE', '/v1/apps/connections/' + cid)[0], call('GET', at + '?q=hidden-needle')[0]]
    cid = None
finally:
    if cid: call('DELETE', '/v1/apps/connections/' + cid)
    try: os.killpg(p.pid, signal.SIGTERM); p.wait(20)
    except Exception: pass
    try: os.killpg(p.pid, signal.SIGKILL)
    except OSError: pass
    shutil.rmtree(d, ignore_errors=True)
print('SEEN ' + json.dumps(seen))
"""


@check("apps.repository_picker", "lifecycle", kind="correctness", cost="light", serial=True)
def repository_picker(ctx):
    """A connection to an account of 2400 repositories lists 100 for one GitHub call, reaches every one of them page by page, and a search finds number 2351 and nothing the token was not given."""
    if ctx.t.name.startswith("prod") or (urllib.parse.urlparse(ctx.t.api).hostname or "").endswith("api.platinum.dev"):
        raise Skip("never on production: it starts a copy of the control plane")
    with apps_on(ctx):
        ask = {"unit": ctx.t.meta.get("cp_unit") or "platinum-bench-cp", "port": urllib.parse.urlparse(ctx.t.api).port or 3000, "key": ctx.t.key,
               "standin": STANDIN.replace("@HAS@", str(HAS)).replace("@NEEDLE@", str(NEEDLE))}
        out = cp_run(ctx, f"python3 -c {shlex.quote(DRIVE)}", timeout=150, stdin=json.dumps(ask))
    line = next((x for x in out.splitlines() if x.startswith("SEEN ")), None)
    if not line:
        raise Fail("the copy of the control plane: " + next((x[6:] for x in out.splitlines() if x.startswith("ENDED ")), "no answer"))
    seen = json.loads(line[5:])
    first, every, search = seen["first"], seen["all"], seen["search"]
    ctx.metrics.update(repos_first_page=first["repos"], first_page_ms=first["ms"], first_page_github_calls=first["asked"],
                       repos_reached=len(set(every.get("names", []))), search_found=search.get("names", []).count("giga/Hidden-Needle"),
                       search_requests=len(search.get("sizes", [])), search_github_calls=search.get("asked"))
    want = {"giga/Hidden-Needle" if i == NEEDLE else f"giga/r{i}" for i in range(1, HAS + 1)}
    if (first["code"], first["repos"], first["asked"]) != (200, 100, 1):
        raise Fail(f"the first page is not 100 repositories for one GitHub call: {first}")
    if set(every.get("names", [])) != want or len(every["names"]) != HAS or max(every["sizes"]) > 100 or not every["ended"]:
        raise Fail(f"the pages reach {ctx.metrics['repos_reached']} of {HAS} repositories: {every.get('error') or every['sizes'][:30]}")
    if search.get("names") != ["giga/Hidden-Needle"] or not search["ended"]:
        raise Fail(f"a search for number {NEEDLE} found {search.get('names', [])[:5]}: {search.get('error')}")
    if len(search["sizes"]) > 3 or search["asked"] > HAS // 100:
        raise Fail(f"the search took {len(search['sizes'])} requests and {search['asked']} GitHub calls")
    if seen["bad_cursor"] != 400 or seen["removed"][0] != 200 or seen["removed"][1] != 404:
        raise Fail(f"a bad cursor answered {seen['bad_cursor']}, a removal and a search of what was removed {seen['removed']}")
