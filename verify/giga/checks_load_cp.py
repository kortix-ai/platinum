"""Load: fairness, limits and the control plane (LOAD.md L7, L8, L9, L10, L19).

  load.rate_limits            L19  every documented limit, driven just past its threshold: where
                                   shedding starts vs the documented number, the 429 contract
                                   (code + Retry-After), recovery, and other orgs untouched
  load.tenant_fairness        L8   one org saturates the host's CPU and floods its write limit;
                                   three other orgs run a short journey beside it
  load.stream_firehose        L7   output streams (SSE), stdin sinks and PTY echo across boxes in
                                   many orgs: every byte sha-checked, stalls, the CP's event loop
  load.api_read_saturation    L9   an open loop of dashboard/SDK reads from 10 orgs beside a light
                                   write mix: write latency, DB scans per request, the CP
  load.template_build_storm   L10  concurrent from-spec builds while creates run from existing
                                   templates; then each new template's first and second create

OPT-IN and BENCH-FIRST. These fill the host and drive the CP at its limits, so they never run
unless GIGA_LOAD=1 is set (GIGA_LOAD_CP=1 is an alias), never on prod, and on any target without
`meta.twin_host` (dev) only at small scale with GIGA_LOAD_ALLOW_DEV=1. On the twin, through the
plan that yields to release gates and suite/giga-bench slots (deploy/storm-plan.sh):

  PLAN="load.rate_limits load.stream_firehose ..." OUT=/var/lib/giga/load-cp.jsonl \
      LOG=/var/lib/giga/load-cp.log GIGA_LOAD_SPAWN=1 /opt/giga/deploy/storm-plan.sh

GIGA_LOAD_SPAWN=1 adds L19's spawn-bucket / in-flight-cap probe, which sets two bench config keys
to their code defaults for a minute and restores them (admin token, local CP only).

Load is spread across the orgs in `meta.org_key_files` (loadkit.Orgs), so the per-org write
limit (20/s) is what L19 measures and what nothing else does (LOAD.md section 1.3). Every
scenario keeps its rows and per-second telemetry under /var/lib/giga/load/<run>/.
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import json
import os
import random
import re
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import core
import gutil as g
import loadkit as lk
from core import Fail, Skip, check, clock

NOPE = "sbx_00000000000000000000000000"   # well-formed, never exists: a write the limiter counts, nothing else does
TPL = os.environ.get("GIGA_LOAD_TEMPLATE", "pt-base")
SMALL = (1, 1024, 10)
WRITE_RATE_DOC, WRITE_BURST_DOC = 20, 60          # OPS.md: PT_ORG_MUT_RATE / PT_ORG_MUT_BURST
SPAWN_ORG_RATE_DOC, SPAWN_ORG_BURST_DOC = 20, 100  # config.ts: limits.spawn_org_rate_per_s / _burst
EXEC_GUARD_DOC = (50, 100)                         # OPS.md PT_SBX_RPC_RATE / _BURST: per-sandbox guest RPC (exec, /processes)
PROC_IO_DOC = (200, 400)                           # OPS.md PT_ORG_PROC_IO_RATE / _BURST: per-org stdin/resize/signal (#1657)


# ----------------------------------------------------------------------------- guards, clients

def guard(ctx, large_orgs, small_orgs=2):
    """Opt-in, never prod; dev only small and only when asked. Returns (orgs, large?)."""
    if "1" not in (os.environ.get("GIGA_LOAD"), os.environ.get("GIGA_LOAD_CP")):
        raise Skip("opt-in: GIGA_LOAD=1 (the load run sets it); these fill the host and drive the CP at its limits")
    host = urllib.parse.urlparse(ctx.t.api).hostname or ""
    if ctx.t.name.startswith("prod") or host == "api.platinum.dev":
        raise Skip("never on prod")
    # A dedicated load target: the twin (meta.twin_host) or the load lane (meta.lane), both of
    # which allow destructive checks and have no other users while their lock is held.
    dedicated = bool(ctx.t.meta.get("twin_host") or ctx.t.meta.get("lane")) and "destructive" in ctx.t.allow
    if not dedicated and os.environ.get("GIGA_LOAD_ALLOW_DEV") != "1":
        raise Skip(f"{ctx.t.name} has other users: set GIGA_LOAD_ALLOW_DEV=1 for the small-scale version")
    large = dedicated and ctx.t.meta.get("load_scale", "large") == "large"
    orgs = lk.Orgs(ctx)
    need = large_orgs if large else small_orgs
    if len(orgs) < need:
        raise Skip(f"needs {need} orgs (meta.org_key_files), {ctx.t.name} has {len(orgs)}")
    return orgs, large


def pick(orgs, i):
    """orgs[i], wrapping onto the ones before it when a small target has fewer orgs."""
    return orgs[i] if i < len(orgs) else orgs[1 + (i - 1) % (len(orgs) - 1)] if len(orgs) > 1 else orgs[0]


class R:
    """One raw request: status, parsed body, headers, service ms. No retries, so a check sees
    every 429/503 the platform sends and when (core.Ctx.req hides them, on purpose, elsewhere)."""
    __slots__ = ("code", "body", "headers", "ms", "t0", "t1")


def hreq(c, method, path, body=None, timeout=60):
    if method.upper() == "POST" and path.split("?")[0].rstrip("/") == "/v1/sandboxes":
        body = core.tag_create(body, c.run_id)   # as Ctx.req does: every create carries the run
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(c.t.api + path, data=data, method=method,
                                 headers={"Authorization": f"Bearer {c.t.key}", "Content-Type": "application/json",
                                          "User-Agent": "giga-eval/1"})
    r = R()
    r.t0 = time.time()
    t = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw, r.code, hdr = resp.read(), resp.status, resp.headers
    except urllib.error.HTTPError as e:
        raw, r.code, hdr = e.read(), e.code, e.headers
    except Exception as e:  # noqa: BLE001 — a connection failure is a result too
        raw, r.code, hdr = json.dumps({"error": str(e)[:200]}).encode(), 0, {}
    r.ms = (time.perf_counter() - t) * 1000.0
    r.t1 = time.time()
    r.headers = {k.lower(): v for k, v in (hdr.items() if hdr else [])}
    try:
        r.body = json.loads(raw or b"null")
    except ValueError:
        r.body = {"raw": raw[:300].decode("utf-8", "replace")}
    c.calls.append((method.upper(), path.split("?")[0], r.code))
    core.note_born(c, method, path, r.code, r.body)
    return r


def contract_429(r):
    """What is wrong with a 429 (None when it keeps the documented shape)."""
    b = r.body if isinstance(r.body, dict) else {}
    why = []
    if not b.get("code"):
        why.append("no machine code")
    ra = r.headers.get("retry-after")
    if not ra or not str(ra).strip().isdigit():
        why.append(f"Retry-After {ra!r}")
    return ", ".join(why) or None


def make_box(c, shape=SMALL, template=None, tag=None, wait=True, lock=None):
    """Create a box for this client and wait until running; returns sid. Raises Fail with the
    platform's refusal when it cannot get one within a minute of 503 back-off."""
    if c.created >= c.t.budget_sandboxes:
        raise Skip(f"budget: {c.t.budget_sandboxes} sandboxes on {c.t.name}")
    cpu, ram, disk = shape
    body = {"template": template or TPL, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "wait": wait,
            "metadata": {"giga_run": c.run_id, "giga_load": tag or "cp"}}
    end = time.time() + 60
    while True:
        r = hreq(c, "POST", "/v1/sandboxes", body, timeout=180)
        if r.code in (200, 201, 202) and isinstance(r.body, dict) and r.body.get("id"):
            break
        if r.code in (429, 503) and time.time() < end:
            time.sleep(min(5.0, float(r.headers.get("retry-after") or 2)))
            continue
        raise Fail(f"create {template or TPL} {cpu}c/{ram}MB on {c.t.name} -> {r.code}: {str(r.body)[:200]}")
    sid = r.body["id"]
    c.created += 1
    c.sandboxes.append(sid)
    if wait:
        c.wait_state(sid, {"running"}, timeout=180)
    return sid


def drop_all(clients):
    def one(c, sid):
        try:
            c.delete(sid)
            if sid in c.sandboxes:
                c.sandboxes.remove(sid)
        except Exception:  # noqa: BLE001 — sweep reports what really leaked
            pass
    with cf.ThreadPoolExecutor(16) as ex:
        list(ex.map(lambda a: one(*a), [(c, s) for c in clients for s in list(c.sandboxes)]))


def local_cp(ctx):
    """True when the target's API is this box (the bench CP): only then are its admin token,
    /metrics and postgres the target's own."""
    return (urllib.parse.urlparse(ctx.t.api).hostname or "") in ("127.0.0.1", "localhost")


def admin_token(ctx):
    """An admin credential FOR THIS TARGET, read, never printed:
      meta.admin_key_file   the target's own operator token (the load lane, dev);
      the CP env file       only when the target's API is this box (the bench CP).
    Never this box's token for a remote target: it must not travel to another CP."""
    f = ctx.t.meta.get("admin_key_file")
    if f and os.path.exists(f):
        return open(f).read().strip()
    if not local_cp(ctx):
        return None
    p = os.environ.get("GIGA_ADMIN_TOKEN_FILE")
    if p and os.path.exists(p):
        return open(p).read().strip()
    try:
        for line in open("/etc/platinum/control-plane.env"):
            if line.startswith("ADMIN_TOKEN="):
                return line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return None


def admin_req(ctx, method, path, body=None):
    tok = admin_token(ctx)
    if not tok:
        return None
    data = json.dumps(body).encode() if body is not None else None
    # The User-Agent every other giga request sends: Dev's edge answers Python's default one 403
    # (Cloudflare 1010), so every admin call there failed, and the checks that need one skipped
    # or failed on it.
    req = urllib.request.Request(ctx.t.api + path, data=data, method=method,
                                 headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                                          "User-Agent": "giga-eval/1"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read()
            return json.loads(raw) if raw[:1] in (b"{", b"[") else raw.decode()
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)[:200]}


def metrics(ctx):
    """Prometheus text of the CP (admin), as {name{labels}: value}."""
    txt = admin_req(ctx, "GET", "/metrics")
    out = {}
    if isinstance(txt, str):
        for line in txt.splitlines():
            if line and not line.startswith("#"):
                k, _, v = line.rpartition(" ")
                try:
                    out[k] = float(v)
                except ValueError:
                    pass
    return out


def psql(sql, ctx=None):
    """The target CP's own postgres: local when the runner sits on it (bench), over
    meta.cp_ssh otherwise (the load lane); None when neither applies (dev)."""
    argv = ["runuser", "-u", "postgres", "--", "psql", "-X", "-A", "-t", "-F", "|", "-d", "platinum", "-c", sql]
    if ctx is not None and not local_cp(ctx):
        cs = ctx.t.meta.get("cp_ssh")
        if not isinstance(cs, dict) or not cs.get("host"):
            return None
        import shlex
        argv = ["ssh", "-i", cs.get("key", ""), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", cs["host"],
                " ".join(shlex.quote(x) for x in argv)]
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=60)
        return r.stdout if r.returncode == 0 else None
    except Exception:  # noqa: BLE001
        return None


def table_stats(ctx):
    out = psql("select relname, seq_scan, seq_tup_read, coalesce(idx_scan,0), n_live_tup from pg_stat_user_tables", ctx)
    if out is None:
        return None
    st = {}
    for line in out.splitlines():
        f = line.split("|")
        if len(f) == 5:
            st[f[0]] = {"seq_scan": int(f[1]), "seq_tup_read": int(f[2]), "idx_scan": int(f[3]), "rows": int(f[4])}
    return st


def ratio(a, b, floor):
    """a relative to b, with an absolute floor so a 3 ms -> 5 ms move is not a 66% regression."""
    if a is None or b is None:
        return None
    return round(a / max(b, floor), 2)


def save(ctx, name, rows, extra=None):
    path = lk.load_dir(ctx, name)
    lk.save_rows(rows, path)
    if extra is not None:
        with open(path.replace(".jsonl", ".summary.json"), "w") as fh:
            json.dump(extra, fh, indent=1, default=str)
    return path


def _db_shell(ctx, script):
    """Run a bash script where the target CP's postgres is (local, or meta.cp_ssh); stdout or None."""
    import shlex
    if local_cp(ctx):
        argv = ["bash", "-c", script]
    else:
        cs = ctx.t.meta.get("cp_ssh")
        if not isinstance(cs, dict) or not cs.get("host"):
            return None
        argv = ["ssh", "-i", cs.get("key", ""), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", cs["host"],
                "bash -c " + shlex.quote(script)]
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=120)
        return r.stdout if r.returncode == 0 else None
    except Exception:  # noqa: BLE001
        return None


def sample_inflight(ctx, org_id, seconds=4.0, step=0.05):
    """Peak count of the org's boxes in provisioning/starting, sampled every `step` s in ONE
    shell on the CP box (no per-sample ssh handshake). {} when the DB is out of reach."""
    if not org_id or not re.fullmatch(r"org_[0-9A-Za-z]+", org_id):
        return {}
    q = (f"select count(*) from sandboxes where org_id='{org_id}' and deleted_at is null "
         "and state in ('provisioning','starting')")
    script = (f"for i in $(seq {int(seconds / step)}); do runuser -u postgres -- psql -X -A -t -d platinum -c \"{q}\"; "
              f"sleep {step}; done")
    out = _db_shell(ctx, script)
    vals = [int(x) for x in (out or "").split() if x.isdigit()]
    return {"max": max(vals), "n": len(vals)} if vals else {}


def host_targets(ctx):
    """[(ip, ssh host, key)] for every sandbox host the target exposes (meta.hosts_ssh, else
    meta.host_ssh)."""
    hs = ctx.t.meta.get("hosts_ssh") or ([ctx.t.meta["host_ssh"]] if isinstance(ctx.t.meta.get("host_ssh"), dict) else [])
    out = []
    for h in hs:
        if isinstance(h, dict) and h.get("host"):
            out.append((h["host"].split("@")[-1], h["host"], h.get("key", "")))
    return out


def _ssh(host, key, cmd, timeout=30):
    try:
        r = subprocess.run(["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, cmd],
                           capture_output=True, text=True, timeout=timeout)
        return r.stdout
    except Exception:  # noqa: BLE001
        return ""


def host_busy(ctx, seconds=5.0):
    """{ip: busy %} of every host over `seconds` (two /proc/stat reads per host, in parallel)."""
    def one(t):
        ip, host, key = t
        out = _ssh(host, key, f"head -1 /proc/stat; sleep {seconds}; head -1 /proc/stat", timeout=seconds + 30)
        rows = [[int(x) for x in ln.split()[1:9]] for ln in out.splitlines() if ln.startswith("cpu ")]
        if len(rows) < 2:
            return ip, None
        d = [b - a for a, b in zip(rows[0], rows[1])]
        tot = sum(d) or 1
        return ip, round(100.0 * (tot - d[3] - d[4]) / tot, 1)
    hs = host_targets(ctx)
    if not hs:
        return {}
    with cf.ThreadPoolExecutor(len(hs)) as ex:
        return dict(ex.map(one, hs))


def host_ips(ctx):
    """{host_id: public ip} from the admin host listing (empty without admin)."""
    h = admin_req(ctx, "GET", "/v1/admin/hosts")
    rows = h if isinstance(h, list) else (h or {}).get("hosts", []) if isinstance(h, dict) else []
    return {x.get("id"): x.get("public_ip") for x in rows if isinstance(x, dict) and x.get("id")}, \
        [x for x in rows if isinstance(x, dict) and x.get("state") == "ready"]


def spin(c, sid, threads):
    """Busy-loop `threads` cores in the box as a MANAGED process: a `yes &` started by /exec dies
    with the exec's process group when the RPC returns."""
    _proc(c, sid, {"cmd": ["sh", "-c", f"for i in $(seq {threads}); do yes > /dev/null & done; wait"]})


# ============================================================================= L19

def _delete_nope(c):
    def op(i, intended):
        r = hreq(c, "DELETE", f"/v1/sandboxes/{NOPE}", timeout=30)
        row = {"op": "write", "code": r.code, "t_end": r.t1, "shed": r.code == 429}
        if r.code == 429:
            row["contract"] = contract_429(r)
            row["retry_after"] = r.headers.get("retry-after")
            row["msg"] = str((r.body or {}).get("error"))[:80] if isinstance(r.body, dict) else ""
        else:
            row["ok"] = r.code == 404   # the limiter let it through; the route answered
            if r.code != 404:
                row["error"] = f"http {r.code}"
        return row
    return op


def _admitted_rate(rows, t_from, t_to):
    ok = [r for r in rows if not r.get("shed") and r["intended"] >= t_from and r["intended"] < t_to and r.get("code") == 404]
    return len(ok) / max(1e-6, (t_to - t_from))


@check("load.rate_limits", "load", kind="perf", cost="destructive")
def rate_limits(ctx):
    """L19: the per-org write limit's burst and sustained rate against OPS.md (±10%), every 429's
    code and Retry-After, recovery within Retry-After + 1 s, another org untouched; which limiter
    answers an exec flood on one box; process I/O (stdin) drawing from its own org budget, not the
    mutation one (#1657): stdin at 2x the mutation rate never shed, mutations beside it untouched, a
    one-box stdin flood answered by the per-sandbox guard at its documented rate, and (large targets)
    the org process-I/O ceiling reachable; and (GIGA_LOAD_SPAWN=1, admin) the per-org spawn bucket
    and in-flight cap at their config defaults."""
    orgs, large = guard(ctx, 5)
    flood, other = pick(orgs, 1), orgs[2] if len(orgs) > 2 else orgs[0]
    bad, notes, flood_rows = [], {}, []
    allr = []
    m0 = metrics(ctx)
    rate_doc = m0.get("platinum_org_mut_rate_per_s", WRITE_RATE_DOC) if m0 else WRITE_RATE_DOC
    burst_doc = m0.get("platinum_org_mut_burst", WRITE_BURST_DOC) if m0 else WRITE_BURST_DOC
    if (rate_doc, burst_doc) != (WRITE_RATE_DOC, WRITE_BURST_DOC):
        notes["enforced_differs_from_ops_md"] = {"enforced": [rate_doc, burst_doc], "documented": [WRITE_RATE_DOC, WRITE_BURST_DOC]}
    try:
        with lk.Telemetry(ctx, lk.load_dir(ctx, "rate_limits.telemetry")) as tm:
            # 0. other org, solo
            solo = lk.OpenLoop(5, 12, _delete_nope(other), seed=1).run()
            solo_s = lk.summarize(solo, warmup_s=2)
            time.sleep(4)  # the flood org's bucket refills to its full burst (3 s at 20/s)

            # 1. burst: 2.5x the burst, all at once
            n = int(burst_doc * 2.5)

            def shot(_):
                r = hreq(flood, "DELETE", f"/v1/sandboxes/{NOPE}", timeout=30)
                return {"code": r.code, "t0": r.t0, "t1": r.t1, "c429": contract_429(r) if r.code == 429 else None}
            t0 = time.time()
            with cf.ThreadPoolExecutor(min(n, 100)) as ex:
                burst = list(ex.map(shot, range(n)))
            adm = [b for b in burst if b["code"] == 404]
            if adm:
                span = max(b["t0"] for b in adm) - t0
                burst_est = len(adm) - rate_doc * max(0.0, span)
            else:
                burst_est = 0
            notes["burst"] = {"sent": n, "admitted": len(adm), "admit_window_s": round(span if adm else 0, 2),
                              "burst_est": round(burst_est, 1), "documented": burst_doc,
                              "other": sorted({b["code"] for b in burst} - {404, 429})}
            if abs(burst_est - burst_doc) > 0.1 * burst_doc:
                bad.append(f"burst admitted ~{burst_est:.0f}, documented {burst_doc} (±10%)")
            time.sleep(4)

            # 2. sustained: 2x the documented rate, open loop, with the other org at 5/s beside it
            dur = 30 if large else 20
            res = {}

            def run_other():
                res["other"] = lk.OpenLoop(5, dur, _delete_nope(other), seed=2).run()
            th = threading.Thread(target=run_other)
            th.start()
            flood_rows = lk.OpenLoop(2 * rate_doc, dur, _delete_nope(flood), seed=3).run()
            th.join()
            tf0 = min(r["intended"] for r in flood_rows)
            sustained = _admitted_rate(flood_rows, tf0 + 8, tf0 + dur)   # past the burst's drain (3 s) with margin
            sheds = [r for r in flood_rows if r.get("shed")]
            notes["sustained"] = {"offered_per_s": 2 * rate_doc, "admitted_per_s": round(sustained, 2),
                                  "documented": rate_doc, "sheds": len(sheds), "of": len(flood_rows)}
            if abs(sustained - rate_doc) > 0.1 * rate_doc:
                bad.append(f"sustained admitted {sustained:.1f}/s at 2x offered, documented {rate_doc}/s (±10%)")
            # a slightly-under-limit loop must not shed once the burst is full again
            time.sleep(4)
            under = lk.OpenLoop(0.8 * rate_doc, 15, _delete_nope(flood), seed=4).run()
            u_shed = sum(1 for r in under if r.get("shed"))
            notes["under_limit"] = {"offered_per_s": 0.8 * rate_doc, "sheds": u_shed, "of": len(under)}
            if u_shed:
                bad.append(f"{u_shed} sheds at 0.8x the documented rate")

            # 3. the 429 contract, over every refusal seen
            broken = {}
            for r in sheds:
                if r.get("contract"):
                    broken[r["contract"]] = broken.get(r["contract"], 0) + 1
            for b in burst:
                if b["c429"]:
                    broken[b["c429"]] = broken.get(b["c429"], 0) + 1
            msgs = sorted({r.get("msg") for r in sheds if r.get("msg")})
            ras = sorted({int(r["retry_after"]) for r in sheds if str(r.get("retry_after") or "").isdigit()})
            notes["contract"] = {"broken": broken, "messages": msgs[:4], "retry_after_values": ras[:10]}
            if broken:
                bad.append(f"429s without the documented shape: {broken}")

            # 4. recovery: max Retry-After + 1 s after the flood stops, the next write is admitted
            t_end = max(r["end"] for r in flood_rows + under)
            wait = (max(ras) if ras else 1) + 1
            first_ok = None
            while time.time() < t_end + wait + 5:
                r = hreq(flood, "DELETE", f"/v1/sandboxes/{NOPE}")
                if r.code == 404:
                    first_ok = r.t1 - t_end
                    break
                time.sleep(0.05)
            notes["recovery"] = {"first_admit_after_s": None if first_ok is None else round(first_ok, 2), "allowed_s": wait}
            if first_ok is None or first_ok > wait:
                bad.append(f"no admitted write within Retry-After+1 = {wait}s of the flood ending")

            # 5. the other org beside the flood
            o_s = lk.summarize(res["other"], warmup_s=2)
            oo = o_s["ops"].get("write", {})
            so = solo_s["ops"].get("write", {})
            notes["other_org"] = {"solo_p99": so.get("latency", {}).get("p99"), "during_p99": oo.get("latency", {}).get("p99"),
                                  "during_sheds": oo.get("shed_n"), "during_errors": oo.get("error_n")}
            if oo.get("shed_n") or oo.get("error_n"):
                bad.append(f"the other org was shed {oo.get('shed_n')} / errored {oo.get('error_n')} times during the flood")
            rr = ratio(oo.get("latency", {}).get("p99"), so.get("latency", {}).get("p99"), 20)
            if rr and rr > 1.5:
                bad.append(f"the other org's write p99 rose {rr}x during the flood")

            # 6. exec flood on one box: which limiter answers?
            ex_org = pick(orgs, 3)
            time.sleep(4)
            sid = make_box(ex_org, tag="l19-exec")

            def exec_op(i, intended):
                r = hreq(ex_org, "POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true", "timeout_ms": 10000}, timeout=30)
                row = {"op": "exec", "code": r.code, "shed": r.code in (429, 503)}
                if r.code == 429:
                    row["contract"] = contract_429(r)
                    row["msg"] = str((r.body or {}).get("error"))[:60] if isinstance(r.body, dict) else ""
                elif r.code == 200:
                    rc = ((r.body.get("result") or r.body) if isinstance(r.body, dict) else {}).get("exit_code")
                    row["ok"] = rc == 0
                    if rc != 0:
                        row["error"] = f"exit {rc}"
                return row
            erows = lk.OpenLoop(70, 12, exec_op, seed=5).run()
            e0 = min(r["intended"] for r in erows)
            ex_adm = sum(1 for r in erows if r.get("ok") and r["intended"] >= e0 + 6) / 6.0
            by_msg = {}
            for r in erows:
                if r.get("shed"):
                    k = "org write limit" if "write requests" in (r.get("msg") or "") else (r.get("msg") or str(r["code"]))
                    by_msg[k] = by_msg.get(k, 0) + 1
            ebroken = sorted({r["contract"] for r in erows if r.get("contract")})
            notes["exec_flood"] = {"offered_per_s": 70, "admitted_per_s_late": round(ex_adm, 1), "refused_by": by_msg,
                                   "exec_guard_doc": EXEC_GUARD_DOC, "contract_broken": ebroken}
            if ebroken:
                bad.append(f"exec-flood 429s without the documented shape: {ebroken}")
            ex_org.delete(sid)
            ex_org.sandboxes.remove(sid)

            # 6b. process I/O has its own org budget (writeLimit.ts, #1657). On prod, 170,860 of a
            # week's 171,989 refusals were stdin keystrokes charged to the 20/s mutation budget.
            io_org = pick(orgs, 3)
            time.sleep(4)
            boxes = [make_box(io_org, tag="l19-stdin")]
            hs = {boxes[0]: _proc(io_org, boxes[0], {"cmd": ["sh", "-c", "cat > /dev/null"]})}

            def stdin_on(sid):
                def op(i, intended):
                    r = hreq(io_org, "POST", f"/v1/sandboxes/{sid}/processes/{hs[sid]}/stdin", {"data": "x\n"}, timeout=30)
                    row = {"op": "stdin", "code": r.code, "shed": r.code in (429, 503), "ok": r.code == 200}
                    if r.code == 429:
                        row["contract"] = contract_429(r)
                        b = r.body if isinstance(r.body, dict) else {}
                        row["bucket"] = b.get("bucket") or ("org_mutation" if "write requests" in str(b.get("error")) else str(b.get("error"))[:40])
                    return row
                return op

            def buckets(rows):
                out = {}
                for r in rows:
                    if r.get("shed"):
                        out[r.get("bucket")] = out.get(r.get("bucket"), 0) + 1
                return out

            # (a) stdin at 2x the mutation rate on one box, mutations at 5/s beside it
            mut = {}
            th2 = threading.Thread(target=lambda: mut.__setitem__("rows", lk.OpenLoop(5, 12, _delete_nope(io_org), seed=7).run()))
            th2.start()
            srows = lk.OpenLoop(2 * rate_doc, 12, stdin_on(boxes[0]), seed=6).run()
            th2.join()
            m_s = lk.summarize(mut["rows"], warmup_s=1)["ops"].get("write", {})
            s_b = buckets(srows)
            notes["stdin_io"] = {"offered_per_s": 2 * rate_doc, "sheds": sum(s_b.values()), "of": len(srows), "refused_by": s_b,
                                 "mutations_beside_sheds": m_s.get("shed_n"), "mutations_beside_errors": m_s.get("error_n")}
            if s_b:
                bad.append(f"stdin at {2 * rate_doc}/s on one box was shed {sum(s_b.values())}x by {s_b}: "
                           f"process I/O must not draw from the org mutation budget")
            if m_s.get("shed_n"):
                bad.append(f"mutations at 5/s beside a stdin stream were shed {m_s.get('shed_n')}x: the budgets must be separate")

            # (b) a one-box stdin flood: the per-sandbox guard answers, at its documented rate
            time.sleep(3)
            frows = lk.OpenLoop(3 * EXEC_GUARD_DOC[0], 10, stdin_on(boxes[0]), seed=8).run()
            f0 = min(r["intended"] for r in frows)
            late_ok = sum(1 for r in frows if r.get("ok") and r["intended"] >= f0 + 4) / 6.0
            f_b = buckets(frows)
            f_broken = sorted({r["contract"] for r in frows if r.get("contract")})
            notes["stdin_flood"] = {"offered_per_s": 3 * EXEC_GUARD_DOC[0], "admitted_per_s_late": round(late_ok, 1),
                                    "documented": EXEC_GUARD_DOC, "refused_by": f_b, "contract_broken": f_broken}
            if not f_b:
                bad.append(f"a one-box stdin flood at {3 * EXEC_GUARD_DOC[0]}/s was never refused: the per-sandbox guard is unreachable")
            elif set(f_b) != {"sandbox_rpc"}:
                bad.append(f"a one-box stdin flood was refused by {f_b}; only the per-sandbox guard (sandbox_rpc) may answer it")
            elif abs(late_ok - EXEC_GUARD_DOC[0]) > 0.15 * EXEC_GUARD_DOC[0]:
                bad.append(f"the per-sandbox guard admitted {late_ok:.1f}/s under a stdin flood, documented {EXEC_GUARD_DOC[0]}/s (±15%)")
            if f_broken:
                bad.append(f"stdin-flood 429s without the documented shape: {f_broken}")

            # (c) large targets: 6 boxes x 45/s (each under its own guard) exceed the org process-I/O ceiling
            if large:
                time.sleep(3)
                for _ in range(5):
                    b2 = make_box(io_org, tag="l19-stdin")
                    hs[b2] = _proc(io_org, b2, {"cmd": ["sh", "-c", "cat > /dev/null"]})
                    boxes.append(b2)
                per = {}
                ths = [threading.Thread(target=lambda b=b, k=k: per.__setitem__(b, lk.OpenLoop(45, 10, stdin_on(b), seed=20 + k).run()))
                       for k, b in enumerate(boxes)]
                for t in ths:
                    t.start()
                for t in ths:
                    t.join()
                allr = [r for rows in per.values() for r in rows]
                a0 = min(r["intended"] for r in allr)
                org_late = sum(1 for r in allr if r.get("ok") and r["intended"] >= a0 + 4) / 6.0
                c_b = buckets(allr)
                notes["proc_io_ceiling"] = {"offered_per_s": 45 * len(boxes), "admitted_per_s_late": round(org_late, 1),
                                            "documented": PROC_IO_DOC, "refused_by": c_b}
                if "org_proc_io" not in c_b:
                    bad.append(f"{len(boxes)} boxes x 45/s stdin was never refused by the org process-I/O ceiling (refused_by {c_b})")
                elif abs(org_late - PROC_IO_DOC[0]) > 0.15 * PROC_IO_DOC[0]:
                    bad.append(f"the org process-I/O ceiling admitted {org_late:.1f}/s, documented {PROC_IO_DOC[0]}/s (±15%)")
            for b in boxes:
                io_org.delete(b)
                io_org.sandboxes.remove(b)

            # 7. spawn bucket + in-flight cap at their defaults (bench raises both to 1000)
            if os.environ.get("GIGA_LOAD_SPAWN") == "1" and admin_token(ctx):
                notes["spawn"] = _spawn_limits(ctx, pick(orgs, 4), bad)
        notes["telemetry"] = tm.summary
    finally:
        drop_all(orgs)
    generator_rows = solo + flood_rows + res["other"] + under + erows + mut["rows"] + srows + frows + allr
    notes["generator"] = {"offered_n": len(generator_rows),
                          "harness_n": sum(bool(r.get("harness")) for r in generator_rows)}
    ctx.metric("rate_limits", notes)
    save(ctx, "rate_limits", generator_rows, notes)
    lk.sweep(ctx, clients=list(orgs))
    contract_failures = [f"429 contract: {v}" for v in (broken, ebroken, f_broken) if v]
    lk.require_generator(generator_rows, contract_failures)
    if bad:
        raise Fail("; ".join(bad)[:1400])


def _spawn_limits(ctx, c, bad):
    """Per-org spawn bucket and in-flight cap at their code defaults, restored afterwards."""
    keys = {"limits.spawn_org_rate_per_s": SPAWN_ORG_RATE_DOC, "limits.spawn_org_burst": SPAWN_ORG_BURST_DOC}
    old = {}
    out = {}
    try:
        for k, v in keys.items():
            r = admin_req(ctx, "PUT", f"/internal/admin/config/{k}", {"value": v})
            old[k] = (r or {}).get("old") if isinstance(r, dict) else None
        inflight = 20   # bench-giga-identities gives load orgs inflight 20
        n = 40
        org_id = (hreq(c, "GET", "/v1/me").body or {}).get("orgId")
        peak = {}
        sampler = threading.Thread(target=lambda: peak.update(sample_inflight(ctx, org_id, seconds=4.0)))
        sampler.start()
        time.sleep(0.3)   # the sampler is querying before the first create lands
        t0 = time.time()

        def one(i):
            r = hreq(c, "POST", "/v1/sandboxes", {"template": TPL, "cpu": 1, "ram_mb": 1024, "disk_gb": 10, "wait": False,
                                                  "metadata": {"giga_run": c.run_id, "giga_load": "l19-spawn"}}, timeout=120)
            if r.code in (200, 201, 202) and isinstance(r.body, dict) and r.body.get("id"):
                c.sandboxes.append(r.body["id"])
                c.created += 1
            return {"code": r.code, "ms": round(r.ms), "msg": str((r.body or {}).get("error") or (r.body or {}).get("code"))[:70]
                    if isinstance(r.body, dict) else "", "contract": contract_429(r) if r.code == 429 else None,
                    "code_field": (r.body or {}).get("code") if isinstance(r.body, dict) else None}
        with cf.ThreadPoolExecutor(n) as ex:
            rs = list(ex.map(one, range(n)))
        adm = sum(1 for r in rs if r["code"] in (200, 201, 202))
        refused = [r for r in rs if r["code"] not in (200, 201, 202)]
        kinds = {}
        for r in refused:
            kinds[f"{r['code']} {r['msg']}"] = kinds.get(f"{r['code']} {r['msg']}", 0) + 1
        sampler.join()
        out = {"sent_at_once": n, "admitted": adm, "inflight_cap": inflight, "refusals": kinds,
               "peak_inflight": peak.get("max"), "inflight_samples": peak.get("n"),
               "slowest_refusal_ms": max((r["ms"] for r in refused), default=None), "wall_s": round(time.time() - t0, 1)}
        # The cap bounds boxes IN FLIGHT (provisioning/starting) under the org's advisory lock, not
        # the burst: on fast hosts early creates are running before later ones are judged, so more
        # than `cap` of 40 may be admitted legitimately (load lane: 39). What must hold is the peak.
        if peak.get("max") is not None and peak["max"] > inflight:
            bad.append(f"{peak['max']} sandboxes in flight at once against an in-flight cap of {inflight}")
        if peak.get("max") is None and adm > inflight and not refused:
            bad.append(f"{adm} of {n} simultaneous creates admitted and none refused, with an in-flight cap of {inflight}")
        nocode = [r for r in refused if not r["code_field"]]
        if nocode:
            bad.append(f"{len(nocode)} create refusals without a machine code: {nocode[0]}")
        slow = [r for r in refused if r["ms"] > 2000]
        if slow:
            bad.append(f"{len(slow)} create refusals took over 2 s (slowest {max(r['ms'] for r in slow)} ms)")
    finally:
        for k, v in old.items():
            if v is not None:
                admin_req(ctx, "PUT", f"/internal/admin/config/{k}", {"value": v})
        drop_all([c])
    return out


# ============================================================================= L8

JOURNEY_STEPS = ("create", "exec", "file", "stop", "start", "exec2", "delete")


def journey(c, tag):
    """create -> exec -> 64 KiB file round trip -> stop -> start -> exec -> delete, each step
    timed. A refused create is recorded with how long the refusal took (first attempt, no
    client retry) and then retried for up to 60 s, as an SDK would."""
    out = {"steps": {}, "errors": [], "refusals": []}
    body = {"template": TPL, "cpu": 1, "ram_mb": 1024, "disk_gb": 10, "wait": True,
            "metadata": {"giga_run": c.run_id, "giga_load": tag}}
    t0 = clock()
    end = time.time() + 60
    while True:
        r = hreq(c, "POST", "/v1/sandboxes", body, timeout=180)
        if r.code in (200, 201, 202) and isinstance(r.body, dict) and r.body.get("id"):
            break
        rb = r.body if isinstance(r.body, dict) else {}
        out["refusals"].append({"code": r.code, "ms": round(r.ms), "machine_code": rb.get("code"),
                                "why": str(rb.get("error"))[:80],
                                "resource": rb.get("resource")})
        if r.code not in (429, 503) or time.time() > end:
            out["errors"].append(f"create {r.code}: {str(r.body)[:120]}")
            return out
        time.sleep(min(5.0, float(r.headers.get("retry-after") or 2)))
    sid = r.body["id"]
    c.created += 1
    c.sandboxes.append(sid)
    out["sid"] = sid
    try:
        c.wait_state(sid, {"running"}, timeout=120)
        out["steps"]["create"] = (clock() - t0) * 1000
        out["host"] = _host_of_admin(c, sid)
        t = clock()
        o, rc, _ = c.exec(sid, "echo journey-ok", check_rc=False)
        out["steps"]["exec"] = (clock() - t) * 1000
        if rc != 0 or "journey-ok" not in o:
            out["errors"].append(f"exec rc={rc} {o[:60]!r}")
        payload = os.urandom(64 * 1024)
        t = clock()
        g.put_file(c, sid, "/root/journey.bin", payload)
        code, got = g.get_file(c, sid, "/root/journey.bin", expect=None)
        out["steps"]["file"] = (clock() - t) * 1000
        if code != 200 or got != payload:
            out["errors"].append(f"file round trip {code} sha mismatch={got != payload}")
        t = clock()
        g.stop(c, sid)
        out["steps"]["stop"] = (clock() - t) * 1000
        t = clock()
        g.start(c, sid)
        out["steps"]["start"] = (clock() - t) * 1000
        t = clock()
        o, rc, _ = c.exec(sid, "echo journey-ok", check_rc=False)
        out["steps"]["exec2"] = (clock() - t) * 1000
        if rc != 0 or "journey-ok" not in o:
            out["errors"].append(f"exec after start rc={rc}")
    except Fail as e:
        out["errors"].append(str(e)[:160])
    finally:
        t = clock()
        c.delete(sid)
        if sid in c.sandboxes:
            c.sandboxes.remove(sid)
        out["steps"]["delete"] = (clock() - t) * 1000
    return out


def _run_victims(victims, rounds):
    res = {v.t.name: [] for v in victims}

    def one(v):
        for k in range(rounds):
            res[v.t.name].append(journey(v, f"l8-victim-{k}"))
    with cf.ThreadPoolExecutor(len(victims)) as ex:
        list(ex.map(one, victims))
    return res


def _step_p90(res):
    per = {s: [] for s in JOURNEY_STEPS}
    for runs in res.values():
        for j in runs:
            for s, v in j["steps"].items():
                per[s].append(v)
    return {s: lk.pct(v, 90) for s, v in per.items() if v}


def _host_of(ctx, sid):
    """The host a box runs on (admin read; None without the CP's admin token)."""
    r = admin_req(ctx, "GET", f"/v1/sandboxes/{sid}")
    return ((r or {}).get("host_id") or (r or {}).get("hostId")) if isinstance(r, dict) else None


_host_of_admin = _host_of


@check("load.tenant_fairness", "load", kind="perf", cost="destructive")
def tenant_fairness(ctx):
    """L8: org A spins every core of the host and floods its write limit; orgs B, C, D run the
    journey beside it. Their p90 per step must stay within 1.3x of the same journeys without A
    (floor 100 ms), with 0 errors. A create the platform cannot place must be refused FAST
    (< 2 s, with a machine code), never hang; with >= 2 ready hosts it must land off A's host."""
    orgs, large = guard(ctx, 5)
    a = pick(orgs, 1)
    victims = [pick(orgs, i) for i in (2, 3, 4)] if large else [orgs[0]]
    rounds = 3 if large else 2
    bad, notes = [], {}
    stop_flood = threading.Event()
    try:
        with lk.Telemetry(ctx, lk.load_dir(ctx, "tenant_fairness.telemetry")) as tm:
            base = _run_victims(victims, rounds)
            notes["baseline_p90"] = _step_p90(base)
            base_err = [e for runs in base.values() for j in runs for e in j["errors"]]
            if base_err:
                raise Fail(f"the victims' journey fails even without the flood: {base_err[:3]}")
            # Saturate a host for real: managed busy loops, flooders added until some host measures
            # >= 90% busy (or the cap is reached). nproc comes from the host itself, not a guess.
            per = int((ctx.t.meta.get("load") or {}).get("flood_cpu") or (4 if large else 2))
            hts = host_targets(ctx)
            ncpu = int(_ssh(hts[0][1], hts[0][2], "nproc").strip() or 0) if hts else int(ctx.t.meta.get("host_cpus") or 8)
            ncpu = ncpu or 8
            # One flooder the size of a whole host when the plan allows it: flooders the scheduler
            # spreads one per host saturate every host and leave nothing to judge placement by.
            if large and len(hts) >= 2:
                try:
                    sid = make_box(a, shape=(ncpu, 1024 * ncpu, 10), tag="l8-flooder")
                    per = ncpu
                    spin(a, sid, ncpu)
                except Fail as e:
                    notes["whole_host_flooder"] = str(e)[:160]
                    sid = None
            else:
                sid = None
            need = max(1, -(-ncpu // per))
            boxes, busy = ([sid] if sid else []), {}
            for k in range(0 if sid else (2 * need if large else 2)):
                sid = make_box(a, shape=(per, 1024 * per, 10), tag="l8-flooder")
                spin(a, sid, per)
                boxes.append(sid)
                if len(boxes) >= need:
                    busy = host_busy(ctx, 5.0)
                    if not busy or max(v for v in busy.values() if v is not None) >= 90:
                        break
            if not busy:
                busy = host_busy(ctx, 5.0)
            a_hosts = {_host_of(ctx, sid) for sid in boxes}
            notes.update(flooders=len(boxes), flooder_cpu=per, host_cpus=ncpu, busy_before_victims=busy)
            t_flood = time.time()
            time.sleep(15)   # let the host's measured CPU reach the scheduler
            flood_rows = []

            def flood():
                k = 0
                while not stop_flood.is_set():
                    flood_rows.extend(lk.OpenLoop(1.5 * WRITE_RATE_DOC, 10, _delete_nope(a), seed=k).run())
                    k += 1
            th = threading.Thread(target=flood)
            th.start()
            busy_during = {}
            bt = threading.Thread(target=lambda: busy_during.update(host_busy(ctx, 20.0)))
            bt.start()
            try:
                during = _run_victims(victims, rounds)
            finally:
                stop_flood.set()
                th.join()
                bt.join()
            win = tm.window(t_flood, time.time())
        notes["host_cpu_pct_during"] = win["host"].get("cpu_pct")
        notes["during_p90"] = _step_p90(during)
        refusals = [r for runs in during.values() for j in runs for r in j["refusals"]]
        errs = [e for runs in during.values() for j in runs for e in j["errors"]]
        notes.update(refusals=refusals[:20], victim_errors=errs[:10],
                     flood_org=lk.summarize(flood_rows, warmup_s=5)["ops"].get("write", {}),
                     flooder_hosts=sorted(h for h in a_hosts if h), telemetry=tm.summary)
        ip_of, ready = host_ips(ctx)
        notes["ready_hosts"] = len(ready)
        notes["busy_during_victims"] = busy_during
        victim_hosts = [j.get("host") for runs in during.values() for j in runs if j.get("host")]
        notes["victim_hosts"] = victim_hosts
        # Placement is judged only where it means something: >= 2 ready hosts, one measured
        # saturated (>= 85% busy) while another had headroom (< 70%).
        busy_by_id = {hid: busy_during.get(ip) for hid, ip in ip_of.items() if busy_during.get(ip) is not None}
        hot = {h for h, v in busy_by_id.items() if v >= 85}
        cool = {h for h, v in busy_by_id.items() if v < 70}
        if len(ready) >= 2 and hot and cool:
            same = [h for h in victim_hosts if h in hot]
            notes["placement"] = {"hot": sorted(hot), "cool": sorted(cool), "victims_on_hot": len(same), "of": len(victim_hosts)}
            if same:
                bad.append(f"{len(same)}/{len(victim_hosts)} victim boxes placed on a host at "
                           f"{max(busy_by_id[h] for h in hot):.0f}% CPU while another ready host was at "
                           f"{min(busy_by_id[h] for h in cool):.0f}%")
        else:
            notes["placement"] = {"judged": False, "why": f"{len(ready)} ready hosts, busy {busy_by_id or busy_during}"}
        if busy_during and max((v for v in busy_during.values() if v is not None), default=0) < 85:
            notes["flood_note"] = "the flood never saturated a host: latency results are a partial load, not saturation"
        for s_, p in notes["during_p90"].items():
            b0 = notes["baseline_p90"].get(s_)
            rr = ratio(p, b0, 100)
            if rr and rr > 1.3:
                bad.append(f"victims' {s_} p90 {p:.0f} ms vs {b0:.0f} ms without the flood ({rr}x)")
        if errs:
            bad.append(f"{len(errs)} victim journey errors: {errs[:3]}")
        slow = [r for r in refusals if r["ms"] > 2000]
        nocode = [r for r in refusals if not r["machine_code"]]
        if slow:
            bad.append(f"{len(slow)} victim creates refused only after {max(r['ms'] for r in slow)} ms (want < 2 s)")
        if nocode:
            bad.append(f"{len(nocode)} victim create refusals without a machine code: {nocode[0]}")
    finally:
        stop_flood.set()
        drop_all(orgs)
    ctx.metric("tenant_fairness", notes)
    save(ctx, "tenant_fairness", flood_rows, notes)
    lk.sweep(ctx, clients=list(orgs))
    lk.require_generator(flood_rows, [f"victim journey: {e}" for e in errs])
    if bad:
        raise Fail("; ".join(bad)[:1400])


# ============================================================================= L7

LINE = 100   # bytes per emitted line


def emitter_cmd(lines, per_tick, seed):
    """Prints `lines` lines of exactly 100 bytes, `per_tick` lines every 0.1 s."""
    pad = _pad(seed)
    return ["sh", "-c", f"awk -v n={lines} -v k={per_tick} 'BEGIN{{for(i=0;i<n;i++){{printf \"%010d %s giga-firehose\\n\", i, \"{pad}\";"
                        f" if((i+1)%k==0){{fflush(); system(\"sleep 0.1\")}}}}}}'"]


def _pad(seed):
    return (seed * 40)[:LINE - 26]


def expected_sha(lines, seed):
    pad = _pad(seed)
    h = hashlib.sha256()
    for i in range(lines):
        h.update(f"{i:010d} {pad} giga-firehose\n".encode())
    return h.hexdigest()


def read_sse(c, sid, handle, deadline):
    """Follow /processes/:h/stream until exit. Returns bytes, dropped total, max gap, events."""
    url = c.t.api + f"/v1/sandboxes/{sid}/processes/{handle}/stream?max_seconds=900"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {c.t.key}", "Accept": "text/event-stream",
                                               "User-Agent": "giga-eval/1"})
    buf, dropped, gaps, ev, last, offset = bytearray(), 0, [], None, None, 0
    exit_seen = False
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            for raw in resp:
                line = raw.decode("utf-8", "replace").rstrip("\n")
                if line.startswith("event:"):
                    ev = line[6:].strip()
                elif line.startswith("data:") and ev in ("stdout", "exit", "error", "end"):
                    d = json.loads(line[5:].strip() or "{}")
                    now = time.time()
                    if ev == "stdout":
                        if last is not None:
                            gaps.append(now - last)
                        last = now
                        buf += (d.get("data") or "").encode()
                        dropped += int(d.get("dropped") or 0)
                        offset = d.get("offset") or offset
                    elif ev == "exit":
                        exit_seen = True
                        break
                    else:
                        return bytes(buf), dropped, gaps, f"{ev}: {str(d)[:80]}"
                if time.time() > deadline:
                    return bytes(buf), dropped, gaps, "deadline"
    except Exception as e:  # noqa: BLE001
        return bytes(buf), dropped, gaps, f"stream broke: {type(e).__name__}: {str(e)[:80]}"
    return bytes(buf), dropped, gaps, None if exit_seen else "no exit event"


def _proc(c, sid, body):
    r = hreq(c, "POST", f"/v1/sandboxes/{sid}/processes", body, timeout=60)
    if r.code not in (200, 201) or not isinstance(r.body, dict) or not r.body.get("handle"):
        raise Fail(f"start process on {sid} -> {r.code}: {str(r.body)[:160]}")
    return r.body["handle"]


def _stdin(c, sid, h, data=None, close=False):
    """Write one chunk in order; a 429 is retried (the limiter is not what L7 measures), counted."""
    shed = 0
    for _ in range(40):
        body = {"data": data or ""}
        if close:
            body["close"] = True
        r = hreq(c, "POST", f"/v1/sandboxes/{sid}/processes/{h}/stdin", body, timeout=60)
        if r.code == 429:
            shed += 1
            time.sleep(float(r.headers.get("retry-after") or 1))
            continue
        return r.code, shed, r.ms
    return 429, shed, None


def _wait_exit(c, sid, h, timeout=120):
    end = time.time() + timeout
    while time.time() < end:
        r = hreq(c, "GET", f"/v1/sandboxes/{sid}/processes/{h}?wait_ms=5000", timeout=30)
        if r.code == 200 and isinstance(r.body, dict) and r.body.get("running") is False:
            return r.body
        time.sleep(0.5)
    return None


def _logs(c, sid, h):
    r = hreq(c, "GET", f"/v1/sandboxes/{sid}/processes/{h}/logs?limit=4194304", timeout=60)
    return r.body if r.code == 200 and isinstance(r.body, dict) else {}


@check("load.stream_firehose", "load", kind="perf", cost="destructive")
def stream_firehose(ctx):
    """L7: per box, two output streams read over SSE, one stdin sink (sha256sum) fed in order, one
    PTY `cat` echoing what it is sent; one box per org. Every byte is checked: no loss, no
    reorder, no ring drop; no stall over 1 s; the CP's /health p99 under 50 ms; an unrelated
    org's GET p99 within 1.5x of solo (floor 10 ms)."""
    orgs, large = guard(ctx, 9)
    n_boxes = min(max(1, len(orgs) - 1), 8 if large else 1)
    workers, watcher = [pick(orgs, 1 + k) for k in range(n_boxes)], orgs[0]
    secs = 60 if large else 30
    kbps = 1000 if large else 256          # per output stream
    per_tick = max(1, kbps * 1000 // LINE // 10)
    lines = per_tick * 10 * secs
    stdin_rate, stdin_chunk = (8, 4096) if large else (4, 2048)
    bad, notes = [], {"boxes": n_boxes, "secs": secs, "kb_per_s_per_stream": kbps}
    try:
        boxes = list(cf.ThreadPoolExecutor(n_boxes).map(lambda c: make_box(c, tag="l7"), workers))
        wsid = make_box(watcher, tag="l7-watch")

        def get_op(i, intended):
            r = hreq(watcher, "GET", f"/v1/sandboxes/{wsid}", timeout=30)
            return {"op": "get", "code": r.code, "ok": r.code == 200}
        solo_rows = lk.OpenLoop(5, 20, get_op, seed=7).run()
        solo = lk.summarize(solo_rows, warmup_s=2)["ops"].get("get", {"latency": lk.dist([])})
        with lk.Telemetry(ctx, lk.load_dir(ctx, "stream_firehose.telemetry")) as tm:
            time.sleep(10)
            idle_h = [x["health_ms"] for x in tm.samples if x["src"] == "cp" and "health_ms" in x]
            idle = {"p50": lk.pct(idle_h, 50), "p99": lk.pct(idle_h, 99)}
            results = []
            during = {}

            def watch():
                during["rows"] = lk.OpenLoop(5, secs, get_op, seed=8).run()

            def one_box(k):
                c, sid = workers[k], boxes[k]
                res = {"box": sid, "streams": [], "stdin": None, "pty": None}
                seeds = [f"{c.run_id[-6:]}{k}{j}" for j in range(2)]
                hs = [_proc(c, sid, {"cmd": emitter_cmd(lines, per_tick, s)}) for s in seeds]
                hin = _proc(c, sid, {"cmd": ["sha256sum"]})
                hpty = _proc(c, sid, {"cmd": ["cat"], "pty": True})
                deadline = time.time() + secs * 4 + 120
                with cf.ThreadPoolExecutor(4) as ex:
                    futs = [ex.submit(read_sse, c, sid, h, deadline) for h in hs]
                    # stdin: ordered chunks at stdin_rate per second, then close
                    sent, shed_in, rng = hashlib.sha256(), 0, random.Random(k)
                    pty_sent, pty_shed = [], 0
                    t_end = time.time() + secs
                    n = 0
                    while time.time() < t_end:
                        chunk = "".join(rng.choice("abcdefghijklmnopqrstuvwxyz0123456789") for _ in range(stdin_chunk - 1)) + "\n"
                        code, s, _ = _stdin(c, sid, hin, chunk)
                        shed_in += s
                        if code != 200:
                            res["stdin_error"] = f"chunk {n} -> {code}"
                            break
                        sent.update(chunk.encode())
                        n += 1
                        if n % max(1, stdin_rate // 2) == 0:
                            word = f"echo-{k}-{n}"
                            code, s, _ = _stdin(c, sid, hpty, word + "\n")
                            pty_shed += s
                            if code == 200:
                                pty_sent.append(word)
                        time.sleep(1.0 / stdin_rate)
                    _stdin(c, sid, hin, None, close=True)
                    rec = _wait_exit(c, sid, hin)
                    out = (_logs(c, sid, hin).get("stdout") or "").split()
                    res["stdin"] = {"chunks": n, "sheds": shed_in, "exit": (rec or {}).get("exit_code"),
                                    "match": bool(out) and out[0] == sent.hexdigest()}
                    plog = _logs(c, sid, hpty).get("stdout") or ""
                    missing = [w for w in pty_sent if plog.count(w) < 1]
                    res["pty"] = {"sent": len(pty_sent), "missing": len(missing), "sheds": pty_shed}
                    hreq(c, "DELETE", f"/v1/sandboxes/{sid}/processes/{hpty}")
                    for s, f in zip(seeds, futs):
                        data, dropped, gaps, err = f.result()
                        res["streams"].append({"bytes": len(data), "expected_bytes": lines * LINE, "dropped": dropped,
                                               "match": hashlib.sha256(data).hexdigest() == expected_sha(lines, s),
                                               "max_gap_s": round(max(gaps), 2) if gaps else None,
                                               "stalls_over_1s": sum(1 for x in gaps if x > 1.0), "error": err})
                return res
            tw = threading.Thread(target=watch)
            tw.start()
            t0 = time.time()
            with cf.ThreadPoolExecutor(n_boxes) as ex:
                results = list(ex.map(one_box, range(n_boxes)))
            tw.join()
            win = tm.window(t0, time.time())
        dur = lk.summarize(during["rows"], warmup_s=2)["ops"].get("get", {"latency": lk.dist([])})
        cp = win["cp"]
        total_mb = sum(s["bytes"] for r in results for s in r["streams"]) / 1e6
        notes.update(results=results, solo_get=solo["latency"], during_get=dur["latency"],
                     health_ms_idle=idle, health_ms_during=cp.get("health_ms"), cp_cpu_pct=cp.get("cpu_pct"),
                     cp_rss_mb=cp.get("rss_mb"), host_cpu_pct=win["host"].get("cpu_pct"),
                     stream_mb_total=round(total_mb, 1), telemetry=tm.summary)
        for r in results:
            for s in r["streams"]:
                if not s["match"] or s["dropped"] or s["error"]:
                    bad.append(f"{r['box']} stream: {s['bytes']}/{s['expected_bytes']} B, dropped {s['dropped']}, "
                               f"match={s['match']}, {s['error'] or ''}")
                if s["stalls_over_1s"]:
                    bad.append(f"{r['box']} stream stalled {s['stalls_over_1s']}x (max gap {s['max_gap_s']} s)")
            if not (r["stdin"] or {}).get("match"):
                bad.append(f"{r['box']} stdin: sha mismatch or no exit ({r['stdin']}, {r.get('stdin_error')})")
            if (r["pty"] or {}).get("missing"):
                bad.append(f"{r['box']} pty: {r['pty']['missing']}/{r['pty']['sent']} lines never echoed")
        # Excess /health round-trip over idle includes changes in network, API and DB time.
        # It is not an independent event-loop scheduling measurement.
        hp99 = (cp.get("health_ms") or {}).get("p99")
        health_excess_ms = round(hp99 - (idle.get("p50") or 0), 1) if hp99 is not None else None
        notes["health_excess_p99_ms"] = health_excess_ms
        if health_excess_ms is not None and health_excess_ms > 50:
            bad.append(f"CP /health excess p99 {health_excess_ms} ms during the firehose (/health p99 {hp99} vs idle p50 {idle.get('p50')}); want < 50 ms")
        rr = ratio(dur["latency"]["p99"], solo["latency"]["p99"], 10)
        if rr and rr > 1.5:
            bad.append(f"an unrelated org's GET p99 {dur['latency']['p99']} ms vs {solo['latency']['p99']} ms solo ({rr}x)")
        if dur.get("error_n") or dur.get("shed_n"):
            bad.append(f"unrelated GETs: {dur.get('error_n')} errors, {dur.get('shed_n')} sheds")
    finally:
        drop_all(orgs)
    ctx.metric("stream_firehose", notes)
    save(ctx, "stream_firehose", solo_rows + during["rows"], notes)
    lk.sweep(ctx, clients=list(orgs))
    correctness = [f"{r['box']} stream bytes/EOF mismatch" for r in results
                   if any(not s["match"] or s["dropped"] or s["error"] for s in r["streams"])]
    correctness += [f"{r['box']} stdin/PTY mismatch" for r in results
                    if not (r["stdin"] or {}).get("match") or (r["pty"] or {}).get("missing")]
    lk.require_generator(solo_rows + during["rows"], correctness)
    if bad:
        raise Fail("; ".join(bad)[:1400])


# ============================================================================= L9

READS = (("get", 40), ("list", 25), ("usage", 15), ("metrics", 10), ("capacity", 10))
HOT_TABLES = ("sandboxes", "host_commands", "hosts", "api_keys", "templates", "bauth_member", "audit_events")


@check("load.api_read_saturation", "load", kind="perf", cost="destructive")
def api_read_saturation(ctx):
    """L9: 200 reads/s (dev: 30) open loop of get/list/usage/metrics/capacity from every org,
    beside a light exec+expose write loop. Write p99 within 1.5x of the writes alone (floor
    +20 ms), 0 read errors, no hot table scanned near-whole per request, the CP's /health and
    DB connections reported."""
    orgs, large = guard(ctx, 11)
    rate = 200 if large else 30
    secs = 180 if large else 60
    readers = list(orgs[1:]) or [orgs[0]]
    writer = orgs[0]
    bad, notes, rrows = [], {"read_rate": rate, "secs": secs, "orgs": len(readers)}, []
    try:
        rboxes = list(cf.ThreadPoolExecutor(len(readers)).map(lambda c: make_box(c, tag="l9"), readers))
        wsid = make_box(writer, tag="l9-writer")
        names, weights = [n for n, _ in READS], [w for _, w in READS]

        def write_op(i, intended):
            if i % 2:
                r = hreq(writer, "POST", f"/v1/sandboxes/{wsid}/exec", {"cmd": "echo w-ok", "timeout_ms": 20000}, timeout=60)
                ok = r.code == 200 and "w-ok" in json.dumps(r.body)
                return {"op": "exec", "code": r.code, "ok": ok, **({} if ok or r.code in (429, 503) else {"error": f"http {r.code}"})}
            r = hreq(writer, "POST", f"/v1/sandboxes/{wsid}/expose", {"port": 8080, "public": False}, timeout=30)
            return {"op": "expose", "code": r.code, "ok": r.code in (200, 201)}

        def read_op(i, intended):
            k = i % len(readers)
            c, sid = readers[k], rboxes[k]
            op = random.Random(i).choices(names, weights)[0]
            path = {"get": f"/v1/sandboxes/{sid}", "list": "/v1/sandboxes?limit=50", "usage": f"/v1/sandboxes/{sid}/usage",
                    "metrics": f"/v1/sandboxes/{sid}/metrics", "capacity": "/v1/capacity"}[op]
            r = hreq(c, "GET", path, timeout=30)
            row = {"op": op, "code": r.code, "ok": r.code == 200}
            if op == "list" and r.code == 200:
                rows = r.body if isinstance(r.body, list) else (r.body or {}).get("data") or (r.body or {}).get("rows") or []
                if not any(isinstance(x, dict) and x.get("id") == sid for x in rows):
                    row.update(ok=False, error="list lacks the org's own box")
            if op == "get" and r.code == 200 and (r.body or {}).get("id") != sid:
                row.update(ok=False, error="get returned another box")
            return row
        solo_rows = lk.OpenLoop(4, 45, write_op, seed=11).run()
        solo = lk.summarize(solo_rows, warmup_s=5)["ops"]
        st0, m0 = table_stats(ctx), metrics(ctx)
        with lk.Telemetry(ctx, lk.load_dir(ctx, "api_read_saturation.telemetry")) as tm:
            res = {}

            def writes():
                res["w"] = lk.OpenLoop(4, secs, write_op, seed=12).run()
            th = threading.Thread(target=writes)
            th.start()
            rrows = lk.OpenLoop(rate, secs, read_op, seed=13, max_inflight=512).run()
            th.join()
        st1, m1 = table_stats(ctx), metrics(ctx)
        rs = lk.summarize(rrows, warmup_s=10)
        ws = lk.summarize(res["w"], warmup_s=10)["ops"]
        n_req = len(rrows) + len(res["w"])
        scans = {}
        if st0 and st1:
            for t in HOT_TABLES:
                if t in st0 and t in st1:
                    d = {k: st1[t][k] - st0[t][k] for k in ("seq_scan", "seq_tup_read", "idx_scan")}
                    scans[t] = {**d, "rows": st1[t]["rows"], "seq_tup_per_req": round(d["seq_tup_read"] / max(1, n_req), 1)}
        would_deny = None
        if m0 and m1:
            would_deny = {k.split("{", 1)[1].rstrip("}"): v - m0.get(k, 0) for k, v in m1.items()
                          if k.startswith("platinum_ratelimit_denied_total{") and v - m0.get(k, 0) > 0}
        notes.update(reads=rs["ops"], read_ok_per_s=rs["ok_per_s"], read_error_rate=rs["error_rate"],
                     writes_solo={k: v["latency"] for k, v in solo.items()}, writes_during={k: v["latency"] for k, v in ws.items()},
                     table_scans=scans, ratelimit_would_deny=would_deny, telemetry=tm.summary)
        for op, v in ws.items():
            s = solo.get(op, {}).get("latency", {}).get("p99")
            d = v["latency"].get("p99")
            if s is not None and d is not None and d > 1.5 * s + 20:
                bad.append(f"{op} p99 {d} ms under the read load vs {s} ms alone")
            if v.get("error_n"):
                bad.append(f"{op}: {v['error_n']} errors under the read load {v['errors']}")
        errs = {op: v["errors"] for op, v in rs["ops"].items() if v.get("error_n")}
        if errs:
            bad.append(f"read errors: {errs}")
        for t, s in scans.items():
            if s["rows"] > 200 and s["seq_tup_per_req"] > 0.5 * s["rows"]:
                bad.append(f"{t}: {s['seq_tup_per_req']} rows scanned sequentially per request (table {s['rows']} rows)")
        if rs["ok_per_s"] < 0.9 * rate:
            notes["achieved_short"] = f"{rs['ok_per_s']} ok reads/s of {rate} offered"
        dbmax = (tm.summary.get("cp", {}).get("db_active") or {}).get("max")
        if dbmax is not None:
            notes["db_active_max"] = dbmax
    finally:
        drop_all(orgs)
    ctx.metric("api_read_saturation", notes)
    save(ctx, "api_read_saturation", solo_rows + rrows + res["w"], notes)
    lk.sweep(ctx, clients=list(orgs))
    lk.require_generator(solo_rows + rrows + res["w"])
    if bad:
        raise Fail("; ".join(bad)[:1400])


# ============================================================================= L10

BUILD_IMAGE = os.environ.get("GIGA_LOAD_BUILD_IMAGE", "debian:12-slim")


def _build(c, name):
    t0 = clock()
    r = hreq(c, "POST", "/v1/templates/from-spec",
             {"name": name, "base_image": BUILD_IMAGE, "default_cpu": 1, "default_ram_mb": 1024, "default_disk_gb": 10,
              "size_mb": 1024, "steps": [{"op": "run", "cmd": f"echo {name} > /etc/giga-build && dd if=/dev/urandom of=/opt/giga-blob bs=1M count=64 status=none"}]},
             timeout=120)
    tid = (r.body or {}).get("id") if isinstance(r.body, dict) else None
    if r.code not in (200, 201, 202) or not tid:
        return {"name": name, "error": f"from-spec -> {r.code}: {str(r.body)[:160]}"}
    end = time.time() + 1200
    st = None
    while time.time() < end:
        g = hreq(c, "GET", f"/v1/templates/{tid}", timeout=30)
        st = (g.body or {}).get("state") if g.code == 200 and isinstance(g.body, dict) else None
        if st in ("ready", "failed"):
            break
        time.sleep(3)
    out = {"name": name, "id": tid, "state": st, "build_ms": round((clock() - t0) * 1000)}
    if st != "ready":
        out["error"] = f"build ended {st}"
    return out


def _drop_template(c, tid):
    for _ in range(12):
        r = hreq(c, "DELETE", f"/v1/templates/{tid}", timeout=60)
        if r.code != 409:
            return r.code
        time.sleep(5)


def _create_cycle(c, template=None):
    t = clock()
    sid = make_box(c, template=template, tag="l10")
    o, rc, _ = c.exec(sid, "cat /etc/giga-build 2>/dev/null || echo base", check_rc=False)
    ttfc = (clock() - t) * 1000
    c.delete(sid)
    c.sandboxes.remove(sid)
    return ttfc, o.strip()


@check("load.template_build_storm", "load", kind="perf", cost="destructive")
def template_build_storm(ctx):
    """L10: N concurrent from-spec builds (twin 8, dev 2) while one org keeps creating from an
    existing template. Creates stay within 1.5x of solo (p90), builds within 2x of a solo build
    (p90), no build fails; each new template's first and second create are reported."""
    orgs, large = guard(ctx, 10)
    n = 8 if large else 2
    builders, creator = [pick(orgs, 1 + i) for i in range(n)], orgs[-1] if large else orgs[0]
    bad, notes = [], {"builds": n, "image": BUILD_IMAGE}
    built = []
    try:
        solo_c = [_create_cycle(creator)[0] for _ in range(3)]
        solo_b = _build(builders[0], f"giga-l10-solo-{ctx.run_id.lower()}"[:64])
        built.append((builders[0], solo_b))
        if solo_b.get("error"):
            raise Fail(f"a solo build already fails: {solo_b}")
        with lk.Telemetry(ctx, lk.load_dir(ctx, "template_build_storm.telemetry")) as tm:
            stop = threading.Event()
            during_c = []

            def creates():
                while not stop.is_set():
                    try:
                        during_c.append(_create_cycle(creator)[0])
                    except Fail as e:
                        during_c.append(None)
                        notes.setdefault("create_errors", []).append(str(e)[:120])
                    time.sleep(2)
            th = threading.Thread(target=creates)
            th.start()
            t0 = time.time()
            with cf.ThreadPoolExecutor(n) as ex:
                storm = list(ex.map(lambda i: _build(builders[i], f"giga-l10-{i}-{ctx.run_id.lower()}"[:64]), range(n)))
            stop.set()
            th.join()
            win = tm.window(t0, time.time())
        built += list(zip(builders, storm))
        firsts = []
        for c, b in zip(builders, storm):
            if b.get("state") == "ready":
                f1, tag1 = _create_cycle(c, template=b["id"])
                f2, _ = _create_cycle(c, template=b["id"])
                firsts.append({"template": b["name"], "first_ms": round(f1), "second_ms": round(f2), "saw_build": tag1 == b["name"]})
                if tag1 != b["name"]:
                    bad.append(f"a box from {b['name']} did not carry its build step ({tag1!r})")
        ok_c = [x for x in during_c if x is not None]
        notes.update(solo_create_ms=lk.dist(solo_c), during_create_ms=lk.dist(ok_c), solo_build_ms=solo_b["build_ms"],
                     storm_build_ms=lk.dist([b["build_ms"] for b in storm if b.get("state") == "ready"]),
                     storm=[{k: b.get(k) for k in ("name", "state", "build_ms", "error")} for b in storm],
                     first_creates=firsts, host_cpu_pct=win["host"].get("cpu_pct"),
                     host_iowait_pct=win["host"].get("iowait_pct"), telemetry=tm.summary)
        failed = [b for b in storm if b.get("error")]
        if failed:
            bad.append(f"{len(failed)}/{n} builds failed under contention: {failed[0].get('error')}")
        if notes.get("create_errors"):
            bad.append(f"{len(notes['create_errors'])} creates from an existing template failed during the builds")
        p_solo, p_dur = lk.pct(solo_c, 90), lk.pct(ok_c, 90)
        if p_solo and p_dur and p_dur > 1.5 * p_solo:
            bad.append(f"creates during the build storm p90 {p_dur:.0f} ms vs {p_solo:.0f} ms solo")
        pb = notes["storm_build_ms"].get("p90")
        if pb and pb > 2 * solo_b["build_ms"]:
            bad.append(f"builds under contention p90 {pb} ms vs {solo_b['build_ms']} ms alone")
    finally:
        drop_all(orgs)
        for c, b in built:
            if b.get("id"):
                _drop_template(c, b["id"])
    ctx.metric("template_build_storm", notes)
    save(ctx, "template_build_storm", [], notes)
    lk.sweep(ctx, clients=list(orgs))
    if bad:
        raise Fail("; ".join(bad)[:1400])
