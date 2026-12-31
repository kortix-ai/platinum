"""One more copy of the running control plane, for a check that has to stand in for something it fetches.

The copy runs on the control plane's own box with the same code, environment and database and a port of its own, and gets
a stand-in loaded before the server. It ends with the check, and after two minutes (or the `life` it is given) whatever happens. It has the control
plane's secrets, so it listens on loopback alone, and what it logs or answers in an error is never printed. The check's
own key reaches the box on stdin. Skipped on production, and where there is no shell to the control plane.
"""
import json
import shlex
import urllib.parse

from chaos import cp_run
from core import Fail, Skip

# Bun loads this before the server: every listener is put on loopback, unshared. Bun.listen is that of the public ports of
# sandboxes (tcpIngress.ts): there the control plane listens already, so the copy gets none of their visitors. It is a
# block of its own, as the stand-in after it shares the file: a stand-in that named a constant `listen` too did not load,
# and its copy exited with 1 before it answered (apps.build_own_store, 2026-12-29).
LOOPBACK = r"""
{
  const serve = Bun.serve, listen = Bun.listen;
  Bun.serve = ((o: any) => serve.call(Bun, { ...o, hostname: '127.0.0.1', reusePort: false })) as any;
  Bun.listen = ((o: any) => listen.call(Bun, { ...o, hostname: '127.0.0.1', reusePort: false })) as any;
}
"""

# On the control plane's box: start the copy, run the check's `body` against it, print what it left in `seen`, end it.
# The body has call(), word(), sh(), end(), secrets, and in A what the check gave.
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
d = tempfile.mkdtemp(prefix='giga-copy-')
log, token = d + '/asked', 'giga-' + secrets.token_hex(16)
open(log, 'w').close()
open(d + '/github.ts', 'w').write(A['standin'])
for k in ('NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID', 'PT_WORKER_STORAGE_PORT', *[k for k in env if k.startswith(tuple(A.get('without', ())))]): env.pop(k, None)
env.update(PORT=str(port), PT_HEALTH_PORT=str(health), BUN_OPTIONS='--preload=' + d + '/github.ts', GIGA_GITHUB_TOKEN=token, GIGA_GITHUB_LOG=log, **A.get('env', {}))
# What the check runs before the copy starts, with env in hand (a stand-in the copy must find listening, say). It runs
# before the try below, so a failure here (end() included) removes the copy's directory itself.
if A.get('before'):
    try: exec(A['before'], globals())
    except BaseException:
        shutil.rmtree(d, ignore_errors=True); raise
out = open(d + '/log', 'w')
p = subprocess.Popen(['timeout', '-k', '5', str(int(A.get('life', 120)))] + read('cmdline'), cwd=os.readlink('/proc/%s/cwd' % pid), env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
def call(method, path, body=None):
    r = urllib.request.Request('http://127.0.0.1:%d%s' % (port, path), method=method, data=None if body is None else json.dumps(body).encode(),
                               headers={'authorization': 'Bearer ' + A['key'], 'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(r, timeout=20) as x: return x.status, json.loads(x.read() or b'null')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except ValueError: return e.code, None
seen = {}
try:
    for _ in range(120):
        if p.poll() is not None: end('the copy exited with %s' % p.returncode)
        try:
            if call('GET', '/v1/auth/me')[0] == 200: break
        except OSError: pass
        time.sleep(.5)
    else: end('the copy did not answer')
    own = [x for x in sh('ps', '-o', 'pid=', '-g', str(p.pid)).split()]
    at = [x.split()[3] for x in sh('ss', '-ltnpH').splitlines() if any('pid=%s,' % o in x for o in own)]
    if '127.0.0.1:%d' % port not in at or [x for x in at if not x.startswith('127.0.0.1:')]: end('the copy listens on %s' % at)
    exec(A['body'], globals())
finally:
    try: os.killpg(p.pid, signal.SIGTERM); p.wait(20)
    except Exception: pass
    try: os.killpg(p.pid, signal.SIGKILL)
    except OSError: pass
    shutil.rmtree(d, ignore_errors=True)
print('SEEN ' + json.dumps(seen))
"""


def refuse_production(ctx):
    if ctx.t.name.startswith("prod") or (urllib.parse.urlparse(ctx.t.api).hostname or "").endswith("api.platinum.dev"):
        raise Skip("never on production: it starts a copy of the control plane")


def with_copy(ctx, standin, body, **given):
    """What `body` left in `seen`, run against a copy that loaded `standin` (TypeScript) first. It may be given `env`, which the
    copy gets on top, `without`, the beginnings of the settings it does not get, `before`, Python run on the box before the
    copy starts (it may change `env`), and `life`, the seconds the copy may live (120)."""
    ask = {"unit": ctx.t.meta.get("cp_unit") or "platinum-bench-cp", "port": urllib.parse.urlparse(ctx.t.api).port or 3000, "key": ctx.t.key,
           "standin": LOOPBACK + standin, "body": body, **given}
    out = cp_run(ctx, f"python3 -c {shlex.quote(DRIVE)}", timeout=int(given.get("life", 120)) + 30, stdin=json.dumps(ask))
    line = next((x for x in out.splitlines() if x.startswith("SEEN ")), None)
    if not line:
        raise Fail("the copy of the control plane: " + next((x[6:] for x in out.splitlines() if x.startswith("ENDED ")), "no answer"))
    return json.loads(line[5:])
