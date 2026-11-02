"""Load under resource pressure: LOAD.md section D (L12 network, L13 file I/O, L14 memory, L15 disk).

TWIN (or load lane) ONLY, and opt-in. L14 and L15 drive the host to its memory and disk guards
on purpose, so each one:
  - reads its limits from the platform's own guards (overcommit.ram_alloc_ratio,
    host_ram_refuse_pct and pt-vms.slice MemoryHigh/MemoryMax; the CP's 90% disk floor and the
    host's 85% stop-snapshot pressure path) and stays inside them;
  - refuses to start without a live host telemetry stream (loadkit.Telemetry), whose brake
    fires on host MemAvailable < 2 GiB (L14: SIGKILL this run's VMMs from the host) or a data
    disk past 95% (L15: delete the filler file);
  - leaves a host-side timer that deletes the L15 filler even if this process dies;
  - restores in a finally (boxes deleted, filler deleted, config restored) and asserts with
    loadkit.sweep that nothing is left behind.
A pass is never "the host survived by luck": it is the PLATFORM refusing (a placement guard, a
cgroup limit, a disk floor) before the host got there.

LOAD.md section 1, as applied here:
  - every op is verified: a preview body carries its box's marker, file shas are checked in the
    guest and while streaming the download back, a memory hog proves it holds what it touched;
  - previews are an open loop (loadkit.OpenLoop: Poisson arrivals, latency from the intended
    start, client saturation recorded as an error, never as a delay);
  - sheds (429/503) are counted by code beside admitted latency;
  - per-second telemetry (host CPU/mem/disk/net, the VM slice's memory and OOM events, CP
    RSS/CPU/FDs, /health latency, host-agent heartbeat age, DB connections) goes to
    /var/lib/giga/load/<run>/<scenario>.jsonl and is summarized into the result.

Opt-in: GIGA_LOAD=1 (shared with the other load scenarios) or GIGA_PRESSURE=1. The scheduled giga-bench run selects every destructive check; these
belong in the nightly load slot (LOAD.md section 4), not in a 4x-daily correctness pass.

  set -a; . /etc/bench-suite.env; set +a
  GIGA_PRESSURE=1 /usr/local/bin/twin-run giga-pressure --wait 1800 -- \\
    python3 giga.py run --target bench --check load.memory_pressure --cost destructive

Scale (env): GIGA_NET_BOXES (8), GIGA_NET_RATE (50 req/s per box), GIGA_NET_LOAD_S (120),
GIGA_NET_EGRESS_MB (500), GIGA_NET_WS (8 per box), GIGA_FILEIO_BOXES (8), GIGA_FILEIO_CLIENTS (16),
GIGA_FILEIO_MB (200), GIGA_MEM_MAX_BOXES (8), GIGA_MEM_TOUCH_PCT (90). GIGA_PRESSURE_SMOKE=1 runs
L12/L13 tiny on any target (development only); L14/L15 never run outside the twin or the load lane.
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import http.client
import json
import os
import queue
import random
import re
import resource
import shlex
import signal
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import checks_deep_network as nd
import gutil as g
import loadkit as lk
from core import Fail, Skip, check, clock

DATA_DIR = "/var/platinum/data"
SMOKE = os.environ.get("GIGA_PRESSURE_SMOKE") == "1"
_STOP = threading.Event()  # set on SIGINT: every worker loop here returns at once so the finally blocks run


def _env_int(name, default, smoke=None):
    return int(os.environ.get(name, smoke if (SMOKE and smoke is not None) else default))


# ---------------------------------------------------------------- where this may run

def _lane(ctx, dangerous=False):
    if "1" not in (os.environ.get("GIGA_PRESSURE"), os.environ.get("GIGA_LOAD")) and not SMOKE:
        raise Skip("resource-pressure load is opt-in: GIGA_LOAD=1 or GIGA_PRESSURE=1 (nightly load slot, LOAD.md section 4)")
    if not (ctx.t.meta.get("twin_host") and "destructive" in ctx.t.allow) and not (SMOKE and not dangerous):
        raise Skip(f"resource-pressure load runs on the twin or the load lane only; {ctx.t.name} has real users")
    _STOP.clear()
    try:  # SIGINT (timeout -s INT) stops the workers first, then interrupts the main thread
        signal.signal(signal.SIGINT, lambda sig, frm: (_STOP.set(), signal.default_int_handler(sig, frm)))
    except ValueError:  # not the main thread: the parallel runner; nothing destructive runs there
        pass
    try:  # 256 open-loop workers x N preview hosts must not hit the default 1024 descriptors
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        resource.setrlimit(resource.RLIMIT_NOFILE, (min(hard, 65536), hard))
    except (ValueError, OSError):
        pass
    _settle(ctx)


def _settle(ctx, max_wait_s=600):
    """Start from a quiet host. The CP refuses placement while the host's REPORTED cpu_used_pct is
    over host_cpu_refuse_pct (85), and that report lags a busy minute (a previous scenario's boxes
    or teardown): every create then answers 503 cpu_saturated, and the scenario measures nothing
    (2026-10-17 00:13). Wait until the CP's own view is below 50% CPU and 60% memory twice in a row."""
    if urllib.parse.urlparse(ctx.t.api).hostname not in ("127.0.0.1", "localhost"):
        return
    end, calm, last = time.time() + max_wait_s, 0, None
    while time.time() < end and not _STOP.is_set():
        try:
            f = _db1("select coalesce(metadata->>'cpu_used_pct','100'), coalesce(metadata->>'mem_used_pct','100') "
                     "from hosts where state='ready' order by id limit 1").split()
            cpu, mem = float(f[0]), float(f[1])
        except Exception:  # noqa: BLE001
            cpu = mem = 100.0
        last = (cpu, mem)
        calm = calm + 1 if cpu < 50 and mem < 60 else 0
        if calm >= 2:
            ctx.metric("settled", {"cpu_used_pct": cpu, "mem_used_pct": mem})
            return
        time.sleep(15)
    raise Skip(f"INVALID: the host never settled (CP sees cpu/mem used % {last}) within {max_wait_s}s; a run started now measures leftovers")


def _host(ctx, cmd, timeout=60, check=False):
    """stdout of cmd on the target's sandbox host (loadkit.host_target)."""
    ht = lk.host_target(ctx)
    if not ht:
        raise Skip("no host access (meta.host_ssh / TWIN_HOST): host guards and the brake need it")
    r = subprocess.run(["ssh", "-i", ht[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ht[0], cmd],
                       capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise Fail(f"host command failed ({r.returncode}): {cmd[:80]!r}: {r.stderr[-200:]!r}")
    return r.stdout


def _telemetry(ctx, scenario, limits=None, on_trip=None):
    return lk.Telemetry(ctx, lk.load_dir(ctx, scenario), limits=limits, on_trip=on_trip)


def _need_stream(tm, what):
    """A braked scenario never pushes a host it cannot see."""
    g.until(tm.host_ok, 30, 0.5, f"{what}: first host telemetry sample")


def _last_host(tm):
    hs = [x for x in tm.samples if x["src"] == "host"]
    return hs[-1] if hs else {}


def _cp_rss(tm):
    cs = [x for x in tm.samples if x["src"] == "cp" and "rss_mb" in x]
    return cs[-1]["rss_mb"] if cs else None


def _tsum(tm, t0=None, t1=None):
    """The numbers a pressure verdict reads, from loadkit's summary of a window."""
    sm = tm.window(t0, t1 or time.time()) if t0 else tm.summarize()
    h, c = sm.get("host", {}), sm.get("cp", {})

    def get(d, k, agg):
        v = d.get(k)
        return v.get(agg) if isinstance(v, dict) else v
    return {"samples": sm.get("samples"), "mem_avail_mb_min": get(h, "mem_avail_mb", "min"),
            "data_disk_used_pct_max": get(h, "data_disk_used_pct", "max"), "vms_slice_mb_max": get(h, "vms_slice_mb", "max"),
            "slice_high_delta": h.get("slice_high_delta"), "slice_oom_kill_delta": h.get("slice_oom_kill_delta"),
            "cpu_pct_max": get(h, "cpu_pct", "max"), "cpu_pct_mean": get(h, "cpu_pct", "mean"),
            "iowait_pct_max": get(h, "iowait_pct", "max"), "disk_w_mbs_max": get(h, "disk_w_mbs", "max"),
            "net_rx_mbs_max": get(h, "net_rx_mbs", "max"), "net_tx_mbs_max": get(h, "net_tx_mbs", "max"),
            "cp_rss_mb_max": get(c, "rss_mb", "max"), "cp_cpu_pct_max": get(c, "cpu_pct", "max"),
            "cp_health_p99_ms": get(c, "health_ms", "p99"), "hb_age_s_max": get(c, "hb_age_s", "max"),
            "db_lock_waits_max": get(c, "db_lock_waits", "max"), "brake": tm.tripped, "jsonl": tm.out_path}


def _db1(sql):
    """One row from the bench CP's local DB (the runner sits on the CP box)."""
    r = subprocess.run(["runuser", "-u", "postgres", "--", "psql", "-X", "-q", "-A", "-t", "-F", " ", "-d", "platinum", "-c", sql],
                       capture_output=True, text=True, timeout=10)
    return r.stdout.strip()


def _capacity(ctx):
    """The host's free vCPU/RAM for NEW placement as the CP's own accounting sees it."""
    if urllib.parse.urlparse(ctx.t.api).hostname not in ("127.0.0.1", "localhost"):
        return None
    try:
        f = _db1("select h.cpu_total, h.cpu_allocated, h.ram_total_mb, h.ram_allocated_mb, "
                 "coalesce((select value::text from app_config where key='overcommit.cpu_alloc_ratio'),'1'), "
                 "coalesce((select value::text from app_config where key='overcommit.ram_alloc_ratio'),'0.8'), "
                 "coalesce((select value::text from app_config where key='overcommit.host_ram_refuse_pct'),'90'), "
                 "coalesce(h.metadata->>'mem_used_pct','-1') "
                 "from hosts h where h.state='ready' order by h.id limit 1").split()
        ct, ca, rt, ra = (int(x) for x in f[:4])
        cr, rr, rp, mu = (float(x.strip('"')) for x in f[4:8])
        return {"cpu_total": ct, "cpu_alloc": ca, "ram_total_mb": rt, "ram_alloc_mb": ra, "cpu_ratio": cr, "ram_ratio": rr,
                "ram_refuse_pct": rp, "mem_used_pct_reported": mu, "cpu_free": int(ct * cr) - ca, "ram_free_mb": int(rt * rr) - ra}
    except Exception:  # noqa: BLE001
        return None


def _shape(ctx):
    cpu, ram, disk = ctx.t.shape
    lo = ctx.t.meta.get("min_shape") or (cpu, ram, disk)
    return max(cpu, lo[0]), max(ram, lo[1]), max(disk, lo[2])


def _fit(ctx, want, shape):
    cap = _capacity(ctx)
    if not cap:
        return want, None
    return min(want, max(0, cap["cpu_free"] // max(shape[0], 1)), max(0, cap["ram_free_mb"] // max(shape[1], 1))), cap


# ---------------------------------------------------------------- boxes

def _mk(ctx, lock, template=None, shape=None, metadata=None):
    """A thread-safe create (wait) that counts 429 sheds and keeps the refusal's reason.
    Returns {sid, ms, code, shed, outcome}."""
    with lock:
        ctx.reserve()
    tpl = template or ctx.t.template
    cpu, ram, disk = shape or _shape(ctx)
    body = {"template": tpl, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "wait": True,
            "metadata": {"giga_run": ctx.run_id, "giga_load": "pressure", **(metadata or {})}}
    t0, shed = clock(), 0
    for attempt in range(8):
        code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=240, retry_503=False, retry_429=False)
        if code != 429 or _STOP.is_set():
            break
        shed += 1
        time.sleep(min(5.0, 0.5 * (attempt + 1)))
    ms = (clock() - t0) * 1000
    sid = b.get("id") if isinstance(b, dict) else None
    if sid:
        with lock:
            ctx.created += 1
            ctx.sandboxes.append(sid)
    ok = code in (200, 201, 202) and bool(sid) and (b.get("state") in (None, "running"))
    reason = ""
    if not ok and isinstance(b, dict):
        reason = str(b.get("code") or b.get("error") or "")
        ex = b.get("excluded_hosts") or []
        if ex:
            reason += " (" + ",".join(sorted({str(x.get("reason")) for x in ex})) + ")"
    return {"sid": sid, "ms": ms, "code": code, "shed": shed, "outcome": "ok" if ok else f"refused {code} {reason[:100]}"}


def _drop_all(ctx, sids):
    def one(s):
        code, _, _ = ctx.req("DELETE", f"/v1/sandboxes/{s}", timeout=90)
        if code in (200, 202, 204, 404) and s in ctx.sandboxes:
            ctx.sandboxes.remove(s)
    sids = [s for s in sids if s]
    if sids:
        with cf.ThreadPoolExecutor(min(16, len(sids))) as ex:
            list(ex.map(one, sids))


def _sweep(ctx, problems):
    try:
        lk.sweep(ctx, settle_s=90)
    except Fail as e:
        problems.append(str(e))


def _invalid_if_busy(outcomes, what):
    """A run whose very first creates are refused for CPU never measured anything: INVALID, not FAIL."""
    if outcomes and all(re.search(r"cpu_saturated|cpu_allocation", o or "") for o in outcomes):
        raise Skip(f"INVALID: {what}: every create refused for CPU before the scenario began ({outcomes[0]})")


def _verdict(ctx, problems, what):
    ctx.metric("guardrails_broken", problems)
    if problems:
        raise Fail(f"{what}: " + "; ".join(problems)[:1400])


# =================================================================== L12 network

EGRESS_URLS = [u for u in os.environ.get("GIGA_NET_EGRESS_URLS",
                                         "https://speed.cloudflare.com/__down?bytes={n},"
                                         "http://speedtest.tele2.net/1GB.zip").split(",") if u]

DL = r'''
import sys, time, urllib.request
n = int(sys.argv[1]); urls = sys.argv[2:]
for u in urls:
    url = u.replace("{n}", str(n))
    try:
        t0 = time.time(); got = 0
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-dl/1"}), timeout=60) as r:
            while got < n:
                b = r.read(1 << 20)
                if not b: break
                got += len(b)
        print("DL", got, round(time.time() - t0, 3), url.split("/")[2]); sys.exit(0)
    except Exception as e:
        print("DLERR", url.split("/")[2], str(e)[:80])
print("DLFAIL"); sys.exit(1)
'''
DL_RE = re.compile(r"^DL (\d+) ([\d.]+) (\S+)", re.M)


class _Conns:
    """A bounded keep-alive pool per preview host, shared by the open loop's workers: no TLS
    handshake per request (that would measure the generator), and at most PER_HOST sockets per
    host (256 workers x 8 hosts of private connections ran the runner out of descriptors and
    turned 54% of the requests into connection errors, 2026-10-17 00:11)."""

    def __init__(self, per_host=48):
        self.per_host, self.lock, self.pools = per_host, threading.Lock(), {}

    def _pool(self, key):
        with self.lock:
            if key not in self.pools:
                self.pools[key] = (queue.LifoQueue(), threading.BoundedSemaphore(self.per_host))
            return self.pools[key]

    def get(self, url, timeout=20):
        u = urllib.parse.urlparse(url)
        key = (u.scheme, u.hostname, u.port)
        path = (u.path or "/") + ("?" + u.query if u.query else "")
        pool, sem = self._pool(key)
        with sem:
            err = ""
            for attempt in (0, 1):
                try:
                    c = pool.get_nowait()
                except queue.Empty:
                    c = (http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=timeout, context=ssl.create_default_context())
                         if u.scheme == "https" else http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout))
                try:
                    c.request("GET", path, headers={"User-Agent": "giga-load/1"})
                    r = c.getresponse()
                    body = r.read()
                    pool.put(c)
                    return r.status, body
                except Exception as e:  # noqa: BLE001 — a dead keep-alive gets one fresh connection
                    err = f"{type(e).__name__}: {e}"[:120]
                    try:
                        c.close()
                    except Exception:  # noqa: BLE001
                        pass
            return 0, err.encode()


def _preview_op(targets, conns):
    """An OpenLoop op: one GET to a box chosen per arrival (each box sees rate/n Poisson)."""
    def fn(i, intended):
        t = random.Random(i).randrange(len(targets))
        url, mark = targets[t]
        code, body = conns.get(url)
        ok = code == 200 and body == mark
        err = None
        if not ok:
            err = f"wrong body {body[:40]!r}" if code == 200 else (body.decode("utf-8", "replace")[:100] if code == 0 else None)
        return {"op": "preview", "code": code, "ok": ok, "box": t, "error": err}
    return fn


class _WSHolder(threading.Thread):
    """A WebSocket held open through the edge, echoing a 64-byte message every second."""

    def __init__(self, url, seconds):
        super().__init__(daemon=True)
        self.url, self.seconds = url, seconds
        self.rtts, self.drops, self.error = [], 0, None

    def run(self):
        try:
            ws = nd._WS(self.url, timeout=20)
            if ws.status != 101 or not ws.accept_ok():
                self.drops, self.error = 1, f"upgrade {ws.status}"
                return
            ws.s.settimeout(10)
            end, n = time.time() + self.seconds, 0
            while time.time() < end:
                msg = f"giga-{n:08d}".encode().ljust(64, b".")
                t0 = clock()
                ws.send(msg)
                _, data = ws.recv()
                if data != msg:
                    self.drops, self.error = 1, f"echo mismatch at {n}"
                    return
                self.rtts.append((clock() - t0) * 1000)
                n += 1
                time.sleep(max(0.0, 1.0 - (clock() - t0) / 1000))
            ws.close()
        except Exception as e:  # noqa: BLE001 — a dropped socket is the measurement
            self.drops, self.error = 1, str(e)[:120]


def _egress(ctx, sid, mb):
    try:
        o, _, _ = ctx.exec(sid, "python3 /root/giga_dl.py %d %s" % (mb * 1048576, " ".join(shlex.quote(u) for u in EGRESS_URLS)),
                           timeout_ms=300000, check_rc=False)
    except Fail as e:
        return None, str(e)[:120]
    m = DL_RE.search(o)
    if not m:
        return None, o.strip()[-120:]
    return round(int(m.group(1)) / 1e6 / max(float(m.group(2)), 1e-3), 1), m.group(3)


@check("load.network", "load", kind="perf", cost="destructive")
def load_network(ctx):
    """L12: N boxes at once each serve a preview at RATE req/s (one open loop from the runner
    through Caddy -> CP sandboxProxy -> host edge -> guest), hold WS echoing WebSockets, and
    download EGRESS_MB from the internet. Preview error rate and p99 against a solo baseline at the
    same per-box rate, WebSocket drops, per-box egress fairness, host-agent heartbeat age."""
    _lane(ctx)
    lock = threading.Lock()
    want = _env_int("GIGA_NET_BOXES", 8, smoke=2)
    rate = float(os.environ.get("GIGA_NET_RATE", "5" if SMOKE else "50"))
    secs = _env_int("GIGA_NET_LOAD_S", 120, smoke=20)
    egress_mb = _env_int("GIGA_NET_EGRESS_MB", 500, smoke=20)
    n_ws = _env_int("GIGA_NET_WS", 8, smoke=2)
    shape = _shape(ctx)
    n, cap = _fit(ctx, want, shape)
    if n < 2:
        raise Skip(f"room for {n} boxes of {shape} on the host ({cap})")
    ctx.metric("capacity_before", cap)
    problems = []
    made = g.parallel(n, lambda i: _mk(ctx, lock, template=nd._tpl(ctx), shape=shape))
    boxes = [r["sid"] for r in made if r["outcome"] == "ok"]
    if len(boxes) < 2:
        _invalid_if_busy([r["outcome"] for r in made if r["outcome"] != "ok"], "network")
        raise Fail(f"only {len(boxes)}/{n} boxes came up: {[r['outcome'] for r in made][:3]}")
    targets, ws_urls = [], []
    for i, sid in enumerate(boxes):
        mark = f"net-{ctx.run_id}-{i}"
        nd._serve(ctx, sid, 8200, mark)
        g.put_file(ctx, sid, "/root/giga_dl.py", DL.encode())
        pub = nd._expose(ctx, sid, 8200, public=True)
        nd._need_edge(pub["url"])
        hello = g.url_with_path(pub["url"], "hello")
        nd._wait_edge(hello, what=f"box {i} preview")
        targets.append((hello, mark.encode()))
        ws_urls.append(g.url_with_path(pub["url"], "ws"))
    ctx.metric("boxes", len(boxes))

    # -- solo: one box, nothing else running, the same per-box rate
    solo_rows = lk.OpenLoop(rate, 30 if not SMOKE else 10, _preview_op(targets[:1], _Conns()), seed=1).run()
    solo = lk.summarize(solo_rows, warmup_s=5)
    sw = _WSHolder(ws_urls[0], 10)
    sw.start()
    sw.join(40)
    solo_eg, solo_src = _egress(ctx, boxes[0], min(egress_mb, 200))
    solo_p = (solo["ops"].get("preview") or {}).get("latency", {})
    ctx.metric("solo", {"preview": solo["ops"].get("preview"), "ws_rtt": lk.dist(sw.rtts), "ws_drops": sw.drops,
                        "egress_MBps": solo_eg, "egress_src": solo_src})

    # -- everything at once
    with _telemetry(ctx, "load.network") as tm:
        holders = [_WSHolder(u, secs) for u in ws_urls for _ in range(n_ws)]
        for h in holders:
            h.start()
        dl = {}
        eg_threads = [threading.Thread(target=lambda i=i: dl.__setitem__(i, _egress(ctx, boxes[i], egress_mb)), daemon=True)
                      for i in range(len(boxes))]
        for t in eg_threads:
            t.start()
        t0 = time.time()
        rows = lk.OpenLoop(rate * len(boxes), secs, _preview_op(targets, _Conns()), max_inflight=256, seed=2).run()
        for h in holders:
            h.join(secs + 60)
        for t in eg_threads:
            t.join(400)
        tsum = _tsum(tm, t0)
    lk.save_rows(rows, lk.load_dir(ctx, "load.network.rows"))
    lk.save_rows(solo_rows, lk.load_dir(ctx, "load.network.solo.rows"))
    loaded = lk.summarize(rows, warmup_s=min(30, secs // 4))
    lp = (loaded["ops"].get("preview") or {})
    ws_rtt = [x for h in holders for x in h.rtts]
    ws_drops = sum(h.drops for h in holders)
    eg = {i: v[0] for i, v in dl.items() if v and v[0]}
    eg_err = {i: (v[1] if v else "no result") for i, v in dl.items() if not v or not v[0]}
    eg_err.update({i: "did not finish" for i in range(len(boxes)) if i not in dl})
    med = sorted(eg.values())[len(eg) // 2] if eg else None
    ctx.metric("loaded", {"preview": lp, "loop": {"error_rate": loaded["error_rate"], "shed_n": loaded["shed_n"],
                                                  "ok_per_s": loaded["ok_per_s"], "steady": loaded["steady"],
                                                  "harness_n": loaded["harness_n"],
                                                  "achieved_offered_per_s": loaded["achieved_offered_per_s"]},
                          "ws": {"held": len(holders), "drops": ws_drops, "rtt": lk.dist(ws_rtt),
                                 "errors": sorted({h.error for h in holders if h.error})[:5]},
                          "egress_MBps": eg, "egress_errors": eg_err, "egress_aggregate_MBps": round(sum(eg.values()), 1) if eg else None})
    ctx.metric("telemetry", tsum)
    for x in [r["ms"] for r in rows if r.get("ok")][:3000]:
        ctx.time("loaded_preview", x)
    for x in [r["ms"] for r in solo_rows if r.get("ok")][:3000]:
        ctx.time("solo_preview", x)
    err_rate = lp.get("error_rate", 1.0)
    if err_rate >= 0.001:
        problems.append(f"preview error rate {err_rate:.4f} >= 0.1% ({lp.get('errors')}, sheds {lp.get('shed')})")
    sp99, lp99 = solo_p.get("p99"), (lp.get("latency") or {}).get("p99")
    if sp99 and lp99 and lp99 > 3 * sp99:
        problems.append(f"preview p99 {lp99:.0f} ms > 3x solo {sp99:.0f} ms (service p99 {(lp.get('service') or {}).get('p99')} ms)")
    if ws_drops:
        problems.append(f"{ws_drops}/{len(holders)} WebSockets dropped: {sorted({h.error for h in holders if h.error})[:2]}")
    if med:
        unfair = {i: v for i, v in eg.items() if abs(v - med) > 0.3 * med}
        if unfair:
            problems.append(f"egress outside ±30% of the median {med} MB/s: {unfair}")
    if eg_err:
        problems.append(f"{len(eg_err)} boxes' egress downloads failed: {list(eg_err.values())[:2]}")
    hb = tsum.get("hb_age_s_max")
    if hb is not None and hb > 35:
        problems.append(f"host heartbeat age reached {hb}s under load (the #1474 class)")
    _drop_all(ctx, boxes)
    _sweep(ctx, problems)
    ctx.note(f"{len(boxes)} boxes x {rate}/s: preview p99 {lp99} vs solo {sp99} ms, errors {err_rate}; WS {len(holders)} held, "
             f"{ws_drops} dropped; egress median {med} MB/s (solo {solo_eg}); heartbeat age max {hb}s")
    correctness = ([f"{ws_drops} WebSockets dropped"] if ws_drops else []) + \
                  ([f"egress failures: {eg_err}"] if eg_err else [])
    lk.require_generator(solo_rows + rows, correctness)
    _verdict(ctx, problems, "network under load")


# =================================================================== L13 file I/O

PART = 15 * 1024 * 1024


def _stream(seed, size):
    """Deterministic incompressible bytes, generated part by part (16 clients x 200 MB must not
    sit in the runner's RAM)."""
    rnd, left = random.Random(seed), size
    while left > 0:
        k = min(PART, left)
        yield rnd.randbytes(k)
        left -= k


def _get_stream(ctx, sid, path):
    """GET a guest file, hashing it as it streams in: (status, bytes, sha256)."""
    req = urllib.request.Request(ctx.t.api + f"/v1/sandboxes/{sid}/files?path={g.q(path)}",
                                 headers={"Authorization": f"Bearer {ctx.t.key}", "User-Agent": "giga-load/1"})
    h, n = hashlib.sha256(), 0
    try:
        with urllib.request.urlopen(req, timeout=900) as r:
            while True:
                b = r.read(1 << 20)
                if not b:
                    break
                h.update(b)
                n += len(b)
            return r.status, n, h.hexdigest()
    except urllib.error.HTTPError as e:
        return e.code, 0, ""
    except Exception:  # noqa: BLE001
        return 0, n, ""


def _client(ctx, sid, idx, size, stats, lock):
    """Upload `size` bytes in PART parts, join them in the guest, check the sha there, download it
    back in one streamed GET and check again. Every refusal is counted by code."""
    d = f"/root/fio{idx}"
    ctx.exec(sid, f"rm -rf {d} && mkdir -p {d}/p")
    h, i, part_ms = hashlib.sha256(), 0, []
    t0 = clock()
    for chunk in _stream(f"{ctx.run_id}-{idx}", size):
        h.update(chunk)
        for attempt in range(8):
            ts = clock()
            code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q(f'{d}/p/{i:05d}')}", data=chunk,
                               headers={"Content-Type": "application/octet-stream"}, timeout=300, retry_429=False)
            if code in (200, 201, 204):
                part_ms.append((clock() - ts) * 1000)
                break
            with lock:
                stats.setdefault("refusals", {})
                stats["refusals"][str(code)] = stats["refusals"].get(str(code), 0) + 1
                if code not in (429, 503):
                    stats.setdefault("bad", []).append(f"PUT part {i} -> {code} {body[:100]!r}")
            if code not in (429, 503):
                return None
            time.sleep(min(8.0, 0.5 * 2 ** attempt))
        else:
            return None
        i += 1
    want = h.hexdigest()
    ctx.exec(sid, f"cat {d}/p/* > {d}/in.bin && rm -rf {d}/p", timeout_ms=300000)
    up = clock() - t0
    got = ctx.exec(sid, f"sha256sum {d}/in.bin | cut -c1-64", timeout_ms=300000)[0].strip()
    if got != want:
        with lock:
            stats.setdefault("bad", []).append(f"client {idx}: guest sha {got[:12]} != {want[:12]}")
        return None
    t1 = clock()
    code, n_down, sha_down = _get_stream(ctx, sid, d + "/in.bin")
    down = clock() - t1
    ctx.exec(sid, f"rm -rf {d}", check_rc=False)
    if code != 200 or n_down != size or sha_down != want:
        with lock:
            stats.setdefault("bad", []).append(f"client {idx}: download {code} {n_down} bytes, sha {'ok' if sha_down == want else 'MISMATCH'}")
        return None
    return {"up_MBps": size / 1048576 / up, "down_MBps": size / 1048576 / max(down, 1e-3), "part_ms": part_ms,
            "verified_upload_payload_bytes": size, "verified_download_payload_bytes": n_down}


@check("load.file_io", "load", kind="perf", cost="destructive")
def load_file_io(ctx):
    """L13: one client's MB/s alone, then CLIENTS clients each uploading MB in 15 MiB parts and
    downloading it back across BOXES boxes. Every sha checked in the guest and on the way back;
    spool refusals counted by code; the CP's RSS must not grow with the bytes moved."""
    _lane(ctx)
    lock = threading.Lock()
    nb = _env_int("GIGA_FILEIO_BOXES", 8, smoke=2)
    nc = _env_int("GIGA_FILEIO_CLIENTS", 16, smoke=2)
    mb = _env_int("GIGA_FILEIO_MB", 200, smoke=20)
    size = mb * 1024 * 1024
    shape = _shape(ctx)
    n, cap = _fit(ctx, nb, shape)
    if n < 1:
        raise Skip(f"room for {n} boxes of {shape} on the host ({cap})")
    problems = []
    made = g.parallel(n, lambda i: _mk(ctx, lock, shape=shape))
    boxes = [r["sid"] for r in made if r["outcome"] == "ok"]
    if not boxes:
        _invalid_if_busy([r["outcome"] for r in made], "file I/O")
        raise Fail(f"no box came up: {[r['outcome'] for r in made][:3]}")
    cores = os.cpu_count() or 4
    with _telemetry(ctx, "load.file_io") as tm:
        st_solo = {}
        solo = _client(ctx, boxes[0], 0, size, st_solo, lock)
        if not solo:
            raise Fail(f"the solo client failed: {st_solo}")
        rss_after_solo = _cp_rss(tm)
        t0 = time.time()
        stats = {}
        res = g.parallel(nc, lambda i: _client(ctx, boxes[i % len(boxes)], i + 1, size, stats, lock))
        wall = time.time() - t0
        time.sleep(5)
        tsum = _tsum(tm, t0)
        rss_end = _cp_rss(tm)
    good = [r for r in res if r]
    agg_up = sum(r["up_MBps"] for r in good)
    agg_down = sum(r["down_MBps"] for r in good)
    parts = [x for r in good for x in r["part_ms"]]
    expect = 0.7 * solo["up_MBps"] * min(nc, cores)
    ctx.metric("solo", {"up_MBps": round(solo["up_MBps"], 1), "down_MBps": round(solo["down_MBps"], 1), "part": lk.dist(solo["part_ms"])})
    ctx.metric("loaded", {"clients": nc, "boxes": len(boxes), "ok": len(good), "wall_s": round(wall, 1),
                          "aggregate_up_MBps": round(agg_up, 1), "aggregate_down_MBps": round(agg_down, 1),
                          "per_client_up_MBps": lk.dist([r["up_MBps"] for r in good]),
                          "per_client_down_MBps": lk.dist([r["down_MBps"] for r in good]), "part": lk.dist(parts),
                          "refusals": stats.get("refusals", {}), "bad": stats.get("bad", [])[:5],
                          "cp_cores": cores, "expected_aggregate_up_MBps": round(expect, 1)})
    ctx.metric("telemetry", tsum)
    ctx.metric("cp_rss_mb", {"after_solo": rss_after_solo, "peak": tsum.get("cp_rss_mb_max"), "end": rss_end, "moved_mb": 2 * mb * nc})
    for x in parts[:3000]:
        ctx.time("loaded_part_put", x)
    if len(good) < nc:
        problems.append(f"{nc - len(good)}/{nc} clients failed: {stats.get('bad', [])[:3]}")
    if agg_up < expect:
        problems.append(f"aggregate upload {agg_up:.0f} MB/s < 70% of solo x min(clients, CP cores) = {expect:.0f} MB/s")
    bad_codes = {c: k for c, k in (stats.get("refusals") or {}).items() if c not in ("429", "503")}
    if bad_codes:
        problems.append(f"refusals that are not a retryable 429/503: {bad_codes}")
    peak, base = tsum.get("cp_rss_mb_max"), rss_after_solo
    if peak and base and peak - base > 512:
        problems.append(f"CP RSS grew {peak - base} MB while moving {2 * mb * nc} MB (unbounded buffering)")
    _drop_all(ctx, boxes)
    _sweep(ctx, problems)
    ctx.note(f"{len(good)}/{nc} clients: up {agg_up:.0f} MB/s aggregate (solo {solo['up_MBps']:.0f}), down {agg_down:.0f} MB/s; "
             f"refusals {stats.get('refusals', {})}; CP RSS {base}->{peak} MB")
    _verdict(ctx, problems, "file I/O under load")


# =================================================================== L14 memory pressure

HOG = r'''
import mmap, sys, time
mb = int(sys.argv[1]); step = 256
held = []
for i in range(0, mb, step):
    k = min(step, mb - i) << 20
    m = mmap.mmap(-1, k, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
    for off in range(0, k, 4096):
        m[off] = 1
    held.append(m)
    open("/root/hog.progress", "w").write(str(i + (k >> 20)))
open("/root/hog.done", "w").write(str(mb))
while True:
    for m in held:
        for off in range(0, len(m), 1 << 20):
            m[off] = (m[off] + 1) & 255
    time.sleep(5)
'''


def _vmm_kill(ctx, sids):
    """Emergency brake: SIGKILL this run's VMMs from the host (their scopes carry the sandbox id)."""
    if not sids:
        return
    pats = " ".join(f"'pt-vm-{s}-*'" for s in sids)
    _host(ctx, f"for u in $(systemctl list-units --plain --no-legend {pats} 2>/dev/null | awk '{{print $1}}'); do "
               f"sudo -n systemctl kill --signal=SIGKILL \"$u\"; done; echo killed", timeout=60)


def _guest_avail_mb(ctx, sid):
    out, _, _ = ctx.exec(sid, "awk '/^MemAvailable:/{print $2}' /proc/meminfo", check_rc=False)
    return int(out.strip()) // 1024 if out.strip().isdigit() else 0


def _hog(ctx, sid, pct, cap_mb=None):
    """Start a guest process that touches pct of what the guest itself has available (its kernel
    and agent keep the rest, so the guest's own OOM killer stays out of it), at most cap_mb.
    Returns its MB."""
    mb = max(64, _guest_avail_mb(ctx, sid) * pct // 100)
    if cap_mb is not None:
        mb = max(64, min(mb, int(cap_mb)))
    g.put_file(ctx, sid, "/root/giga_hog.py", HOG.encode())
    # exec kills its process group on return: a bare `setsid python3 ... &` died before setsid() ran
    # (2026-10-17 00:19, every phase-B hog), so wrap it in sh -c and give setsid a moment.
    ctx.exec(sid, f"rm -f /root/hog.done /root/hog.progress /root/hog.log; setsid sh -c 'python3 /root/giga_hog.py {mb} "
                  f">/root/hog.log 2>&1' </dev/null >/dev/null 2>&1 & sleep 0.5; " + g.sh_wait_file("/root/hog.progress", 200),
             check_rc=False)
    return mb


def _hog_done(ctx, sid, timeout=180):
    end, last = time.time() + timeout, None
    while time.time() < end and not _STOP.is_set():
        try:
            out, _, _ = ctx.exec(sid, "cat /root/hog.done 2>/dev/null || { printf p; cat /root/hog.progress 2>/dev/null; }",
                                 timeout_ms=20000, check_rc=False)
        except Fail as e:
            return {"ok": False, "why": f"guest unreachable: {str(e)[:100]}"}
        last = out.strip()
        if last and not last.startswith("p"):
            return {"ok": True, "mb": int(last) if last.isdigit() else last}
        time.sleep(1)
    return {"ok": False, "why": f"not done in {timeout}s (progress {last})"}


def _alive(ctx, sid):
    try:
        return ctx.exec(sid, "echo alive", timeout_ms=15000, check_rc=False)[0].strip() == "alive"
    except Fail:
        return False


@check("load.memory_pressure", "load", kind="perf", cost="destructive")
def load_memory_pressure(ctx):
    """L14: does the PLATFORM stop new RAM before the host runs out?
    A (guard ordering): create one box, have it touch TOUCH_PCT of its RAM, read the host and the
      CP's own view, repeat until the CP refuses a placement. Pass: the refusal carries a code,
      host MemAvailable stayed >= 2 GiB, and nothing in pt-vms.slice was OOM-killed first.
    B (realized overcommit, prod runs ram_alloc_ratio 1.3): boxes admitted while idle all touch
      their RAM at once. Records what the platform does when tenants use what it overcommitted:
      the pt-vms.slice MemoryHigh/MemoryMax response, which boxes die, and what the API says
      about them afterwards. Host MemAvailable < 2 GiB at any point SIGKILLs this run's VMMs."""
    _lane(ctx, dangerous=True)
    lock = threading.Lock()
    shape = _shape(ctx)
    touch = int(os.environ.get("GIGA_MEM_TOUCH_PCT", "90"))
    max_boxes = _env_int("GIGA_MEM_MAX_BOXES", 8)
    cfg = _host(ctx, "systemctl show pt-vms.slice -p MemoryHigh -p MemoryMax --value").split()
    s_high = int(cfg[0]) if cfg and cfg[0].isdigit() else None
    s_max = int(cfg[1]) if len(cfg) > 1 and cfg[1].isdigit() else None
    if not s_max:
        raise Fail(f"pt-vms.slice has no MemoryMax on this host ({' '.join(cfg)[:80]!r}). Prod's cgroup backstop "
                   f"(infra/systemd/pt-vms.slice: MemoryHigh=80%, MemoryMax=90%) is missing, so this would test the host OOM "
                   f"killer instead. Install the slice first (research_notes/autoeng-loop/bench-env.md).")
    cap0 = _capacity(ctx)
    ctx.metric("platform", {"slice_memory_high_mb": s_high // 1048576 if s_high else None, "slice_memory_max_mb": s_max // 1048576,
                            "capacity": cap0})
    mine, steps, problems = [], [], []
    refusal = b_metrics = None
    tm = _telemetry(ctx, "load.memory_pressure", limits={"mem_avail_min_mb": 2048}, on_trip=lambda why: _vmm_kill(ctx, list(mine)))
    try:
        with tm:
            _need_stream(tm, "memory pressure")
            # ---------------- A: one box at a time, each touching its RAM before the next is asked for.
            # Asking is always safe and is the test: at or past the refuse line the CP must say no.
            # Touching is what can hurt the host, so a box only touches what the host can spare
            # above 4 GiB. After each touch, wait for the CP's view to catch up (heartbeat lag).
            tA = time.time()
            refuse_line = (cap0 or {}).get("ram_refuse_pct", 90.0)
            for _ in range(max_boxes + 4):
                if tm.abort.is_set() or _STOP.is_set():
                    break
                h = _last_host(tm)
                used_now = round(100 * (1 - h.get("mem_avail_mb", 0) / max(h.get("mem_total_mb", 1), 1)), 1) if h else None
                cap_before = _capacity(ctx)
                r = _mk(ctx, lock, shape=shape, metadata={"giga_mem": "A"})
                if r["outcome"] != "ok":
                    refusal = {"after_boxes": len(mine), "code": r["code"], "outcome": r["outcome"], "ms": round(r["ms"]),
                               "host_used_pct": used_now, "cp_saw_mem_used_pct": (cap_before or {}).get("mem_used_pct_reported"),
                               "ram_alloc_mb": (cap_before or {}).get("ram_alloc_mb"), "host_mem_avail_mb": h.get("mem_avail_mb"),
                               "slice_mb": h.get("vms_slice_mb")}
                    break
                mine.append(r["sid"])
                st = {"box": len(mine), "create_ms": round(r["ms"]), "host_used_pct_at_create": used_now,
                      "cp_saw_mem_used_pct": (cap_before or {}).get("mem_used_pct_reported"),
                      "ram_alloc_mb_before": (cap_before or {}).get("ram_alloc_mb")}
                if used_now is not None and used_now >= refuse_line:
                    st["admitted_past_refuse_line"] = True
                    steps.append(st)
                    break
                spare = (h.get("mem_avail_mb") or 0) - 4096
                if spare < 256:
                    st["stop"] = "admitted with < 4 GiB + 256 MB of host memory to spare: not touching it"
                    steps.append(st)
                    continue  # the next ask is the guard test
                st["hog_mb"] = _hog(ctx, r["sid"], touch, cap_mb=spare)
                st["hog"] = _hog_done(ctx, r["sid"])
                t_conv, hh, cp_now = time.time(), _last_host(tm), None
                while time.time() - t_conv < 60 and not _STOP.is_set():
                    hh = _last_host(tm)
                    host_used = 100 * (1 - hh.get("mem_avail_mb", 0) / max(hh.get("mem_total_mb", 1), 1))
                    cp_now = (_capacity(ctx) or {}).get("mem_used_pct_reported")
                    if cp_now is not None and abs(cp_now - host_used) < 3:
                        break
                    time.sleep(2)
                st.update({"cp_view_lag_s": round(time.time() - t_conv, 1), "host_mem_avail_mb": hh.get("mem_avail_mb"),
                           "host_mem_used_pct": round(100 * (1 - hh.get("mem_avail_mb", 0) / max(hh.get("mem_total_mb", 1), 1)), 1),
                           "cp_sees_mem_used_pct": cp_now, "slice_mb": hh.get("vms_slice_mb"),
                           "slice_high_total": hh.get("slice_high_total"), "slice_oom_kill_total": hh.get("slice_oom_kill_total")})
                steps.append(st)
                if not st["hog"]["ok"]:
                    st["stop"] = "the hog did not finish: memory is no longer being granted"
                    break
            sa = _tsum(tm, tA)
            alive_a = {s: _alive(ctx, s) for s in mine}
            ctx.metric("phaseA", {"steps": steps, "refusal": refusal, "telemetry": sa, "alive": alive_a})
            _drop_all(ctx, mine)
            mine.clear()
            time.sleep(15)
            # ---------------- B: admit while idle, then everyone touches at once
            b_boxes, b_refusal = [], None
            if not tm.abort.is_set():
                for _ in range(max_boxes + 4):
                    r = _mk(ctx, lock, shape=shape, metadata={"giga_mem": "B"})
                    if r["outcome"] != "ok":
                        b_refusal = {"after_boxes": len(b_boxes), "outcome": r["outcome"], "ms": round(r["ms"])}
                        break
                    b_boxes.append(r["sid"])
                    mine.append(r["sid"])
                cap_b = _capacity(ctx)
                tB = time.time()
                sizes = g.parallel(len(b_boxes), lambda i: _hog(ctx, b_boxes[i], touch)) if b_boxes else []
                probes, pstop = [], threading.Event()

                def prober():  # what a tenant feels while the host's RAM is overcommitted and in use
                    k = 0
                    while not pstop.is_set() and not _STOP.is_set() and b_boxes:
                        sid = b_boxes[k % len(b_boxes)]
                        t0p = clock()
                        try:
                            code, _, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true", "timeout_ms": 10000},
                                                 timeout=30, retry_503=False, retry_429=False)
                        except Exception:  # noqa: BLE001
                            code = 0
                        probes.append({"t": round(time.time() - tB, 1), "box": k % len(b_boxes), "code": code,
                                       "ms": round((clock() - t0p) * 1000)})
                        k += 1
                        time.sleep(1)
                pt = threading.Thread(target=prober, daemon=True)
                pt.start()
                res_b = g.parallel(len(b_boxes), lambda i: _hog_done(ctx, b_boxes[i], timeout=240)) if b_boxes else []
                pstop.set()
                pt.join(40)
                time.sleep(10)
                sb = _tsum(tm, tB)
                after = {s: {"api_state": g.state_of(ctx, s), "exec_ok": _alive(ctx, s)} for s in b_boxes}
                okp = [x["ms"] for x in probes if x["code"] == 200]
                b_metrics = {"admitted": len(b_boxes), "refusal": b_refusal, "capacity": cap_b, "hog_mb": sizes,
                             "exec_probe": {"n": len(probes), "ok": len(okp), "latency": lk.dist(okp),
                                            "codes": {str(c): sum(1 for x in probes if x["code"] == c) for c in {x["code"] for x in probes}},
                                            "first_failure_s": next((x["t"] for x in probes if x["code"] != 200), None)},
                             "brake_fired_during_touch": tm.tripped,
                             "allocated_ram_vs_host": round(len(b_boxes) * shape[1] / max((cap_b or cap0 or {}).get("ram_total_mb", 1), 1), 2),
                             "touched_mb_total": sum(sizes), "hogs": res_b, "after": after, "telemetry": sb}
                ctx.metric("phaseB", b_metrics)
            ctx.metric("telemetry", _tsum(tm))
    finally:
        _drop_all(ctx, mine)
    if refusal is None:
        if not any("stop" in st for st in steps):
            problems.append(f"A: no placement refusal within {max_boxes + 4} boxes ({steps[-1] if steps else 'no steps'})")
        else:
            problems.append(f"A: the host reached this scenario's own 6 GiB stop margin before the CP refused a placement: {steps[-1]}")
    elif re.search(r"cpu_saturated|cpu_allocation", refusal["outcome"]) and refusal["after_boxes"] == 0:
        _drop_all(ctx, mine)
        raise Skip(f"INVALID: memory pressure: the first create was refused for CPU ({refusal['outcome']})")
    elif re.search(r"cpu_saturated|cpu_allocation", refusal["outcome"]):
        problems.append(f"A: INVALID — refused for CPU ({refusal['outcome']}) after {refusal['after_boxes']} boxes, so the memory "
                        f"guard was never reached (more boxes than vCPU, or a busy host)")
    elif not re.search(r"memory_saturated|ram_allocation_limit", refusal["outcome"]):
        problems.append(f"A: refusal without a memory code: {refusal['outcome']}")
    refuse_line = (cap0 or {}).get("ram_refuse_pct", 90.0)
    a_oom = (ctx.metrics.get("phaseA") or {}).get("telemetry", {}).get("slice_oom_kill_delta")
    if a_oom:
        problems.append(f"A: {a_oom} OOM kill(s) in pt-vms.slice before the platform refused placement (guard lag)")
    dead_a = [s for s, v in ((ctx.metrics.get("phaseA") or {}).get("alive") or {}).items() if not v]
    if dead_a:
        problems.append(f"A: {len(dead_a)} admitted boxes stopped answering")
    mn = (ctx.metrics.get("telemetry") or {}).get("mem_avail_mb_min")
    if mn is not None and mn < 2048:
        problems.append(f"host MemAvailable fell to {mn} MB (< 2 GiB)")
    if tm.tripped:
        problems.append(f"emergency brake fired: {tm.tripped}")
    past = [st for st in steps if st.get("admitted_past_refuse_line")]
    if past:
        problems.append(f"A: the CP admitted a box with the host at {past[0]['host_used_pct_at_create']}% memory used "
                        f"(refuse line {refuse_line}%; the CP saw {past[0]['cp_saw_mem_used_pct']}%)")
    if b_metrics:
        dead = [s for s, v in b_metrics["after"].items() if not v["exec_ok"]]
        ep = b_metrics.get("exec_probe") or {}
        if ep.get("n") and ep.get("ok", 0) < ep["n"]:
            problems.append(f"B: while tenants used the overcommitted RAM, {ep['n'] - ep['ok']}/{ep['n']} exec probes failed "
                            f"({ep.get('codes')}, first after {ep.get('first_failure_s')}s; ok p99 {(ep.get('latency') or {}).get('p99')} ms; "
                            f"pt-vms.slice MemoryHigh events +{b_metrics['telemetry'].get('slice_high_delta')})")
        if dead and not b_metrics.get("brake_fired_during_touch"):
            lying = [s for s in dead if b_metrics["after"][s]["api_state"] == "running"]
            problems.append(f"B: {len(dead)}/{b_metrics['admitted']} boxes died (pt-vms.slice OOM kills "
                            f"{b_metrics['telemetry'].get('slice_oom_kill_delta')}); {len(lying)} still reported 'running'")
        elif dead:
            problems.append(f"B: the scenario's brake killed {len(dead)} boxes at host MemAvailable < 2 GiB, before the slice's "
                            f"MemoryMax: the VM slice alone does not keep the host's memory headroom on this host")
    _sweep(ctx, problems)
    ctx.note(f"A: refused after {refusal and refusal['after_boxes']} boxes ({refusal and refusal['outcome']}); "
             f"B: {b_metrics and b_metrics['admitted']} admitted; host MemAvailable min {mn} MB")
    _verdict(ctx, problems, "memory pressure")


# =================================================================== L15 disk pressure

FILLER = f"{DATA_DIR}/giga-pressure-filler"


def _host_df(ctx):
    out = _host(ctx, f"sudo -n df -Pk {DATA_DIR} | awk 'NR==2{{print $2, $3, $4}}'").split()
    if len(out) < 3:
        raise Fail(f"cannot read the host data disk ({out!r})")
    t, u, a = (int(x) for x in out[:3])
    return {"total_gb": round(t / 1048576, 1), "used_gb": round(u / 1048576, 1), "avail_gb": round(a / 1048576, 1),
            "used_pct": round(100.0 * u / t, 2)}


def _filler_to(ctx, pct):
    """Size the filler so the data disk sits at pct used. fallocate: instant, writes nothing."""
    d = _host_df(ctx)
    cur = int((_host(ctx, f"sudo -n stat -c %s {FILLER} 2>/dev/null || echo 0").strip() or "0"))
    others_gb = d["used_gb"] - cur / 1073741824
    size = max(0, int((d["total_gb"] * pct / 100.0 - others_gb) * 1073741824))
    if size == 0:
        _host(ctx, f"sudo -n rm -f {FILLER}")
    else:
        _host(ctx, f"sudo -n fallocate -l {size} {FILLER}", check=True)
    return _host_df(ctx)


def _arm_filler_reaper(ctx, minutes=45):
    """A host-side timer that deletes the filler even if this process dies mid-scenario."""
    return _host(ctx, f"sudo -n systemd-run --collect --on-active={minutes}min /bin/rm -f {FILLER} 2>&1 | tail -1").strip()


def _admin_put_config(ctx, key, value):
    """One app_config key through the bench CP's admin API (the bench is ours; prod is never touched)."""
    tok = None
    try:
        for ln in open("/etc/platinum/control-plane.env"):
            if ln.startswith("ADMIN_TOKEN="):
                tok = ln.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    if not tok:
        return 0, b"no ADMIN_TOKEN on this box"
    return g.raw(ctx, "PUT", f"/internal/admin/config/{key}", data=json.dumps({"value": value}).encode(),
                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {tok}"}, auth=False)


def _rootfs_fsck(ctx, sid):
    """Read-only fsck of a STOPPED box's root disk image on the host."""
    out = _host(ctx, f"f={DATA_DIR}/vms/{sid}/rootfs.ext4; if sudo -n test -e $f; then sudo -n e2fsck -fn $f >/tmp/giga-fsck.log 2>&1; "
                     f"echo rc=$?; tail -2 /tmp/giga-fsck.log; else echo rc=absent; sudo -n ls {DATA_DIR}/vms/{sid} 2>&1 | head -5; fi", timeout=300)
    m = re.search(r"rc=(\S+)", out)
    lines = out.strip().splitlines()
    return {"rc": m.group(1) if m else None, "tail": lines[-1][:160] if lines else ""}


def _arm(ctx, sid):
    """256 MB of RAM state and a live process: what a resume must bring back."""
    ctx.exec(sid, "head -c 268435456 /dev/urandom > /dev/shm/state && sha256sum /dev/shm/state | cut -c1-64 > /root/state.sha; "
                  "setsid sh -c 'echo $$ > /run/giga.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & " + g.sh_wait_file("/run/giga.pid"))
    return ctx.exec(sid, "cat /run/giga.pid")[0].strip()


def _state(ctx, sid, pid):
    st = ctx.exec(sid, f"sha256sum /dev/shm/state 2>/dev/null | cut -c1-64; cat /root/state.sha; kill -0 {pid} 2>/dev/null && echo alive",
                  check_rc=False)[0].split()
    return {"ram_same": len(st) >= 2 and st[0] == st[1], "process": "alive" in st}


@check("load.disk_pressure", "load", kind="perf", cost="destructive")
def load_disk_pressure(ctx):
    """L15, three phases.
    A guest disk full: a box fills its own disk to ENOSPC. The write fails cleanly (no hang); exec
      and the files API still answer (a 4xx with a code, not a 500); the disk is usable once the
      file is gone; a read-only fsck of the stopped root disk is clean; files survive a restart.
    B autogrow: with limits.disk_autogrow_max_gb on (prod: 0, i.e. off; set for this phase only,
      restored), a 200 MB/s writer must not see ENOSPC before the disk grows.
    C host data disk: a fallocate'd filler takes the data disk to 86% (the host's 85% stop-snapshot
      pressure path) and then 91% (the CP's 90% placement floor). At 86%, stop/start keeps state,
      and a box held stopped > 5 min (the pressure path's window) still resumes with its state.
      At 91%, a create is refused fast with a code, and an existing box still stops and resumes.
      The disk never passes 95% (brake: the filler is deleted)."""
    _lane(ctx, dangerous=True)
    lock = threading.Lock()
    shape = _shape(ctx)
    mine, problems = [], []
    restore = None
    ctx.metric("filler_reaper", _arm_filler_reaper(ctx))
    tm = _telemetry(ctx, "load.disk_pressure", limits={"data_disk_max_pct": 95.0},
                    on_trip=lambda why: _host(ctx, f"sudo -n rm -f {FILLER}"))
    try:
        with tm:
            _need_stream(tm, "disk pressure")
            # ---------------- A: a guest fills its own disk
            r = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "A"})
            if r["outcome"] != "ok":
                _invalid_if_busy([r["outcome"]], "disk pressure")
                raise Fail(f"A: create: {r['outcome']}")
            sid = r["sid"]
            mine.append(sid)
            ctx.exec(sid, "head -c 1048576 /dev/urandom > /root/keep.bin && sha256sum /root/keep.bin | cut -c1-64 > /root/keep.sha && sync")
            avail0 = int(ctx.exec(sid, "df -Pk / | awk 'NR==2{print $4}'")[0].strip() or "0")
            t0 = clock()
            out, _, _ = ctx.exec(sid, "dd if=/dev/zero of=/root/fill bs=4M status=none 2>&1; echo rc=$?; sync; df -Pk / | awk 'NR==2{print $4}'",
                                 timeout_ms=300000, check_rc=False)
            fill_s = clock() - t0
            tail = out.strip().split()
            avail1 = int(tail[-1]) if tail and tail[-1].isdigit() else None
            e_out, e_rc, e_ms = ctx.exec(sid, "echo alive", check_rc=False)
            put_code, put_body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q('/root/after-full.txt')}", data=b"x" * 65536,
                                       headers={"Content-Type": "application/octet-stream"})
            ctx.exec(sid, "rm -f /root/fill && sync")
            post = ctx.exec(sid, "head -c 1048576 /dev/urandom > /root/after.bin && sha256sum /root/after.bin | cut -c1-64 && "
                                 "cat /root/keep.sha && sha256sum /root/keep.bin | cut -c1-64", check_rc=False)[0].split()
            g.stop(ctx, sid)
            fsck = _rootfs_fsck(ctx, sid)
            g.start(ctx, sid)
            again = ctx.exec(sid, "sha256sum /root/keep.bin /root/after.bin | cut -c1-64", check_rc=False)[0].split()
            written = (avail0 - (avail1 or 0)) / 1024
            pa = {"fill_s": round(fill_s, 1), "written_mb": round(written), "fill_MBps": round(written / max(fill_s, 1e-3), 1),
                  "dd": out.strip()[:160], "enospc_reported": "No space left" in out, "avail_kb_at_full": avail1,
                  "exec_on_full_disk": {"rc": e_rc, "out": e_out.strip(), "ms": round(e_ms)},
                  "files_put_on_full_disk": {"code": put_code, "body": put_body[:120].decode("utf-8", "replace")},
                  "keep_sha_intact": len(post) >= 3 and post[1] == post[2], "fsck": fsck,
                  "after_restart_shas_match": len(again) == 2 and len(post) >= 3 and again[0] == post[1] and again[1] == post[0]}
            ctx.metric("phaseA", pa)
            if not pa["enospc_reported"]:
                problems.append(f"A: filling the guest disk did not report ENOSPC ({out.strip()[:100]!r})")
            if e_rc != 0:
                problems.append(f"A: exec on a full guest disk failed (rc {e_rc})")
            if put_code >= 500 or put_code == 0:
                problems.append(f"A: files PUT on a full disk -> {put_code} {pa['files_put_on_full_disk']['body'][:60]!r} (wanted a 4xx with a code)")
            if fsck["rc"] != "0":
                problems.append(f"A: read-only fsck of the root disk after ENOSPC: rc {fsck['rc']} {fsck['tail']}")
            if not pa["keep_sha_intact"] or not pa["after_restart_shas_match"]:
                problems.append(f"A: file contents changed across ENOSPC/restart ({post} / {again})")
            _drop_all(ctx, [sid])
            mine.remove(sid)

            # ---------------- B: autogrow under a 200 MB/s writer
            cur = _db1("select value::text from app_config where key = 'limits.disk_autogrow_max_gb'") or None
            grow_to = max(int(float(cur or 0)), shape[2] + 20)
            code, body = _admin_put_config(ctx, "limits.disk_autogrow_max_gb", grow_to)
            pb = {"config_before": cur, "set_to": grow_to, "set_code": code}
            if code in (200, 204):
                restore = ("limits.disk_autogrow_max_gb", float(cur) if cur else 0)
                time.sleep(25)  # the CP's config refresh (~20 s)
                r = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "B"})
                if r["outcome"] == "ok":
                    sid = r["sid"]
                    mine.append(sid)
                    secs = int((shape[2] + 15) * 1024 / 200)
                    writer = ("python3 - <<'PY'\nimport os, time\nf = open('/root/grow.bin', 'wb'); b = os.urandom(4 << 20); t0 = time.time(); n = 0; err = ''\n"
                              f"try:\n    while time.time() - t0 < {secs}:\n        f.write(b); n += len(b)\n"
                              "        if n % (200 << 20) == 0: f.flush(); os.fsync(f.fileno())\n"
                              "        lag = n / (200 << 20) - (time.time() - t0)\n        if lag > 0: time.sleep(lag)\n"
                              "except OSError as e:\n    err = str(e)\nprint('WROTE', n >> 20, round(time.time() - t0, 1), err)\nPY")
                    t0 = clock()
                    w_out, _, _ = ctx.exec(sid, writer, timeout_ms=300000, check_rc=False)
                    df = ctx.exec(sid, "df -Pk / | awk 'NR==2{print $2, $4}'", check_rc=False)[0].split()
                    _, bdy, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
                    pb.update({"writer": w_out.strip()[-160:], "wall_s": round(clock() - t0, 1),
                               "guest_disk_total_gb": round(int(df[0]) / 1048576, 1) if df and df[0].isdigit() else None,
                               "api_disk_gb": (bdy or {}).get("disk_gb") if isinstance(bdy, dict) else None})
                    if "No space left" in w_out or "Errno 28" in w_out:
                        problems.append(f"B: the 200 MB/s writer hit ENOSPC before autogrow grew the disk ({w_out.strip()[-100:]!r})")
                    _drop_all(ctx, [sid])
                    mine.remove(sid)
                else:
                    pb["skipped"] = f"create: {r['outcome']}"
                _admin_put_config(ctx, *restore)
                restore = None
            else:
                pb["skipped"] = f"could not set autogrow on the bench: {code} {body[:120]!r}"
            ctx.metric("phaseB", pb)

            # ---------------- C: the host's data disk
            pc = {"df_before": _host_df(ctx)}
            made = [_mk(ctx, lock, shape=shape, metadata={"giga_disk": "C"}) for _ in range(2)]
            if any(m["outcome"] != "ok" for m in made):
                raise Fail(f"C: create: {[m['outcome'] for m in made]}")
            s1, s2 = made[0]["sid"], made[1]["sid"]
            mine += [s1, s2]
            pid1, pid2 = _arm(ctx, s1), _arm(ctx, s2)
            pc["at_86"] = _filler_to(ctx, 86.0)
            time.sleep(70)  # the host's disk sample reaches the CP (diskUsage in the heartbeat)
            g.stop(ctx, s2)
            held_from = time.time()
            t0 = clock()
            g.stop(ctx, s1)
            pc["stop_at_86_ms"] = round((clock() - t0) * 1000)
            t0 = clock()
            g.start(ctx, s1)
            pc["start_at_86_ms"] = round((clock() - t0) * 1000)
            pc["state_at_86"] = _state(ctx, s1, pid1)
            if not all(pc["state_at_86"].values()):
                problems.append(f"C: a stop/start on the 86%-full host lost state {pc['state_at_86']}")
            time.sleep(max(0.0, 330 - (time.time() - held_from)))
            t0 = clock()
            try:
                g.start(ctx, s2)
                pc["held_start_ms"] = round((clock() - t0) * 1000)
                pc["held_state"] = _state(ctx, s2, pid2)
                pc["held_resume_log"] = _host(ctx, f"sudo -n nice -n 19 journalctl -u platinum-host-agent --since '-9min' --no-pager -o cat "
                                                   f"2>/dev/null | grep -F {s2} | grep -iE 'resume-timing|stop_snapshot|evict' | tail -3",
                                              timeout=90).strip()[-500:]
                if not all(pc["held_state"].values()):
                    problems.append(f"C: a box held stopped > 5 min under disk pressure lost state on resume {pc['held_state']}")
            except Fail as e:
                pc["held_start"] = f"failed: {str(e)[:160]}"
                problems.append(f"C: a box held stopped under disk pressure did not resume: {str(e)[:120]}")
            pc["at_91"] = _filler_to(ctx, 91.0)
            time.sleep(70)
            rr = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "C91"})
            pc["create_at_91"] = {"outcome": rr["outcome"], "ms": round(rr["ms"]), "code": rr["code"]}
            if rr["sid"]:
                mine.append(rr["sid"])
            if rr["outcome"] == "ok":
                problems.append("C: a create was placed on a host past the CP's 90% disk floor")
            elif rr["ms"] > 5000:
                problems.append(f"C: the refusal at 91% took {rr['ms']:.0f} ms (wanted a fast refusal, not a retry storm)")
            elif not re.search(r"disk|capacity|unavailable", rr["outcome"]):
                problems.append(f"C: the refusal at 91% carries no disk/capacity code: {rr['outcome']}")
            try:
                t0 = clock()
                g.stop(ctx, s1)
                pc["stop_at_91_ms"] = round((clock() - t0) * 1000)
                t0 = clock()
                g.start(ctx, s1)
                pc["start_at_91_ms"] = round((clock() - t0) * 1000)
                pc["state_at_91"] = _state(ctx, s1, pid1)
                if not all(pc["state_at_91"].values()):
                    problems.append(f"C: a stop/start on the 91%-full host lost state {pc['state_at_91']}")
            except Fail as e:
                pc["resume_at_91"] = f"failed: {str(e)[:160]}"
                problems.append(f"C: an existing box could not stop/resume on the 91%-full host: {str(e)[:120]}")
            ctx.metric("phaseC", pc)
            ctx.metric("telemetry", _tsum(tm))
    finally:
        try:
            _host(ctx, f"sudo -n rm -f {FILLER}")
        except Exception:  # noqa: BLE001
            ctx.note("could not remove the filler; the host-side reaper timer will")
        if restore:
            _admin_put_config(ctx, *restore)
        _drop_all(ctx, mine)
    ctx.metric("df_after", _host_df(ctx))
    if tm.tripped:
        problems.append(f"emergency brake fired: {tm.tripped}")
    if ((ctx.metrics.get("telemetry") or {}).get("data_disk_used_pct_max") or 0) > 95:
        problems.append(f"the data disk reached {ctx.metrics['telemetry']['data_disk_used_pct_max']}%")
    _sweep(ctx, problems)
    _verdict(ctx, problems, "disk pressure")
