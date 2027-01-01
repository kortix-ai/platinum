"""More load scenarios (LOAD.md §3 F, L22–L30). DESTRUCTIVE, opt-in GIGA_LOAD=1.

  load.host_upgrade_roll     L3 at 1× while every host gets the deploy-hosts treatment (new
                             host-agent + CH inodes, agent restart, health gate): running VMs
                             must not notice (guest heartbeat gap, exec probe gap, same machine)
  load.density               many stopped + idle running boxes per host, then the L3 mix: host
                             heartbeat cadence, agent RSS/threads, op p99 vs low density
  load.long_connections      thousands of WebSockets + SSE streams held through the edge:
                             drops, echo latency, new-connection TTFB during the hold
  load.thundering_herd       the CP is cut for 20 s under load (own-CP targets only — the load
                             lane, never the bench CP the ratings use): time to full service,
                             CP /health round-trip, DB connections, hosts back
  load.s3_saturation         a remote resume storm and a stop storm at once on every host:
                             fetch/upload MB/s, resume tail, publish time, state of every box
  load.fragmentation         random shapes fill the fleet, half are deleted, then large shapes
                             are asked for: /v1/capacity must predict admission exactly
  load.drain_under_load      L3 runs while a host is drained (POST /v1/admin/hosts/:id/drain):
                             0 placements on it, stopped boxes leave, state kept, no user error
  load.autostop_wake_cycles  boxes with a 1-min autostop are woken through their preview again
                             and again: failed wakes, wake latency, the process survives
  load.clock_and_timers      timers in guests through stop/resume cycles: skew after every
                             resume, doubled firings, backwards monotonic jumps

Every scenario: the target must allow "destructive" and name its hosts (loadmix.load_target),
runs under the target's lock (twin-run / lane-run), sweeps what it created, and reports
`kind=perf` rows whose status is FAIL when a guardrail from LOAD.md broke.
"""
from __future__ import annotations

import asyncio
import base64
import concurrent.futures as cf
import json
import os
import random
import ssl
import threading
import time
import urllib.parse

import chaos
import core
import gutil
import loadkit as lk
import loadmix as lm
from core import Fail, Skip, StateLoss, check

# ----------------------------------------------------------------------------- guards / clients


def _guard(ctx, need_hosts=1, own_cp=False):
    lm.load_target(ctx)
    hosts = lm.hosts_of(ctx)
    if len(hosts) < need_hosts:
        raise Skip(f"needs ≥{need_hosts} hosts with access; {ctx.t.name} has {len(hosts)} (run it on the load lane)")
    if own_cp and chaos._local_cp(ctx):
        raise Skip("cuts the control plane: only on a target with its own CP (the load lane), never the bench CP the ratings use")
    return hosts


def _large(ctx):
    return ctx.t.meta.get("load_scale") == "large"


def _admin(ctx):
    """A client with the target's operator credential (meta.admin_key_file), for /v1/admin."""
    path = ctx.t.meta.get("admin_key_file")
    if not path:
        raise Skip("needs meta.admin_key_file (operator credential) for /v1/admin")
    try:
        key = open(os.path.expanduser(path)).read().strip()
    except OSError as e:
        raise Skip(f"admin key unreadable: {e}")
    t = core.Target(name=f"{ctx.t.name}:admin", api=ctx.t.api, key=key, allow=ctx.t.allow, template=ctx.t.template,
                    shape=ctx.t.shape, budget_sandboxes=0, meta=ctx.t.meta)
    return core.Ctx(t, ctx.run_id)


def _host_ids(ctx):
    """{public_ip: host_id} of ready/draining hosts, from the CP's own DB."""
    rows = chaos.db(ctx, "SELECT id, public_ip, state FROM hosts WHERE state IN ('ready', 'draining')")
    return {r[1]: r[0] for r in rows}


def _host_of_sbx(ctx, sids):
    if not sids:
        return {}
    ids = ",".join(f"'{s}'" for s in sids)
    return {r[0]: r[1] for r in chaos.db(ctx, f"SELECT id, host_id FROM sandboxes WHERE id IN ({ids})")}


# ----------------------------------------------------------------------------- continuity probes

HB_FILE = "/run/giga-hb"


def hb_start(org, sid, period=0.1):
    """A guest-side heartbeat: a timestamp every `period` s into HB_FILE. Any gap in it is
    time the guest did not run (a paused, frozen or restarted VM) — the probe users feel."""
    org.exec(sid, f"rm -f {HB_FILE}; setsid sh -c 'while :; do date +%s.%N >> {HB_FILE}; sleep {period}; done' "
                  f"</dev/null >/dev/null 2>&1 & " + gutil.sh_wait_file(HB_FILE))


def hb_gap(org, sid, since=None):
    """(max gap s, samples) of the guest heartbeat since `since` (epoch s, guest clock)."""
    cond = f"$1>={since:.3f}" if since else "1"
    out, rc, _ = org.exec(sid, f"awk '{cond} {{ if (n++) {{ d=$1-p; if (d>m) m=d }} p=$1 }} END {{ printf \"%.3f %d\\n\", m, n }}' "
                               f"{HB_FILE}", check_rc=False)
    f = out.split()
    if rc != 0 or len(f) < 2:
        return None, 0
    return float(f[0]), int(f[1])


class ExecProbe:
    """A client polling one box with exec every `period` s: the terminal-like probe. gap_s is the
    longest time between two successful execs; errors are non-shed failures."""

    def __init__(self, org, sid, period=0.2):
        self.org, self.sid, self.period = org, sid, period
        self.ok_t, self.errors, self.lat = [], [], []
        self._stop = threading.Event()
        self._th = threading.Thread(target=self._loop, daemon=True)

    def _loop(self):
        k = 0
        while not self._stop.is_set():
            k += 1
            t0 = time.time()
            tok = f"p{k}"
            code, b, _ = self.org.req("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": f"echo {tok}", "timeout_ms": 10000},
                                      timeout=30, retry_503=False, retry_429=True)
            out = ((b.get("result") or b) if isinstance(b, dict) else {})
            if code == 200 and str(out.get("stdout", "")).strip() == tok:
                self.ok_t.append(time.time())
                self.lat.append((time.time() - t0) * 1000)
            elif code not in lk.SHED_CODES:
                self.errors.append(f"{code}:{str(b)[:80]}")
            self._stop.wait(max(0.0, self.period - (time.time() - t0)))

    def start(self):
        self._th.start()
        return self

    def stop(self):
        self._stop.set()
        self._th.join(60)
        gaps = [b - a for a, b in zip(self.ok_t, self.ok_t[1:])]
        return {"sid": self.sid, "ok": len(self.ok_t), "errors": len(self.errors), "error_kinds": self.errors[:3],
                "gap_s": round(max(gaps), 2) if gaps else None, "p99_ms": lk.pct(self.lat, 99)}


VM_SET = (r"for f in /proc/[0-9]*/comm; do c=$(cat $f 2>/dev/null) || continue; [ \"$c\" = cloud-hyperviso ] || continue; "
          r"p=${f#/proc/}; sed -n 's#.*\(sbx_[A-Za-z0-9]*\).*#\1#p' /proc/${p%/comm}/cgroup 2>/dev/null | head -1; done | sort -u")


def vm_set(host):
    """Sandbox ids with a live VMM on the host — comm + cgroup only (never pgrep -f: a VMM wedged
    in exit_mm hangs any cmdline read, 2026-10-16)."""
    return set(chaos.host_run(host, VM_SET, timeout=60).split())


class HeartbeatWatch:
    """Samples hosts.last_heartbeat every `period` s from the CP DB: per host, the longest time the
    CP went without a fresh heartbeat (what placement and the reconciler see)."""

    def __init__(self, ctx, period=1.0):
        self.ctx, self.period = ctx, period
        self.last, self.max_gap, self.seen = {}, {}, {}
        self._stop = threading.Event()
        self._th = threading.Thread(target=self._loop, daemon=True)

    def _loop(self):
        while not self._stop.is_set():
            try:
                rows = chaos.db(self.ctx, "SELECT id, extract(epoch FROM last_heartbeat) FROM hosts "
                                          "WHERE state IN ('ready', 'draining')")
                now = time.time()
                for hid, ts in rows:
                    ts = float(ts or 0)
                    prev = self.last.get(hid)
                    if prev is None or ts > prev:
                        self.last[hid] = ts
                        self.seen[hid] = now
                    self.max_gap[hid] = max(self.max_gap.get(hid, 0.0), now - self.seen.get(hid, now))
            except Exception:  # noqa: BLE001 — a missed sample is not a heartbeat gap
                pass
            self._stop.wait(self.period)

    def start(self):
        self._th.start()
        return self

    def stop(self):
        self._stop.set()
        self._th.join(30)
        return {h: round(g, 1) for h, g in self.max_gap.items()}


def _agent_stats(host):
    """host-agent RSS MB / threads / FDs (pgrep -x is exact-name, no cmdline read)."""
    out = chaos.host_run(host, "p=$(pgrep -xo host-agent); [ -n \"$p\" ] && awk '/^VmRSS|^Threads/{print $2}' /proc/$p/status "
                               "&& ls /proc/$p/fd | wc -l", timeout=30).split()
    if len(out) >= 3:
        return {"agent_rss_mb": int(out[0]) // 1024, "agent_threads": int(out[1]), "agent_fds": int(out[2])}
    return {}


def _journal_count(host, since_epoch, pattern):
    since = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(since_epoch))
    out = chaos.host_run(host, f"journalctl -u platinum-host-agent --since '{since} UTC' --no-pager -o cat | grep -cF -- {json.dumps(pattern)}",
                         timeout=120).strip()
    try:
        return int(out.splitlines()[-1])
    except (ValueError, IndexError):
        return None


def _mix_in_background(ctx, pool, rate_x, duration_s, seed):
    box = {}

    def go():
        try:
            box["s"], box["rows"], box["harn"] = lm.run_mix(ctx, pool, rate_x, duration_s, seed=seed)
        except Exception as e:  # noqa: BLE001
            box["error"] = f"{type(e).__name__}: {e}"[:300]
    th = threading.Thread(target=go, daemon=True)
    th.start()
    return th, box


def _user_errors(rows, t0=None, t1=None):
    """Non-retryable failures users saw in [t0, t1): what a guardrail counts."""
    rs = [r for r in rows if (t0 is None or r["intended"] >= t0) and (t1 is None or r["intended"] < t1)]
    bad = [r for r in rs if not r.get("ok") and not r.get("shed") and r.get("code") not in (0, 429, 502, 503, 504)]
    kinds = {}
    for r in bad:
        k = f"{r.get('op')}:{r.get('code')}:{str(r.get('error', ''))[:50]}"
        kinds[k] = kinds.get(k, 0) + 1
    return len(bad), len(rs), dict(sorted(kinds.items(), key=lambda kv: -kv[1])[:6])


# ----------------------------------------------------------------------------- L22 host upgrade roll

SWAP = r"""set -e
for b in /usr/local/bin/host-agent /usr/local/bin/cloud-hypervisor; do
  [ -x "$b" ] || continue
  caps=$(getcap "$b" 2>/dev/null | sed 's/^[^ ]* //')
  install -m 0755 "$b" "$b.giga-new"
  [ -n "$caps" ] && setcap "$caps" "$b.giga-new"
  mv -f "$b.giga-new" "$b"
done
echo swapped
"""


@check("load.host_upgrade_roll", "load", kind="perf", cost="destructive")
def host_upgrade_roll(ctx):
    """L22: prod's mix at 1× while each host in turn gets what deploy-hosts does to it — the
    host-agent and CH binaries replaced by rename (new inodes, the running VMMs keep theirs) and
    the agent restarted behind a health gate. Same build, so only the MECHANICS are under test.
    Pass: every VM that ran before runs after (VMM set unchanged), no guest heartbeat gap ≥ 1 s,
    no exec-probe gap ≥ 5 s, every armed box is the same machine afterwards, the user mix sees no
    non-retryable error, no claim of the old agent is orphaned 2 min later, nothing stuck."""
    hosts = _guard(ctx)
    large = _large(ctx)
    per_host = int(lk.scale(ctx, "roll_boxes_per_host", 3, 8))
    path = lk.load_dir(ctx, "host_upgrade_roll")
    problems, per, hbs = [], [], []
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-roll")
        try:
            rr, rl = lm.reserve_targets(1.0, remote_fraction=pool.remote_fraction)
            pool.fill(per_host * len(hosts) + rr + rl)
            pool.start_stopper(rl, rr)
            # probes on up to 2 running boxes per host, placed where they landed
            where = _host_of_sbx(ctx, [b.sid for b in pool.boxes])
            ids = _host_ids(ctx)
            probes = []
            for h in hosts:
                hid = ids.get(h[0].split("@")[-1])
                mine = [b for b in pool.boxes if where.get(b.sid) == hid and b.state == "running"][:2]
                for b in mine:
                    b.busy = True          # the mix must not stop the probed boxes
                    hb_start(b.org, b.sid)
                    hbs.append(b)
                    probes.append(ExecProbe(b.org, b.sid).start())
            t_mix = time.time()
            dur = int(lk.scale(ctx, "roll_mix_s", 360, 900))
            th, res = _mix_in_background(ctx, pool, 1.0, dur, f"{ctx.run_id}-roll")
            time.sleep(60)
            for h in hosts:
                hid = ids.get(h[0].split("@")[-1])
                rec = {"host": h[0], "host_id": hid}
                before = vm_set(h)
                rec["vms_before"] = len(before)
                fault = chaos.AgentRestart(ctx, h)      # its dead-man restarts the agent if we die
                t0 = time.time()
                try:
                    chaos._deadman(lambda c, check=False, h=h: chaos.host_run(h, c, check=check), "giga-chaos-agent", 300,
                                   "systemctl start platinum-host-agent")
                    rec["swap"] = chaos.host_run(h, SWAP, timeout=60, check=True).strip()
                    fault.inject()                       # systemctl restart + wait active
                    rec.update(fault.report())
                finally:
                    fault.restore()
                # health gate, like deploy-hosts: one agent, VM set unchanged, heartbeat fresh
                gate_t = time.time()
                while time.time() - gate_t < 60:
                    rows = chaos.db(ctx, f"SELECT extract(epoch FROM last_heartbeat) FROM hosts WHERE id = '{hid}'")
                    if rows and float(rows[0][0] or 0) > t0 + 1:
                        break
                    time.sleep(1)
                rec["serving_after_s"] = round(time.time() - t0, 1)
                after = vm_set(h)
                rec["vms_after"] = len(after)
                lost = sorted(before - after)
                # a box the mix stopped on purpose is not a loss
                stopped_by_mix = {b.sid for b in pool.boxes if b.state != "running"} | {g["sid"] for g in pool.gone}
                rec["vms_lost"] = [s for s in lost if s not in stopped_by_mix]
                rec["agent"] = _agent_stats(h)
                per.append(rec)
                if rec["vms_lost"]:
                    problems.append(f"{h[0]}: {len(rec['vms_lost'])} running VM(s) gone after the roll: {rec['vms_lost'][:3]}")
                if rec["serving_after_s"] > 60:
                    problems.append(f"{h[0]}: no fresh heartbeat {rec['serving_after_s']} s after the restart")
                time.sleep(30)
            th.join(dur + 900)
            rows = res.get("rows") or []
            lk.save_rows(rows, path)
            # orphaned claims of the old agents, 2 min after the last restart
            time.sleep(max(0, 120 - (time.time() - (per[-1].get("t_restored") or time.time()))))
            # Everything picked before the NEW agent was up belongs to the old one, including
            # a claim it made AFTER SIGTERM: prod, 2026-10-17 00:17:24 on .122, the old agent
            # claimed a create 20 ms after systemd's SIGTERM and exited without running it
            # (#1651). Bounding by t_inject, as this did, misses exactly that case.
            orphans = []
            for rec in per:
                t_new = rec.get("t_restored") or rec.get("t_inject")
                if rec.get("host_id") and t_new:
                    q = chaos.db(ctx, "SELECT id, op FROM host_commands WHERE host_id = '%s' AND status = 'in_progress' "
                                      "AND picked_at < to_timestamp(%.3f)" % (rec["host_id"], t_new))
                    orphans += [f"{r[0]}:{r[1]}" for r in q]
            ctx.metric("orphaned_claims", orphans)
            if orphans:
                problems.append(f"{len(orphans)} claim(s) of a restarted agent still in_progress 2 min later: {orphans[:4]}")
            pstats = [p.stop() for p in probes]
            ctx.metric("exec_probes", pstats)
            gaps = []
            for b in hbs:
                g, n = hb_gap(b.org, b.sid, since=t_mix)
                gaps.append({"sid": b.sid, "max_gap_s": g, "samples": n})
                if g is None or g >= 1.0:
                    problems.append(f"guest {b.sid} stopped running for {g} s during the roll (heartbeat)")
            ctx.metric("guest_heartbeat", gaps)
            for p in pstats:
                if p["gap_s"] is None or p["gap_s"] >= 5:
                    problems.append(f"exec probe on {p['sid']}: gap {p['gap_s']} s")
            lost_state, probe_errors = [], []
            for b in list(pool.boxes):
                if b.state == "running" and b.sha:
                    try:
                        lk.verify_state(b.org, b.sid, b.sha, b.pid, "after the roll")
                    except Fail as e:
                        (lost_state if isinstance(e, StateLoss) else probe_errors).append(f"{b.sid}: {e}"[:200])
            ctx.metric("state_loss", ctx.metrics.get("state_loss", 0) + len(lost_state))
            ctx.metric("state_probe_errors", probe_errors)
            if lost_state:
                problems.append(f"SEVERITY-1 state lost across the roll: {lost_state[:3]}")
            if probe_errors:
                problems.append(f"state verification failed across the roll: {probe_errors[:3]}")
            # Every create issued during the roll either completed (running, first exec ok) or
            # answered a retryable code. A 2xx that left the box not running is the contract
            # break the prod pulse caught (#1650): loadmix records it as create_not_running.
            t_roll0 = min((r.get("t_inject") or time.time()) for r in per) if per else None
            t_roll1 = max((r.get("t_restored") or 0) for r in per) + 120 if per else None
            bad_creates = [r for r in rows if r.get("op") == "create" and not r.get("ok") and not r.get("shed")
                           and (t_roll0 is None or t_roll0 <= r["intended"] <= t_roll1)]
            ctx.metric("roll_creates", {"n": sum(1 for r in rows if r.get("op") == "create" and t_roll0 is not None
                                                  and t_roll0 <= r["intended"] <= t_roll1),
                                        "failed": len(bad_creates), "wait_timed_out": sum(1 for r in rows if r.get("wait_timed_out"))})
            if bad_creates:
                problems.append(f"{len(bad_creates)} create(s) during the roll neither completed nor answered a retryable code: "
                                f"{[r.get('error') for r in bad_creates[:3]]}")
            nerr, n, kinds = _user_errors(rows)
            ctx.metric("user_ops", n)
            ctx.metric("user_errors", {"n": nerr, "kinds": kinds})
            if nerr:
                problems.append(f"{nerr}/{n} user ops failed non-retryably during the roll: {kinds}")
            ctx.metric("mix", res.get("s"))
            stuck = [f"{r[0]}:{r[1]}" for r in chaos.db(ctx, "SELECT id, state FROM sandboxes WHERE metadata->>'giga_run' = "
                                                             f"'{ctx.run_id}' AND deleted_at IS NULL") if r[1] in lm.TRANSITIONAL]
            if stuck:
                problems.append(f"stuck after the roll: {stuck[:5]}")
        finally:
            for b in hbs:
                b.busy = False
            pool.close()
    ctx.metric("hosts", per)
    ctx.metric("restored", chaos.restored(ctx))
    ctx.metric("scale", "large" if large else "small")
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L23 density

@check("load.density", "load", kind="perf", cost="destructive")
def density(ctx):
    """L23: the L3 mix at 1× on a near-empty fleet, then again with S stopped + R idle running
    boxes per host. Measures the CP-side heartbeat cadence per host (max time without a fresh
    heartbeat), the agent's 'heartbeat took Nms to build' warnings, agent RSS/threads/FDs, and
    op p99. Pass: no heartbeat gap > 15 s and no build warning at density; every op's p99 at
    density ≤ 1.3× low density (ops with ≥ 20 samples); the filler boxes all came up."""
    hosts = _guard(ctx)
    stopped_n = int(lk.scale(ctx, "density_stopped_per_host", 12, 300)) * len(hosts)
    running_n = int(lk.scale(ctx, "density_running_per_host", 4, 40)) * len(hosts)
    mix_s = int(lk.scale(ctx, "density_mix_s", 240, 600))
    problems = []
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-dens")
        filler = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-fill", remote_fraction=0.0, arm_mb=8, watch_snaps=False)
        try:
            rr, rl = lm.reserve_targets(1.0, remote_fraction=pool.remote_fraction)
            pool.fill(int(lk.scale(ctx, "density_pool", 8, 24)) + rr + rl)
            pool.start_stopper(rl, rr)
            time.sleep(30)
            a0 = {h[0]: _agent_stats(h) for h in hosts}
            hw = HeartbeatWatch(ctx).start()
            s_low, rows_low, _ = lm.run_mix(ctx, pool, 1.0, mix_s, seed=f"{ctx.run_id}-low")
            hb_low = hw.stop()
            # fill: running idle boxes, then boxes that get stopped (local snapshots stay on the host)
            t_fill = time.time()
            res = []
            with cf.ThreadPoolExecutor(8) as ex:
                res = list(ex.map(lambda _i: filler.create(arm=False)[0], range(running_n + stopped_n)))
            up = sum(1 for r in res if r.get("ok"))
            ctx.metric("filler_up", f"{up}/{running_n + stopped_n}")
            to_stop = [b for b in list(filler.boxes)][:stopped_n]
            stops = []

            def stop_one(b):
                code, _, _ = b.org.req("POST", f"/v1/sandboxes/{b.sid}/stop?wait_for_state=stopped", {}, timeout=240)
                with filler.lock:
                    b.state = "stopped"
                return code
            with cf.ThreadPoolExecutor(6) as ex:
                stops = list(ex.map(stop_one, to_stop))
            ctx.metric("filler_stopped", f"{sum(1 for c in stops if c in (200, 202))}/{len(to_stop)}")
            ctx.metric("fill_s", round(time.time() - t_fill, 1))
            if up < 0.9 * (running_n + stopped_n):
                problems.append(f"only {up}/{running_n + stopped_n} filler boxes came up "
                                f"({dict((r.get('error') or r.get('code'), 0) for r in res if not r.get('ok'))})"[:300])
            time.sleep(60)
            t_dense = time.time()
            hw = HeartbeatWatch(ctx).start()
            s_high, rows_high, _ = lm.run_mix(ctx, pool, 1.0, mix_s, seed=f"{ctx.run_id}-high")
            hb_high = hw.stop()
            a1 = {h[0]: _agent_stats(h) for h in hosts}
            warns = {h[0]: _journal_count(h, t_dense - 60, "heartbeat took") for h in hosts}
            ctx.metric("heartbeat_gap_s", {"low": hb_low, "dense": hb_high})
            ctx.metric("heartbeat_build_warnings", warns)
            ctx.metric("agent", {"low": a0, "dense": a1})
            ctx.metric("mix", {"low": s_low, "dense": s_high})
            if any((g or 0) > 15 for g in hb_high.values()):
                problems.append(f"heartbeat gap at density: {hb_high}")
            if any(w for w in warns.values()):
                problems.append(f"'heartbeat took …ms to build' at density: {warns}")
            worse = []
            for op, lo in (s_low.get("ops") or {}).items():
                hi = (s_high.get("ops") or {}).get(op) or {}
                p_lo, p_hi = (lo.get("latency") or {}).get("p99"), (hi.get("latency") or {}).get("p99")
                if p_lo and p_hi and lo.get("ok", 0) >= 20 and hi.get("ok", 0) >= 20 and p_hi > 1.3 * p_lo:
                    worse.append(f"{op} p99 {p_lo:.0f}→{p_hi:.0f} ms")
            ctx.metric("p99_worse", worse)
            if worse:
                problems.append("op p99 at density > 1.3× low density: " + ", ".join(worse))
        finally:
            filler.close()
            pool.close()
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L24 long connections

WS_SERVER = r'''
import asyncio, base64, hashlib, os, sys, time
G = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
async def ws(r, w, key):
    acc = base64.b64encode(hashlib.sha1(key.encode() + G).digest()).decode()
    w.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
             "Sec-WebSocket-Accept: %s\r\n\r\n" % acc).encode()); await w.drain()
    while True:
        h = await r.readexactly(2); op = h[0] & 15; n = h[1] & 127
        if n == 126: n = int.from_bytes(await r.readexactly(2), "big")
        elif n == 127: n = int.from_bytes(await r.readexactly(8), "big")
        mk = await r.readexactly(4) if h[1] & 128 else b"\0\0\0\0"
        p = bytes(b ^ mk[i % 4] for i, b in enumerate(await r.readexactly(n)))
        if op == 8: return
        if op == 9: w.write(bytes([0x8A, len(p)]) + p); await w.drain(); continue
        hdr = bytes([0x81, len(p)]) if len(p) < 126 else bytes([0x81, 126]) + len(p).to_bytes(2, "big")
        w.write(hdr + p); await w.drain()
async def sse(w):
    w.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n")
    i = 0
    while True:
        i += 1; w.write(("data: %d %.3f\n\n" % (i, time.time())).encode()); await w.drain(); await asyncio.sleep(1)
async def handle(r, w):
    try:
        head = (await r.readuntil(b"\r\n\r\n")).decode("latin1"); line = head.split("\r\n")[0]
        hd = {k.strip().lower(): v.strip() for k, _, v in (x.partition(":") for x in head.split("\r\n")[1:] if x)}
        if "sec-websocket-key" in hd: await ws(r, w, hd["sec-websocket-key"])
        elif "/sse" in line: await sse(w)
        else:
            w.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"); await w.drain()
    except Exception: pass
    finally:
        try: w.close()
        except Exception: pass
async def main():
    s = await asyncio.start_server(handle, "0.0.0.0", int(sys.argv[1]), limit=1 << 16, backlog=4096)
    async with s: await s.serve_forever()
asyncio.run(main())
'''


async def _ws_client(url, n_msgs_per_s, hold_s, stats, sem):
    """One WebSocket through the edge: handshake, then an echo every 1/n s for hold_s."""
    u = urllib.parse.urlparse(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    ctx = ssl.create_default_context() if u.scheme == "https" else None
    path = (u.path or "/") + (("?" + u.query) if u.query else "")
    async with sem:
        t0 = time.time()
        try:
            r, w = await asyncio.wait_for(asyncio.open_connection(u.hostname, port, ssl=ctx, server_hostname=u.hostname if ctx else None,
                                                                  limit=1 << 16), 20)
            key = base64.b64encode(os.urandom(16)).decode()
            w.write((f"GET {path} HTTP/1.1\r\nHost: {u.hostname}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
            await w.drain()
            head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 20)
            if b" 101 " not in head.split(b"\r\n")[0]:
                stats["handshake_fail"] += 1
                stats["fail_kinds"][head.split(b"\r\n")[0][:40].decode("latin1")] = stats["fail_kinds"].get(head.split(b"\r\n")[0][:40].decode("latin1"), 0) + 1
                w.close()
                return
            stats["connect_ms"].append((time.time() - t0) * 1000)
            stats["open"] += 1
        except Exception as e:  # noqa: BLE001
            stats["handshake_fail"] += 1
            k = type(e).__name__
            stats["fail_kinds"][k] = stats["fail_kinds"].get(k, 0) + 1
            return
    end = time.time() + hold_s
    i = 0
    try:
        while time.time() < end:
            i += 1
            p = f"{i} {time.time():.3f}".encode()
            mk = os.urandom(4)
            w.write(bytes([0x81, 0x80 | len(p)]) + mk + bytes(b ^ mk[j % 4] for j, b in enumerate(p)))
            await w.drain()
            ts = time.time()
            h = await asyncio.wait_for(r.readexactly(2), 15)
            body = await r.readexactly(h[1] & 127)
            if body != p:
                stats["corrupt"] += 1
            stats["echo_ms"].append((time.time() - ts) * 1000)
            await asyncio.sleep(max(0.0, 1.0 / n_msgs_per_s - (time.time() - ts)))
        mk = os.urandom(4)
        w.write(bytes([0x88, 0x80]) + mk)
        await w.drain()
        stats["clean"] += 1
    except Exception as e:  # noqa: BLE001
        stats["dropped"] += 1
        k = "drop:" + type(e).__name__
        stats["fail_kinds"][k] = stats["fail_kinds"].get(k, 0) + 1
    finally:
        try:
            w.close()
        except Exception:  # noqa: BLE001
            pass


async def _sse_client(url, hold_s, stats, sem):
    u = urllib.parse.urlparse(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    ctx = ssl.create_default_context() if u.scheme == "https" else None
    path = gutil.url_with_path(url, "/sse")
    pu = urllib.parse.urlparse(path)
    p = (pu.path or "/") + (("?" + pu.query) if pu.query else "")
    async with sem:
        try:
            r, w = await asyncio.wait_for(asyncio.open_connection(u.hostname, port, ssl=ctx, server_hostname=u.hostname if ctx else None), 20)
            w.write(f"GET {p} HTTP/1.1\r\nHost: {u.hostname}\r\nAccept: text/event-stream\r\n\r\n".encode())
            await w.drain()
            head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 20)
            if b" 200 " not in head.split(b"\r\n")[0]:
                stats["sse_fail"] += 1
                w.close()
                return
            stats["sse_open"] += 1
        except Exception:  # noqa: BLE001
            stats["sse_fail"] += 1
            return
    end, last, gapmax = time.time() + hold_s, time.time(), 0.0
    try:
        while time.time() < end:
            line = await asyncio.wait_for(r.readline(), 15)
            if line.startswith(b"data:"):
                now = time.time()
                gapmax = max(gapmax, now - last)
                last = now
        stats["sse_clean"] += 1
    except Exception:  # noqa: BLE001
        stats["sse_dropped"] += 1
    finally:
        stats["sse_gap_s"].append(gapmax)
        try:
            w.close()
        except Exception:  # noqa: BLE001
            pass


def _ttfb(url, n=10):
    import urllib.request
    out = []
    for _ in range(n):
        t0 = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"}), timeout=20) as r:
                r.read(1)
                out.append((time.time() - t0) * 1000)
        except Exception:  # noqa: BLE001
            pass
    return lk.pct(out, 50), lk.pct(out, 99), len(out)


@check("load.long_connections", "load", kind="perf", cost="destructive")
def long_connections(ctx):
    """L24: B boxes each serve a WebSocket echo + SSE server on a public preview; W WebSockets
    (one echo per second each) and S SSE streams are held for H s through the edge, with 5% of
    WebSockets reconnecting. Measures handshake failures, drops, echo p99, SSE gaps, new-
    connection TTFB during the hold vs before. Pass: 0 unexpected drops, 0 corrupt echoes, SSE
    gap ≤ 5 s, new-connection TTFB p50 during ≤ 1.5× before (+50 ms)."""
    _guard(ctx)
    boxes_n = int(lk.scale(ctx, "lc_boxes", 4, 20))
    ws_n = int(lk.scale(ctx, "lc_websockets", 200, 2000))
    sse_n = int(lk.scale(ctx, "lc_sse", 50, 500))
    hold = int(lk.scale(ctx, "lc_hold_s", 180, 1800))
    port = 8090
    urls, problems = [], []
    with lk.Orgs(ctx) as orgs:
        made = []
        try:
            for i in range(boxes_n):
                org = orgs[i % len(orgs)]
                sid, _ = org.create(shape=(1, 1024, 10), template="pt-base")
                made.append((org, sid))
                gutil.put_file(org, sid, "/root/giga_ws.py", WS_SERVER.encode())
                org.exec(sid, f"setsid python3 /root/giga_ws.py {port} </dev/null >/tmp/giga-ws.log 2>&1 & " + gutil.sh_wait_port(port))
                code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": port, "public": True}, timeout=60)
                if code != 200 or not isinstance(b, dict) or not b.get("url"):
                    raise Fail(f"expose {sid}:{port} -> {code} {str(b)[:120]}")
                urls.append(b["url"])
            if not gutil.resolvable(urls[0]):
                raise Skip(f"preview host does not resolve from the runner: {urls[0]}")
            ttfb_before = _ttfb(urls[0])
            stats = {"open": 0, "clean": 0, "dropped": 0, "corrupt": 0, "handshake_fail": 0, "connect_ms": [], "echo_ms": [],
                     "fail_kinds": {}, "sse_open": 0, "sse_clean": 0, "sse_dropped": 0, "sse_fail": 0, "sse_gap_s": []}

            async def main():
                sem = asyncio.Semaphore(64)          # handshake concurrency, not the hold
                tasks = [_ws_client(urls[i % len(urls)], 1.0, hold, stats, sem) for i in range(ws_n)]
                tasks += [_sse_client(urls[i % len(urls)], hold, stats, sem) for i in range(sse_n)]
                churn = max(1, ws_n // 20)

                async def churner():          # 5% reconnect churn, spread over the hold
                    await asyncio.sleep(10)
                    for j in range(churn):
                        await _ws_client(urls[j % len(urls)], 1.0, 5, stats, sem)
                        await asyncio.sleep(max(0.1, (hold - 20) / churn))
                await asyncio.gather(*tasks, churner())
            ttfb_during = {}

            def sample_ttfb():
                time.sleep(min(60, hold / 2))
                ttfb_during["v"] = _ttfb(urls[-1])
            st = threading.Thread(target=sample_ttfb, daemon=True)
            st.start()
            import resource
            try:
                soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
                resource.setrlimit(resource.RLIMIT_NOFILE, (min(hard, 65536), hard))
            except (ValueError, OSError):
                pass
            asyncio.run(main())
            st.join(30)
            ctx.metric("websockets", {k: stats[k] for k in ("open", "clean", "dropped", "corrupt", "handshake_fail")})
            ctx.metric("fail_kinds", stats["fail_kinds"])
            ctx.metric("echo_ms", lk.dist(stats["echo_ms"]))
            ctx.metric("connect_ms", lk.dist(stats["connect_ms"]))
            ctx.metric("sse", {k: stats[k] for k in ("sse_open", "sse_clean", "sse_dropped", "sse_fail")})
            ctx.metric("sse_gap_max_s", round(max(stats["sse_gap_s"] or [0]), 2))
            ctx.metric("ttfb_ms", {"before": ttfb_before, "during": ttfb_during.get("v")})
            if stats["dropped"] or stats["sse_dropped"]:
                problems.append(f"dropped: {stats['dropped']} WebSocket(s), {stats['sse_dropped']} SSE stream(s): {stats['fail_kinds']}")
            if stats["corrupt"]:
                problems.append(f"{stats['corrupt']} corrupt echo(es)")
            if stats["handshake_fail"] > 0.01 * ws_n:
                problems.append(f"{stats['handshake_fail']}/{ws_n} WebSocket handshakes failed: {stats['fail_kinds']}")
            if max(stats["sse_gap_s"] or [0]) > 5:
                problems.append(f"SSE stalled {max(stats['sse_gap_s']):.1f} s")
            b50, d = ttfb_before[0], (ttfb_during.get("v") or (None,))[0]
            if b50 and d and d > 1.5 * b50 + 50:
                problems.append(f"new-connection TTFB p50 {b50:.0f}→{d:.0f} ms during the hold")
        finally:
            for org, sid in made:
                org.delete(sid)
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L25 thundering herd

@check("load.thundering_herd", "load", kind="perf", cost="destructive")
def thundering_herd(ctx):
    """L25: prod's mix at 1× (clients retry 429/503 with backoff, like the SDKs), then the CP is
    STOPPED for 20 s and started again: every host-agent reconnects and every client retries at
    once. Own-CP targets only. Pass: full service (a 10 s window back to the baseline error rate
    + 1%) within 30 s of the CP being healthy; every host heartbeating again; the CP's /health
    lag back under 200 ms; nothing stuck."""
    hosts = _guard(ctx, own_cp=True)
    unit = ctx.t.meta.get("cp_unit") or "platinum-control-plane@blue"
    run = lambda c, check=False: chaos.cp_run(ctx, c, check=check)  # noqa: E731
    if run(f"systemctl is-active {unit}").strip() != "active":
        raise Skip(f"{unit} is not active on the CP")
    cut_s = int(lk.scale(ctx, "herd_cut_s", 20, 20))
    problems, rec = [], {}
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-herd")
        try:
            rr, rl = lm.reserve_targets(1.0, remote_fraction=pool.remote_fraction)
            pool.fill(int(lk.scale(ctx, "herd_pool", 8, 24)) + rr + rl)
            pool.start_stopper(rl, rr)
            time.sleep(30)
            dur = 90 + cut_s + 180
            th, res = _mix_in_background(ctx, pool, 1.0, dur, f"{ctx.run_id}-herd")
            time.sleep(90)
            chaos._deadman(run, "giga-chaos-cpcut", cut_s + 90, f"systemctl start {unit}")
            t_cut = time.time()
            run(f"systemctl stop {unit}", check=True)
            time.sleep(cut_s)
            run(f"systemctl start {unit}", check=True)
            t_up = None
            lag = []
            while time.time() - t_cut < cut_s + 120:
                t0 = time.time()
                code, _, _ = ctx.req("GET", "/health", timeout=5, retry_503=False, retry_429=False)
                if code == 200:
                    lag.append((time.time() - t0) * 1000)
                    t_up = t_up or time.time()
                    if len(lag) > 30:
                        break
                time.sleep(0.5)
            chaos._cancel(run, "giga-chaos-cpcut")
            rec["cp_down_s"] = round((t_up or time.time()) - t_cut, 1)
            rec["health_lag_ms"] = lk.dist(lag)
            conns = []
            for _ in range(10):
                try:
                    conns.append(int(chaos.db(ctx, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()")[0][0]))
                except Exception:  # noqa: BLE001
                    pass
                time.sleep(2)
            rec["db_conns_after"] = conns
            th.join(dur + 600)
            rows = res.get("rows") or []
            lk.save_rows(rows, lk.load_dir(ctx, "thundering_herd"))
            import checks_load_time as lt
            base = lt._window(rows, rows[0]["intended"] + 30 if rows else 0, t_cut)
            during = lt._window(rows, t_cut, t_up or t_cut)
            after = lt._window(rows, t_up or t_cut, (t_up or t_cut) + 180)
            rec.update(before=base, during=during, after=after)
            rec["recovery_s"] = lt._recovery_s(rows, t_up or t_cut, base["errors"] / max(1, base["n"]))
            rec["hosts_back"] = chaos.restored(ctx, settle_s=60)
            rec["reconnect_lines"] = {h[0]: _journal_count(h, t_cut, "heartbeat") for h in hosts}
            ctx.metric("herd", rec)
            notok = {k: v for k, v in rec["hosts_back"].items() if v != "ok"}
            if notok:
                problems.append(f"not back after the cut: {notok}")
            if rec["recovery_s"] is None or rec["recovery_s"] > 30:
                problems.append(f"full service {rec['recovery_s']} s after the CP came back (want ≤ 30 s)")
            if (rec["health_lag_ms"] or {}).get("p50") and rec["health_lag_ms"]["p50"] > 200:
                problems.append(f"CP /health lag p50 {rec['health_lag_ms']['p50']:.0f} ms after the restart")
            if after["non_retryable"]:
                problems.append(f"non-retryable errors after the restart: {after['error_kinds']}")
        finally:
            if run(f"systemctl is-active {unit}").strip() != "active":
                run(f"systemctl start {unit}")
            chaos._cancel(run, "giga-chaos-cpcut")
            pool.close()
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L26 S3 saturation

def _net_bytes(hosts):
    out = {}
    for h in hosts:
        v = chaos.host_run(h, "nic=$(ip -o route get 1.1.1.1 | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p'); "
                              "echo $(cat /sys/class/net/$nic/statistics/rx_bytes) $(cat /sys/class/net/$nic/statistics/tx_bytes)",
                           timeout=30).split()
        out[h[0]] = (int(v[0]), int(v[1])) if len(v) == 2 else (0, 0)
    return out


@check("load.s3_saturation", "load", kind="perf", cost="destructive")
def s3_saturation(ctx):
    """L26: on every host at once, R stopped boxes whose snapshots were evicted (remote) are
    started while S running boxes with 256 MB of fresh RAM are stopped (uploads). Measures
    per-host fetch/upload MB/s (NIC), remote resume TTFC, publish time of every stop, S3 retry
    lines in the agents' journals, and the state of every resumed box. Pass: 0 state losses;
    remote resume p99 ≤ 3× its solo median; every stop published within 10 min."""
    hosts = _guard(ctx)
    per_host = int(lk.scale(ctx, "s3_boxes_per_host", 4, 12))
    problems = []
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-s3", remote_fraction=1.0, arm_mb=256)
        try:
            pool.fill(2 * per_host * len(hosts))
            boxes = list(pool.boxes)
            half = len(boxes) // 2
            remote, stoppers = boxes[:half], boxes[half:]
            # make the remote half: stop + wait for publication + evict (what prod's evictor does)
            with cf.ThreadPoolExecutor(8) as ex:
                list(ex.map(lambda b: pool._stop_box(b, "remote"), remote))
            remote = [b for b in remote if b.state == "stopped" and b.kind == "remote"]
            if not remote:
                raise Fail("no box reached the remote (published + evicted) state")
            # solo reference: one remote resume alone
            ref = remote.pop()
            t0 = time.time()
            code, _, _ = ref.org.req("POST", f"/v1/sandboxes/{ref.sid}/start?wait_for_state=running", {}, timeout=300)
            ref.org.exec(ref.sid, "true")
            solo_ms = (time.time() - t0) * 1000
            lk.verify_state(ref.org, ref.sid, ref.sha, ref.pid, "solo remote resume")
            for b in stoppers:              # fresh dirty RAM so every stop uploads real bytes
                b.org.exec(b.sid, "head -c 256M /dev/urandom > /dev/shm/giga-dirty && sync")
            n0, t_storm = _net_bytes(hosts), time.time()
            results = {"resume": [], "stop": []}

            def resume(b):
                s0 = time.time()
                c, bb, _ = b.org.req("POST", f"/v1/sandboxes/{b.sid}/start?wait_for_state=running", {}, timeout=600,
                                     retry_503=True)
                ok = c in (200, 202)
                if ok and c == 202:
                    b.org.wait_state(b.sid, {"running"}, timeout=600)
                ms = (time.time() - s0) * 1000
                err, failure_category = None, None
                try:
                    b.org.exec(b.sid, "true")
                    lk.verify_state(b.org, b.sid, b.sha, b.pid, "remote resume under S3 load")
                except Fail as e:
                    err = str(e)[:160]
                    failure_category = e.category
                results["resume"].append({"sid": b.sid, "code": c, "ms": round(ms), "error": err,
                                          "failure_category": failure_category})

            def stop(b):
                s0 = time.time()
                pool._stop_box(b, "remote")
                results["stop"].append({"sid": b.sid, "published": b.kind == "remote", "ms": round((time.time() - s0) * 1000)})
            with cf.ThreadPoolExecutor(len(remote) + len(stoppers)) as ex:
                fs = [ex.submit(resume, b) for b in remote] + [ex.submit(stop, b) for b in stoppers]
                for f in fs:
                    f.result()
            span = time.time() - t_storm
            n1 = _net_bytes(hosts)
            mbps = {h: {"rx_MBps": round((n1[h][0] - n0[h][0]) / span / 1e6, 1), "tx_MBps": round((n1[h][1] - n0[h][1]) / span / 1e6, 1)}
                    for h in n0}
            retries = {h[0]: _journal_count(h, t_storm, "attempt") for h in hosts}
            r_ms = [r["ms"] for r in results["resume"] if not r["error"] and r["code"] in (200, 202)]
            lost = [r for r in results["resume"] if core.is_state_loss(r)]
            probe_errors = [r for r in results["resume"] if r["error"] and not core.is_state_loss(r)]
            ctx.metric("state_loss", ctx.metrics.get("state_loss", 0) + len(lost))
            ctx.metric("state_probe_errors", probe_errors)
            unpublished = [r for r in results["stop"] if not r["published"]]
            ctx.metric("solo_remote_ms", round(solo_ms))
            ctx.metric("storm_remote_ms", lk.dist(r_ms))
            ctx.metric("net", mbps)
            ctx.metric("s3_retry_lines", retries)
            ctx.metric("stops", {"n": len(results["stop"]), "unpublished": len(unpublished),
                                 "ms": lk.dist([r["ms"] for r in results["stop"]])})
            ctx.time("storm_remote_resume", lk.pct(r_ms, 50) or 0)
            if lost:
                problems.append(f"SEVERITY-1 {len(lost)} box(es) not the same machine after a remote resume: {lost[:2]}")
            if probe_errors:
                problems.append(f"{len(probe_errors)} remote resume state verification(s) failed: {probe_errors[:2]}")
            p99 = lk.pct(r_ms, 99)
            if p99 and p99 > 3 * solo_ms:
                problems.append(f"remote resume p99 {p99:.0f} ms > 3× solo {solo_ms:.0f} ms")
            if unpublished:
                problems.append(f"{len(unpublished)} stop snapshot(s) not published within the wait: {[r['sid'] for r in unpublished][:3]}")
        finally:
            pool.close()
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L27 fragmentation

SHAPES = [(1, 1024), (1, 2048), (2, 2048), (2, 4096), (4, 4096), (4, 8192), (8, 8192), (8, 16384)]


def _capacity(ctx):
    code, b, _ = ctx.req("GET", "/v1/capacity", timeout=30)
    return b if code == 200 and isinstance(b, dict) else {}


@check("load.fragmentation", "load", kind="perf", cost="destructive")
def fragmentation(ctx):
    """L27: random shapes fill the fleet until creates are refused, half of them (random) are
    deleted, then /v1/capacity is read and large shapes are asked for. Pass: a shape that
    /v1/capacity says fits on one host (≤ maxOneHost) is admitted, and one it says does not fit
    is refused with a machine code (never a 5xx); every refusal names why."""
    _guard(ctx)
    rng = random.Random(f"{ctx.run_id}-frag")
    cap_n = int(lk.scale(ctx, "frag_max_boxes", 40, 200))
    problems, made = [], []
    with lk.Orgs(ctx) as orgs:
        try:
            refused = 0
            while len(made) < cap_n and refused < 3:
                cpu, ram = rng.choice(SHAPES)
                org = orgs[len(made) % len(orgs)]
                code, b, _ = org.req("POST", "/v1/sandboxes", {"template": "pt-base", "cpu": cpu, "ram_mb": ram, "disk_gb": 10,
                                                               "wait": True, "metadata": {"giga_run": ctx.run_id}},
                                     timeout=180, retry_503=False, retry_429=True)
                if code in (200, 201, 202) and isinstance(b, dict) and b.get("id"):
                    org.sandboxes.append(b["id"])
                    made.append((org, b["id"], cpu, ram))
                    refused = 0
                else:
                    refused += 1
            ctx.metric("filled", len(made))
            rng.shuffle(made)
            for org, sid, _c, _r in made[: len(made) // 2]:
                org.delete(sid)
            made = made[len(made) // 2:]
            time.sleep(20)
            cap = _capacity(ctx)
            ctx.metric("capacity", cap)
            one = (cap.get("ramMb") or {}).get("maxOneHost") or (cap.get("ram_mb") or {}).get("max_one_host")
            cpu_one = (cap.get("cpu") or {}).get("maxOneHost") or (cap.get("cpu") or {}).get("max_one_host")
            if one is None:
                raise Fail(f"/v1/capacity has no maxOneHost: {str(cap)[:200]}")
            asks = sorted({(c, r) for c, r in SHAPES} | {(4, int(one)), (4, int(one) + 1024)}, key=lambda s: s[1])
            verdicts = []
            for cpu, ram in asks:
                if ram < 1024:
                    continue
                predicted = ram <= one and (cpu_one is None or cpu <= cpu_one)
                org = orgs[0]
                code, b, _ = org.req("POST", "/v1/sandboxes", {"template": "pt-base", "cpu": cpu, "ram_mb": ram, "disk_gb": 10,
                                                               "wait": True, "metadata": {"giga_run": ctx.run_id}},
                                     timeout=180, retry_503=False, retry_429=True)
                admitted = code in (200, 201, 202) and isinstance(b, dict) and bool(b.get("id"))
                if admitted:
                    org.sandboxes.append(b["id"])
                    org.delete(b["id"])
                why = (b.get("code") or b.get("error")) if isinstance(b, dict) else None
                msg = str(b.get("error") or "") if isinstance(b, dict) else ""
                if code == 400 and ("plan" in msg or "limit" in msg or "exceeds" in msg):
                    # beyond the org's per-sandbox limit: a validation answer, not a capacity verdict
                    verdicts.append({"cpu": cpu, "ram_mb": ram, "predicted": predicted, "out_of_plan": True, "code": code, "why": msg[:120]})
                    continue
                verdicts.append({"cpu": cpu, "ram_mb": ram, "predicted": predicted, "admitted": admitted, "code": code, "why": why})
                if code >= 500 and code not in (503,):
                    problems.append(f"{cpu}c/{ram}MB answered {code}")
                elif predicted and not admitted:
                    problems.append(f"/v1/capacity said {cpu}c/{ram}MB fits (maxOneHost {one} MB), create refused {code} {why}")
                elif not predicted and admitted:
                    problems.append(f"/v1/capacity said {cpu}c/{ram}MB does not fit (maxOneHost {one} MB), create admitted it")
                elif not admitted and not why:
                    problems.append(f"{cpu}c/{ram}MB refused {code} without a code")
            ctx.metric("asks", verdicts)
            judged = [v for v in verdicts if not v.get("out_of_plan")]
            if len([v for v in judged if not v["predicted"]]) == 0:
                ctx.note("no ask was predicted NOT to fit within the plan's limits: the refusal side was not exercised")
            if len(judged) < 3:
                problems.append(f"only {len(judged)} ask(s) inside the plan's limits: too few to judge /v1/capacity")
        finally:
            for org, sid, _c, _r in made:
                org.delete(sid)
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L28 drain under load

@check("load.drain_under_load", "load", kind="perf", cost="destructive")
def drain_under_load(ctx):
    """L28: prod's mix at 1× across ≥ 2 hosts, then host A is drained (POST /v1/admin/hosts/:id/
    drain mode=lazy: no new placements, stopped boxes evacuate). Pass: 0 creates/resumes placed
    on A after the drain; every stopped box that moved resumes as the same machine; no non-
    retryable user error; A is set back to ready afterwards."""
    hosts = _guard(ctx, need_hosts=2)
    admin = _admin(ctx)
    ids = _host_ids(ctx)
    a_ip = hosts[0][0].split("@")[-1]
    a_id = ids.get(a_ip)
    if not a_id:
        raise Skip(f"no ready host row for {a_ip}")
    problems, rec = [], {"host": a_id}
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-drain")
        try:
            rr, rl = lm.reserve_targets(1.0, remote_fraction=pool.remote_fraction)
            pool.fill(int(lk.scale(ctx, "drain_pool", 10, 30)) + rr + rl)
            pool.start_stopper(rl, rr)
            time.sleep(60)
            dur = int(lk.scale(ctx, "drain_mix_s", 360, 900))
            th, res = _mix_in_background(ctx, pool, 1.0, dur, f"{ctx.run_id}-drain")
            time.sleep(60)
            on_a_before = [s for s, h in _host_of_sbx(ctx, [b.sid for b in pool.boxes if b.state == "stopped"]).items() if h == a_id]
            t_drain = time.time()
            code, b, _ = admin.req("POST", f"/v1/admin/hosts/{a_id}/drain", {"mode": "lazy", "reason": f"giga {ctx.run_id}"}, timeout=60)
            rec["drain"] = {"code": code, "body": str(b)[:200]}
            if code != 200:
                raise Fail(f"drain {a_id} -> {code}: {str(b)[:200]}")
            th.join(dur + 900)
            rows = res.get("rows") or []
            lk.save_rows(rows, lk.load_dir(ctx, "drain_under_load"))
            placed = chaos.db(ctx, "SELECT s.id, s.host_id, extract(epoch FROM s.created_at) FROM sandboxes s "
                                   f"WHERE s.metadata->>'giga_run' = '{ctx.run_id}' AND s.created_at > to_timestamp({t_drain + 2:.3f}) "
                                   f"AND s.host_id = '{a_id}'")
            started_on_a = chaos.db(ctx, "SELECT c.sandbox_id FROM host_commands c JOIN sandboxes s ON s.id = c.sandbox_id "
                                         f"WHERE s.metadata->>'giga_run' = '{ctx.run_id}' AND c.host_id = '{a_id}' "
                                         f"AND c.op IN ('sandbox.create', 'sandbox.start', 'sandbox.resume') "
                                         f"AND c.created_at > to_timestamp({t_drain + 5:.3f})")
            rec["new_on_drained"] = [r[0] for r in placed]
            rec["starts_on_drained"] = sorted({r[0] for r in started_on_a})
            now_where = _host_of_sbx(ctx, on_a_before)
            moved = [s for s in on_a_before if now_where.get(s) and now_where.get(s) != a_id]
            rec["stopped_on_a_before"], rec["moved_off"] = len(on_a_before), len(moved)
            lost, probe_errors = [], []
            for bx in [bb for bb in pool.boxes if bb.sid in moved][:6]:
                try:
                    bx.org.req("POST", f"/v1/sandboxes/{bx.sid}/start?wait_for_state=running", {}, timeout=300)
                    lk.verify_state(bx.org, bx.sid, bx.sha, bx.pid, "after the drain move")
                except Fail as e:
                    (lost if isinstance(e, StateLoss) else probe_errors).append(f"{bx.sid}: {e}"[:200])
            ctx.metric("state_loss", ctx.metrics.get("state_loss", 0) + len(lost))
            rec["state_lost"] = lost
            rec["state_probe_errors"] = probe_errors
            nerr, n, kinds = _user_errors(rows, t_drain)
            rec["user_errors"] = {"n": nerr, "of": n, "kinds": kinds}
            if rec["new_on_drained"]:
                problems.append(f"{len(rec['new_on_drained'])} create(s) placed on the draining host")
            if rec["starts_on_drained"]:
                problems.append(f"{len(rec['starts_on_drained'])} start/resume(s) sent to the draining host: {rec['starts_on_drained'][:3]}")
            if lost:
                problems.append(f"SEVERITY-1 state lost after the drain move: {lost[:2]}")
            if probe_errors:
                problems.append(f"state verification failed after the drain move: {probe_errors[:2]}")
            if nerr:
                problems.append(f"{nerr}/{n} user ops failed non-retryably during the drain: {kinds}")
        finally:
            c2, b2, _ = admin.req("POST", f"/v1/admin/hosts/{a_id}/state", {"state": "ready"}, timeout=60)
            rec["undrain"] = c2
            pool.close()
    ctx.metric("drain", rec)
    if rec.get("undrain") != 200:
        problems.append(f"could not set {a_id} back to ready ({rec.get('undrain')})")
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L29 autostop / wake

@check("load.autostop_wake_cycles", "load", kind="perf", cost="destructive")
def autostop_wake_cycles(ctx):
    """L29: N boxes with auto_stop_minutes=1 each serve a page on a public preview with a live
    counter process. A waker requests each preview every 2–5 min for D; each wake is timed
    from the request to the first byte. Pass: 0 failed wakes; the counter process survives
    every cycle (same pid); wake p99 ≤ 2× the solo wake median."""
    _guard(ctx)
    n = int(lk.scale(ctx, "wake_boxes", 6, 100))
    dur = int(lk.scale(ctx, "wake_s", 600, 3600))
    port = 8091
    problems, made, wakes = [], [], []
    with lk.Orgs(ctx) as orgs:
        try:
            for i in range(n):
                org = orgs[i % len(orgs)]
                sid, _ = org.create(shape=(1, 1024, 10), template="pt-base", auto_stop_minutes=1)
                org.exec(sid, f"mkdir -p /root/www && echo {sid} > /root/www/index.html && "
                              f"setsid sh -c 'while :; do echo $$ > /root/www/pid; sleep 1; done' </dev/null >/dev/null 2>&1 & "
                              f"cd /root/www && setsid python3 -m http.server {port} </dev/null >/tmp/giga-http.log 2>&1 & "
                              + gutil.sh_wait_port(port))
                pid = org.exec(sid, "cat /root/www/pid")[0].strip()
                code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": port, "public": True}, timeout=60)
                if code != 200 or not isinstance(b, dict) or not b.get("url"):
                    raise Fail(f"expose -> {code} {str(b)[:120]}")
                made.append({"org": org, "sid": sid, "url": b["url"], "pid": pid})
            if not gutil.resolvable(made[0]["url"]):
                raise Skip(f"preview host does not resolve from the runner: {made[0]['url']}")
            import urllib.request

            def hit(m):
                t0 = time.time()
                try:
                    with urllib.request.urlopen(urllib.request.Request(m["url"], headers={"User-Agent": "giga-eval/1"}), timeout=120) as r:
                        body = r.read(200).decode("utf-8", "replace")
                    return (time.time() - t0) * 1000, (m["sid"] in body), None
                except Exception as e:  # noqa: BLE001
                    return (time.time() - t0) * 1000, False, f"{type(e).__name__}: {e}"[:100]
            end = time.time() + dur
            rng = random.Random(ctx.run_id)
            nxt = {m["sid"]: time.time() + 90 + rng.uniform(0, 60) for m in made}

            def cycle(m):
                st = gutil.state_of(m["org"], m["sid"])
                ms, ok, err = hit(m)
                wakes.append({"sid": m["sid"], "was": st, "ms": round(ms), "ok": ok, "error": err})
            with cf.ThreadPoolExecutor(min(32, n)) as ex:
                while time.time() < end:
                    due = [m for m in made if nxt[m["sid"]] <= time.time()]
                    for m in due:
                        nxt[m["sid"]] = time.time() + rng.uniform(120, 300)
                        ex.submit(cycle, m)
                    time.sleep(1)
            woke = [w for w in wakes if w["was"] in ("stopped", "paused", "stopping")]
            fails = [w for w in wakes if not w["ok"]]
            survived, died = 0, []
            for m in made:
                out, rc, _ = m["org"].exec(m["sid"], "cat /root/www/pid", check_rc=False)
                if out.strip() == m["pid"]:
                    survived += 1
                else:
                    died.append(f"{m['sid']}: pid {m['pid']}→{out.strip()!r}")
            ctx.metric("wakes", {"hits": len(wakes), "from_stopped": len(woke), "failed": len(fails),
                                 "wake_ms": lk.dist([w["ms"] for w in woke if w["ok"]]),
                                 "warm_ms": lk.dist([w["ms"] for w in wakes if w["ok"] and w not in woke])})
            ctx.metric("process_survived", f"{survived}/{len(made)}")
            if not woke:
                problems.append("no box was ever found stopped: auto_stop_minutes=1 did not stop any box")
            if fails:
                problems.append(f"{len(fails)}/{len(wakes)} wake request(s) failed: {[f['error'] for f in fails][:3]}")
            if died:
                problems.append(f"the counter process did not survive: {died[:3]}")
            ws = sorted(w["ms"] for w in woke if w["ok"])
            if len(ws) >= 5 and lk.pct(ws, 99) > 2 * lk.pct(ws, 50) + 1000:
                problems.append(f"wake p99 {lk.pct(ws, 99):.0f} ms > 2× median {lk.pct(ws, 50):.0f} ms (+1 s)")
        finally:
            for m in made:
                m["org"].delete(m["sid"])
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L30 clocks and timers

TIMER = ("setsid sh -c 'last=$(date +%s); while :; do now=$(date +%s); read up rest < /proc/uptime; "
         "b=$((now / 10 * 10)); [ $b -gt $((last / 10 * 10)) ] && echo \"fire $b $up\" >> /root/giga-timer; "
         "last=$now; echo \"tick $(date +%s.%N) $up\" > /root/giga-tick; sleep 0.5; done' "
         "</dev/null >/dev/null 2>&1 & ")


@check("load.clock_and_timers", "load", kind="perf", cost="destructive")
def clock_and_timers(ctx):
    """L30: N boxes run a 10-s timer (a line per boundary) and a monotonic tick, through C stop/
    resume cycles each (half of them with the snapshot evicted, so they resume remote). After
    every resume: wall-clock skew vs the runner. At the end: no 10-s boundary fired twice, no
    backwards jump of /proc/uptime between consecutive firings. Pass: skew < 1 s after every
    resume, 0 doubled firings, 0 backwards jumps."""
    hosts = _guard(ctx)
    n = int(lk.scale(ctx, "clock_boxes", 6, 50))
    cycles = int(lk.scale(ctx, "clock_cycles", 3, 5))
    problems, skews = [], []
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-clock", remote_fraction=0.5)
        try:
            pool.fill(n)
            boxes = list(pool.boxes)
            for b in boxes:
                b.org.exec(b.sid, "rm -f /root/giga-timer /root/giga-tick; " + TIMER + " sleep 1")
            for c in range(cycles):
                time.sleep(25)

                def one(b, c=c):
                    kind = "remote" if (hash(b.sid) + c) % 2 and pool.snaps else "local"
                    pool._stop_box(b, kind)
                    if b.state != "stopped":
                        return {"sid": b.sid, "error": "stop failed"}
                    time.sleep(5)
                    code, bb, _ = b.org.req("POST", f"/v1/sandboxes/{b.sid}/start?wait_for_state=running", {}, timeout=300)
                    if code not in (200, 202):
                        return {"sid": b.sid, "error": f"start {code}"}
                    if code == 202:
                        b.org.wait_state(b.sid, {"running"}, timeout=300)
                    with pool.lock:
                        b.state, b.running_since = "running", time.time()
                    t1 = time.time()
                    g = float(b.org.exec(b.sid, "date +%s.%N")[0].strip())
                    return {"sid": b.sid, "kind": b.kind, "skew_s": round(abs(g - (t1 + time.time()) / 2), 3)}
                with cf.ThreadPoolExecutor(min(16, len(boxes))) as ex:
                    skews += list(ex.map(one, boxes))
            time.sleep(25)
            doubled, backwards = [], []
            for b in boxes:
                out, rc, _ = b.org.exec(b.sid, "cat /root/giga-timer", check_rc=False)
                seen, prev_up = {}, None
                for line in out.splitlines():
                    f = line.split()
                    if len(f) < 3 or f[0] != "fire":
                        continue
                    bnd, up = int(f[1]), float(f[2])
                    seen[bnd] = seen.get(bnd, 0) + 1
                    if prev_up is not None and up < prev_up:
                        backwards.append(f"{b.sid}: uptime {prev_up}→{up}")
                    prev_up = up
                doubled += [f"{b.sid}:{k}×{v}" for k, v in seen.items() if v > 1]
            bad_skew = [s for s in skews if s.get("error") or s.get("skew_s", 0) >= 1.0]
            ctx.metric("skew_s", lk.dist([s["skew_s"] for s in skews if "skew_s" in s]))
            ctx.metric("resumes", len(skews))
            ctx.metric("doubled", doubled[:10])
            ctx.metric("backwards", backwards[:10])
            if bad_skew:
                problems.append(f"{len(bad_skew)} resume(s) with skew ≥ 1 s or failed: {bad_skew[:3]}")
            if doubled:
                problems.append(f"{len(doubled)} doubled timer firing(s): {doubled[:3]}")
            if backwards:
                problems.append(f"{len(backwards)} backwards monotonic jump(s): {backwards[:3]}")
        finally:
            pool.close()
    if problems:
        raise Fail(" | ".join(problems)[:1400])
