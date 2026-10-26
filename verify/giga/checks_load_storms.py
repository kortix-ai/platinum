"""Load: start and stop storms (LOAD.md section B: L5, L6, L11, L20).

  load.resume_storm         N stopped boxes (RAM + a live process each) /start within 5 s:
                            local, remote (snapshot published, local copy evicted) and a 50/50
                            mix. Every box must come back as the SAME machine.
  load.stop_storm           M boxes with dirty RAM stop at once while a victim box on the same
                            host keeps an exec loop and a create loop going: stop latency,
                            snapshot publication time, host disk, the victim's tail.
  load.fork_storm           one parent forks 5 / 10 / 20 (/ 36 on the lane) children at once:
                            child TTFC and its phases, per-child host disk (reflink sharing),
                            parent latency.
  load.cold_template_wave   a fresh template with 2 GB of unique data: 16 creates at once on a
                            host that has none of its chunks, then 16 with a warm cache.

Opt-in: they Skip unless GIGA_LOAD=1 (the nightly load run sets it), so the 4x/day full
bench run does not grow by an hour of storms.

DESTRUCTIVE: they fill the host, evict snapshots and delete cache files. They run on the
bench twin (under /run/bench-twin.lock via twin-run) or the load lane only: a target needs
host access and "destructive" in its allow list. GIGA_LOAD_SMOKE=1 lets a tiny API-only
version run anywhere for harness development (host-side measures and guardrails that need
them are then reported as not measured, never as passed).

Sizes come from loadkit.scale(): meta.load.<key>, else the lane's large sizes when
meta.load_scale == "large", else the twin's small ones.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import os
import re
import threading
import time
from datetime import datetime, timezone

import checks_startkind as sk
import loadkit as lk
from core import Fail, Skip, StateLoss, check, clock

VMS = "/var/platinum/data/vms"
TEMPLATES = "/var/platinum/data/templates"
CHUNKS = "/var/platinum/data/cas-chunks"
DISK_GUARD_PCT = 85  # host-agent's pressure path (stopsnap #1602): at 85% it drops pushed images


# ----------------------------------------------------------------------------- shared

def lane_only(ctx):
    if os.environ.get("GIGA_LOAD") != "1" and os.environ.get("GIGA_LOAD_SMOKE") != "1":
        raise Skip("storms run only when asked (GIGA_LOAD=1): each takes 10-30 min of the twin, too much for every scheduled full run")
    if lk.host_target(ctx) and "destructive" in ctx.t.allow:
        return True
    if os.environ.get("GIGA_LOAD_SMOKE") == "1":
        return False
    raise Skip(f"storms fill and evict a host: bench twin or load lane only ({ctx.t.name} lacks host access or 'destructive')")


def tpl(ctx):
    return ctx.t.meta.get("load_template") or os.environ.get("GIGA_LOAD_TEMPLATE") or "pt-base"


def shape_of(ctx, default):
    return tuple(ctx.t.meta.get("load_shape") or default)


def make_boxes(ctx, n, shape, par=8, template=None, what="storm box"):
    """n running boxes; a failed setup create fails the scenario, labelled as setup."""
    errs = []

    def one(i):
        try:
            sid, _ = ctx.create(template=template or tpl(ctx), shape=shape, metadata={"giga_load": what})
            return sid
        except Skip:
            raise
        except Exception as e:  # noqa: BLE001
            errs.append(str(e)[:160])
            return None
    with cf.ThreadPoolExecutor(par) as ex:
        sids = [s for s in ex.map(one, range(n)) if s]
    if errs:
        raise Fail(f"setup: {len(errs)} of {n} {what} creates failed: {errs[0]}")
    return sids


def par_map(fn, items, par=8):
    with cf.ThreadPoolExecutor(max(1, min(par, len(items) or 1))) as ex:
        return list(ex.map(fn, items))


def stop_box(ctx, sid):
    """POST /stop?wait_for_state=stopped; (sid, ms, code, t_call)."""
    t_call = time.time()
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=300)
    if code in (200, 202):
        try:
            ctx.wait_state(sid, {"stopped"}, timeout=300, step=0.5)
        except Fail:
            code = -1
    return sid, (clock() - t0) * 1000.0, code, t_call


def start_box(ctx, sid, deadline_s=None):
    """POST /start (wait), then the first exec: TTFC ms and the answer, never raising.

    A 429/503 with a code is a SHED (LOAD.md §1.3): with deadline_s, the box is retried the way an
    SDK does, honouring Retry-After (capped at 10 s), until it starts or the deadline passes.
    `first_ok` says whether the first attempt was admitted; `ttfc` always runs from the first call,
    so it is what the user waited, sheds included; `sheds` counts the refusals."""
    t0 = clock()
    end = time.time() + (deadline_s or 0)
    sheds, codes = 0, []
    while True:
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300,
                             retry_503=deadline_s is None, retry_429=deadline_s is None)
        if deadline_s is None or code not in (429, 503):
            break
        sheds += 1
        codes.append(str((b or {}).get("code") if isinstance(b, dict) else code))
        if time.time() >= end:
            return {"sid": sid, "ok": False, "shed_out": True, "code": code, "sheds": sheds, "shed_codes": codes,
                    "error": f"shed {sheds}x until the {deadline_s:.0f}s deadline: {str((b or {}).get('error') if isinstance(b, dict) else b)[:100]}"}
        ra = (b or {}).get("retry_after") if isinstance(b, dict) else None
        time.sleep(min(10.0, float(ra) if isinstance(ra, (int, float)) and ra > 0 else 2.0))
    if code == 202:
        try:
            ctx.wait_state(sid, {"running"}, timeout=300, step=0.1)
        except Fail as e:
            return {"sid": sid, "ok": False, "code": code, "sheds": sheds, "error": f"never running: {e}"[:200]}
    elif code != 200:
        return {"sid": sid, "ok": False, "code": code, "sheds": sheds, "error": f"start -> {code}: {str(b)[:160]}"}
    try:
        out, rc, _ = ctx.exec(sid, "echo ttfc", check_rc=False)
    except Fail as e:
        return {"sid": sid, "ok": False, "code": code, "error": f"first exec: {e}"[:200]}
    if out.strip() != "ttfc":
        return {"sid": sid, "ok": False, "code": code, "error": f"first exec printed {out.strip()[:40]!r} rc={rc}"}
    return {"sid": sid, "ok": True, "code": code, "ttfc": (clock() - t0) * 1000.0, "running_at": time.time(),
            "sheds": sheds, "first_ok": sheds == 0, "shed_codes": codes}


def check_states(ctx, armed, what):
    """Return (proven losses, failed/incomplete probes), each [(sid, detail)]."""
    def one(sid):
        sha, pid = armed[sid]
        try:
            lk.verify_state(ctx, sid, sha, pid, what)
            return None
        except Fail as e:
            return (isinstance(e, StateLoss), sid, str(e)[:200])
    failures = [x for x in par_map(one, list(armed), par=8) if x]
    return ([(sid, detail) for lost, sid, detail in failures if lost],
            [(sid, detail) for lost, sid, detail in failures if not lost])


TRANSITIONAL = ("starting", "stopping", "resuming", "pausing", "creating", "pending", "migrating", "restoring", "provisioning")


def settle_states(ctx, sids, want=("running", "stopped", "paused", "failed", "error"), timeout=120):
    """Poll until no box is mid-transition (LOAD.md L5: nothing left transitional after 120 s); a box a
    shed left 'stopped' is settled, not stuck. Returns the boxes still in another state."""
    end, left = time.time() + timeout, set(sids)
    while left and time.time() < end:
        for sid in list(left):
            if _state(ctx, sid) in want:
                left.discard(sid)
        if left:
            time.sleep(2)
    return {sid: _state(ctx, sid) for sid in left}


def _state(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    return (b or {}).get("state") if code == 200 and isinstance(b, dict) else None


_JTS = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)([+-]\d\d:?\d\d)")


def _jts(line):
    m = _JTS.match(line)
    if not m:
        return None
    tz = m.group(2).replace(":", "")
    try:
        return datetime.strptime(m.group(1)[:26] + tz, "%Y-%m-%dT%H:%M:%S.%f%z").timestamp()
    except ValueError:
        try:
            return datetime.strptime(m.group(1) + tz, "%Y-%m-%dT%H:%M:%S%z").timestamp()
        except ValueError:
            return None


def published(ctx, sids, since, timeout=600):
    """Wait for each box's stop snapshot to publish ('snap → S3 elapsed='), polling the host
    journal once for all of them. {sid: (wall time of the line, elapsed ms)}, failed set."""
    want, done, failed = set(sids), {}, set()
    end = time.time() + timeout
    # "snap → S3 elapsed=… mem=0B" is the line a PARTIAL upload logs just before "not persisting
    # refs": nothing was published, so it must not count (it let a harness evict the only copy).
    pat = re.compile(r"sandbox (sbx_\w+) (snap → S3 elapsed=(\d+)ms rootfs=(\S+) mem=(\S+)|snap→S3 failed|snap→S3 partial)")
    while time.time() < end and want - set(done) - failed:
        out = lk.host_run_all(ctx, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o short-iso-precise "
                               f"| grep -E 'snap → S3 elapsed=|snap→S3 failed|snap→S3 partial'", timeout=120)
        for line in out.splitlines():
            m = pat.search(line)
            # A SID-only completion cannot erase a failure in this observation window.
            if not m or m.group(1) not in want or m.group(1) in failed:
                continue
            if m.group(3) and m.group(5) not in ("0B", "0"):
                done.setdefault(m.group(1), (_jts(line), int(m.group(3))))
            elif not m.group(3) or m.group(5) in ("0B", "0"):
                failed.add(m.group(1))
                done.pop(m.group(1), None)
        if want - set(done) - failed:
            time.sleep(3)
    return done, failed


def evict(ctx, sids, *, proven):
    """What prod's evictor does after publication: drop the local stop snapshot.

    `proven` is published()'s done map: only those boxes are evicted. Evicting a box whose
    snapshot has not reached S3 deletes its only copy; the next start finds no stop-meta and
    cold-boots (the C2 aggressor did exactly that: 98 'state losses' on the load lane,
    2026-10-17, that were the harness's own rm -rf)."""
    unproven = [s for s in sids if s not in proven]
    if unproven:
        ctx.note(f"evict: {len(unproven)} box(es) not proven published, kept local: {unproven[:3]}")
    sids = [s for s in sids if s in proven]
    if not sids:
        return
    paths = " ".join(f"{VMS}/{s}/stop-snap /var/platinum/data/snap-upload/{s}" for s in sids)
    lk.host_run_all(ctx, f"sudo -n rm -rf {paths}", timeout=120)
    time.sleep(1.0)


def resume_events(ctx, since, sids):
    """The host's [resume-timing] v2 events for these boxes: {sid: {resume_*, fetch_*}}."""
    if not since:
        return {}
    out = lk.host_run_all(ctx, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat "
                               f"| grep -F '[resume-timing]'", timeout=120)
    want, ev = set(sids), {}
    for line in out.splitlines():
        try:
            d = json.loads(line[line.index("{"):])
        except ValueError:
            continue
        sid = d.get("sandbox_id")
        if sid not in want:
            continue
        pre = "fetch_" if d.get("operation") == "stop_snapshot_fetch" else "resume_"
        e = ev.setdefault(sid, {})
        e[pre + "total"] = d.get("total_ms")
        e[pre + "mode"] = d.get("mode")
        e[pre + "outcome"] = d.get("outcome")
        for k, v in (d.get("phase_ms") or {}).items():
            e[pre + k] = v
        for k, v in d.items():  # any byte / cache counters the event carries
            if isinstance(v, (int, float)) and re.search(r"bytes|cache|l2|hit", k, re.I):
                e[pre + k] = v
    return ev


def host_df_used(ctx):
    """Data-disk used / size bytes, summed over every host of the target."""
    out = lk.host_run_all(ctx, "sudo -n df -B1 --output=used,size /var/platinum/data | tail -1", timeout=30).split()
    nums = [int(x) for x in out if x.isdigit()]
    if len(nums) < 2 or len(nums) % 2:
        return None, None
    return sum(nums[0::2]), sum(nums[1::2])


def baseline(ctx, tm, seconds=15.0):
    """The hosts' own load before the scenario creates anything (the lane is shared: other plans'
    boxes may still be running). Recorded in the report and as a note when a host is busy, so a
    result on a loaded host is never read as the platform's idle behaviour."""
    t0 = time.time()
    time.sleep(seconds)
    w = tm.window(t0, time.time())
    out = {"cpu_mean": (w.get("host", {}).get("cpu_pct") or {}).get("mean"),
           "by_host": {h: (v.get("cpu_pct") or {}).get("mean") for h, v in (w.get("by_host") or {}).items()}}
    busy = [h for h, c in out["by_host"].items() if isinstance(c, (int, float)) and c > 25] or \
           (["host"] if isinstance(out["cpu_mean"], (int, float)) and out["cpu_mean"] > 25 and not out["by_host"] else [])
    if busy:
        ctx.note(f"baseline: host CPU already busy before the scenario ({out}); results include that load")
    return out


def ratio(a, b):
    return round(a / b, 2) if a is not None and b else None


def verdict(ctx, rules):
    """rules: [(name, ok: bool|None, detail)]. None = not measured (reported, never passed).
    Fails the check on the first broken rule, after recording all of them."""
    ctx.metric("guardrails", [{"rule": n, "ok": ok, "detail": d} for n, ok, d in rules])
    broken = [f"{n}: {d}" for n, ok, d in rules if ok is False]
    unmeasured = [n for n, ok, _ in rules if ok is None]
    if unmeasured:
        ctx.note("not measured: " + ", ".join(unmeasured))
    if broken:
        raise Fail("guardrail broken: " + " | ".join(broken))


# ----------------------------------------------------------------------------- L5

def _cycle(ctx, sid, sha, pid, evict_it, host_ok):
    """One solo stop/(evict)/start; TTFC, verified. None when the snapshot never published."""
    since = lk.host_now(ctx) if host_ok else None
    stop_box(ctx, sid)
    if evict_it:
        done, failed = published(ctx, [sid], since, timeout=600)
        if sid not in done:
            ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
            ctx.wait_state(sid, {"running"}, timeout=300)
            return None
        evict(ctx, [sid], proven=done)
    r = start_box(ctx, sid)
    if not r["ok"]:
        raise Fail(f"solo resume of {sid}: {r['error']}")
    lk.verify_state(ctx, sid, sha, pid, "solo resume")
    return r["ttfc"]


@check("load.resume_storm", "load", kind="perf", cost="destructive")
def resume_storm(ctx):
    """N stopped boxes, each holding dirty RAM and a live process, /start within 5 s: local,
    remote (published + evicted, prod's 88% case) and a 50/50 mix. 0 state losses, remote
    p99 within 3x the solo remote resume, nothing left mid-transition after 120 s."""
    host_ok = lane_only(ctx)
    n = int(lk.scale(ctx, "resume_boxes", 24, 36))  # lane: 40 vCPU / 83 GB allocatable
    mb = int(lk.scale(ctx, "resume_dirty_mb", 256, 256))
    spread_s = float(lk.scale(ctx, "resume_spread_s", 5.0, 5.0))
    variants = [v for v in os.environ.get("GIGA_LOAD_RESUME_VARIANTS", "local,remote,mix").split(",") if v]
    if not host_ok:
        n = min(n, 4)
        variants = [v for v in variants if v == "local"]
    shape = shape_of(ctx, (1, 1024, 10))
    rules, report = [], {"boxes": n, "dirty_mb": mb, "spread_s": spread_s}
    with lk.Telemetry(ctx, lk.load_dir(ctx, "resume_storm")) as tm:
        report["host_baseline"] = baseline(ctx, tm)
        sids = make_boxes(ctx, n, shape)
        armed = dict(zip(sids, par_map(lambda s: lk.arm_state(ctx, s, mb), sids)))
        # solo baselines on the same boxes, before any storm
        solo_local = [_cycle(ctx, s, *armed[s], False, host_ok) for s in sids[:2]]
        report["solo_local_ttfc"] = lk.dist(solo_local)
        solo_remote = []
        if host_ok and any(v in ("remote", "mix") for v in variants):
            solo_remote = [t for t in (_cycle(ctx, s, *armed[s], True, host_ok) for s in sids[2:4]) if t is not None]
            report["solo_remote_ttfc"] = lk.dist(solo_remote)
        for v in variants:
            evict_set = set(sids) if v == "remote" else set(sids[::2]) if v == "mix" else set()
            since = lk.host_now(ctx) if host_ok else None
            stops = par_map(lambda s: stop_box(ctx, s), sids, par=12)
            bad_stops = [(s, c) for s, _, c, _ in stops if c not in (200, 202)]
            if bad_stops:
                raise Fail(f"{v}: {len(bad_stops)} stops failed before the storm: {bad_stops[:3]}")
            row = {"stop_ms": lk.dist([ms for _, ms, _, _ in stops])}
            if evict_set:
                done, failed = published(ctx, sorted(evict_set), since, timeout=900)
                not_pub = evict_set - set(done)
                row["unpublished"] = len(not_pub)
                if failed:
                    row["publish_failed"] = sorted(failed)[:5]
                evict(ctx, sorted(evict_set & set(done)), proven=done)
                evict_set &= set(done)
            gate = threading.Barrier(len(sids))
            t_storm = time.time()

            def fire(ix):
                sid = sids[ix]
                gate.wait()
                time.sleep(ix * spread_s / max(1, len(sids)))
                r = start_box(ctx, sid, deadline_s=120.0)
                r["remote"] = sid in evict_set
                return r
            with cf.ThreadPoolExecutor(len(sids)) as ex:
                rs = list(ex.map(fire, range(len(sids))))
            t_end = time.time()
            ok = [r for r in rs if r["ok"]]
            first_ok = [r for r in ok if r.get("first_ok")]
            shed_out = [r for r in rs if r.get("shed_out")]
            errs = [r for r in rs if not r["ok"] and not r.get("shed_out")]
            stuck = settle_states(ctx, sids, timeout=120)
            losses, probe_errors = check_states(ctx, {s: armed[s] for s in (r["sid"] for r in ok)}, f"resume storm {v}")
            ctx.metric("state_loss", ctx.metrics.get("state_loss", 0) + len(losses))
            ev = resume_events(ctx, since, sids) if host_ok else {}
            modes = {}
            for e in ev.values():
                modes[str(e.get("resume_mode"))] = modes.get(str(e.get("resume_mode")), 0) + 1
            # latency guardrails judge admitted (first-try) starts; sheds have their own rule above
            remote_t = [r["ttfc"] for r in first_ok if r["remote"]]
            local_t = [r["ttfc"] for r in first_ok if not r["remote"]]
            shed_codes = {}
            for r in rs:
                for c in r.get("shed_codes") or []:
                    shed_codes[c] = shed_codes.get(c, 0) + 1
            row.update(ttfc_all=lk.dist([r["ttfc"] for r in ok]), ttfc_local=lk.dist(local_t), ttfc_remote=lk.dist(remote_t),
                       ttfc_admitted_first=lk.dist([r["ttfc"] for r in first_ok]),
                       ttfc_after_shed=lk.dist([r["ttfc"] for r in ok if not r.get("first_ok")]),
                       ok=len(ok), first_try_ok=len(first_ok), shed_boxes=sum(1 for r in rs if r.get("sheds")),
                       shed_n=sum(r.get("sheds") or 0 for r in rs), shed_codes=shed_codes, shed_out=len(shed_out),
                       errors=[r["error"] for r in errs + shed_out][:5], error_n=len(errs),
                       state_losses=[f"{s}: {e}" for s, e in losses][:5], state_loss_n=len(losses),
                       state_probe_errors=[f"{s}: {e}" for s, e in probe_errors][:5], state_probe_error_n=len(probe_errors),
                       stuck_after_120s=stuck, first_running_s=round(min((r["running_at"] for r in ok), default=t_end) - t_storm, 2),
                       last_running_s=round(max((r["running_at"] for r in ok), default=t_end) - t_storm, 2),
                       host_modes=modes,
                       fetch_ms=lk.dist([e["fetch_total"] for e in ev.values() if isinstance(e.get("fetch_total"), (int, float))]),
                       host=tm.window(t_storm, t_end).get("host", {}))
            for r in ok:
                ctx.time(f"resume_storm_{v}_ttfc", r["ttfc"])
            report[v] = row
            rules.append((f"{v}: every state probe passes", not losses and not probe_errors and not errs,
                          f"{len(losses)} lost state, {len(probe_errors)} failed probes, {len(errs)} hard errors: "
                          f"{(row['state_losses'] + row['state_probe_errors'] + [r['error'] for r in errs])[:2]}"))
            rules.append((f"{v}: every box running within 120 s (sheds retried like an SDK)", not shed_out,
                          f"{len(shed_out)} of {len(sids)} still refused after 120 s; {row['shed_boxes']} boxes shed {row['shed_n']}x {shed_codes}"))
            rules.append((f"{v}: nothing mid-transition after 120 s", not stuck, f"stuck: {stuck}"))
            if remote_t:
                base = sorted(solo_remote)[len(solo_remote) // 2] if solo_remote else None
                p99 = lk.pct(remote_t, 99)
                rules.append((f"{v}: remote p99 <= 3x solo remote", None if base is None else p99 <= 3 * base,
                              f"p99 {p99} ms vs solo {base} ms ({ratio(p99, base)}x)"))
            ctx.note(f"{v}: {len(ok)}/{len(sids)} running ({len(first_ok)} on the first try, {row['shed_boxes']} shed {row['shed_n']}x {shed_codes}, "
                     f"{len(shed_out)} never got in), ttfc p50 {row['ttfc_all']['p50']} p99 {row['ttfc_all']['p99']} ms "
                     f"(first-try p99 {row['ttfc_admitted_first']['p99']}, after shed p50 {row['ttfc_after_shed']['p50']}), "
                     f"last running at {row['last_running_s']} s, {len(losses)} state losses, modes {modes}")
        for s in list(ctx.sandboxes):
            ctx.delete(s)
    report["telemetry"] = tm.summary
    ctx.metric("resume_storm", report)
    verdict(ctx, rules)


# ----------------------------------------------------------------------------- L6

class Victim:
    """A box on the same host that keeps an exec loop (every 200 ms) and a create cycle
    (create -> first exec -> delete, back to back) going, timing both."""

    def __init__(self, ctx, sid, create_shape):
        self.ctx, self.sid, self.shape = ctx, sid, create_shape
        self.execs, self.creates, self.errors = [], [], []
        self._stop = threading.Event()
        self._th = []

    def _exec_loop(self):
        while not self._stop.is_set():
            t0 = clock()
            code, b, _ = self.ctx.req("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": "true", "timeout_ms": 30000},
                                      timeout=90, retry_503=False)
            if code == 200:
                self.execs.append((time.time(), (clock() - t0) * 1000.0))
            else:
                self.errors.append(f"exec {code}")
            self._stop.wait(0.2)

    def _create_loop(self):
        while not self._stop.is_set():
            t0 = clock()
            try:
                sid, _ = self.ctx.create(template=tpl(self.ctx), shape=self.shape, metadata={"giga_load": "victim-create"})
                out, _, _ = self.ctx.exec(sid, "echo ttfc", check_rc=False)
                if out.strip() == "ttfc":
                    self.creates.append((time.time(), (clock() - t0) * 1000.0))
                else:
                    self.errors.append("create first exec wrong")
                self.ctx.delete(sid)
                if sid in self.ctx.sandboxes:
                    self.ctx.sandboxes.remove(sid)
                self._stop.wait(2.0)  # ~1 cycle / 3.5 s: keeps a 5-min storm inside the check's sandbox budget
            except Skip:
                return
            except Exception as e:  # noqa: BLE001
                self.errors.append(f"create: {str(e)[:80]}")
                self._stop.wait(2)

    def start(self):
        for fn in (self._exec_loop, self._create_loop):
            t = threading.Thread(target=fn, daemon=True)
            t.start()
            self._th.append(t)
        return self

    def stop(self):
        self._stop.set()
        for t in self._th:
            t.join(timeout=300)

    def window(self, t0, t1):
        e = [ms for t, ms in self.execs if t0 <= t <= t1]
        c = [ms for t, ms in self.creates if t0 <= t <= t1]
        return {"exec": lk.dist(e), "create_ttfc": lk.dist(c)}


@check("load.stop_storm", "load", kind="perf", cost="destructive")
def stop_storm(ctx):
    """M boxes with dirty RAM stop at once beside a victim's exec and create loops: every
    snapshot published within 5 min, the data disk under its guard, the victim's exec p99
    within 3x and create TTFC within 2x of solo, and every box resumes as the same machine."""
    host_ok = lane_only(ctx)
    m = int(lk.scale(ctx, "stop_boxes", 20, 32))  # lane: 32 x 1c/2GB + victim fits 40 vCPU / 83 GB
    mb = int(lk.scale(ctx, "stop_dirty_mb", 512, 512))
    if not host_ok:
        m = min(m, 3)
    shape = shape_of(ctx, (1, 2048, 10))
    guard = float(ctx.t.meta.get("disk_guard_pct") or DISK_GUARD_PCT)
    rules, report = [], {"boxes": m, "dirty_mb": mb}
    with lk.Telemetry(ctx, lk.load_dir(ctx, "stop_storm")) as tm:
        report["host_baseline"] = baseline(ctx, tm)
        victim_sid = make_boxes(ctx, 1, (1, 1024, 10), what="victim")[0]
        sids = make_boxes(ctx, m, shape)
        armed = dict(zip(sids, par_map(lambda s: lk.arm_state(ctx, s, mb), sids)))
        v = Victim(ctx, victim_sid, (1, 1024, 10)).start()
        t_solo = time.time()
        time.sleep(float(lk.scale(ctx, "stop_solo_s", 40, 60)))
        t_storm = time.time()
        solo = v.window(t_solo, t_storm)
        since = lk.host_now(ctx) if host_ok else None
        stops = par_map(lambda s: stop_box(ctx, s), sids, par=len(sids))
        t_stopped = time.time()
        bad = [(s, c) for s, _, c, _ in stops if c not in (200, 202)]
        call_t = {s: t for s, _, _, t in stops}
        done, failed = published(ctx, sids, since, timeout=600) if host_ok else ({}, set())
        t_pub = time.time()
        v.stop()
        storm = v.window(t_storm, t_pub)
        pub_s = [done[s][0] - call_t[s] for s in done if done[s][0]]
        win = tm.window(t_storm, t_pub).get("host", {})
        report.update(stop_ms=lk.dist([ms for _, ms, _, _ in stops]), stop_failed=bad[:5],
                      published=len(done), publish_failed=sorted(failed)[:5], publish_s=lk.dist(pub_s),
                      publish_elapsed_ms=lk.dist([e for _, e in done.values()]),
                      all_stopped_s=round(t_stopped - t_storm, 1), window_s=round(t_pub - t_storm, 1),
                      victim_solo=solo, victim_storm=storm, victim_errors=v.errors[:10],
                      host=win)
        # every box comes back as the same machine
        starts = par_map(lambda s: start_box(ctx, s, deadline_s=180.0), sids, par=8)
        start_errs = [r["error"] for r in starts if not r["ok"]]
        losses, probe_errors = check_states(ctx, {r["sid"]: armed[r["sid"]] for r in starts if r["ok"]}, "after the stop storm")
        ctx.metric("state_loss", ctx.metrics.get("state_loss", 0) + len(losses))
        report.update(resume_errors=start_errs[:5], state_losses=[f"{s}: {e}" for s, e in losses][:5],
                      state_probe_errors=[f"{s}: {e}" for s, e in probe_errors][:5])
        for s in list(ctx.sandboxes):
            ctx.delete(s)
    report["telemetry"] = tm.summary
    ctx.metric("stop_storm", report)
    for _, ms, _, _ in stops:
        ctx.time("stop_storm_stop_ms", ms)
    disk_max = (win.get("data_disk_used_pct") or {}).get("max")
    e_solo, e_storm = solo["exec"]["p99"], storm["exec"]["p99"]
    c_solo, c_storm = solo["create_ttfc"]["p50"], storm["create_ttfc"]["p50"]
    rules += [
        ("every stop succeeded", not bad, f"{len(bad)} failed: {bad[:3]}"),
        ("every snapshot published within 5 min", None if not host_ok else (len(done) == len(sids) and max(pub_s or [0]) <= 300),
         f"{len(done)}/{len(sids)} published, slowest {round(max(pub_s or [0]), 1)} s, failed {sorted(failed)[:3]}"),
        ("data disk under its guard", None if disk_max is None else disk_max < guard, f"peak {disk_max}% vs guard {guard}%"),
        ("victim exec p99 <= 3x solo", None if not (e_solo and e_storm) else e_storm <= 3 * e_solo,
         f"{e_storm} vs {e_solo} ms ({ratio(e_storm, e_solo)}x)"),
        ("victim create TTFC <= 2x solo", None if not (c_solo and c_storm) else c_storm <= 2 * c_solo,
         f"p50 {c_storm} vs {c_solo} ms ({ratio(c_storm, c_solo)}x), {storm['create_ttfc']['n']} creates in the storm"),
        ("every box resumes as the same machine", not start_errs and not losses and not probe_errors,
         f"{len(start_errs)} resume errors, {len(losses)} state losses, {len(probe_errors)} failed probes: "
         f"{(start_errs + [e for _, e in losses] + [e for _, e in probe_errors])[:2]}"),
    ]
    ctx.note(f"{len(sids)} stops: p50 {report['stop_ms']['p50']} ms, all stopped in {report['all_stopped_s']} s; "
             f"published {len(done)}/{len(sids)} (slowest {round(max(pub_s or [0]), 1)} s); victim exec p99 {e_solo} -> {e_storm} ms, "
             f"create p50 {c_solo} -> {c_storm} ms; disk peak {disk_max}%")
    verdict(ctx, rules)


# ----------------------------------------------------------------------------- L11

def _fork(ctx, parent):
    """One fork, timed to a trivial first command. Phases (ms from the POST): post (the fork
    call returned: the parent's snapshot plus admission), running (the child first read
    running), ttfc (`echo ttfc` answered). The working set is checked by _verify_ws AFTER the
    clock: hashing 768 MiB in 20 guests at once is the host's disk and CPU, not fork latency
    (the first lane run timed it and read ~190 ms per extra child as serialisation, 2026-10-17).
    A 503 is not retried: a fork the platform refused is a shed, reported, never hidden."""
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{parent}/fork", {}, timeout=300, retry_503=False)
    t_post = clock()
    child = sk.new_sandbox_id(b)
    if code in (429, 503):  # a refusal with a code is a shed (LOAD.md §1.3), reported apart from errors
        return {"ok": False, "shed": True, "code": code, "error": f"shed {code}: {str((b or {}).get('error') if isinstance(b, dict) else b)[:80]}"}
    if code not in (200, 201, 202) or not child:
        return {"ok": False, "error": f"fork -> {code}: {str(b)[:160]}"}
    ctx.sandboxes.append(child)
    ctx.created += 1
    try:
        ctx.wait_state(child, {"running"}, timeout=300, step=0.2)
        t_run = clock()
        out, _, _ = ctx.exec(child, "echo ttfc", check_rc=False)
    except Fail as e:
        return {"ok": False, "child": child, "error": str(e)[:200]}
    t1 = clock()
    if out.strip() != "ttfc":
        return {"ok": False, "child": child, "error": f"first exec printed {out.strip()[:40]!r}"}
    return {"ok": True, "child": child, "ttfc": (t1 - t0) * 1000.0, "post_ms": (t_post - t0) * 1000.0,
            "running_ms": (t_run - t0) * 1000.0, "snapshot_took_ms": (b or {}).get("snapshot_took_ms")}


def _verify_ws(ctx, r, sha):
    """The child holds the parent's working set, byte for byte (after the clock stopped)."""
    if not r["ok"]:
        return r
    t0 = clock()
    try:
        out, _, _ = ctx.exec(r["child"], "sha256sum /root/giga-ws | cut -c1-64", check_rc=False, timeout_ms=300000)
    except Fail as e:
        return {**r, "ok": False, "error": f"working-set check: {str(e)[:180]}"}
    r["hash_ms"] = (clock() - t0) * 1000.0
    if out.strip() != sha:
        return {**r, "ok": False, "error": f"child working set sha {out.strip()[:16]} != parent {sha[:16]}"}
    return r


@check("load.fork_storm", "load", kind="perf", cost="destructive")
def fork_storm(ctx):
    """One parent with a working set on disk forks 5/10/20 (lane: 36) children at once: each
    child has the parent's bytes, siblings don't see each other, per-child host disk <= 10% of
    the parent's, child p99 at 20 <= 1.5x a single fork, the parent keeps answering."""
    host_ok = lane_only(ctx)
    levels = [int(x) for x in lk.scale(ctx, "fork_levels", [5, 10, 20], [5, 10, 20, 36])]  # lane: 37 x 1c/2GB
    ws_mb = int(lk.scale(ctx, "fork_ws_mb", 512, 768))
    if not host_ok:
        levels = [min(levels[0], 3)]
    shape = shape_of(ctx, (1, 2048, 20))
    rules, report = [], {"levels": levels, "working_set_mb": ws_mb}
    with lk.Telemetry(ctx, lk.load_dir(ctx, "fork_storm")) as tm:
        report["host_baseline"] = baseline(ctx, tm)
        parent = make_boxes(ctx, 1, shape, what="fork parent")[0]
        report["parent"] = parent  # host_commands correlate by sandboxes.forked_from_id
        ctx.exec(parent, f"head -c {ws_mb}M /dev/urandom > /root/giga-ws && sync", timeout_ms=300000)
        sha = ctx.exec(parent, "sha256sum /root/giga-ws | cut -c1-64")[0].strip()
        used = ctx.exec(parent, "df -B1 --output=used / | tail -1")[0].strip()
        parent_disk = int(used) if used.isdigit() else None
        # the parent's FIRST fork also pays its first memory snapshot (11.7 s on the twin, 2026-10-17):
        # time it apart, then a second single fork is the baseline the storm is compared with
        first = _verify_ws(ctx, _fork(ctx, parent), sha)
        if not first["ok"]:
            raise Fail(f"first fork: {first['error']}")
        ctx.delete(first["child"])
        report["first_fork_ttfc"] = round(first["ttfc"], 1)
        solo = _verify_ws(ctx, _fork(ctx, parent), sha)
        if not solo["ok"]:
            raise Fail(f"single fork: {solo['error']}")
        ctx.delete(solo["child"])
        report["single_fork_ttfc"] = round(solo["ttfc"], 1)
        report["single_fork"] = {k: round(solo[k], 1) for k in ("post_ms", "running_ms", "ttfc", "hash_ms")}
        for n in levels:
            before, _ = host_df_used(ctx) if host_ok else (None, None)
            lat, stop_p = [], threading.Event()

            def parent_loop():
                while not stop_p.is_set():
                    t0 = clock()
                    code, _, _ = ctx.req("POST", f"/v1/sandboxes/{parent}/exec", {"cmd": "true"}, timeout=60)
                    if code == 200:
                        lat.append((clock() - t0) * 1000.0)
                    stop_p.wait(0.2)
            pt = threading.Thread(target=parent_loop, daemon=True)
            pt.start()
            gate = threading.Barrier(n)

            def go(_):
                gate.wait()
                return _fork(ctx, parent)
            t0 = time.time()
            with cf.ThreadPoolExecutor(n) as ex:
                rs = list(ex.map(go, range(n)))
            t1 = time.time()
            stop_p.set()
            pt.join(timeout=60)
            # TTFC is in; now every admitted child's bytes, off the clock
            rs = par_map(lambda r: _verify_ws(ctx, r, sha), rs, par=8)
            after, _ = host_df_used(ctx) if host_ok else (None, None)
            ok = [r for r in rs if r["ok"]]
            per_child = (after - before) / max(1, len(ok)) if before is not None and after is not None else None
            iso = None
            if len(ok) >= 2:
                a, b = ok[0]["child"], ok[1]["child"]
                ctx.exec(a, "echo sib > /root/giga-sib && sync")
                seen_b = ctx.exec(b, "cat /root/giga-sib 2>/dev/null || echo none", check_rc=False)[0].strip()
                seen_p = ctx.exec(parent, "cat /root/giga-sib 2>/dev/null || echo none", check_rc=False)[0].strip()
                iso = seen_b == "none" and seen_p == "none"
            shed = [r for r in rs if r.get("shed")]
            hard = [r for r in rs if not r["ok"] and not r.get("shed")]
            ts = sorted(r["ttfc"] for r in ok)
            per_child_ms = round((ts[-1] - ts[0]) / max(1, len(ts) - 1), 1) if len(ts) >= 2 else None
            row = {"n": n, "ok": len(ok), "shed": len(shed), "shed_reasons": sorted({r["error"] for r in shed})[:3],
                   "ms_per_extra_child": per_child_ms,  # ~constant => the children are served one after another
                   "errors": [r["error"] for r in hard][:5],
                   "ttfc": lk.dist([r["ttfc"] for r in ok]), "wall_s": round(t1 - t0, 1),
                   # where each child's time went: the fork call, then boot to running, then the first command
                   "phases": {k: lk.dist([r[k] for r in ok if r.get(k) is not None])
                              for k in ("post_ms", "running_ms", "snapshot_took_ms", "hash_ms")},
                   "children": [{"id": r["child"], **{k: round(r[k], 1) for k in ("post_ms", "running_ms", "ttfc") if r.get(k) is not None}}
                                for r in ok],
                   "per_child_disk_mb": None if per_child is None else round(per_child / 1e6, 1),
                   "parent_exec": lk.dist(lat), "isolated": iso, "host": tm.window(t0, t1).get("host", {})}
            report[f"n{n}"] = row
            for r in ok:
                ctx.time(f"fork_storm_n{n}_ttfc", r["ttfc"])
            rules.append((f"n={n}: every admitted child has the parent's bytes", not hard, f"{len(hard)} failed: {row['errors'][:2]}"))
            rules.append((f"n={n}: no fork shed below the host's capacity", None if shed and not host_ok else not shed,
                          f"{len(shed)} of {n} shed: {row['shed_reasons'][:2]}"))
            rules.append((f"n={n}: siblings and parent isolated", iso, "a sibling's write was visible" if iso is False else "fewer than 2 children"))
            if per_child is not None and parent_disk:
                rules.append((f"n={n}: per-child disk <= 10% of the parent's", per_child <= 0.10 * parent_disk,
                              f"{round(per_child / 1e6, 1)} MB per child vs parent {round(parent_disk / 1e6)} MB"))
            if n == 20 or (n == max(levels) and 20 not in levels):
                p99 = row["ttfc"]["p99"]
                rules.append((f"n={n}: child p99 <= 1.5x a single fork", None if p99 is None else p99 <= 1.5 * solo["ttfc"],
                              f"{p99} vs {round(solo['ttfc'], 1)} ms ({ratio(p99, solo['ttfc'])}x)"))
            ctx.note(f"n={n}: {len(ok)}/{n} ok, ttfc p50 {row['ttfc']['p50']} p99 {row['ttfc']['p99']} ms (single {round(solo['ttfc'])}), "
                     f"per child {row['per_child_disk_mb']} MB, parent exec p99 {row['parent_exec']['p99']} ms")
            par_map(lambda r: ctx.delete(r["child"]), ok, par=8)
            time.sleep(10)
        for s in list(ctx.sandboxes):
            ctx.delete(s)
    report["telemetry"] = tm.summary
    ctx.metric("fork_storm", report)
    verdict(ctx, rules)


# ----------------------------------------------------------------------------- L20

PREFIX_MB = 64  # bytes checked on every box; the full 2 GB is hashed on FULL_CHECKS boxes only
FULL_CHECKS = 4


def _wave(ctx, name, n, shape):
    """n creates at once. TTFC ends at a trivial first command; the template's bytes are checked
    AFTER the clock stops (a 2 GB sha256 in 32 guests at once is CPU, not start latency: the first
    lane run timed it and reported 26-37 s 'TTFC', 2026-10-17)."""
    gate = threading.Barrier(n)

    def one(i):
        gate.wait()
        t0 = clock()
        try:
            sid, _ = ctx.create(template=name, shape=shape, metadata={"giga_load": "cold-wave"})
        except Skip:
            raise
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": str(e)[:200]}
        out, _, _ = ctx.exec(sid, "echo ttfc", check_rc=False)
        if out.strip() != "ttfc":
            return {"ok": False, "sid": sid, "error": f"first exec printed {out.strip()[:40]!r}"}
        return {"ok": True, "sid": sid, "i": i, "ttfc": (clock() - t0) * 1000.0}
    with cf.ThreadPoolExecutor(n) as ex:
        rs = list(ex.map(one, range(n)))

    def verify(r):
        if not r["ok"]:
            return r
        prefix = ctx.exec(r["sid"], f"head -c {PREFIX_MB}M /opt/giga-blob | sha256sum | cut -c1-16", check_rc=False,
                          timeout_ms=120000)[0].strip()
        r["prefix"] = prefix
        if r["i"] < FULL_CHECKS:
            r["blob"] = ctx.exec(r["sid"], "sha256sum /opt/giga-blob | cut -c1-16", check_rc=False, timeout_ms=300000)[0].strip()
        return r
    return par_map(verify, rs, par=8)


def _gate_waits(ctx, since, sids):
    """materialize ms and the hot-template gate outcome per create, from the host's [perf] lines."""
    out = lk.host_run_all(ctx, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | grep -F '[perf]'", timeout=120)
    want, rows = set(sids), {}
    for line in out.splitlines():
        m = re.search(r"\[perf\] (sbx_\w+) materialize=(\d+)ms \(([^)]*)\)", line)
        if m and m.group(1) in want:
            gate = re.search(r"gate=(\w+)", m.group(3))
            rows[m.group(1)] = {"materialize_ms": int(m.group(2)), "gate": gate.group(1) if gate else None}
    return rows


@check("load.cold_template_wave", "load", kind="perf", cost="destructive")
def cold_template_wave(ctx):
    """A fresh template with 2 GB of unique data; 16 creates at once on a host holding none of
    its chunks, then 16 warm: cold p99 <= 3x warm p99, every create succeeds with the right
    bytes, and the host pulls the template's bytes once (NIC rx ~ 1x the unique size), not
    once per create."""
    host_ok = lane_only(ctx)
    n = int(lk.scale(ctx, "wave_creates", 16, 32))  # lane: 32 x 1c fits 40 vCPU
    blob_mb = int(lk.scale(ctx, "wave_blob_mb", 2048, 2048))
    if not host_ok:
        n, blob_mb = min(n, 3), 64
    shape = shape_of(ctx, (1, 1024, 10))
    name = f"giga-cold-{ctx.run_id.lower()}"[:64]
    rules, report = [], {"creates": n, "blob_mb": blob_mb}
    marker = f"/tmp/giga-cold-{ctx.run_id}"
    if host_ok:
        lk.host_run_all(ctx, f"touch {marker}", timeout=30)
    # the run id makes the spec unique: an identical spec is served from an earlier build (round 2 on
    # the lane, 2026-10-17, got a 35 s "build", 18 MB of fetch and 59 ms materialize — not cold at all)
    steps = [{"op": "run", "cmd": f"echo {ctx.run_id} > /opt/giga-run && head -c {blob_mb}M /dev/urandom > /opt/giga-blob "
                                  f"&& sha256sum /opt/giga-blob | cut -c1-16 > /opt/giga-blob.sha"}]
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {"name": name, "base_image": "debian:12-slim", "steps": steps,
                                                             "default_ram_mb": 1024, "size_mb": blob_mb + 1536}, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"setup: from-spec -> {code}: {str(b)[:200]}")
    try:
        end = time.time() + 1800
        st = None
        while time.time() < end:
            c2, b2, _ = ctx.req("GET", f"/v1/templates/{tid}", timeout=30)
            st = (b2 or {}).get("state") if c2 == 200 and isinstance(b2, dict) else None
            if st in ("ready", "failed", "deprecated"):
                break
            time.sleep(5)
        report["build_ms"] = round((clock() - t0) * 1000.0)
        if st != "ready":
            raise Fail(f"setup: template build ended {st!r}")
        with lk.Telemetry(ctx, lk.load_dir(ctx, "cold_template_wave")) as tm:
            report["host_baseline"] = baseline(ctx, tm)
            # first create (also proves the bytes), then make the host cold for this template
            probe = _wave(ctx, name, 1, shape)[0]
            if not probe["ok"]:
                raise Fail(f"setup: first create from the new template: {probe['error']}")
            want_sha = ctx.exec(probe["sid"], "cat /opt/giga-blob.sha")[0].strip()
            if probe.get("blob") != want_sha:
                raise Fail(f"setup: the template's blob hashes to {probe.get('blob')} in a sandbox, the build recorded {want_sha}")
            want_prefix = probe["prefix"]
            ctx.delete(probe["sid"])
            dropped = None
            if host_ok:
                time.sleep(15)  # deletes settle; nothing may hold the template's rootfs open
                out = lk.host_run_all(ctx, (
                    f"sudo -n sh -c 'n=0; for d in {TEMPLATES}/*{name}*; do [ -d \"$d\" ] || continue; "
                    f"rm -f \"$d\"/rootfs.ext4 \"$d\"/rootfs.ext4.*; done; "
                    f"find {CHUNKS} -type f -newer {marker} | while read f; do rm -f \"$f\"; n=$((n+1)); echo x; done | wc -l'"), timeout=300)
                dropped = sum(int(x) for x in out.split() if x.isdigit())
                report["chunks_dropped"] = dropped
            phases = {}
            for label in ("cold", "warm"):
                since = lk.host_now(ctx) if host_ok else None
                ta = time.time()
                rs = _wave(ctx, name, n, shape)
                tb = time.time()
                ok = [r for r in rs if r["ok"]]
                wrong = [r for r in ok if r.get("prefix") != want_prefix or ("blob" in r and r["blob"] != want_sha)]
                host_w = tm.window(ta, tb).get("host", {})
                rx_mb = host_w.get("net_rx_delta_mb")  # summed over hosts by Telemetry
                rx_by_host = {h: v.get("net_rx_delta_mb") for h, v in (tm.window(ta, tb).get("by_host") or {}).items()}
                gw = _gate_waits(ctx, since, [r["sid"] for r in ok]) if host_ok else {}
                phases[label] = gw
                report[label] = {"ok": len(ok), "errors": [r["error"] for r in rs if not r["ok"]][:5],
                                 "wrong_bytes": len(wrong), "ttfc": lk.dist([r["ttfc"] for r in ok]),
                                 "materialize_ms": lk.dist([g["materialize_ms"] for g in gw.values()]),
                                 "gates": sorted({str(g["gate"]) for g in gw.values()}),
                                 "net_rx_mb": rx_mb, "net_rx_mb_by_host": rx_by_host, "wall_s": round(tb - ta, 1), "host": host_w,
                                 "full_checks": sum(1 for r in ok if "blob" in r), "prefix_checks": sum(1 for r in ok if "prefix" in r)}
                for r in ok:
                    ctx.time(f"wave_{label}_ttfc", r["ttfc"])
                par_map(lambda r: ctx.delete(r["sid"]), ok, par=8)
                time.sleep(10)
        cold, warm = report["cold"], report["warm"]
        cp99, wp99 = cold["ttfc"]["p99"], warm["ttfc"]["p99"]
        # was the cold wave cold? its hosts must have pulled a real share of the template, or the
        # cold-vs-warm and one-fetch rules have nothing to judge (reported as not measured, never passed)
        rx_hosts = [v for v in (cold["net_rx_mb_by_host"] or {}).values() if isinstance(v, (int, float))] or \
                   ([cold["net_rx_mb"]] if isinstance(cold["net_rx_mb"], (int, float)) else [])
        was_cold = None if not host_ok else bool(rx_hosts) and max(rx_hosts) >= 0.5 * blob_mb
        report["cache_was_cold"] = was_cold
        if was_cold is False:
            ctx.note(f"the cold wave was NOT cold: its busiest host pulled {max(rx_hosts or [0])} MB of a {blob_mb} MB template "
                     f"(materialize p50 {cold['materialize_ms']['p50']} ms); cold rules not measured")
        rules += [
            ("every create succeeded with the template's bytes",
             cold["ok"] == n and warm["ok"] == n and not cold["wrong_bytes"] and not warm["wrong_bytes"],
             f"cold {cold['ok']}/{n} ({cold['wrong_bytes']} wrong), warm {warm['ok']}/{n} ({warm['wrong_bytes']} wrong): {cold['errors'][:1]}"),
            ("cold p99 <= 3x warm p99", None if not (cp99 and wp99) or not was_cold else cp99 <= 3 * wp99, f"{cp99} vs {wp99} ms ({ratio(cp99, wp99)}x)"),
            # each host may pull the template once: judge the worst host, not the sum over hosts
            ("one fetch of the template per host (each host's rx <= 1.5x the unique bytes)",
             None if not host_ok or not was_cold or not (cold["net_rx_mb_by_host"] or cold["net_rx_mb"] is not None) else
             max([v for v in (cold["net_rx_mb_by_host"] or {}).values() if isinstance(v, (int, float))] or [cold["net_rx_mb"] or 0]) <= 1.5 * blob_mb,
             f"cold wave pulled {cold['net_rx_mb']} MB in all ({cold['net_rx_mb_by_host'] or 'one host'}) for {blob_mb} MB of unique data; chunks dropped {dropped}"),
        ]
        ctx.note(f"cold p50/p99 {cold['ttfc']['p50']}/{cp99} ms, warm {warm['ttfc']['p50']}/{wp99} ms; cold rx {cold['net_rx_mb']} MB; "
                 f"materialize cold p50 {cold['materialize_ms']['p50']} warm {warm['materialize_ms']['p50']} ms; gates {cold['gates']}/{warm['gates']}")
        report["telemetry"] = tm.summary
    finally:
        for s in list(ctx.sandboxes):
            ctx.delete(s)
        for _ in range(18):
            c3, _, _ = ctx.req("DELETE", f"/v1/templates/{tid}", timeout=60)
            if c3 != 409:
                break
            time.sleep(5)
        if host_ok:
            lk.host_run_all(ctx, f"rm -f {marker}", timeout=30)
    ctx.metric("cold_template_wave", report)
    verdict(ctx, rules)
