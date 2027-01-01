"""A control plane cut off from its global database for 15 s recovers by itself (apps/api/src/db/breaker.ts).

Prod us-east 2026-12-29 21:12:49-23:58:39: after a ~10 s connect blip one control-plane process refused every
global-database call for 2 h 46 min ("circuit open for another 0ms") while the database answered its other processes,
until a person restarted it. Its breaker's trial call never reported (#5590), and a write that timed out could still
land after its caller was told to retry (#5601).

The control plane under test is a copy of the target's (cp_copy.with_copy) whose PT_DATABASE_URL_GLOBAL names a relay
in the driving process on the CP box: the same database, through 127.0.0.1 and a port of its own. With a global URL
that differs from its own, the copy is a region whose global tables are elsewhere, so its global writes go through
the breaker. The target itself keeps prod's home-region shape. (2026-12-30: the shared lane ran with
PT_DATABASE_URL_GLOBAL for one evening to host this check, and two release gates failed on apps.github_previews,
because previews only exist where the global database is the region's own: apps/previews.ts previewsHere().)

The relay is cut for 15 s: it stops passing bytes on the links it holds and leaves new ones unanswered, as a firewall
that drops packets would. Then:
  - while cut, global writes (an API key: api_keys is a global table) fail, the breaker opens, and with it open a
    global write is refused in under 2 s with the retryable 503;
  - after the link is back, a global write succeeds within 60 s and /health reads the circuit closed;
  - every write is where its answer said: a success exactly once, a retryable 503 never. (The mint's first global
    call is a read, so while the link is cut or the breaker open a mint ends there and its insert never starts;
    the second half guards against any write the cut let through after its caller was told to retry: the relay
    delivers what it held once the cut ends, as a network does after a blip.)
The relay lives in the driving process, so it ends with the copy whatever happens: nothing is left on the box. The
copy's successful mints leave their audit rows in the target's audit_outbox (a region with a separate global database
ships them; the target is not one), so the check removes this run's rows afterwards.
Never on production (the copy carries the control plane's secrets); skipped where there is no CP shell.
"""
import re

from chaos import cp_run
from checks_deep_account import call, iso_in, show
from core import Fail, check
from cp_copy import refuse_production, with_copy

CUT_S = 15
RECOVER_S = 60
REFUSED_FAST_MS = 2_000
LIFE_S = 240          # the copy's lifetime: boot (<= 60 s) + cut writes (<= 45 s) + refusal (<= 20 s) + recovery (<= 70 s)

# Run on the CP box before the copy starts: a relay from 127.0.0.1:<free port> to the database DATABASE_URL names,
# and the copy's PT_DATABASE_URL_GLOBAL pointed at it. CUT set = drop: held bytes wait, new links get no answer.
RELAY = r"""
import socket as _so, threading as _th
CUT = _th.Event()
_parked = []
_db = urllib.parse.urlsplit(env.get('DATABASE_URL', ''))
if _db.scheme not in ('postgres', 'postgresql') or not _db.hostname: end('DATABASE_URL names no database host')
_to = (_db.hostname, _db.port or 5432)
# Never one of the two ports the copy was given: they were picked by binding port 0 and closing, so the kernel may
# hand one of them out again.
while True:
    _lsn = _so.create_server(('127.0.0.1', 0))
    if _lsn.getsockname()[1] not in (port, health): break
    _lsn.close()
def _pump(a, b):
    try:
        while True:
            x = a.recv(65536)
            if not x: break
            while CUT.is_set(): time.sleep(0.05)
            b.sendall(x)
    except OSError: pass
    for z in (a, b):
        try: z.shutdown(_so.SHUT_RDWR)
        except OSError: pass
def _serve():
    while True:
        try: c, _ = _lsn.accept()
        except OSError: return
        if CUT.is_set():
            _parked.append(c); continue
        try: up = _so.create_connection(_to, timeout=5)
        except OSError:
            c.close(); continue
        up.settimeout(None)
        for a, b in ((c, up), (up, c)): _th.Thread(target=_pump, args=(a, b), daemon=True).start()
_th.Thread(target=_serve, daemon=True).start()
_cred = _db.netloc.rsplit('@', 1)[0] + '@' if '@' in _db.netloc else ''
env['PT_DATABASE_URL_GLOBAL'] = urllib.parse.urlunsplit(_db._replace(netloc='%s127.0.0.1:%d' % (_cred, _lsn.getsockname()[1])))
"""

# Run on the CP box against the copy. Leaves in `seen` statuses, error codes, circuit readings and timings, never a token.
DRIVE = r"""
answered = []
def ask(method, path, body=None, timeout=20):
    r = urllib.request.Request('http://127.0.0.1:%d%s' % (port, path), method=method, data=None if body is None else json.dumps(body).encode(),
                               headers={'authorization': 'Bearer ' + A['key'], 'content-type': 'application/json'})
    t0 = time.time()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as x: c, b = x.status, json.loads(x.read() or b'null')
    except urllib.error.HTTPError as e:
        try: c, b = e.code, json.loads(e.read())
        except ValueError: c, b = e.code, None
    except OSError: c, b = 0, None
    return c, b, (time.time() - t0) * 1000
def code_of(b):
    v = b.get('code') if isinstance(b, dict) else None
    return v if isinstance(v, str) and re.fullmatch('[a-z0-9_]{1,60}', v) else None
def mint(name, timeout=40):
    c, b, ms = ask('POST', '/v1/auth/api-keys', {'name': name, 'scopes': ['sandboxes:read'], 'expires_at': A['expires']}, timeout)
    answered.append([name, c, code_of(b)])
    return c, ms
def gdb():
    c, b, _ = ask('GET', '/health', timeout=15)
    g = b.get('global_db') if isinstance(b, dict) else None
    return {k: g.get(k) for k in ('separate', 'circuit', 'open_s')} if isinstance(g, dict) else {'http': c}
def drive():
    P = A['prefix']
    seen['before'] = gdb()
    if seen['before'].get('separate') is not True or seen['before'].get('circuit') != 'closed': return
    CUT.set()
    t_cut = time.time()
    ts = [threading.Thread(target=mint, args=('%s-cut-%d' % (P, i),), daemon=True) for i in range(3)]
    for t in ts: t.start()
    for t in ts: t.join(45)
    seen['open'] = gdb()
    c, ms = mint(P + '-open', 20)
    seen['refused'] = [c, round(ms)]
    left = A['cut_s'] - (time.time() - t_cut)
    if left > 0: time.sleep(left)
    CUT.clear()
    t_back = time.time()
    for s in _parked:
        try: s.close()
        except OSError: pass
    i = 0
    while time.time() - t_back < A['recover_s']:
        c, _ = mint('%s-after-%d' % (P, i), 20)
        i += 1
        if c in (200, 201):
            seen['recovered_s'] = round(time.time() - t_back, 1)
            break
        time.sleep(2)
    for _ in range(10):
        seen['after'] = gdb()
        if seen['after'].get('circuit') == 'closed': break
        time.sleep(1)
import threading
try: drive()
finally:
    CUT.clear()
    seen['answered'] = list(answered)
"""


def _drop_outbox_rows(ctx, prefix):
    """The copy's global database is "separate", so its mint wrote its audit row to audit_outbox in the target's own
    database, for a shipper that only a leader with a separate global database runs: on a target whose database is the
    global one, nothing ever ships it. Remove this run's rows (each names its key), and only those. The keys themselves
    are deleted through the target's API, which audits the delete directly."""
    if not re.fullmatch(r"giga-gdb-[A-Za-z0-9_-]{1,80}", prefix):
        raise Fail(f"unexpected key prefix {prefix!r}")
    q = ("DELETE FROM audit_outbox WHERE payload->>'action' = 'apikey.created' "
         f"AND payload->'metadata'->>'name' LIKE '{prefix}-%' RETURNING 1")
    out = cp_run(ctx, "set -a; . /etc/platinum/control-plane.env 2>/dev/null || . /etc/platinum.env; set +a; "
                      f"psql \"$DATABASE_URL\" -X -q -A -t -c \"{q}\"", timeout=60)
    return len([x for x in out.splitlines() if x.strip() == "1"])


def _keys(ctx, prefix):
    code, b, _ = call(ctx, "GET", "/v1/auth/api-keys", record=False)
    if code != 200 or not isinstance(b, list):
        raise Fail(f"GET /v1/auth/api-keys -> HTTP {code}: {show(b)}")
    return [k for k in b if str(k.get("name", "")).startswith(prefix) and not k.get("revokedAt")]


@check("db.global_breaker_recovers", "integrity", kind="correctness", cost="heavy", serial=True)
def global_breaker_recovers(ctx):
    """Global database cut for 15 s: writes fail, the breaker opens and refuses fast; after the link is back a write
    succeeds within 60 s, the circuit reads closed, and every write is where its answer said."""
    refuse_production(ctx)
    prefix = f"giga-gdb-{ctx.run_id}"
    try:
        seen = with_copy(ctx, "", DRIVE, before=RELAY, life=LIFE_S, prefix=prefix, expires=iso_in(900),
                         cut_s=CUT_S, recover_s=RECOVER_S)
        answered = seen.get("answered") or []
        g = seen.get("before") or {}
        if g.get("separate") is not True or g.get("circuit") != "closed":
            raise Fail(f"the copy's /health global_db before the cut = {g}: wanted a separate global database, circuit closed")
        cut = [a for a in answered if a[0].startswith(f"{prefix}-cut-")]
        if any(c in (200, 201) for _, c, _ in cut):
            raise Fail(f"a global write succeeded with the link cut: {cut}")
        g = seen.get("open") or {}
        if g.get("circuit") != "open":
            raise Fail(f"three failed global writes did not open the breaker: global_db {g}; answers {cut}")
        ctx.metric("global_db_open_s_while_cut", g.get("open_s"))
        c, ms = (seen.get("refused") or [None, None])
        ctx.metric("global_write_refused_ms", ms)
        if c != 503 or ms is None or ms > REFUSED_FAST_MS:
            raise Fail(f"with the breaker open a global write answered HTTP {c} in {ms} ms (wanted a 503 within {REFUSED_FAST_MS} ms)")
        ok = seen.get("recovered_s")
        if ok is None:
            raise Fail(f"no global write succeeded within {RECOVER_S} s after the link came back: "
                       f"{[a for a in answered if '-after-' in a[0]]}")
        ctx.metric("global_write_recovered_s", ok)
        if (seen.get("after") or {}).get("circuit") != "closed":
            raise Fail(f"a global write succeeded but /health still reads global_db {seen.get('after')}")
        names = [k.get("name") for k in _keys(ctx, prefix)]
        for name, c, err in answered:
            n = names.count(name)
            if c in (200, 201) and n != 1:
                raise Fail(f"{name} was answered {c} but exists {n} time(s)")
            if c == 503 and n != 0:
                raise Fail(f"{name} was answered a retryable 503 ({err}) but was written afterwards: a retry would duplicate it")
        ctx.metric("global_writes_answered", len(answered))
    finally:
        try:
            for k in _keys(ctx, prefix):
                call(ctx, "DELETE", f"/v1/auth/api-keys/{k['id']}", record=False)
        except Exception as e:  # noqa: BLE001
            ctx.note(f"cleanup of {prefix} keys failed: {e}")
        try:
            ctx.metric("audit_outbox_rows_removed", _drop_outbox_rows(ctx, prefix))
        except Exception as e:  # noqa: BLE001
            ctx.note(f"cleanup of {prefix} audit_outbox rows failed: {e}")
