"""Helpers shared by the correctness catalog (not a check file: no @check here).

Everything goes through the target's public API with the target's key, the way a
user's client would; host-side helpers (twin only) are opt-in through env vars and
make the check Skip when absent.
"""
from __future__ import annotations

import concurrent.futures as cf
import glob
import http.client
import json
import os
import pathlib
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

import core

from core import Fail, Skip

REPO = pathlib.Path(__file__).resolve().parents[2]


def tool_dirs() -> list[str]:
    """Where a runner-side tool lives when it is not on PATH. A transient systemd unit (the lane's giga) gets
    systemd's default PATH, not a login shell's, so a `curl | bash` Bun in ~/.bun/bin is invisible to it, and
    infra/scripts/install-host-bun.sh puts a pinned Bun at /opt/bun-<version>/bun (PT_HOST_BUN_BIN)."""
    dirs = [os.path.join(os.environ["BUN_INSTALL"], "bin")] if os.environ.get("BUN_INSTALL") else []
    dirs += [os.path.expanduser("~/.bun/bin"), "/root/.bun/bin", "/usr/local/bin"]
    dirs += sorted(glob.glob("/opt/*/bin"), reverse=True) + sorted(glob.glob("/opt/*/"), reverse=True)
    return list(dict.fromkeys(os.path.normpath(d) for d in dirs))


def find_tool(name: str) -> str | None:
    """`name` on PATH, else the first executable `name` in tool_dirs(); None when there is none."""
    return shutil.which(name) or next((p for p in (os.path.join(d, name) for d in tool_dirs())
                                       if os.path.isfile(p) and os.access(p, os.X_OK)), None)


def pinned_bun(version: str) -> str:
    """A bun of exactly `version`. The lane's control plane runs a pinned one beside the PATH's, which moves on its own
    (/opt/bun-<version>/bun, infra: bun-pin.conf)."""
    for path in (f"/opt/bun-{version}/bun", find_tool("bun")):
        if path and os.path.isfile(path):
            r = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=10)
            if r.returncode == 0 and r.stdout.strip() == version:
                return path
    raise Fail(f"no Bun {version}: neither /opt/bun-{version}/bun nor the one on PATH")


def install_candidate(api, bun, timeout=180):
    """`bun install --frozen-lockfile` in a candidate's apps/api, one at a time per tree: the CompletedProcess.

    Checks run in parallel (giga --parallel), and every install in apps/api runs its postinstall, which rebuilds
    packages/sdk-ts/dist and installs packages/mcp: two at once in the same tree wrote the same files (lane gate
    183b4aaf4, 2026-12-22: 'failed copying files from cache to destination for package ansi-colors' in one check,
    'build:types' in the other, while one install alone passed). The lock is held for the install only.

    The lock is a file in the temp directory named for the tree's real path, so two trees install side by side
    and a checkout gets no stray file."""
    import fcntl
    import hashlib
    import tempfile
    key = hashlib.sha1(os.path.realpath(str(api)).encode()).hexdigest()[:16]
    lock_path = os.path.join(tempfile.gettempdir(), f"giga-install-{key}.lock")
    with open(lock_path, "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            return subprocess.run([bun, "install", "--frozen-lockfile"], cwd=api,
                                  capture_output=True, text=True, timeout=timeout)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


# A lane's guest image can carry package sources of tools it ships, whose keys expire: apt-get update then fails for all.
APT_UPDATE = "rm -f /etc/apt/sources.list.d/yarn*; apt-get update -qq"


def find_in_repo(rel, extra=()) -> pathlib.Path | None:
    """A checkout file. The lane runs a copy of verify/giga that may sit outside a full checkout, so look beside
    it, under GIGA_REPO / PT_REPO, in `extra`, and above the working directory; None when none of them has it."""
    roots = [REPO, *(pathlib.Path(os.environ[k]) for k in ("GIGA_REPO", "PT_REPO") if os.environ.get(k))]
    roots += [pathlib.Path(r) for r in extra]
    roots += [pathlib.Path.cwd(), *pathlib.Path.cwd().parents]
    return next((r / rel for r in roots if (r / rel).exists()), None)


def raw(ctx, method, path, data=None, headers=None, timeout=60, auth=True, absolute=False, retry_429=True,
        response_headers=None):
    """(status, body bytes) for any request: raw bodies, no JSON coercion. Like core's client,
    a 429 (the org write limit, never the contract under test) is retried with its back-off
    excluded from timings and counted in rate_limited; pass retry_429=False to see the 429
    (a prod journey check failed on a co-tenant's 429 through this helper, 2026-10-17).
    response_headers: a dict the answer's headers are written into, names lower-cased."""
    for attempt in range(6):
        t0 = time.perf_counter()
        code, body = _raw_once(ctx, method, path, data, headers, timeout, auth, absolute, response_headers)
        if code != 429 or not retry_429 or attempt == 5:
            return code, body
        pause = min(10.0, 1.5 * (attempt + 1))
        ms = (time.perf_counter() - t0) * 1000.0
        wait_started = time.perf_counter()
        try:
            core.request_pause(ctx, pause)
        finally:
            core._record_rate_limit(ctx, ms + (time.perf_counter() - wait_started) * 1000.0)
    return code, body


def _raw_once(ctx, method, path, data, headers, timeout, auth, absolute, response_headers=None):
    url = path if absolute else ctx.t.api + path
    h = {"User-Agent": "giga-eval/1", **(headers or {})}
    if auth:
        h["Authorization"] = f"Bearer {ctx.t.key}"
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    timeout = core.request_timeout(ctx, method, timeout)

    def keep_headers(msg):
        if response_headers is not None:
            response_headers.clear()
            response_headers.update({k.lower(): v for k, v in (msg.items() if msg else [])})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            keep_headers(r.headers)
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        with e:
            keep_headers(e.headers)
            return e.code, e.read()
    except Exception as e:  # noqa: BLE001
        if data and reset_while_sending(e):
            got = early_answer(url, method, data, h, timeout)
            if got:
                return got[0], got[1]
        return 0, str(e).encode()[:300]


def reset_while_sending(e):
    r = getattr(e, "reason", e)
    return isinstance(r, (BrokenPipeError, ConnectionResetError)) or isinstance(e, (BrokenPipeError, ConnectionResetError))


def early_answer(url, method, data, h, timeout):
    """A server may answer a body it refuses (an oversized block's 413) from its headers alone,
    then close without reading the body. Straight to a CP over a real network (the load lane;
    prod has Cloudflare in front) the client is still writing when the close lands, and urllib
    reports the reset, not the answer. Send once more and read what the server already said:
    (status, body, headers), or None when there is still no answer."""
    u = urllib.parse.urlparse(url)
    conn = (http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection)(u.hostname, u.port, timeout=timeout)
    try:
        conn.putrequest(method, u.path + ("?" + u.query if u.query else ""), skip_accept_encoding=True)
        for k, v in h.items():
            conn.putheader(k, v)
        conn.putheader("Content-Length", str(len(data)))
        conn.endheaders()
        try:
            conn.send(data)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the answer, if any, is already in the receive buffer
        r = conn.getresponse()
        return r.status, r.read(), dict(r.getheaders())
    except Exception:  # noqa: BLE001
        return None
    finally:
        conn.close()


def jbody(b):
    try:
        return json.loads(b or b"null")
    except ValueError:
        return None


def q(path):
    return urllib.parse.quote(path, safe="/")


# ---- volumes: one org-wide count quota shared by every check that makes one ----
# The org may hold only a few volumes (free tier: 3). Every check that creates a volume holds
# this lock while its volumes exist, so two checks never split the quota between them
# (volume.deep.* and isolation.account_resources_cross_org did, in one parallel pass).
import threading as _threading  # noqa: E402

VOLUME_LOCK = _threading.Lock()

# ---- egress: a deliberate flood of the guests' internet link, and the checks it skews ----
# network.fair_share_concurrent_downloads pulls 1 GB files into three guests at full speed for 15 s each; the browser
# side runs beside it (giga.py correctness: browser_side beside other_side). A browser check that judges a page's
# internet fetch then reads a timeout as a block: browsers.block_ads failed the release gates on e82987d83 and
# a98e60abd (2026-12-14), its non-ad fetch "blocked" after ~42 s, both times fetching ~15 s into the downloads;
# when it passed it started 0-1 s in, or beside no download at all, and alone on the same lane it passed in 3.5 s.
# Correlated, not a proven mechanism: the three guests still got 481-512 Mb/s each (as much as one alone), so the
# link was not saturated, and two volume/snapshot checks overlapped only those failing fetches too. If a guest's
# fetch really stalls beside other guests' downloads, that is a fairness bug for network.* to find, not one this hides.
# The flood holds this lock while its guests download; a check that judges an internet fetch holds it while it fetches.
EGRESS_LOAD_LOCK = _threading.Lock()
STALE_VOLUME_MIN = 120  # no giga check holds a volume this long; a run killed mid-check does
_swept_volumes: set = set()


def sweep_stale_volumes(ctx, older_min=STALE_VOLUME_MIN, once=True):
    """Delete giga-named volumes (giga-*) older than older_min: what a run killed mid-check left
    behind. One leaked volume took a slot of Dev's 3-volume quota for 16 h and failed both
    volume.deep.crud_contract_quota_errors and volume.deep.history_tags_restore_fork with 403
    quota_exceeded (2026-10-17 15:22 → 2026-10-18). Never touches a volume giga did not name, or
    one younger than any check. Call with VOLUME_LOCK held. Returns the names deleted."""
    key = (ctx.t.name, ctx.t.key[-6:])
    if once and key in _swept_volumes:
        return []
    _swept_volumes.add(key)
    code, page, _ = ctx.req("GET", "/v1/volumes?limit=200", timeout=60)
    gone = []
    for v in (page or {}).get("volumes") or [] if code == 200 and isinstance(page, dict) else []:
        name, created = str(v.get("name") or ""), str(v.get("created_at") or "")
        if not name.startswith("giga-"):
            continue
        try:
            age_min = (time.time() - _iso_ts(created)) / 60
        except ValueError:
            continue
        if age_min < older_min:
            continue
        c, _, _ = ctx.req("DELETE", f"/v1/volumes/{v.get('id') or name}?missing_ok=true", timeout=60)
        if c in (204, 404):
            gone.append(name)
            ctx.note(f"swept a stale giga volume {name} ({age_min:.0f} min old)")
        else:
            ctx.note(f"stale giga volume {name} ({age_min:.0f} min old) could not be deleted: HTTP {c}")
    return gone


def _iso_ts(s):
    """'2026-10-17T15:22:43.868Z' -> epoch seconds (UTC)."""
    import calendar
    base = s.rstrip("Z").split(".")[0]
    return calendar.timegm(time.strptime(base, "%Y-%m-%dT%H:%M:%S"))


def raw_retry(ctx, method, path, tries=6, **kw):
    """raw(), retrying a 429/503 the way a user's client does (the org write limit says
    "retry shortly"); any other answer is returned as is."""
    for i in range(tries):
        code, body = raw(ctx, method, path, **kw)
        if code not in (429, 503) or i == tries - 1:
            return code, body
        ctx.note(f"{method} {path.split('?')[0]} answered {code}; retried")
        time.sleep(min(8.0, 0.5 * 2 ** i))
    return code, body


def put_file(ctx, sid, path, data: bytes, timeout=120):
    code, body = raw_retry(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={q(path)}", data=data,
                           headers={"Content-Type": "application/octet-stream"}, timeout=timeout)
    if code not in (200, 201, 204):
        raise Fail(f"PUT file {path} -> HTTP {code}: {body[:160]!r}")


def get_file(ctx, sid, path, timeout=120, expect=200):
    code, body = raw_retry(ctx, "GET", f"/v1/sandboxes/{sid}/files?path={q(path)}", timeout=timeout)
    if expect is not None and code != expect:
        raise Fail(f"GET file {path} -> HTTP {code} (wanted {expect}): {body[:160]!r}")
    return code, body


def sh_wait_file(path, tries=100):
    """Shell that waits up to tries x 50 ms for a non-empty file. A backgrounded process
    writes it; a fixed sleep races a busy guest (prod resume.local_fresh, 2026-10-16)."""
    return f"i=0; while [ ! -s {path} ] && [ $i -lt {tries} ]; do sleep 0.05; i=$((i+1)); done"


def sh_wait_port(port, tries=100):
    """Shell that waits up to tries x 100 ms until 127.0.0.1:port accepts. Uses python3,
    which every guest server started this way already needs."""
    probe = ("python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(0.3); "
             f"sys.exit(s.connect_ex((\"127.0.0.1\",{port})))'")
    return f"i=0; until {probe} 2>/dev/null || [ $i -ge {tries} ]; do sleep 0.1; i=$((i+1)); done"


def until(fn, timeout, step=1.0, what="condition"):
    """Poll fn() until it returns truthy; Fail with the last value on timeout."""
    end, last = time.time() + timeout, None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    raise Fail(f"{what} not reached in {timeout}s (last={str(last)[:160]})")


def state_of(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    return (b or {}).get("state") if code == 200 and isinstance(b, dict) else None


# Journey steps (W1) are timed around these waits, so their poll interval is the
# timing's resolution: a 0.5 s poll rounded every ~340 ms stop up to 512 ms and hid
# any stop change smaller than a poll. 50 ms keeps the steps honest to a few ms.
JOURNEY_POLL_S = 0.05


def stop(ctx, sid, timeout=180):
    ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
    return ctx.wait_state(sid, {"stopped"}, timeout=timeout, step=JOURNEY_POLL_S)


def start(ctx, sid, timeout=300):
    """POST /start, retrying the 409 a still-'stopping' row answers (e2e-deep's race)."""
    for _ in range(5):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
        if code in (200, 201, 202):
            break
        if code != 409:
            raise Fail(f"start -> HTTP {code}: {str(b)[:160]}")
        time.sleep(2)
    return ctx.wait_state(sid, {"running"}, timeout=timeout, step=JOURNEY_POLL_S)


HOLD_STOPPED_S = 3.0


TICK_FILE = "/dev/shm/giga-tick"


def arm_freeze_witness(ctx, sid):
    """A guest process that stamps the wall clock every 100 ms. A real stop freezes the
    whole VM, so no stamp is written while it is stopped; a stop the API only claimed (the
    VM kept running) keeps writing them. RAM, processes and disk all survive a stop that
    never happened, so only this can tell (mutation stop_lie, verify/giga/MUTATION.md).
    Leaves a mark (host time, stamp count) on ctx for verify_froze."""
    ctx.exec(sid, f"setsid sh -c 'while :; do date +%s.%N; sleep 0.1; done >> {TICK_FILE}' "
                  "</dev/null >/dev/null 2>&1 & sleep 0.4")
    ctx.__dict__.setdefault("_freeze_marks", {})[sid] = freeze_mark(ctx, sid)


def hold_stopped():
    """Keep a stopped box stopped long enough that its freeze is unmistakable."""
    time.sleep(HOLD_STOPPED_S)


def freeze_mark(ctx, sid):
    """(host time, stamps written so far): the start of a freeze window."""
    out = ctx.exec(sid, f"wc -l < {TICK_FILE}", check_rc=False)[0].strip()
    return time.time(), int(out) if out.isdigit() else 0


def freeze_since(ctx, sid, mark):
    """How long the guest was frozen since `mark`, judged by COUNTING its stamps against host
    time, never by the guest's own clock.

    The old witness read the longest gap between the guest's wall-clock stamps. That gap
    only appears once the agent has stepped the guest clock after the resume AND the ticker
    has written a stamp after the step. A client next to the API (the bench CP, 127.0.0.1)
    read the file ~80 ms after the resume, before any post-resume stamp existed, and saw
    only pre-stop stamps: twin 0.157 s and lane 0.139 s while both hosts' journals show
    "paused+saved" then "resumed from stop-snap" (2026-10-16). Counting needs no clock:
    a running guest writes one stamp per tick, a frozen one writes none.

    Waits for two fresh stamps first (the ticker runs again), then returns
    {frozen_s, gap_s, lines, tick_s, clock_lag_s}."""
    t0, n0 = mark
    script = (f"f={TICK_FILE}; n=$(wc -l < $f); i=0; "
              "while [ \"$(wc -l < $f)\" -lt $((n+2)) ] && [ $i -lt 60 ]; do sleep 0.05; i=$((i+1)); done; "
              f"awk -v from={n0} 'NR>1{{d=$1-p; if(d>0.05&&d<0.5){{s+=d;c++}}; if(NR>from&&d>m)m=d}} {{p=$1}} "
              "END{printf \"%d %.3f %.4f %.3f\", NR, m+0, (c?s/c:0.1), p}' $f")
    out = ctx.exec(sid, script, check_rc=False)[0].strip().split()
    t1 = time.time()
    try:
        lines, gap, tick, last = int(out[0]), float(out[1]), float(out[2]), float(out[3])
    except (IndexError, ValueError):
        raise Fail(f"the freeze witness left no clock stamps ({' '.join(out)[:60]!r})")
    running = max(0, lines - n0) * tick
    return {"frozen_s": round((t1 - t0) - running, 3), "gap_s": gap, "lines": lines - n0,
            "tick_s": round(tick, 4), "clock_lag_s": round(t1 - last, 3)}


def verify_froze(ctx, sid, what, min_frozen_s=None):
    """Fail unless the VM really stood still while it was 'stopped'.

    The verdict is the stamp count (freeze_since). The wall-clock gap is a second witness
    that also tells a frozen guest whose clock was never stepped forward afterwards (a
    real bug: TLS/JWT/cron run behind) from one whose step just has not landed yet."""
    mark = (ctx.__dict__.get("_freeze_marks") or {}).get(sid)
    if not mark:
        raise Fail(f"{what}: verify_froze without arm_freeze_witness")
    r = freeze_since(ctx, sid, mark)
    for k in ("frozen_s", "gap_s", "clock_lag_s"):
        ctx.metric(f"freeze_{k}", r[k])
    ctx.metric("freeze_gap_s", round(r["gap_s"], 3))
    need = HOLD_STOPPED_S * 0.5 if min_frozen_s is None else min_frozen_s
    if r["frozen_s"] < need:
        raise Fail(f"{what}: the guest never froze: it wrote {r['lines']} stamps ({r['tick_s'] * 1000:.0f} ms apart) "
                   f"over the window, leaving only {r['frozen_s']:.2f}s unaccounted though it was held stopped "
                   f"{HOLD_STOPPED_S:.0f}s, so the VM kept running through the 'stop'")
    if r["gap_s"] < HOLD_STOPPED_S * 0.66 and r["clock_lag_s"] > 2.5:
        raise Fail(f"{what}: the VM froze (~{r['frozen_s']:.1f}s without stamps) but its clock was not stepped "
                   f"forward after the resume: the guest reads {r['clock_lag_s']:.1f}s behind the host")
    return r


def has(ctx, sid, binary):
    out, rc, _ = ctx.exec(sid, f"command -v {binary} >/dev/null 2>&1 && echo yes || echo no", check_rc=False)
    return out.strip() == "yes"


def need(ctx, sid, binary):
    if not has(ctx, sid, binary):
        raise Skip(f"template {ctx.t.template} has no {binary}")


def serve_http(ctx, sid, port, root="/root"):
    """Start a detached HTTP server in the guest (python3, else busybox httpd). exec
    kills its process group on return, so the server runs under setsid. The python3
    path waits for the port to accept rather than a fixed second: that second was a
    third of every W1 journey sample. busybox has no python3 to probe with, so it
    keeps the short sleep; the readiness poll below covers both."""
    cmd = (f"cd {root} && if command -v python3 >/dev/null 2>&1; then "
           f"setsid python3 -m http.server {port} --bind 0.0.0.0 </dev/null >/tmp/giga-http.log 2>&1 & "
           f"{sh_wait_port(port)}; "
           f"elif command -v busybox >/dev/null 2>&1; then setsid busybox httpd -p {port} -f -h {root} </dev/null >/tmp/giga-http.log 2>&1 & "
           f"sleep 1; "
           f"else echo NO_SERVER; exit 0; fi; echo READY")
    out, _, _ = ctx.exec(sid, cmd, check_rc=False)
    if "NO_SERVER" in out:
        raise Skip("no python3 or busybox in the guest to serve HTTP")
    until(lambda: ctx.exec(sid, f"(command -v wget >/dev/null && wget -qO- http://127.0.0.1:{port}/ >/dev/null && echo up) || "
                                f"(command -v curl >/dev/null && curl -sf http://127.0.0.1:{port}/ >/dev/null && echo up) || "
                                f"(python3 -c \"import urllib.request;urllib.request.urlopen('http://127.0.0.1:{port}/',timeout=2);print('up')\" 2>/dev/null)",
                                check_rc=False)[0].strip().endswith("up"), 20, 0.1, f"guest HTTP server on {port}")


def url_with_path(url, path):
    """A minted preview URL may carry its token in the query: splice the path before it."""
    base, sep, query = url.partition("?")
    return base.rstrip("/") + "/" + path.lstrip("/") + (sep + query if sep else "")


def resolvable(url):
    host = urllib.parse.urlparse(url).hostname
    try:
        socket.getaddrinfo(host, 443)
        return True
    except OSError:
        return False


def parallel(n, fn):
    with cf.ThreadPoolExecutor(n) as ex:
        return list(ex.map(lambda i: fn(i), range(n)))


def admin_token(ctx=None):
    """An admin token for read-only capacity checks: the target's own meta.admin_key_file (the
    load lane, dev), else the bench's from the environment."""
    f = ctx.t.meta.get("admin_key_file") if ctx is not None else None
    if f and os.path.exists(f):
        return open(f).read().strip()
    tok = os.environ.get("BENCH_ADMIN_TOKEN") or os.environ.get("GIGA_ADMIN_TOKEN")
    path = os.environ.get("GIGA_ADMIN_TOKEN_FILE")
    if not tok and path and os.path.exists(path):
        tok = open(path).read().strip()
    if not tok:
        raise Skip("no admin token (BENCH_ADMIN_TOKEN / GIGA_ADMIN_TOKEN[_FILE]) for capacity side-checks")
    return tok


def target_hosts(ctx=None):
    """[(user@host, key)] a check may run host-side commands on: the target's meta.hosts_ssh or
    meta.host_ssh (the lane's two hosts, the twin), else TWIN_HOST/TWIN_KEY from the environment."""
    m = ctx.t.meta if ctx is not None else {}
    hs = m.get("hosts_ssh") or ([m["host_ssh"]] if isinstance(m.get("host_ssh"), dict) else [])
    out = [(h["host"], h.get("key", "")) for h in hs if isinstance(h, dict) and h.get("host")]
    if not out and os.environ.get("TWIN_HOST") and os.environ.get("TWIN_KEY"):
        out = [(os.environ["TWIN_HOST"], os.environ["TWIN_KEY"])]
    return out


def _ssh(host, key, cmd, timeout):
    return subprocess.run(["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10",
                           host, cmd], capture_output=True, text=True, timeout=timeout)


def sandbox_host(ctx, sid):
    """(user@host, key) of the host holding sid's VM directory. On a multi-host target (the lane)
    a box lands on either host, and a command run on the other one finds nothing."""
    hosts = target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): host-side check")
    if len(hosts) == 1:
        return hosts[0]
    for host, key in hosts:
        if _ssh(host, key, f"sudo -n test -d /var/platinum/data/vms/{sid}", 20).returncode == 0:
            return host, key
    raise Fail(f"{sid}: none of {len(hosts)} hosts holds /var/platinum/data/vms/{sid}")


def host_ssh(cmd, timeout=120, ctx=None, sid=None):
    """Run a host-side command (destructive checks only): on sid's host when given, else on the
    target's first host (the single-host twin)."""
    if ctx is not None and sid is not None:
        host, key = sandbox_host(ctx, sid)
    else:
        hosts = target_hosts(ctx)
        if not hosts:
            raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): host-side check")
        host, key = hosts[0]
    return _ssh(host, key, cmd, timeout).stdout
