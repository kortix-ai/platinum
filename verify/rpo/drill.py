#!/usr/bin/env python3
"""The bounded RPO (M0, docs/internal/vol-rpo.md), live, on a throwaway box.

Creates `e2e-rpo-<id>`, a root-volume box with its own exclusive work volume
at /work and its own home volume at /home/dev (made for this run, never a
user's), and runs one or both drills:

  storm     The worst write loads at once: a pnpm install (a Next.js app), a
            clone of Linux, a cargo build, and a 3.5 GB small-file storm
            spread over /, /work and /home/dev. Meanwhile it samples
            root_disk / work_disk / home_disk (unsaved_age_s, unsaved_bytes,
            backpressure) every 2 s and runs an in-guest fsync probe on /work
            (4 KiB + fsync every 50 ms). Pass: every disk's unsaved age stays
            within the target, and no probe write waits 10 s or more (the
            guest is never frozen; a slowed disk is allowed).

  hostloss  A writer appends a timestamped, sequenced line and fsyncs it every
            100 ms on /, /work and /home/dev, with a storm running under it.
            At random moments it takes the instant of a host loss: the head
            commit of each volume at that instant is exactly what a box
            restored on another host gets (the host's unsaved overlay is what
            dies with it). It reads each log at that commit and checks that
            the log is a gapless prefix and that the newest line it holds is
            at most the target older than the instant. With --fault (and SSH
            to the box's host) it then also kills Cloud Hypervisor or
            restarts host-agent at that instant for real, waits for the box
            to come back, and checks that the log it restarts with is at
            least the prefix the head held (nothing committed is ever lost).

The API key is read in-process from an environment variable (--key-env) or
~/.config/platinum/credentials (--profile), sent only in a header, and never
printed or put in argv. The box and both volumes are deleted at the end, also
on failure (--keep keeps them). Evidence goes to --out as JSON.

    python3 -I verify/rpo/drill.py --api https://api-dev.platinum.dev --key-env PT_KEY --mode storm,hostloss
"""
import argparse
import json
import os
import random
import secrets
import signal
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

EVIDENCE = {"checks": {}}
WORKLOAD = "storm"
TEMPLATE = "pt-experience-4"
WORKLOAD, BIG_FILES, BIG_PREFILL_S, DEV_RATE_MB, PSI_CEIL = "storm", 4_000_000, 1800, 40, 50
ROLL_ENV, ROLL_AFTER_S = "", 0


def check(name, ok, **facts):
    EVIDENCE["checks"][name] = {"ok": bool(ok), **facts}
    print(f"{'PASS' if ok else 'FAIL'} {name} {json.dumps(facts, default=str)[:600]}", flush=True)
    return bool(ok)


def read_key(a):
    if a.key_env:
        k = os.environ.get(a.key_env, "")
        if not k:
            raise SystemExit(f"{a.key_env} is empty")
        return k
    path = os.path.expanduser("~/.config/platinum/credentials")
    for line in open(path):
        k, _, v = line.partition("=")
        if k.strip() == a.profile:
            return v.strip()
    raise SystemExit(f"no credentials profile {a.profile!r}")


class Api:
    def __init__(self, base, key):
        self.base, self._key = base.rstrip("/"), key

    def call(self, method, path, body=None, timeout=60, raw=False):
        data = json.dumps(body).encode() if body is not None else None
        h = {"authorization": f"Bearer {self._key}", "content-type": "application/json", "user-agent": "rpo-drill/1"}
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read()
                if raw:
                    return r.status, t
                return r.status, (json.loads(t) if t[:1] in (b"{", b"[") else t.decode(errors="replace"))
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")[:400]
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            return 0, str(e)[:200]

    def exec(self, sid, script, timeout_ms=60000):
        st, v = self.call("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["sh", "-c", script], "timeout_ms": timeout_ms}, timeout=timeout_ms / 1000 + 20)
        if st != 200 or not isinstance(v, dict):
            return st, -1, str(v)[:300]
        r = v.get("result", v) if isinstance(v.get("result", v), dict) else {}
        return st, r.get("exit_code", -1), (r.get("stdout") or "") + (r.get("stderr") or "")


# ── the box ────────────────────────────────────────────────────────────────

def create_box(api, name, home, work, cpu, ram_mb, scratch_gb=0):
    for v in (home, work):
        st, body = api.call("PUT", f"/v1/volumes/{v}", {})
        if st not in (200, 201):
            raise RuntimeError(f"volume {v}: {st} {body}")
    body = {
        "template": TEMPLATE, "name": name, "cpu": cpu, "ram_mb": ram_mb, "disk_gb": 40, "root_volume": True,
        "volumes": {"/home/dev": {"volume": home, "share": "node", "share_fallback": "private"},
                    "/work": {"volume": work, "exclusive": True}},
        "metadata": {"e2e": "rpo-drill"},
        **({"scratch_gb": scratch_gb} if scratch_gb else {}),
        # A run that dies without its cleanup leaves nothing for long.
        "auto_stop_minutes": 120, "auto_archive_days": 0, "auto_delete_days": 1,
    }
    t0 = time.time()
    for _ in range(20):
        st, v = api.call("POST", "/v1/sandboxes", body, timeout=120)
        if st in (200, 201) and isinstance(v, dict):
            break
        if st in (429, 503):
            time.sleep(15)
            continue
        raise RuntimeError(f"create: {st} {str(v)[:300]}")
    else:
        raise RuntimeError("create: refused for capacity for 5 minutes")
    sid = v["id"]
    while time.time() - t0 < 900:
        st, s = api.call("GET", f"/v1/sandboxes/{sid}")
        if isinstance(s, dict) and s.get("state") == "running":
            st, c, o = api.exec(sid, "true", 15000)
            if c == 0:
                return sid, round(time.time() - t0, 1)
        time.sleep(5)
    raise RuntimeError(f"{sid} not running and answering after 15 minutes")


def disks(api, sid):
    st, s = api.call("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if not isinstance(s, dict):
        return None
    out = {}
    for k in ("root_disk", "work_disk", "home_disk"):
        d = s.get(k)
        if isinstance(d, dict):
            out[k] = {f: d.get(f) for f in ("volume_id", "unsaved_age_s", "unsaved_bytes", "backpressure", "rpo_target_s", "state")}
            w = d.get("warning")
            if w:
                out[k]["warning"] = w.get("code")
    out["host_id"] = s.get("host_id") or s.get("hostId")
    return out


class Poller(threading.Thread):
    """GET /v1/sandboxes/:id every 2 s: the live RPO of each disk as the API reports it."""

    def __init__(self, api, sid):
        super().__init__(daemon=True)
        self.api, self.sid, self.samples, self.stop = api, sid, [], threading.Event()
        self.execs = []  # (t, seconds or None for a failure)
        self.guard = threading.Thread(target=self.exec_loop, daemon=True)

    def run(self):
        self.guard.start()
        while not self.stop.is_set():
            d = disks(self.api, self.sid)
            if d:
                self.samples.append((time.time(), d))
            self.stop.wait(2)

    def exec_loop(self):
        """The box's responsiveness: an exec of `true` every 2 s, timed end to end."""
        while not self.stop.is_set():
            t0 = time.time()
            st, c, _ = self.api.exec(self.sid, "true", 30000)
            self.execs.append((t0, round(time.time() - t0, 3) if c == 0 else None))
            self.stop.wait(max(0, 2 - (time.time() - t0)))

    def exec_summary(self):
        ok = sorted(x for _, x in self.execs if x is not None)
        if not ok:
            return {"n": len(self.execs), "failed": len(self.execs)}
        return {"n": len(self.execs), "failed": sum(1 for _, x in self.execs if x is None),
                "p50_s": ok[len(ok) // 2], "p99_s": ok[int(0.99 * (len(ok) - 1))], "max_s": ok[-1]}

    def summary(self):
        out = {}
        for k in ("root_disk", "work_disk", "home_disk"):
            ages = [d[k]["unsaved_age_s"] for _, d in self.samples if k in d and isinstance(d[k].get("unsaved_age_s"), (int, float))]
            byts = [d[k]["unsaved_bytes"] or 0 for _, d in self.samples if k in d]
            bp = sum(1 for _, d in self.samples if k in d and d[k].get("backpressure"))
            if ages or byts:
                ages_sorted = sorted(ages)
                out[k] = {"samples": len(ages), "max_age_s": max(ages) if ages else None,
                          "p99_age_s": ages_sorted[int(0.99 * (len(ages_sorted) - 1))] if ages else None,
                          "p50_age_s": statistics.median(ages) if ages else None,
                          "max_unsaved_bytes": max(byts) if byts else 0, "backpressure_samples": bp,
                          "warnings": sorted({d[k].get("warning") for _, d in self.samples if k in d and d[k].get("warning")})}
        return out


# ── workloads (run in the guest, detached; each writes its own log) ───────

STORM = r'''
set -u
mkdir -p /work/.rpo
log() { echo "$(date -u +%FT%T.%3NZ) $*" >> /work/.rpo/storm.log; }
export HOME=${HOME:-/root} USER=${USER:-root}
export PATH=/opt/pt/bin:/opt/pt/npm/bin:/opt/pt/pnpm:/opt/pt/cargo/bin:$PATH RUSTUP_HOME=/opt/pt/rustup CARGO_HOME=/opt/pt/cargo
# root has no default toolchain of its own; the image's is under /opt/pt.
rustup default stable >/dev/null 2>&1 || true
# ROUNDS times over: install, clone, build and write, then delete it all (a
# discard storm of its own), so the load lasts minutes, not one burst.
for round in $(seq 1 "${ROUNDS:-3}"); do
log "round $round"
rm -rf /work/rpo-storm /home/dev/rpo-storm /srv/rpo-storm
mkdir -p /work/rpo-storm /home/dev/rpo-storm /srv/rpo-storm
cd /work/rpo-storm
(
  log pnpm start
  mkdir -p app && cd app && cat > package.json <<'J'
{"name":"rpo-storm","private":true,"packageManager":"pnpm@8.11.0","dependencies":{"next":"14.2.15","react":"18.3.1","react-dom":"18.3.1","typescript":"5.6.3","eslint":"8.57.1","eslint-config-next":"14.2.15","@types/react":"18.3.11","@types/node":"20.16.11","tailwindcss":"3.4.14","prisma":"5.21.1","@prisma/client":"5.21.1","jest":"29.7.0","webpack":"5.95.0","@babel/core":"7.25.8","lodash":"4.17.21","rxjs":"7.8.1","aws-sdk":"2.1691.0"}}
J
  # The package store on the saved work volume on purpose: the worst case.
  pnpm install --store-dir /work/rpo-storm/pnpm-store --reporter silent >/work/rpo-storm/pnpm.out 2>&1; log pnpm done $?
) &
(
  log clone start
  git clone --depth 1 https://github.com/torvalds/linux.git /work/rpo-storm/linux >/work/rpo-storm/clone.out 2>&1; log clone done $?
) &
(
  log cargo start
  # Not "crate": a Rust keyword, which cargo new refuses (exit 101).
  cd /work/rpo-storm && cargo new --quiet stormcrate >/dev/null 2>&1; cd stormcrate
  printf '%s\n' 'tokio = { version = "1", features = ["full"] }' 'serde = { version = "1", features = ["derive"] }' 'serde_json = "1"' 'regex = "1"' 'reqwest = "0.12"' 'clap = { version = "4", features = ["derive"] }' >> Cargo.toml
  CARGO_TARGET_DIR=/work/rpo-storm/target cargo build --quiet >/work/rpo-storm/cargo.out 2>&1; log cargo done $?
) &
(
  log bulk start
  python3 - <<'P'
import os
# A sustained bulk write with no fsync (an image, a dataset, a container
# layer): what filled main2's page cache with gigabytes of dirty data on
# 2026-11-04 19:06. BULK_GB of it, in 1 MiB writes.
gb = int(os.environ.get("BULK_GB", "12"))
buf = os.urandom(1 << 20)
with open("/work/rpo-storm/bulk.bin", "wb") as f:
    for _ in range(gb * 1024):
        f.write(buf)
P
  log bulk done $?
) &
(
  log smallfiles start
  python3 - <<'P'
import os
# 3.5 GB in 16 KiB files over /, /work and /home/dev: a small-file storm
# twice the 11-04 incident's 1.5 GB on main2.
roots = ["/srv/rpo-storm/sf", "/work/rpo-storm/sf", "/home/dev/rpo-storm/sf"]
buf = os.urandom(16384)
total, n = 0, 0
while total < 3_500_000_000:
    d = os.path.join(roots[n % 3], f"{n // 1000 % 1000:03d}", f"{n // 1000000:03d}")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, f"f{n}"), "wb") as f:
        f.write(buf)
    total += len(buf); n += 1
print(n, total)
P
  log smallfiles done $?
) &
wait
done
log all done
'''

PROBE = r'''
python3 - <<'P' > /work/rpo-probe.json 2>&1
import json, os, time
p = "/work/rpo-probe.bin"; lat = []; end = time.time() + float(os.environ.get("SECS", "600"))
fd = os.open(p, os.O_WRONLY | os.O_CREAT, 0o644); b = os.urandom(4096)
while time.time() < end and not os.path.exists("/work/rpo-probe.stop"):
    t = time.time(); os.pwrite(fd, b, 0); os.fsync(fd); lat.append(time.time() - t)
    time.sleep(max(0, 0.05 - (time.time() - t)))
lat.sort(); n = len(lat)
print(json.dumps({"n": n, "p50_ms": lat[n//2]*1e3, "p99_ms": lat[int(n*.99)]*1e3, "max_ms": lat[-1]*1e3,
                  "over_1s": sum(1 for x in lat if x > 1), "over_10s": sum(1 for x in lat if x > 10)}))
P
'''

# A suna worktree start (prod 2026-11-04 20:45, main2): the monorepo's own
# `pnpm install` into a fresh git worktree, with the pnpm store where the PTXP
# image keeps it (/work/.cache/pnpm-store), while other agents work: a
# small-file churn and a cargo build. First the primary checkout installs (the
# store fills), then WT worktrees install from it at once, the way parallel
# `pnpm worktree create` runs do.
SUNA = r'''
set -u
mkdir -p /work/.rpo
log() { echo "$(date -u +%FT%T.%3NZ) $*" >> /work/.rpo/storm.log; }
export HOME=${HOME:-/root} USER=${USER:-root}
export PATH=/opt/pt/bin:/opt/pt/npm/bin:/opt/pt/pnpm:/opt/pt/cargo/bin:$PATH RUSTUP_HOME=/opt/pt/rustup CARGO_HOME=/opt/pt/cargo
export PNPM_STORE_DIR=/work/.cache/pnpm-store npm_config_store_dir=/work/.cache/pnpm-store COREPACK_ENABLE_DOWNLOAD_PROMPT=0
rustup default stable >/dev/null 2>&1 || true
rm -rf /work/rpo-storm; mkdir -p /work/rpo-storm; cd /work/rpo-storm
log "clone start"; git clone -q --depth 1 https://github.com/kortix-ai/suna.git suna >/work/rpo-storm/clone.out 2>&1; log "clone done $?"
cd suna
log "primary install start"; pnpm install --frozen-lockfile --ignore-scripts >/work/rpo-storm/install0.out 2>&1; log "primary install done $?"
(
  log "agents start"
  python3 - <<'P'
import os, time
# Other agents: a steady small-file churn (edits, test output, caches).
end = time.time() + 300; n = 0; buf = os.urandom(8192)
os.makedirs("/home/dev/rpo-agents", exist_ok=True)
while time.time() < end:
    p = f"/home/dev/rpo-agents/{n % 20000}"
    with open(p, "wb") as f: f.write(buf)
    n += 1
P
  log "agents done $?"
) &
(
  cd /work/rpo-storm && cargo new --quiet stormcrate >/dev/null 2>&1; cd stormcrate
  printf '%s\n' 'tokio = { version = "1", features = ["full"] }' 'serde = { version = "1", features = ["derive"] }' 'regex = "1"' >> Cargo.toml
  log "cargo start"; CARGO_TARGET_DIR=/work/rpo-storm/target cargo build --quiet >/work/rpo-storm/cargo.out 2>&1; log "cargo done $?"
) &
for i in $(seq 1 "${WT:-2}"); do
  (
    git -C /work/rpo-storm/suna worktree add -q -b rpo-wt-$i /work/rpo-storm/wt-$i >/dev/null 2>&1
    cd /work/rpo-storm/wt-$i && log "worktree $i install start"
    pnpm install --frozen-lockfile --ignore-scripts >/work/rpo-storm/install$i.out 2>&1; log "worktree $i install done $?"
  ) &
done
wait
du -sh /work/rpo-storm/suna/node_modules /work/rpo-storm/wt-1/node_modules /work/.cache/pnpm-store 2>/dev/null | tr '\t' ' ' | while read -r l; do log "size $l"; done
log all done
'''

# A /work the size of main2's (millions of files) under pnpm churn: the shape
# whose saves were index-bound on prod (2026-11-04, 4.7M files). FILES small
# files fan out over 1000 dirs first, then the suna install loops into fresh
# worktrees (each a new node_modules) until SECS have passed.
BIGTREE = r"""
set -u
mkdir -p /work/.rpo
log() { echo "$(date -u +%FT%T.%3NZ) $*" >> /work/.rpo/storm.log; }
log "prefill start files=$FILES"
python3 - <<'P'
import os
n = int(os.environ["FILES"]); root = "/work/rpo-big"
os.makedirs(root, exist_ok=True)
per = max(1, n // 1000)
for d in range(1000):
    dp = f"{root}/d{d:03d}"
    os.makedirs(dp, exist_ok=True)
    for i in range(per):
        fd = os.open(f"{dp}/f{i:05d}", os.O_WRONLY | os.O_CREAT, 0o644)
        os.write(fd, b"x"); os.close(fd)
P
log "prefill done $(df -i /work | tail -1 | tr -s ' ' | cut -d' ' -f3) inodes"
sync
log "settle"; sleep "${SETTLE:-120}"
export PNPM_STORE_DIR=/work/.cache/pnpm-store npm_config_store_dir=/work/.cache/pnpm-store COREPACK_ENABLE_DOWNLOAD_PROMPT=0
command -v pnpm >/dev/null || npm i -g pnpm@9 >/dev/null 2>&1
mkdir -p /work/rpo-storm; cd /work/rpo-storm
log "churn start"
[ -d suna ] || git clone -q --depth 1 https://github.com/kortix-ai/suna.git suna >/work/rpo-storm/clone.out 2>&1
end=$(( $(date +%s) + SECS )); i=0
while [ "$(date +%s)" -lt "$end" ] && [ ! -e /work/rpo-churn.stop ]; do
  i=$((i+1)); w=/work/rpo-storm/wt-$((i % 3))
  git -C suna worktree remove --force "$w" >/dev/null 2>&1; rm -rf "$w"
  git -C suna worktree add -q -f -b "rpo-wt-$i" "$w" >/dev/null 2>&1
  log "install $i start"; (cd "$w" && pnpm install --frozen-lockfile --ignore-scripts >/work/rpo-storm/install.out 2>&1); log "install $i done $? $(df -i /work | tail -1 | tr -s ' ' | cut -d' ' -f3) inodes"
done
log all done
"""

# main2 2026-11-05 15:30-16:00: a /work of millions of files under a steady
# dev load, not a burst: a Next.js dev server rewriting .next, a local Convex
# backend appending and fsyncing its database, and coding agents writing logs
# and files, at tens of MB/s together, for as long as the box is up. FILES
# small files go on /work first (the tree whose index the saves pay for);
# then the three writers run for SECS at RATE_MB MB/s in all.
DEVLOAD = r"""
set -u
mkdir -p /work/.rpo
log() { echo "$(date -u +%FT%T.%3NZ) $*" >> /work/.rpo/storm.log; }
log "prefill start files=$FILES"
python3 - <<'P'
import os
n = int(os.environ["FILES"]); root = "/work/rpo-big"; per = max(1, n // 1000)
for d in range(1000):
    dp = f"{root}/d{d:03d}"; os.makedirs(dp, exist_ok=True)
    for i in range(per):
        fd = os.open(f"{dp}/f{i:05d}", os.O_WRONLY | os.O_CREAT, 0o644); os.write(fd, b"x"); os.close(fd)
P
log "prefill done $(df -i /work | tail -1 | tr -s ' ' | cut -d' ' -f3) inodes"
sync; log "settle"; sleep "${SETTLE:-120}"
log "devload start rate=${RATE_MB}MB/s"
python3 - <<'P'
import os, time, random, threading
secs = float(os.environ["SECS"]); rate = float(os.environ["RATE_MB"]) * 1e6
end = time.time() + secs; stop = "/work/rpo-churn.stop"
def paced(share, step):
    budget = rate * share
    t0 = time.time(); sent = 0
    while time.time() < end and not os.path.exists(stop):
        sent += step()
        ahead = sent / budget - (time.time() - t0)
        if ahead > 0: time.sleep(ahead)
def nextdev():  # .next: many small files rewritten and renamed into place
    d = "/work/app/.next/cache"; os.makedirs(d, exist_ok=True); i = [0]
    def step():
        i[0] += 1; n = 0
        for k in range(64):
            p = f"{d}/c{(i[0]*64+k) % 20000:05d}"; b = os.urandom(random.randint(4096, 65536))
            with open(p + ".tmp", "wb") as f: f.write(b)
            os.rename(p + ".tmp", p); n += len(b)
        return n
    paced(0.5, step)
def convex():  # a local backend's database: appends, an fsync every write batch
    os.makedirs("/work/convex", exist_ok=True)
    fd = os.open("/work/convex/db.sqlite3-wal", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    def step():
        b = os.urandom(1 << 20); os.write(fd, b); os.fsync(fd)
        if os.fstat(fd).st_size > (2 << 30): os.ftruncate(fd, 0)
        return len(b)
    paced(0.3, step)
def agents():  # agent sessions: transcripts appended, files edited in the tree
    os.makedirs("/work/agents", exist_ok=True); fd = os.open("/work/agents/session.jsonl", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    def step():
        b = os.urandom(256 << 10); os.write(fd, b)
        p = f"/work/rpo-big/d{random.randrange(1000):03d}/f{random.randrange(100):05d}"
        with open(p, "wb") as f: f.write(os.urandom(2048))
        return len(b) + 2048
    paced(0.2, step)
ts = [threading.Thread(target=f) for f in (nextdev, convex, agents)]
[t.start() for t in ts]; [t.join() for t in ts]
P
log all done
"""

# The guest's own io pressure while a drill runs: /proc/pressure/io "full"
# avg10 every 2 s (what pt-guard's ceiling and the backpressure floor bound).
PSI = r"""
python3 - <<'P' > /work/rpo-psi.json 2>&1
import json, os, time
end = time.time() + float(os.environ.get("SECS", "600")); xs = []
while time.time() < end and not os.path.exists("/work/rpo-probe.stop"):
    for line in open("/proc/pressure/io"):
        k, *kv = line.split()
        if k == "full": xs.append(float(dict(x.split("=") for x in kv)["avg10"]))
    time.sleep(2)
xs.sort(); n = len(xs) or 1
print(json.dumps({"n": len(xs), "p50": xs[n//2] if xs else None, "p99": xs[int(n*.99)] if xs else None, "max": xs[-1] if xs else None,
                  "over_ceiling_samples": sum(1 for x in xs if x > float(os.environ.get("CEIL", "50")))}))
P
"""

WRITER = r'''
python3 - <<'P'
import os, time
paths = ["/work/rpo-log", "/home/dev/rpo-log", "/rpo-root-log"]
fds = [os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644) for p in paths]
seq = 0
while not os.path.exists("/work/rpo-writer.stop"):
    line = f"{seq} {time.time():.3f}\n".encode()
    for fd in fds:
        os.write(fd, line); os.fsync(fd)
    seq += 1
    time.sleep(0.1)
P
'''


def detach(api, sid, name, script, env=None):
    """Run script in the guest for up to 3 h, past any exec: a background child
    of an exec does not outlive it, so it goes through /processes. The script
    and its output are under /work/.rpo (an exec's /tmp and /var/tmp are its own)."""
    q = script.replace("'", "'\\''")
    st, c, o = api.exec(sid, f"mkdir -p /work/.rpo && printf '%s' '{q}' > /work/.rpo/{name}.sh && echo written", 30000)
    if c != 0 or "written" not in o:
        return False
    st, v = api.call("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": ["sh", "-c", f"exec sh /work/.rpo/{name}.sh > /work/.rpo/{name}.out 2>&1"],
                                                                "env": env or {}, "timeout_ms": 3 * 3600 * 1000})
    return st in (200, 201) and isinstance(v, dict) and bool(v.get("handle"))


def guest_offset(api, sid):
    """guest clock minus this machine's, from the fastest of five round trips."""
    best = None
    for _ in range(5):
        t0 = time.time()
        st, c, o = api.exec(sid, "date +%s.%N", 15000)
        t1 = time.time()
        try:
            g = float(o.strip().split()[-1])
        except (ValueError, IndexError):
            continue
        if best is None or t1 - t0 < best[0]:
            best = (t1 - t0, g - (t0 + t1) / 2)
    return (best[1], best[0]) if best else (0.0, None)


def parse_log(text):
    """The sequenced lines of a writer log: (seqs contiguous from 0, last seq, last guest ts)."""
    seqs, last_ts = [], None
    for line in text.splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue  # a torn last line (written, not fsynced) is not counted
        try:
            seqs.append(int(parts[0])); last_ts = float(parts[1])
        except ValueError:
            continue
    gapless = seqs == list(range(len(seqs)))
    return gapless, (seqs[-1] if seqs else -1), last_ts


def read_at(api, volume_id, commit_id, path):
    st, body = api.call("GET", f"/v1/volumes/{volume_id}/files/content?path={urllib.parse.quote(path)}&at={commit_id}", timeout=120, raw=True)
    return st, body.decode(errors="replace") if isinstance(body, (bytes, bytearray)) else str(body)


# ── drills ─────────────────────────────────────────────────────────────────

def storm(api, sid, target, secs, rounds=3):
    poll = Poller(api, sid)
    poll.start()
    script = {"suna": SUNA, "bigtree": BIGTREE, "devload": DEVLOAD}.get(WORKLOAD, STORM)
    env = {"ROUNDS": str(rounds), "WT": "2"}
    if WORKLOAD in ("bigtree", "devload"):
        # The prefill and its settle run before the churn; the window covers both.
        env.update({"FILES": str(BIG_FILES), "SECS": str(secs), "SETTLE": "120", "RATE_MB": str(DEV_RATE_MB)})
        secs += BIG_PREFILL_S
    ok = (detach(api, sid, "probe", PROBE, env={"SECS": str(secs)}) and detach(api, sid, "psi", PSI, env={"SECS": str(secs), "CEIL": str(PSI_CEIL)})
          and detach(api, sid, "storm", script, env=env))
    check("storm_started", ok)
    t0 = time.time()
    done = False
    rolled = None
    while time.time() - t0 < secs:
        time.sleep(15)
        st, c, o = api.exec(sid, "tail -n 1 /work/.rpo/storm.log 2>/dev/null", 20000)
        if "all done" in o:
            done = True
            break
        # A host-agent restart under the load (the first save after it is
        # what a roll costs): a Development host roll, ROLL_AFTER_S into the
        # dev load. Development only; never production.
        if ROLL_ENV and rolled is None:
            st, c, lg = api.exec(sid, "grep -c 'devload start\\|churn start' /work/.rpo/storm.log 2>/dev/null", 20000)
            if lg.strip().isdigit() and int(lg.strip()) > 0:
                if not hasattr(storm, "_load_at"):
                    storm._load_at = time.time()
                if time.time() - storm._load_at >= ROLL_AFTER_S:
                    rolled = roll_hosts(ROLL_ENV)
                    check("host_roll_dispatched", rolled.get("ok", False), **rolled)
    took = round(time.time() - t0)
    # Let the last saves land, then stop the probe.
    time.sleep(30)
    api.exec(sid, "touch /work/rpo-probe.stop", 20000)
    time.sleep(3)
    poll.stop.set()
    poll.join(10)
    st, c, log = api.exec(sid, "cat /work/.rpo/storm.log; tail -3 /work/rpo-storm/cargo.out /work/rpo-storm/pnpm.out /work/rpo-storm/clone.out 2>/dev/null; du -sh /work/rpo-storm /home/dev/rpo-storm /srv/rpo-storm 2>/dev/null", 60000)
    st, c, ps = api.exec(sid, "cat /work/rpo-psi.json", 20000)
    try:
        psi = json.loads(ps.strip().splitlines()[-1])
    except (ValueError, IndexError):
        psi = {"raw": ps[-300:]}
    st, c, pr = api.exec(sid, "cat /work/rpo-probe.json", 20000)
    try:
        probe = json.loads(pr.strip().splitlines()[-1])
    except (ValueError, IndexError):
        probe = {"raw": pr[-300:]}
    s = poll.summary()
    ex = poll.exec_summary()
    st, c, guard = api.exec(sid, "cat /run/pt/events 2>/dev/null | tail -20; cat /run/pt/guard.version 2>/dev/null; for k in dirty_bytes dirty_background_bytes dirty_expire_centisecs; do echo $k=$(cat /proc/sys/vm/$k); done", 30000)
    EVIDENCE["storm"] = {"took_s": took, "finished": done, "log": log.splitlines()[-20:], "probe": probe, "disks": s, "exec": ex,
                         "guard": guard.splitlines()[-25:],
                         "samples": [(round(t), d) for t, d in poll.samples]}
    worst = max((v["max_age_s"] or 0) for v in s.values()) if s else None
    ok = check("storm_rpo_within_target", worst is not None and worst <= target, worst_age_s=worst, target_s=target,
               disks={k: {x: v[x] for x in ("max_age_s", "p99_age_s", "max_unsaved_bytes", "backpressure_samples")} for k, v in s.items()})
    ok &= check("storm_never_froze", probe.get("over_10s", 1) == 0, probe=probe)
    ok &= check("storm_box_responsive", ex.get("failed", 1) == 0 and ex.get("p99_s", 99) < 1.0, exec=ex)
    # The guest is never held stalled: io PSI full stays under the ceiling
    # but for the time pt-guard needs to step its cap off (a few samples).
    ok &= check("storm_psi_under_ceiling", isinstance(psi.get("over_ceiling_samples"), int) and psi["over_ceiling_samples"] <= 45, psi=psi, ceiling=PSI_CEIL)
    EVIDENCE.setdefault("storm_psi", psi)
    check("storm_finished", done, took_s=took)
    return ok


def roll_hosts(env):
    """Dispatch deploy-hosts for env (Development only) with gh; the roll
    restarts host-agent on every host of the lane, the box's included."""
    if env != "Development":
        return {"ok": False, "error": "host rolls are Development only"}
    t = time.time()
    p = subprocess.run(["gh", "workflow", "run", "deploy-hosts.yml", "--ref", "main", "-f", "environment=Development"],
                       capture_output=True, text=True, timeout=120)
    return {"ok": p.returncode == 0, "at": round(t, 3), "said": (p.stdout + p.stderr).strip()[-200:]}


def hostloss(api, sid, target, rounds, fault, ssh_host):
    off, rtt = guest_offset(api, sid)
    EVIDENCE["clock"] = {"guest_minus_runner_s": round(off, 3), "rtt_s": rtt}
    ok = detach(api, sid, "writer", WRITER) and detach(api, sid, "storm", STORM, env={"ROUNDS": "3"})
    check("hostloss_started", ok)
    d = disks(api, sid) or {}
    vols = {"/rpo-root-log": d.get("root_disk", {}).get("volume_id"), "/work/rpo-log": d.get("work_disk", {}).get("volume_id"),
            "/home/dev/rpo-log": d.get("home_disk", {}).get("volume_id") or EVIDENCE.get("home_volume")}
    results = []
    time.sleep(20)
    for i in range(rounds):
        time.sleep(random.uniform(15, 90))
        # The instant of the loss: what each volume's head holds now is what a
        # restore on another host gets.
        t_loss = time.time()
        heads = {}
        for p, v in vols.items():
            if v:
                st, vv = api.call("GET", f"/v1/volumes/{v}", timeout=20)
                heads[p] = (vv or {}).get("head_commit_id") if isinstance(vv, dict) else None
        t_heads = time.time()
        r = {"round": i, "t_loss": round(t_loss, 3), "heads_read_s": round(t_heads - t_loss, 2), "files": {}}
        for p, v in vols.items():
            if not v or not heads.get(p):
                r["files"][p] = {"error": "no volume or head"}
                continue
            st, text = read_at(api, v, heads[p], p.replace("/work", "", 1) if p.startswith("/work") else
                               p.replace("/home/dev", "", 1) if p.startswith("/home/dev") else p)
            if st != 200:
                r["files"][p] = {"error": f"read {st}: {text[:120]}"}
                continue
            gapless, last_seq, last_ts = parse_log(text)
            # The newest line it holds, on this machine's clock, against the
            # instant (an upper bound on the loss: the head read took a moment).
            loss = None if last_ts is None else round(t_loss - (last_ts - off), 2)
            r["files"][p] = {"commit": heads[p], "gapless": gapless, "last_seq": last_seq, "loss_s": loss}
        if fault and ssh_host:
            r["fault"] = inject(ssh_host, sid, fault)
            r["after_fault"] = after_fault(api, sid, r, vols, off)
        results.append(r)
        print(json.dumps(r)[:800], flush=True)
    api.exec(sid, "touch /work/rpo-writer.stop", 20000)
    EVIDENCE["hostloss"] = results
    losses = [f["loss_s"] for r in results for f in r["files"].values() if isinstance(f.get("loss_s"), (int, float))]
    errors = [f for r in results for f in r["files"].values() if "error" in f]
    torn = [f for r in results for f in r["files"].values() if f.get("gapless") is False]
    ok = check("hostloss_within_target", losses and max(losses) <= target and not errors, max_loss_s=max(losses) if losses else None,
               target_s=target, samples=len(losses), errors=errors[:3])
    ok &= check("hostloss_gapless", not torn, torn=len(torn))
    if fault:
        kept = [r.get("after_fault", {}).get("kept") for r in results]
        ok &= check("fault_keeps_committed", all(kept), kept=kept)
    return ok


def inject(host, sid, fault):
    """Kill Cloud Hypervisor or restart host-agent under the box, on its host, now."""
    script = {"ch_kill": "for p in /proc/[0-9]*; do [ \"$(cat $p/comm 2>/dev/null)\" = cloud-hyperviso ] && grep -q \"$PT_SBX\" $p/cgroup 2>/dev/null && kill -9 ${p#/proc/} && echo killed ${p#/proc/}; done",
              "host_agent_restart": "systemctl restart platinum-host-agent && echo restarted"}[fault]
    t = time.time()
    p = subprocess.run(["ssh", "-o", "BatchMode=yes", host, f"PT_SBX='{sid}' sudo -E bash -s"], input=script, capture_output=True, text=True, timeout=60)
    return {"case": fault, "at": round(t, 3), "said": (p.stdout + p.stderr).strip()[-200:]}


def after_fault(api, sid, r, vols, off):
    """The box back (by itself), and every log at least the prefix the head held at the instant."""
    t0 = time.time()
    while time.time() - t0 < 900:
        st, c, o = api.exec(sid, "true", 15000)
        if c == 0:
            break
        time.sleep(10)
    back = round(time.time() - t0)
    kept = True
    got = {}
    for p in vols:
        st, c, text = api.exec(sid, f"cat {p}", 60000)
        gapless, last_seq, last_ts = parse_log(text)
        want = r["files"].get(p, {}).get("last_seq", -1)
        got[p] = {"last_seq": last_seq, "gapless": gapless}
        kept &= c == 0 and gapless and last_seq >= want
    # The writer died with the VM: start it again for the next round.
    detach(api, sid, "writer", WRITER.replace('seq = 0', 'seq = int(open("/work/rpo-log").read().split()[-2]) + 1 if os.path.exists("/work/rpo-log") else 0'))
    return {"back_after_s": back, "kept": kept, "logs": got}


def find_host(hosts, sid):
    for h in hosts:
        try:
            p = subprocess.run(["ssh", "-o", "BatchMode=yes", h, "sudo bash -s"], input=f"ls -d /var/platinum/data/vms/{sid} 2>/dev/null || ls -d /data/vms/{sid} 2>/dev/null",
                               capture_output=True, text=True, timeout=30)
            if sid in p.stdout:
                return h
        except subprocess.TimeoutExpired:
            continue
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--key-env", default="")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--mode", default="storm,hostloss")
    ap.add_argument("--target", type=int, default=60)
    ap.add_argument("--storm-secs", type=int, default=1500)
    ap.add_argument("--rounds", type=int, default=5)
    ap.add_argument("--storm-rounds", type=int, default=3)
    ap.add_argument("--workload", choices=["storm", "suna", "bigtree", "devload"], default="storm", help="suna: a suna monorepo install into fresh worktrees while other agents work; bigtree: --files small files on /work first, then pnpm installs into fresh worktrees for --storm-secs")
    ap.add_argument("--files", type=int, default=4_000_000, help="bigtree/devload: files made on /work before the churn")
    ap.add_argument("--dev-rate-mb", type=int, default=40, help="devload: the steady write rate of the three writers together, MB/s")
    ap.add_argument("--roll-dev-hosts-after", type=int, default=0, help="Development only: dispatch a Development host roll (host-agent restart) this many seconds into the load")
    ap.add_argument("--psi-ceiling", type=int, default=50, help="io PSI full ceiling the guest must stay under (pt-guard PT_GUARD_PSI_CEIL)")
    ap.add_argument("--prefill-secs", type=int, default=1800, help="bigtree: time allowed for the prefill and its settle, on top of --storm-secs")
    ap.add_argument("--fault", choices=["", "ch_kill", "host_agent_restart"], default="")
    ap.add_argument("--ssh-hosts", default="", help="hosts to find the box's host among (--fault)")
    ap.add_argument("--cpu", type=int, default=4)
    ap.add_argument("--scratch-gb", type=int, default=0)
    ap.add_argument("--pre-script", default="", help="a script run in the guest right after create (what the host's baseline exec runs)")
    ap.add_argument("--ram-mb", type=int, default=8192)
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true", help="the founder approved throwaway e2e boxes on production: no --fault there")
    a = ap.parse_args()
    global WORKLOAD, BIG_FILES, BIG_PREFILL_S, DEV_RATE_MB, PSI_CEIL, ROLL_ENV, ROLL_AFTER_S
    WORKLOAD, BIG_FILES, BIG_PREFILL_S, DEV_RATE_MB, PSI_CEIL = a.workload, a.files, a.prefill_secs, a.dev_rate_mb, a.psi_ceiling
    if a.roll_dev_hosts_after:
        if a.api.split("//")[-1].rstrip("/") != "api-dev.platinum.dev":
            raise SystemExit("--roll-dev-hosts-after is for the Development lane (api-dev.platinum.dev) only")
        ROLL_ENV, ROLL_AFTER_S = "Development", a.roll_dev_hosts_after
    prod = a.api.split("//")[-1].rstrip("/") == "api.platinum.dev"
    if prod and not a.allow_prod:
        raise SystemExit("production needs --allow-prod")
    if prod and a.fault:
        raise SystemExit("no host faults on production: those need an OK of their own")
    api = Api(a.api, read_key(a))
    tag = secrets.token_hex(3)
    name, home, work = f"e2e-rpo-{tag}", f"home-e2e-rpo-{tag}", f"work-e2e-rpo-{tag}"
    EVIDENCE.update({"api": a.api, "box": name, "home_volume": home, "work_volume": work, "target_s": a.target,
                     "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    sid = None
    ok = True
    try:
        sid, took = create_box(api, name, home, work, a.cpu, a.ram_mb, a.scratch_gb)
        if a.pre_script:
            st, c, o = api.exec(sid, open(a.pre_script).read(), 60000)
            check("pre_script", c == 0, said=o.strip()[-600:])
        d = disks(api, sid) or {}
        EVIDENCE.update({"sandbox_id": sid, "host_id": d.get("host_id")})
        check("create", True, sandbox=sid, took_s=took, host=d.get("host_id"),
              rpo_target_s={k: (d.get(k) or {}).get("rpo_target_s") for k in ("root_disk", "work_disk", "home_disk")})
        ssh_host = find_host(a.ssh_hosts.split(), sid) if a.fault and a.ssh_hosts else None
        if a.fault:
            check("fault_host", bool(ssh_host), host=ssh_host)
        modes = a.mode.split(",")
        if "storm" in modes:
            ok &= storm(api, sid, a.target, a.storm_secs, a.storm_rounds)
            api.exec(sid, "rm -rf /work/rpo-storm /home/dev/rpo-storm /srv/rpo-storm", 600000)
        if "hostloss" in modes:
            ok &= hostloss(api, sid, a.target, a.rounds, a.fault, ssh_host)
        return 0 if ok else 1
    except Exception as e:  # noqa: BLE001 (the evidence says what broke)
        check("run", False, error=str(e)[:400])
        return 1
    finally:
        if not a.keep:
            if sid:
                st, v = api.call("DELETE", f"/v1/sandboxes/{sid}", timeout=120)
                check("cleanup_box", st in (200, 202, 204, 404), status=st)
            for vol in (work, home):
                for _ in range(30):
                    st, v = api.call("DELETE", f"/v1/volumes/{vol}")
                    if st in (200, 202, 204, 404):
                        break
                    time.sleep(10)
                check(f"cleanup_{vol.split('-')[0]}_volume", st in (200, 202, 204, 404), status=st)
        EVIDENCE["finished"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        if a.out:
            with open(a.out, "w") as f:
                json.dump(EVIDENCE, f, indent=1, default=str)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
