#!/usr/bin/env python3
"""Storage classes, live (docs/internal/storage-classes.md): before vs after.

Creates throwaway machines `e2e-stor-<variant>-<id>` (16 vCPU / 64 GB, the v2
layout: a work volume, a home volume and a scratch disk), runs the founder's
day on each and measures it:

  workload  suna cloned into /work and installed; 3 worktrees made with its
            own tooling (`pnpm worktree create --no-start`); `next dev`
            (Turbopack) in each, its page fetched; 4 agents churning (edits,
            git status, session logs on the home); a cargo build (ripgrep)
  restart   `ptxp restart`, then the box prepared as a window would; then
            "working": every worktree resolves `next`, serves its page, and
            the cargo build is a no-op

  measured  bytes written to the saved disks (root, work, home) and to scratch,
            from the guest's block stats; the saved disks' unsaved age and
            bytes (the API's RPO view) every 5 s; exec p50/p99 (`true`, every
            second, through the API); time from `ptxp restart` to working

Variants: `before` (the box as released) and `after` (--bin: a linux ptxp
with placement, installed on the box before the workload, as the image would).
The operator's key is read in-process from ~/.config/platinum/credentials
(--profile) and reaches children only through their environment; nothing
secret is printed or put in argv. Every machine and its home volume are
deleted at the end, also on failure (--keep keeps them).

    python3 -I verify/experience/storage/run.py --api https://api.platinum.dev \\
        --profile default --allow-prod --bin /path/to/ptxp-x86_64-linux --out result.json
"""
import argparse
import base64
import json
import os
import secrets
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

PTXP = os.path.expanduser("~/.local/bin/ptxp")


def token(profile):
    for line in open(os.path.expanduser("~/.config/platinum/credentials")):
        k, _, v = line.partition("=")
        if k.strip() == profile:
            return v.strip()
    raise SystemExit(f"no credentials profile {profile!r}")


class Lane:
    def __init__(self, api, key, name):
        self.api, self.key, self.name = api.rstrip("/"), key, name
        self.home = tempfile.mkdtemp(prefix="ptxp-stor-e2e-")
        os.makedirs(os.path.join(self.home, ".config"), exist_ok=True)
        self.home_volume = f"home-{name}"
        self.sid = None

    def env(self):
        e = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "TMPDIR", "USER", "SHELL")}
        e.update({"HOME": self.home, "XDG_CONFIG_HOME": os.path.join(self.home, ".config"), "PLATINUM_API_KEY": self.key,
                  "PT_LINK": "0", "TERM": "xterm-256color", "NO_COLOR": "1", "PT_HOME_VOLUME": self.home_volume,
                  "PTXP_WORK_SHARE": "0", "PTXP_LAYOUT": "v2"})
        d = os.path.expanduser("~/.local/share/ptxp")
        if os.path.isdir(d):
            e["PTXP_LINUX_BIN_DIR"] = d
        return e

    def http(self, method, path, body=None, timeout=60):
        data = json.dumps(body).encode() if body is not None else None
        h = {"authorization": f"Bearer {self.key}", "content-type": "application/json", "user-agent": "ptxp-storage-e2e/1"}
        req = urllib.request.Request(self.api + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read()
                return r.status, (json.loads(t) if t[:1] in (b"{", b"[") else t.decode(errors="replace"))
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")[:400]
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            return 0, str(e)

    def ptxp(self, *args, timeout=1800):
        t0 = time.time()
        p = subprocess.run([PTXP, "--api-url", self.api, "--plain", *args], env=self.env(), capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return p.returncode, p.stdout + p.stderr, round(time.time() - t0, 1)

    def x(self, script, timeout_s=290):
        st, v = self.http("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": ["bash", "-c", script], "timeout_ms": int(timeout_s * 1000)}, timeout=timeout_s + 30)
        r = v.get("result", v) if isinstance(v, dict) else {}
        return r.get("exit_code", -1), r.get("stdout", ""), r.get("stderr", "") or ("" if st == 200 else str(v)[:300])

    def put(self, data, dst):
        b = base64.b64encode(data).decode()
        self.x(f"rm -f {dst}.b64", 30)
        for i in range(0, len(b), 100000):
            c, _, e = self.x(f"printf %s '{b[i:i + 100000]}' >> {dst}.b64", 60)
            if c != 0:
                raise RuntimeError(f"upload failed: {e}")
        c, _, e = self.x(f"base64 -d {dst}.b64 > {dst} && rm {dst}.b64", 60)
        if c != 0:
            raise RuntimeError(f"upload failed: {e}")

    def proc(self, script, tag):
        """A managed process (outlives the request): the script, written to /root/<tag>.sh first."""
        self.put(script.encode(), f"/root/{tag}.sh")
        return self.http("POST", f"/v1/sandboxes/{self.sid}/processes", {"cmd": ["bash", f"/root/{tag}.sh"], "timeout_ms": 4 * 3600 * 1000})

    def wait_file(self, path, needle, secs):
        end = time.time() + secs
        while time.time() < end:
            c, o, _ = self.x(f"grep -c '{needle}' {path} 2>/dev/null", 30)
            if o.strip() not in ("", "0"):
                return True
            time.sleep(10)
        return False


# The workload on the box (root; the user's work runs as dev in a login shell,
# as an agent's would). Phases are lines in /scratch/e2e/log with the guest's
# cumulative bytes written per disk: root vda, work, home, scratch.
WORKLOAD = r'''#!/bin/bash
set -u
L=/scratch/e2e; mkdir -p $L; chmod 777 $L; exec >>$L/log 2>&1
dev_of() { lsblk -no NAME,MOUNTPOINT | awk -v m="$1" '$2 == m { print $1; exit }'; }
ROOT=$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" 2>/dev/null); ROOT=${ROOT:-vda}
W=$(dev_of /work); H=$(dev_of /home/dev); S=$(dev_of /scratch)
wb() { awk '{ print $7 * 512 }' /sys/block/$1/stat; }
mark() { sync; echo "== $1 t=$(date +%s) root=$(wb $ROOT) work=$(wb $W) home=$(wb $H) scratch=$(wb $S) iofull=$(awk '/^full/ { sub(/avg60=/, "", $3); print $3 }' /proc/pressure/io)"; }
asdev() { runuser -u dev -- env HOME=/home/dev bash -lc "$1"; }
mark start
asdev 'cd /work && git clone -q https://github.com/kortix-ai/suna.git && git -C suna log --oneline -1'
mark cloned
asdev 'cd /work/suna && CI=1 pnpm install --frozen-lockfile --reporter=silent > /scratch/e2e/install-main.log 2>&1; echo install-main rc=$?'
mark installed
for n in 1 2 3; do
  asdev "cd /work/suna && CI=1 timeout 900 bun run scripts/worktree/cli.ts create --name e2e$n --no-start --yes > /scratch/e2e/wt$n.log 2>&1; echo wt$n rc=\$?"
  mark "worktree$n"
done
# next dev (Turbopack) in each worktree, its page fetched once it listens.
for n in 1 2 3; do
  port=$((13000 + n * 100 + 50))
  asdev "cd /work/suna-e2e$n/apps/web && (setsid timeout 600 npx next dev --port $port > /scratch/e2e/dev$n.log 2>&1 &)"
done
for n in 1 2 3; do
  port=$((13000 + n * 100 + 50))
  for s in $(seq 1 120); do c=$(curl -s -o /dev/null -w '%{http_code}' -m 60 http://127.0.0.1:$port/); [ "$c" != 000 ] && break; sleep 2; done
  echo "dev$n http=$c"
done
mark dev
# 4 agents churning for 3 minutes: edits, git status, session logs on the home.
for a in 1 2 3 4; do
  wt=/work/suna-e2e$(( (a - 1) % 3 + 1 ))
  asdev "mkdir -p ~/.claude/projects/e2e; end=\$((\$(date +%s) + 180)); i=0; while [ \$(date +%s) -lt \$end ]; do i=\$((i+1)); echo \"// agent $a edit \$i\" >> $wt/apps/web/src/e2e-agent-$a.ts; git -C $wt status --porcelain > /dev/null; git -C $wt diff --stat > /dev/null; head -c 4096 /dev/urandom | base64 -w0 >> ~/.claude/projects/e2e/agent$a.jsonl; echo >> ~/.claude/projects/e2e/agent$a.jsonl; sleep 0.5; done" &
done
# a cargo build meanwhile
asdev 'cd /work && git clone -q --depth 1 https://github.com/BurntSushi/ripgrep.git && cd ripgrep && t0=$(date +%s) && cargo build --release -q > /scratch/e2e/cargo.log 2>&1; echo cargo rc=$? s=$(( $(date +%s) - t0 ))'
wait
mark churned
for p in $(pgrep -f 'next[ ]dev'); do kill $p; done
sleep 3
mark quiet
du -sh /work/suna/node_modules /work/suna-e2e*/node_modules /work/suna-e2e*/apps/web/.next /work/ripgrep/target 2>/dev/null
df -h / /work /home/dev /scratch /scratch/deps 2>/dev/null
findmnt -R -o TARGET,SOURCE /work | head -30
echo WORKLOAD-DONE
'''

# After the restart: "working" means every worktree resolves next and serves
# its page, and the cargo build is a no-op. Prints one line per check.
WORKING = r'''#!/bin/bash
set -u
asdev() { runuser -u dev -- env HOME=/home/dev bash -lc "$1"; }
ok=1
for n in 1 2 3; do
  d=/work/suna-e2e$n
  for s in $(seq 1 90); do
    asdev "cd $d/apps/web && node -e \"require.resolve('next/package.json')\"" >/dev/null 2>&1 && break
    sleep 2
  done
  asdev "cd $d/apps/web && node -e \"require.resolve('next/package.json')\"" >/dev/null 2>&1 && echo "resolve$n ok" || { echo "resolve$n FAIL"; ok=0; }
done
port=13950
asdev "cd /work/suna-e2e1/apps/web && (setsid timeout 300 npx next dev --port $port > /scratch/e2e/dev-after.log 2>&1 &)"
for s in $(seq 1 120); do c=$(curl -s -o /dev/null -w '%{http_code}' -m 60 http://127.0.0.1:$port/); [ "$c" != 000 ] && break; sleep 2; done
echo "dev-after http=$c"; [ "$c" != 000 ] || ok=0
for p in $(pgrep -f 'next[ ]dev'); do kill $p; done
asdev 'cd /work/ripgrep && t0=$(date +%s) && cargo build --release -q > /dev/null 2>&1; echo cargo-after rc=$? s=$(( $(date +%s) - t0 ))'
findmnt -R -o TARGET /work | wc -l | sed 's/^/mounts /'
echo "WORKING ok=$ok"
'''


def parse_marks(log):
    out = []
    for l in log.splitlines():
        if l.startswith("== "):
            parts = l.split()
            d = {"phase": parts[1]}
            for kv in parts[2:]:
                k, _, v = kv.partition("=")
                d[k] = int(v) if v.isdigit() else v
            out.append(d)
    return out


class Sampler(threading.Thread):
    """exec latency every second and the saved disks' RPO view every 5 s."""

    def __init__(self, lane):
        super().__init__(daemon=True)
        self.lane, self.stop, self.exec_ms, self.disks, self.trace = lane, False, [], [], []

    def run(self):
        n = 0
        while not self.stop:
            t0 = time.time()
            c, _, err = self.lane.x("true", 30)
            ms = round((time.time() - t0) * 1000)
            self.exec_ms.append(ms if c == 0 else max(ms, 30000))
            self.trace.append((round(t0), ms, c, (err or "")[:80]))
            if n % 5 == 0:
                st, v = self.lane.http("GET", f"/v1/sandboxes/{self.lane.sid}")
                if st == 200 and isinstance(v, dict):
                    row = {"t": round(time.time())}
                    for k in ("root_disk", "work_disk", "home_disk"):
                        d = v.get(k) or {}
                        row[k] = {"age": d.get("unsaved_age_s"), "bytes": d.get("unsaved_bytes"), "bp": d.get("backpressure")}
                    self.disks.append(row)
            n += 1
            time.sleep(max(0, 1 - (time.time() - t0)))

    def summary(self):
        e = sorted(self.exec_ms)
        q = lambda p: e[min(len(e) - 1, int(p * len(e)))] if e else None
        rpo = {}
        for k in ("root_disk", "work_disk", "home_disk"):
            ages = [r[k]["age"] for r in self.disks if r[k]["age"] is not None]
            byts = [r[k]["bytes"] for r in self.disks if r[k]["bytes"] is not None]
            rpo[k] = {"max_unsaved_age_s": max(ages) if ages else None, "max_unsaved_mb": round(max(byts) / 1e6) if byts else None,
                      "backpressure_samples": sum(1 for r in self.disks if r[k]["bp"])}
        return {"exec_n": len(e), "exec_p50_ms": q(0.5), "exec_p99_ms": q(0.99), "exec_max_ms": e[-1] if e else None, "rpo": rpo}


def install_after(lane, binary):
    """The `after` box as the image would make it: this ptxp, xfsprogs, the marker, its box setup."""
    lane.put(open(binary, "rb").read(), "/root/ptxp.new")
    c, o, e = lane.x(r"""set -e
install -d /usr/local/lib/ptxp/e2e && install -m 755 /root/ptxp.new /usr/local/lib/ptxp/e2e/ptxp && ln -sfn /usr/local/lib/ptxp/e2e/ptxp /usr/local/bin/ptxp
command -v mkfs.xfs >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q xfsprogs >/dev/null
echo on > /etc/pt-experience/placement
/usr/local/bin/ptxp box-bootstrap > /root/bootstrap.sh && bash /root/bootstrap.sh > /root/bootstrap.log 2>&1
/usr/local/bin/ptxp --version""", 120)
    if c != 0:
        raise RuntimeError(f"install failed ({c}): {e or o}")
    # The agent on the new build, through the processes API so it outlives
    # the request. Found by pid: a pattern naming its command line would
    # match the very shell that runs the kill.
    lane.x("for p in $(pgrep -x ptxp); do grep -qa agent /proc/$p/cmdline && kill $p; done; true", 30)
    lane.http("POST", f"/v1/sandboxes/{lane.sid}/processes", {"cmd": ["runuser", "-u", "dev", "--", "/usr/local/bin/ptxp", "agent"], "timeout_ms": 4 * 3600 * 1000})
    return o.strip()


def one(api, key, variant, binary, tag, keep):
    lane = Lane(api, key, f"e2e-stor-{variant}-{tag}")
    res = {"variant": variant, "machine": lane.name}
    try:
        code, out, took = lane.ptxp("up", lane.name, "--fresh", "--cpu", "16", "--ram", "64g", timeout=1500)
        res["create_s"] = took
        if code != 0:
            res["error"] = "create: " + out[-300:]
            return res
        st, v = lane.http("GET", "/v1/sandboxes?limit=200")
        rows = v if isinstance(v, list) else []
        lane.sid = next((r["id"] for r in rows if r.get("name") in (lane.name, "box-" + lane.name)), None)
        res["sid"] = lane.sid
        st, v = lane.http("GET", f"/v1/sandboxes/{lane.sid}")
        # The v2 work volume outlives `ptxp rm` (it is the user's work): this run's goes too.
        lane.work_volume = ((v.get("work_disk") or {}).get("volume_id")) if isinstance(v, dict) else None
        if variant == "after":
            res["ptxp"] = install_after(lane, binary)
        s = Sampler(lane)
        s.start()
        t0 = time.time()
        lane.proc(WORKLOAD, "workload")
        done = lane.wait_file("/scratch/e2e/log", "WORKLOAD-DONE", 3600)
        s.stop = True
        s.join(10)
        res["workload_s"] = round(time.time() - t0)
        res["workload_done"] = done
        _, log, _ = lane.x("cat /scratch/e2e/log", 60)
        res["log_tail"] = log[-4000:]
        marks = parse_marks(log)
        res["marks"] = marks
        if marks:
            a, b = marks[0], marks[-1]
            res["written_gb"] = {k: round((b[k] - a[k]) / 1e9, 2) for k in ("root", "work", "home", "scratch") if isinstance(a.get(k), int) and isinstance(b.get(k), int)}
            res["written_gb"]["saved_total"] = round(sum(res["written_gb"].get(k, 0) for k in ("root", "work", "home")), 2)
        res["during"] = s.summary()
        res["exec_trace"] = s.trace
        res["disk_trace"] = s.disks
        _, o, _ = lane.x("tail -40 /var/log/ptxp-agent-e2e.log /home/dev/.pt/agent.log 2>/dev/null; cat /run/pt/placement.txt 2>/dev/null | grep -v keep | tail -20; cat /proc/pressure/io", 60)
        res["agent_log"] = o[-4000:]
        # Let the last commits land, then restart.
        time.sleep(30)
        t0 = time.time()
        code, out, took = lane.ptxp("restart", "--box", lane.name, "--force", timeout=1200)
        res["restart"] = {"exit": code, "took_s": took, "said": out.strip()[-300:]}
        # The box is prepared as the computer's link would (a window's attach).
        code, out, took = lane.ptxp("up", lane.name, timeout=900)
        res["prepare"] = {"exit": code, "took_s": took}
        if variant == "after":
            # This computer's ptxp is the released one: its setup wrote its own
            # (older) box files. A computer on the new release writes these.
            lane.x("/usr/local/bin/ptxp box-bootstrap > /root/bootstrap.sh && bash /root/bootstrap.sh > /root/bootstrap.log 2>&1", 120)
        lane.put(WORKING.encode(), "/root/working.sh")
        c, o, e = lane.x("bash /root/working.sh", 290)
        res["working"] = o.strip().splitlines()[-12:]
        res["working_ok"] = "WORKING ok=1" in o
        res["time_to_working_s"] = round(time.time() - t0)
        _, o, _ = lane.x("findmnt -R -o TARGET /work | tail -n +2 | wc -l; df -h /work /scratch 2>/dev/null | tail -2", 60)
        res["after_restart"] = o.strip()
        return res
    except Exception as ex:  # the cleanup below still runs
        res["error"] = repr(ex)
        return res
    finally:
        if not keep:
            code, out, _ = lane.ptxp("rm", lane.name, "--yes", timeout=600)
            res["cleanup"] = code == 0
            for _ in range(30):
                st, _ = lane.http("DELETE", f"/v1/volumes/{lane.home_volume}")
                if st in (200, 202, 204, 404):
                    break
                time.sleep(10)
            res["cleanup_home_volume"] = st
            if getattr(lane, "work_volume", None):
                for _ in range(30):
                    st, _ = lane.http("DELETE", f"/v1/volumes/{lane.work_volume}")
                    if st in (200, 202, 204, 404):
                        break
                    time.sleep(10)
                res["cleanup_work_volume"] = st


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--bin", help="linux ptxp with placement (the after variant)")
    ap.add_argument("--variants", default="before,after")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--sequential", action="store_true", help="one machine at a time (the org's RAM pool)")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true", help="the founder approved throwaway 16/64 boxes in the Kortix org")
    a = ap.parse_args()
    if a.api.split("//")[-1].rstrip("/") == "api.platinum.dev" and not a.allow_prod:
        raise SystemExit("production needs --allow-prod")
    key = token(a.profile)
    tag = secrets.token_hex(3)
    variants = [v for v in a.variants.split(",") if v]
    if "after" in variants and not a.bin:
        raise SystemExit("--bin is needed for the after variant")
    results = {}
    th = []
    for v in variants:
        t = threading.Thread(target=lambda v=v: results.__setitem__(v, one(a.api, key, v, a.bin, tag, a.keep)))
        t.start()
        th.append(t)
        if a.sequential:
            t.join()
    for t in th:
        t.join()
    for v in variants:
        r = results.get(v, {})
        print(json.dumps({k: r.get(k) for k in ("variant", "machine", "written_gb", "during", "time_to_working_s", "working_ok", "restart", "error")}, indent=1))
    if a.out:
        with open(a.out, "w") as f:
            json.dump(results, f, indent=1)
    return 0 if all(results.get(v, {}).get("working_ok") for v in variants) else 1


if __name__ == "__main__":
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
