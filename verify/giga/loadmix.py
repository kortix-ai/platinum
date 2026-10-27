"""Prod's op mix as an OPEN loop, over a pool of boxes spread across orgs (not a check file).

Used by load.prod_mix_open (L3), load.soak (L16), load.chaos (L17) and, for its
box/host helpers, load.lifecycle_churn (L18). LOAD.md §1 is the contract:

- Every op is verified. An exec must echo its token, a GET must name the box, an
  expose must hand back a URL, a resume must bring back the same machine (RAM sha,
  live process, clock: loadkit.verify_state). A fast wrong answer is an error row.
- Arrivals are Poisson at a multiple of prod's average rate (loadkit.OpenLoop), so a
  slow platform shows up as latency, not as fewer requests.
- Starts are what users wait on, so a start op takes a box that is ALREADY stopped
  (a background stopper keeps a reserve) and its latency runs from the intended start
  to the first exec. 88% of prod's starts are remote resumes: the stopper evicts that
  share of stop snapshots once the host says the snapshot is published to S3, exactly
  what prod's evictor does (startkind.evict_local_stopsnap), so those starts fetch.
- Work done after the measured part of an op (verify_state, arming a new box) is
  reported as post_ms and taken back out of the row's latency by finish_rows().
- Rows the harness itself could not serve (no ready box) carry harness=True; they are
  excluded from the platform's numbers and make the run INVALID past 1%.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import math
import os
import random
import subprocess
import threading
import time

import loadkit as lk
from core import Fail, StateLoss

TPL = os.environ.get("GIGA_LOAD_TEMPLATE", "pt-base")
SHAPE = (1, 1024, 10)
# Prod, per day (2026-10): creates 2.5k, starts 17.8k, execs 238k, GET /v1/sandboxes/:id ~1M, exposes 294k.
PROD_PER_DAY = {"recreate": 2500, "restart": 17800, "exec": 238000, "get": 1000000, "expose": 294000}
PROD_OPS_PER_S = sum(PROD_PER_DAY.values()) / 86400.0
MIX = [("get", 400), ("expose", 118), ("exec", 95), ("restart", 7), ("recreate", 1)]
REMOTE_FRACTION = 0.88          # prod: 88% of starts fetch their snapshot back from S3
VMS = "/var/platinum/data/vms"
TRANSITIONAL = ("creating", "starting", "stopping", "pausing", "resuming", "migrating", "restoring",
                "archiving", "unarchiving", "deleting", "snapshotting")


# ----------------------------------------------------------------------------- guard

def load_target(ctx):
    """Load fills hosts and drives the CP to saturation: only where the target allows
    "destructive" and names its hosts (the bench twin, the load lane). Never prod."""
    import urllib.parse
    from core import Skip
    host = urllib.parse.urlparse(ctx.t.api).hostname or ""
    if ctx.t.name.startswith("prod") or host == "api.platinum.dev" or (host.startswith("api.") and host.endswith(".platinum.dev")):
        raise Skip("never on prod")
    if os.environ.get("GIGA_LOAD") != "1":
        raise Skip("opt-in: GIGA_LOAD=1 (the load run sets it); the scheduled full runs must not soak, churn or inject faults")
    if "destructive" not in ctx.t.allow or not hosts_of(ctx):
        raise Skip(f"{ctx.t.name} has real users or no host access: this load runs on the bench twin or the load lane")


# ----------------------------------------------------------------------------- hosts

def hosts_of(ctx):
    """[(user@host, keyfile)] of every sandbox host behind the target: meta.hosts / meta.hosts_ssh
    (the load lane: [{"host": "ubuntu@ip", "key": "/path"}]) else the one host loadkit knows (the twin)."""
    hs = ctx.t.meta.get("hosts") or ctx.t.meta.get("hosts_ssh")
    if isinstance(hs, list) and hs:
        return [(h["host"], h.get("key", "")) for h in hs if isinstance(h, dict) and h.get("host")]
    ht = lk.host_target(ctx)
    return [ht] if ht else []


def ssh(host, cmd, timeout=120):
    r = subprocess.run(["ssh", "-i", host[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                        "-o", "ServerAliveInterval=10", host[0], cmd],
                       capture_output=True, text=True, timeout=timeout)
    return r.stdout


def on_all_hosts(ctx, cmd, timeout=120):
    """{host: stdout} for cmd on every host, in parallel."""
    hs = hosts_of(ctx)
    out = {}

    def one(h):
        try:
            out[h[0]] = ssh(h, cmd, timeout)
        except Exception as e:  # noqa: BLE001
            out[h[0]] = f"ERR {type(e).__name__}: {e}"
    ths = [threading.Thread(target=one, args=(h,), daemon=True) for h in hs]
    for t in ths:
        t.start()
    for t in ths:
        t.join(timeout + 5)
    return out


def refs_acked(ctx, sids, timeout=90):
    """Require fresh CP refs for every SID in a batch, with one read per poll.

    "Fresh" is the CP's own rule (migration.snapRefsFreshForCurrentStop, and the
    evictable-stop-snaps query the host's eviction obeys): the refs carry this
    stop's capture token, or, for rows without one, they landed at or after the
    stop. Time alone is not enough: the reconciler restamps stopped_at on a box
    that never ran again, so refs that are current read as stale — the #2030
    resume-burst generator stopped on four such boxes.

    Return 'unacked' at the deadline or 'unavailable' without CP access. An
    uploaded object is not an acknowledgement and unknown proof is never 'ok'.
    """
    import chaos
    from core import Skip
    sids = tuple(dict.fromkeys(sids))
    if not sids:
        return "unacked"
    ids = ", ".join(f"'{sid}'" for sid in sids)
    query = (f"SELECT count(*) = {len(sids)} FROM sandboxes WHERE id IN ({ids}) "
             "AND snap_refs_uploaded_at IS NOT NULL AND stopped_at IS NOT NULL "
             "AND (snap_refs_uploaded_at >= stopped_at OR snap_refs_capture_token = snap_capture_token)")
    end = time.time() + timeout
    while True:
        try:
            rows = chaos.db(ctx, query)
        except Skip:
            return "unavailable"
        if rows and rows[0][0] == "t":
            return "ok"
        if time.time() >= end:
            return "unacked"
        time.sleep(1)


class SnapWatcher:
    """Follows every host's agent journal for 'snap → S3' lines, so the stopper can evict a
    stop snapshot the moment it is published without polling the journal per box."""

    def __init__(self, ctx):
        self.events, self.cv = {}, threading.Condition()
        self.procs = []
        for h in hosts_of(ctx):
            cmd = ("sudo -n journalctl -u platinum-host-agent -f -n 0 -o cat | "
                   "grep --line-buffered -E 'snap → S3 elapsed=|snap→S3 failed'")
            try:
                p = subprocess.Popen(["ssh", "-i", h[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                                      "-o", "ServerAliveInterval=10", h[0], cmd],
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            except Exception:  # noqa: BLE001
                continue
            self.procs.append(p)
            threading.Thread(target=self._read, args=(p,), daemon=True).start()

    def _read(self, p):
        for line in p.stdout:
            sid = next((w for w in line.replace(":", " ").split() if w.startswith("sbx_")), None)
            if not sid:
                continue
            with self.cv:
                self.events[sid] = ("ok" if "snap → S3 elapsed=" in line else "failed", time.time())
                self.cv.notify_all()

    def forget(self, sid):
        with self.cv:
            self.events.pop(sid, None)

    def wait(self, sid, since, timeout=180):
        """'ok' | 'failed' | 'timeout': the first publication event for sid after `since`."""
        end = time.time() + timeout
        with self.cv:
            while True:
                ev = self.events.get(sid)
                if ev and ev[1] >= since - 1:
                    return ev[0]
                left = end - time.time()
                if left <= 0:
                    return "timeout"
                self.cv.wait(min(left, 2.0))

    def close(self):
        for p in self.procs:
            try:
                p.kill()
            except Exception:  # noqa: BLE001
                pass


# ----------------------------------------------------------------------------- the pool

class Box:
    __slots__ = ("sid", "org", "state", "busy", "sha", "pid", "running_since", "run_s", "created", "kind", "stops")

    def __init__(self, sid, org):
        self.sid, self.org = sid, org
        self.state, self.busy = "running", False
        self.sha = self.pid = None
        self.running_since, self.run_s, self.created = time.time(), 0.0, time.time()
        self.kind = None          # for a stopped box: "local" | "remote" (evicted)
        self.stops = 0


def _shed(code):
    return code in lk.SHED_CODES


class Pool:
    """Boxes spread round-robin over the orgs (loadkit.Orgs), each armed with RAM + a live
    process so every resume can be verified. The client-side record of when each box was
    running (run_s) is what the billing invariant compares against."""

    def __init__(self, ctx, orgs, template=TPL, shape=SHAPE, remote_fraction=REMOTE_FRACTION,
                 arm_mb=64, seed=None, watch_snaps=True):
        self.ctx, self.orgs = ctx, orgs
        self.template, self.shape, self.arm_mb = template, shape, arm_mb
        self.lock = threading.Lock()
        self.boxes: list[Box] = []
        self.gone: list[dict] = []        # deleted boxes: {sid, run_s, created, deleted}
        self.side: list[dict] = []        # stopper / housekeeping rows (stop, delete, evict)
        self.rng = random.Random(seed)
        self.hosts = hosts_of(ctx)
        self.remote_fraction = remote_fraction if self.hosts else 0.0
        self.snaps = SnapWatcher(ctx) if (self.hosts and watch_snaps and self.remote_fraction > 0) else None
        self._rr = 0
        self._stop = threading.Event()
        self._stopper = None
        self.reserve = {"local": 0, "remote": 0}

    # -- creation / deletion
    def _org(self):
        with self.lock:
            o = self.orgs[self._rr % len(self.orgs)]
            self._rr += 1
        return o

    def create(self, org=None, arm=True):
        """Create (wait) → first exec. Returns (row, Box|None). The row's own clock is the
        caller's; this returns create_ms/ttfc_ms and the post-TTFC arming time."""
        org = org or self._org()
        body = {"template": self.template, "cpu": self.shape[0], "ram_mb": self.shape[1], "disk_gb": self.shape[2],
                "wait": True, "metadata": {"giga_run": self.ctx.run_id, "giga_load": "1"}}
        t0 = time.time()
        code, b, _ = org.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False, retry_429=False)
        sid = b.get("id") if isinstance(b, dict) else None
        if sid:
            with self.lock:
                org.sandboxes.append(sid)
                org.created += 1
        if code not in (200, 201, 202) or not sid:
            why = (b.get("code") or b.get("error")) if isinstance(b, dict) else ""
            return ({"op": "create", "code": code, "shed": _shed(code), "ok": False,
                     **({} if _shed(code) else {"error": f"create {code} {str(why)[:60]}"})}, None)
        state = b.get("state") if isinstance(b, dict) else None
        waited_out = code == 202 or (isinstance(b, dict) and b.get("wait_timed_out"))
        if state != "running" and not waited_out:
            # A create that asked to wait answered 2xx with the box not running: every SDK
            # takes that for running, and its first exec is a 409 (giga prod pulse, 2026-10-17;
            # the contract since #1650 is 202 + wait_timed_out). Counted as a broken answer.
            self._drop(Box(sid, org), why="create 2xx not running")
            return ({"op": "create", "code": code, "shed": False, "ok": False,
                     "error": f"create_not_running: {code} with state {state}"}, None)
        if waited_out:
            # What a correct client does with a 202: poll the box it names until it runs.
            deadline = time.time() + 120
            while time.time() < deadline and state != "running":
                time.sleep(1)
                c1, b1, _ = org.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
                state = b1.get("state") if c1 == 200 and isinstance(b1, dict) else state
                if state in ("failed-start", "lost", "deleted"):
                    break
            if state != "running":
                self._drop(Box(sid, org), why="never ran after its 202")
                return ({"op": "create", "code": 202, "shed": False, "ok": False, "wait_timed_out": True,
                         "error": f"create 202 then state {state} 120 s later"}, None)
        create_ms = (time.time() - t0) * 1000
        tok = f"t{random.randrange(1 << 30)}"
        c2, b2, _ = org.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": f"echo {tok}", "timeout_ms": 30000},
                            timeout=90, retry_503=False, retry_429=False)
        out = ((b2.get("result") or b2) if isinstance(b2, dict) else {})
        ttfc_ms = (time.time() - t0) * 1000
        box = Box(sid, org)
        if c2 != 200 or out.get("stdout") != tok + "\n" or out.get("exit_code") != 0:
            self._drop(box, why="bad first exec")
            return ({"op": "create", "code": c2, "shed": _shed(c2), "ok": False, "create_ms": round(create_ms, 1),
                     **({} if _shed(c2) else {"error": f"first exec {c2} rc={out.get('exit_code')}"})}, None)
        p0 = time.time()
        if arm:
            try:
                box.sha, box.pid = lk.arm_state(org, sid, self.arm_mb)
            except Fail as e:
                self._drop(box, why="arm failed")
                return ({"op": "create", "code": 200, "ok": False, "error": f"arm: {e}"[:200],
                         "post_ms": (time.time() - p0) * 1000}, None)
        with self.lock:
            self.boxes.append(box)
        return ({"op": "create", "code": 200, "ok": True, "sid": sid, "create_ms": round(create_ms, 1),
                 "ttfc_ms": round(ttfc_ms, 1), "post_ms": (time.time() - p0) * 1000,
                 **({"wait_timed_out": True} if waited_out else {})}, box)

    def fill(self, n, parallel=8):
        """Stand up n boxes; Fail if fewer than 90% come up (the run would measure nothing)."""
        with cf.ThreadPoolExecutor(parallel) as ex:
            res = [r for r, _b in ex.map(lambda _i: self.create(), range(n))]
        ok = sum(1 for r in res if r.get("ok"))
        if ok < 0.9 * n:
            kinds = {}
            for r in res:
                if not r.get("ok"):
                    k = r.get("error") or f"shed {r.get('code')}"
                    kinds[k] = kinds.get(k, 0) + 1
            raise Fail(f"pool: only {ok}/{n} boxes came up: {dict(sorted(kinds.items(), key=lambda kv: -kv[1])[:4])}")
        return res

    def _drop(self, box, why=""):
        t0 = time.time()
        with self.lock:
            box.state = "deleting"      # get/checkout stop picking it before the DELETE is sent
        code, _, _ = box.org.req("DELETE", f"/v1/sandboxes/{box.sid}", timeout=90)
        with self.lock:
            if box.running_since:
                box.run_s += time.time() - box.running_since
            box.running_since = None
            box.state = "deleted"
            if box in self.boxes:
                self.boxes.remove(box)
            if code in (200, 202, 204, 404) and box.sid in box.org.sandboxes:
                box.org.sandboxes.remove(box.sid)
            self.gone.append({"sid": box.sid, "run_s": round(box.run_s, 1), "created": box.created,
                              "deleted": time.time(), "code": code, "why": why})
            self.side.append({"op": "delete", "code": code, "ok": code in (200, 202, 204, 404),
                              "ms": round((time.time() - t0) * 1000, 1), "t": t0})
        if self.snaps:
            self.snaps.forget(box.sid)
        return code

    def delete(self, box):
        return self._drop(box, why="op")

    def close(self, parallel=16):
        self._stop.set()
        if self._stopper:
            self._stopper.join(timeout=300)
        with self.lock:
            live = [b for b in self.boxes]
        for i in range(0, len(live), parallel):
            ths = [threading.Thread(target=self._drop, args=(b, "close"), daemon=True) for b in live[i:i + parallel]]
            for t in ths:
                t.start()
            for t in ths:
                t.join(120)
        if self.snaps:
            self.snaps.close()

    # -- checkout
    def checkout(self, state="running", kind=None):
        with self.lock:
            cands = [b for b in self.boxes if not b.busy and b.state == state and (kind is None or b.kind == kind)]
            if not cands:
                return None
            b = self.rng.choice(cands)
            b.busy = True
            return b

    def checkout_peek(self, state, kind=None):
        """Is there an idle box in this state (and kind) right now? Does not take it."""
        with self.lock:
            return any(not b.busy and b.state == state and (kind is None or b.kind == kind) for b in self.boxes)

    def any_box(self):
        with self.lock:
            cands = [b for b in self.boxes if b.state in ("running", "stopped")]
            return self.rng.choice(cands) if cands else None

    def release(self, box):
        with self.lock:
            box.busy = False

    def live_count(self):
        with self.lock:
            return len(self.boxes)

    def running_count(self):
        with self.lock:
            return sum(1 for b in self.boxes if b.state == "running")

    # -- the stopper: keeps `target` boxes stopped and ready (remote_fraction of them evicted)
    def start_stopper(self, target_local, target_remote, min_running=None, parallel=None):
        """Keep target_local + target_remote boxes stopped and ready, but never stop a box when
        only min_running (default: the pool minus the reserve, at least 4) are running. Stops run
        `parallel` at a time (default: the reserve / 1.5, at least 4): a remote slot waits for
        its snapshot to publish, so at 4x prod's start rate four at a time cannot keep up."""
        self.target = {"local": int(target_local), "remote": int(target_remote)}
        self.stop_parallel = int(parallel or max(4, math.ceil((self.target["local"] + self.target["remote"]) / 1.5)))
        self.min_running = max(4, self.live_count() - self.target["local"] - self.target["remote"]) \
            if min_running is None else int(min_running)
        self._stopper = threading.Thread(target=self._stopper_loop, daemon=True)
        self._stopper.start()

    def _ready(self, kind):
        with self.lock:
            return sum(1 for b in self.boxes if b.state == "stopped" and b.kind == kind and not b.busy)

    def _stopper_loop(self):
        sem = threading.Semaphore(self.stop_parallel)

        def stop_one(box, kind):
            try:
                self._stop_box(box, kind)
            finally:
                with self.lock:
                    self.reserve[kind] = max(0, self.reserve[kind] - 1)
                    box.busy = False
                sem.release()
        while not self._stop.is_set():
            need = None
            for kind in ("remote", "local"):
                if self.target.get(kind, 0) and self._ready(kind) + self.reserve[kind] < self.target[kind]:
                    need = kind
                    break
            if not need or self.running_count() <= self.min_running:
                self._stop.wait(0.2)
                continue
            box = self.checkout("running")
            if not box:
                self._stop.wait(0.5)
                continue
            if not sem.acquire(timeout=5):
                self.release(box)
                continue
            with self.lock:
                self.reserve[need] += 1
            threading.Thread(target=stop_one, args=(box, need), daemon=True).start()

    def _stop_box(self, box, kind):
        """Stop a running box and, for a remote slot, evict its stop snapshot once published.
        The caller releases the box and its reserve slot. A shed (429/503) leaves the box
        running for a later try; any other refusal retires the box (deleted and replaced)."""
        t0 = time.time()
        code, b, _ = box.org.req("POST", f"/v1/sandboxes/{box.sid}/stop?wait_for_state=stopped", {}, timeout=180,
                                 retry_503=False, retry_429=True)
        ok = code in (200, 202)
        if ok and code == 202:
            try:
                box.org.wait_state(box.sid, {"stopped"}, timeout=180, step=0.25)
            except Fail:
                ok = False
        stop_ms = (time.time() - t0) * 1000
        if _shed(code):
            self.side.append({"op": "stop", "code": code, "ok": False, "shed": True, "ms": round(stop_ms, 1), "t": t0})
            return
        with self.lock:
            if box.running_since:
                box.run_s += t0 - box.running_since
                box.running_since = None
        if not ok:
            self.side.append({"op": "stop", "code": code, "ok": False, "ms": round(stop_ms, 1), "t": t0,
                              "error": f"stop {code}: {str(b)[:120]}", "sid": box.sid})
            self.retire(box, "stop failed")
            return
        box.stops += 1
        row = {"op": "stop", "code": code, "ok": True, "ms": round(stop_ms, 1), "t": t0}
        if kind == "remote":
            st = self.snaps.wait(box.sid, t0, timeout=240) if self.snaps else "timeout"
            if st == "ok":
                # The upload line is not publication: the host still has to POST the refs to the
                # CP, and that can fail (host↔CP cut, chaos f, 2026-10-16: the harness evicted, the
                # CP had no refs, the next start cold-booted). Prod's evictor asks the CP, which
                # only offers a stop once snap_refs_uploaded_at >= stopped_at. Do the same.
                st = refs_acked(self.ctx, [box.sid])
            row["publish_ms"] = round((time.time() - t0) * 1000 - stop_ms, 1)
            row["publish"] = st
            if st == "ok":
                on_all_hosts(self.ctx, f"sudo -n rm -rf {VMS}/{box.sid}/stop-snap /var/platinum/data/snap-upload/{box.sid}",
                             timeout=60)
            else:
                kind = "local"   # not published (yet): evicting now would destroy the only copy
                row["evict_skipped"] = st
        self.side.append(row)
        with self.lock:
            box.state, box.kind = "stopped", kind

    def retire_later(self, box, why):
        with self.lock:
            box.state = "retiring"      # no checkout picks it while the delete is on its way
        threading.Thread(target=self.retire, args=(box, why), daemon=True).start()

    def retire(self, box, why):
        """A box the pool can no longer trust (a refused stop, a start that broke it): delete it
        and stand up a replacement in the same org, both as side rows."""
        with self.lock:
            box.state = "retiring"
        self._drop(box, why=why)
        r, nb = self.create(org=box.org)
        r["t"] = time.time()
        r.setdefault("ms", r.get("ttfc_ms"))
        self.side.append({**{k: v for k, v in r.items() if k != "post_ms"}, "op": "replace"})


# ----------------------------------------------------------------------------- verified ops

def op_get(pool, i, t):
    box = pool.any_box()
    if not box:
        return {"op": "get", "code": 0, "ok": False, "harness": True, "error": "harness: no box"}
    code, b, _ = box.org.req("GET", f"/v1/sandboxes/{box.sid}", timeout=30, retry_503=False, retry_429=False)
    if code == 404 and box.state not in ("running", "stopped"):
        # The pool's own delete (a recreate, retire or close) reached the API while this GET was in
        # flight. A 404 for a box the pool never started deleting stays a platform failure.
        return {"op": "get", "code": code, "ok": False, "harness": True,
                "error": "harness: the pool deleted this box while the GET was in flight"}
    if code != 200:
        return {"op": "get", "code": code, "ok": False}
    if not isinstance(b, dict) or b.get("id") != box.sid:
        return {"op": "get", "code": code, "ok": False, "error": f"GET answered another box: {str(b)[:80]}"}
    return {"op": "get", "code": code, "ok": True}


def op_exec(pool, i, t):
    box = pool.checkout("running")
    if not box:
        return {"op": "exec", "code": 0, "ok": False, "harness": True, "error": "harness: no running box"}
    try:
        tok = f"x{i}y{random.randrange(1 << 20)}"
        code, b, _ = box.org.req("POST", f"/v1/sandboxes/{box.sid}/exec", {"cmd": f"echo {tok}", "timeout_ms": 30000},
                                 timeout=60, retry_503=False, retry_429=False)
        if code != 200:
            return {"op": "exec", "code": code, "sid": box.sid,
                    **({} if _shed(code) else {"error": f"exec {code}: {str(b)[:100]}"})}
        out = (b.get("result") or b) if isinstance(b, dict) else {}
        if out.get("stdout") != tok + "\n" or out.get("exit_code") != 0:
            return {"op": "exec", "code": code, "ok": False, "error": f"exec answered {str(out.get('stdout'))[:40]!r} rc={out.get('exit_code')}"}
        return {"op": "exec", "code": 200, "ok": True}
    finally:
        pool.release(box)


def op_expose(pool, i, t):
    box = pool.checkout("running")
    if not box:
        return {"op": "expose", "code": 0, "ok": False, "harness": True, "error": "harness: no running box"}
    try:
        code, b, _ = box.org.req("POST", f"/v1/sandboxes/{box.sid}/expose", {"port": 8080, "public": True},
                                 timeout=60, retry_503=False, retry_429=False)
        if code not in (200, 201):
            return {"op": "expose", "code": code, **({} if _shed(code) else {"error": f"expose {code}: {str(b)[:100]}"})}
        if not isinstance(b, dict) or not b.get("url"):
            return {"op": "expose", "code": code, "ok": False, "error": f"expose gave no url: {str(b)[:80]}"}
        return {"op": "expose", "code": code, "ok": True}
    finally:
        pool.release(box)


def op_start(pool, i, t):
    """A user's start: an already-stopped box (remote_fraction of them evicted) → running →
    first exec. The verification of the same machine runs after and is reported as post_ms."""
    want = "remote" if pool.rng.random() < pool.remote_fraction else "local"
    box = pool.checkout("stopped", want) or pool.checkout("stopped")
    if not box:
        return {"op": f"resume_{want}", "code": 0, "ok": False, "harness": True, "error": "harness: no ready stopped box"}
    name = f"resume_{box.kind or 'local'}"
    try:
        code, b, _ = box.org.req("POST", f"/v1/sandboxes/{box.sid}/start?wait_for_state=running", {}, timeout=300,
                                 retry_503=False, retry_429=False)
        if code not in (200, 202):
            if not _shed(code):
                pool.retire_later(box, f"start {code}")
            return {"op": name, "code": code, "sid": box.sid,
                    **({} if _shed(code) else {"error": f"start {code}: {str(b)[:100]}"})}
        if code == 202:
            box.org.wait_state(box.sid, {"running"}, timeout=300, step=0.1)
        c2, b2, _ = box.org.req("POST", f"/v1/sandboxes/{box.sid}/exec", {"cmd": "echo up", "timeout_ms": 30000},
                                timeout=60, retry_503=False, retry_429=True)
        out = (b2.get("result") or b2) if isinstance(b2, dict) else {}
        with pool.lock:
            box.state, box.kind, box.running_since = "running", None, time.time()
        if c2 != 200 or out.get("stdout") != "up\n" or out.get("exit_code") != 0:
            return {"op": name, "code": c2, "ok": False, "error": f"first exec after start {c2} rc={out.get('exit_code')}"}
        p0 = time.time()
        row = {"op": name, "code": 200, "ok": True, "sid": box.sid}
        if box.sha:
            try:
                row["skew_s"] = round(lk.verify_state(box.org, box.sid, box.sha, box.pid, name), 3)
            except Fail as e:
                row.update(ok=False, error=f"state verification: {e}"[:300], failure_category=e.category)
                if isinstance(e, StateLoss):
                    try:  # A proven loss is recorded before replacing its broken oracle.
                        box.sha, box.pid = lk.arm_state(box.org, box.sid, pool.arm_mb)
                    except Fail:
                        pool.retire_later(box, "could not re-arm")
        row["post_ms"] = (time.time() - p0) * 1000
        return row
    finally:
        pool.release(box)


def op_recreate(pool, i, t):
    """A user's create (create → first exec); the pool stays the same size: an idle running
    box is deleted afterwards (outside the measured part)."""
    old = pool.checkout("running")
    if not old:
        return {"op": "create", "code": 0, "ok": False, "harness": True,
                "error": "harness: no running box to replace"}
    try:
        row, box = pool.create()
        p0 = time.time()
        if box:
            pool.delete(old)
        row["post_ms"] = row.get("post_ms", 0.0) + (time.time() - p0) * 1000
        if row.get("ok") and row.get("ttfc_ms") is not None:
            row["ttfc_only"] = True
        return row
    finally:
        pool.release(old)


OPS = {"get": op_get, "exec": op_exec, "expose": op_expose, "restart": op_start, "recreate": op_recreate}


def mix_fn(pool, mix=MIX, seed=None):
    names, weights = [k for k, _ in mix], [w for _, w in mix]
    rng = random.Random(seed)
    lock = threading.Lock()

    def fn(i, t):
        with lock:
            op = rng.choices(names, weights)[0]
        return OPS[op](pool, i, t)
    return fn


def finish_rows(rows):
    """Return measured platform/harness rows without destroying raw worker timings.

    Post-work is excluded from TTFC, but raw_end/raw_ms/raw_service_ms retain its actual
    cost and completion boundary. Reprocessing a finished row never subtracts it twice.
    """
    plat, harn = [], []
    for base in rows:
        r = dict(base)
        post = float(r.get("post_ms", 0.0) or 0.0)
        if post:
            r.setdefault("raw_end", r["end"])
            r.setdefault("raw_ms", r["ms"])
            r.setdefault("raw_service_ms", r["service_ms"])
            r["end"] = round(r["raw_end"] - post / 1000.0, 6)
            r["ms"] = round(r["raw_ms"] - post, 2)
            r["service_ms"] = round(r["raw_service_ms"] - post, 2)
        (harn if r.get("harness") else plat).append(r)
    return plat, harn


def reserve_targets(rate_x, replenish_s=25.0, remote_fraction=REMOTE_FRACTION):
    """How many stopped boxes to keep ready so starts at rate_x × prod rarely find none:
    1.5 × start rate × replenish time (stop + publish + evict), split remote/local, at least 2."""
    starts_per_s = rate_x * PROD_OPS_PER_S * dict(MIX)["restart"] / sum(w for _, w in MIX)
    need = max(2.0, 1.5 * starts_per_s * replenish_s + 2)
    return max(1, round(need * remote_fraction)) if remote_fraction else 0, max(1, round(need * (1 - remote_fraction)) + 1)


def run_mix(ctx, pool, rate_x, duration_s, seed=None, max_inflight=256):
    """One open-loop level of prod's mix at rate_x × prod's average rate. Returns
    (summary, platform_rows, harness_rows)."""
    rows = lk.OpenLoop(rate_x * PROD_OPS_PER_S, duration_s, mix_fn(pool, seed=seed), max_inflight=max_inflight,
                       seed=seed).run()
    plat, harn = finish_rows(rows)
    s = lk.summarize(plat + harn, warmup_s=min(60, duration_s / 4))
    s["harness_rows"] = len(harn)
    s["harness_share"] = round(len(harn) / max(1, len(rows)), 4)
    s["offered_per_s"] = round(rate_x * PROD_OPS_PER_S, 2)
    return s, plat, harn


def side_summary(pool, t0=None, t1=None):
    rows = [r for r in pool.side if (t0 is None or r["t"] >= t0) and (t1 is None or r["t"] <= t1)]
    out = {}
    for op in sorted({r["op"] for r in rows}):
        rs = [r for r in rows if r["op"] == op]
        out[op] = {"n": len(rs), "ok": sum(1 for r in rs if r.get("ok")),
                   "latency": lk.dist([r["ms"] for r in rs if r.get("ok")]),
                   "errors": sorted({r.get("error", "")[:80] for r in rs if not r.get("ok")})[:5]}
        pub = [r["publish_ms"] for r in rs if r.get("publish") == "ok"]
        if pub:
            out[op]["publish"] = lk.dist(pub)
            out[op]["evict_skipped"] = sum(1 for r in rs if r.get("evict_skipped"))
    return out


def save(path, obj):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            json.dump(obj, fh)
    except OSError:
        pass
