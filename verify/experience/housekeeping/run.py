#!/usr/bin/env python3
"""/work housekeeping, live (docs/internal/storage-classes.md "Housekeeping").

On a throwaway machine `e2e-hk-<id>` (16 vCPU / 64 GB, the v2 layout: a work
volume, a home volume and a scratch disk), with the ptxp under test (--bin, a
linux x86_64 build) installed as the image would and its agent running:

  fixture   one repository (a lockfile, a Next app, a Cargo workspace) and 30
            linked worktrees in mixed states, each with node_modules (thousands
            of small files), .next and target; re-downloadable caches in
            /work/.cache; /work pushed past FILL_PCT (space taken with
            fallocate, so the fill costs no upload)
              clean8   clean, pushed, untouched for 3 days  -> removed, branch kept
              dirty6   an edit and an untracked file, idle   -> build output only
              ahead4   a commit no remote has, idle          -> build output only
              env3     an ignored .env.local, idle           -> build output only
              busy3    a process has its cwd inside          -> untouched
              keep2    `ptxp work keep`                      -> untouched
              locked2  `git worktree lock`                   -> untouched
              fresh2   clean, pushed, touched now            -> untouched
  phase 1   nothing is run: the agent sees the fill and cleans by itself
  phase 2   caches only, refilled past 90%: `ptxp work clean` trims the least
            recently used files down to 75%
  phase 3   placement turned on: its first scan, then a settled one (timed)

  measured  /work before and after; what went (the agent's record and the
            removal log); that every byte of unsaved work is identical
            (sha256 of every changed, untracked and ignored-but-kept file,
            every unpushed commit, every branch); exec p50/p99/max (`true`
            every second through the API); io "full" pressure (avg10, every
            2 s on the box) against the guard's ceiling

The operator's key is read in-process from ~/.config/platinum/credentials
(--profile) and reaches children only through their environment; nothing
secret is printed or put in argv. The machine, its home and its work volume
are deleted at the end, also on failure (--keep keeps them).

    python3 -I verify/experience/housekeeping/run.py --api https://api.platinum.dev \\
        --profile default --allow-prod --bin /path/to/ptxp-x86_64-linux --out result.json
"""
import argparse
import importlib.util
import json
import os
import secrets
import signal
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("stor", os.path.join(HERE, "..", "storage", "run.py"))
stor = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(stor)

FILL_PCT = 92
CEILING = 50  # pt-guard PSI_CEIL

# The fixture, as root (the user's files are dev's). Prints `FIXTURE-DONE`.
FIXTURE = r'''#!/bin/bash
set -u
exec >>/root/hk-fixture.log 2>&1
W=/work/e2e
asdev() { runuser -u dev -- env HOME=/home/dev GIT_CONFIG_GLOBAL=/tmp/hk-gitconfig bash -c "$1"; }
printf '[user]\n\temail = e2e@platinum.dev\n\tname = e2e\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n' > /tmp/hk-gitconfig; chmod 644 /tmp/hk-gitconfig
rm -rf /tmp/hk-origin.git; mkdir -p $W && chown dev:dev $W
asdev "git init -q --bare /tmp/hk-origin.git"
asdev "set -e; cd $W && git init -q app && cd app
  printf 'node_modules/\n.next/\ntarget/\n.env*\n' > .gitignore
  echo '{}' > package.json; echo \"lockfileVersion: '9.0'\" > pnpm-lock.yaml
  mkdir -p web src; echo '{}' > web/package.json; echo 'export default {}' > web/next.config.mjs
  printf '[workspace]\nmembers = []\n' > Cargo.toml; for i in \$(seq 1 200); do echo \"line \$i\" > src/f\$i.ts; done
  git add -A && git commit -qm init && git remote add origin /tmp/hk-origin.git && git push -q -u origin main"
# A node_modules template: 4000 small files in 200 folders.
T=/scratch/hk-template; rm -rf $T; mkdir -p $T
for d in $(seq 1 200); do mkdir -p $T/pkg$d/lib; for f in $(seq 1 20); do printf 'module.exports = %d;\n' $f > $T/pkg$d/lib/f$f.js; done; done
chown -R dev:dev $T
states="clean clean clean clean clean clean clean clean dirty dirty dirty dirty dirty dirty ahead ahead ahead ahead env env env busy busy busy keep keep locked locked fresh fresh"
i=0
for st in $states; do
  i=$((i + 1)); n=wt$i-$st; p=$W/app-$n
  asdev "cd $W/app && git worktree add -q -b $n $p main"
  asdev "set -e; cd $p; mkdir -p node_modules web/.next/cache target/debug; cp -a $T/. node_modules/;
    fallocate -l ${BLOB_MB}M node_modules/.big; fallocate -l $((BLOB_MB / 2))M web/.next/cache/blob; fallocate -l $((BLOB_MB / 2))M target/debug/blob"
  case $st in
    dirty) asdev "cd $p && echo 'unsaved edit $i' >> src/f1.ts && echo 'new file $i' > notes-$i.md" ;;
    ahead) asdev "cd $p && echo 'local $i' > src/local.ts && git add -A && git commit -qm 'local only $i'" ;;
    env) asdev "cd $p && echo 'SECRET_$i=mine' > .env.local" ;;
    locked) asdev "cd $W/app && git worktree lock $p" ;;
    keep) asdev "echo keep $p >> /work/.pt/storage-rules" ;;
  esac
  # Idle for 3 days, as nothing touched it (fresh and busy: now).
  case $st in fresh|busy) ;; *)
    gd=$(runuser -u dev -- git -C $p rev-parse --absolute-git-dir)
    touch -h -d '3 days ago' $p $gd/index $gd/HEAD $gd/logs/HEAD $p/src/f1.ts $p/notes-$i.md $p/.env.local $p/src/local.ts 2>/dev/null ;;
  esac
done
# Caches: npm and huggingface, used long ago, and one used just now.
mkdir -p /work/.cache/npm/_cacache/content /work/.cache/huggingface/hub
for k in $(seq 1 6); do fallocate -l ${CACHE_MB}M /work/.cache/huggingface/hub/model-$k.bin; touch -a -d "$((40 - k)) days ago" /work/.cache/huggingface/hub/model-$k.bin; done
for k in $(seq 1 2000); do printf 'c%d' $k > /work/.cache/npm/_cacache/content/c$k; done
touch -a -d '20 days ago' /work/.cache/npm/_cacache/content/*
fallocate -l ${CACHE_MB}M /work/.cache/huggingface/hub/model-now.bin
chown -R dev:dev /work/.cache /work/.pt 2>/dev/null
# Fill /work past FILL_PCT with untracked ballast nothing may remove? No: with
# more build output in the fresh/busy/keep/locked worktrees (never removed).
want=$(df -Pk /work | awk -v p=$FILL_PCT 'NR == 2 { n = ($3 + $4) * p / 100 - $3; print (n > 0 ? int(n / 1024) + 512 : 0) }')
if [ "$want" -gt 0 ]; then
  per=$((want / 4 + 1))
  for p in $W/app-wt*-keep $W/app-wt*-locked; do runuser -u dev -- fallocate -l ${per}M $p/target/debug/ballast; done
fi
df -h /work
echo FIXTURE-DONE
'''

# What must never change: every unsaved byte, every branch and commit.
SNAPSHOT = r'''#!/bin/bash
# sha256 of every file git reports as changed, untracked or ignored-but-not-build-output in
# every worktree, the HEAD and unpushed commits, every branch. One line each, sorted.
cd /work/e2e/app || exit 1
# GIT_OPTIONAL_LOCKS=0: git status must not refresh an index (that would make the worktree look touched now).
runuser -u dev -- env GIT_CONFIG_GLOBAL=/tmp/hk-gitconfig GIT_OPTIONAL_LOCKS=0 bash -c '
for b in $(git for-each-ref --format="%(refname:short)" refs/heads); do echo "branch $b $(git rev-parse $b)"; done
git worktree list --porcelain | sed -n "s/^worktree //p" | while read -r wt; do
  [ -d "$wt" ] || continue
  git -C "$wt" status --porcelain=v1 --ignored=traditional --untracked-files=all | while IFS= read -r l; do
    p=${l#???}; case "$p" in node_modules/*|web/.next/*|target/*|node_modules|web/.next|target) continue ;; esac
    [ -f "$wt/$p" ] && echo "file $wt/$p $(sha256sum < "$wt/$p" | cut -c1-16)"
  done
  echo "head $wt $(git -C "$wt" rev-parse HEAD)"
done' | sort
'''

# io "full" pressure and /work every 2 s, as `t full_avg10 work_used_pct` lines.
PSI = r'''#!/bin/bash
while :; do
  echo "$(date +%s) $(awk '/^full/ { sub(/avg10=/, "", $2); print $2 }' /proc/pressure/io) $(df -P /work | awk 'NR==2 { print $5 }' | tr -d %)"
  sleep 2
done >> /root/hk-psi.log
'''


def install(lane, binary):
    lane.put(open(binary, "rb").read(), "/root/ptxp.new")
    c, o, e = lane.x(r"""set -e
install -d /usr/local/lib/ptxp/e2e && install -m 755 /root/ptxp.new /usr/local/lib/ptxp/e2e/ptxp && ln -sfn /usr/local/lib/ptxp/e2e/ptxp /usr/local/bin/ptxp
command -v mkfs.xfs >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q xfsprogs >/dev/null
mkdir -p /work/.pt && echo off > /work/.pt/storage-rules && chown -R dev:dev /work/.pt
/usr/local/bin/ptxp --version""", 180)
    if c != 0:
        raise RuntimeError(f"install failed ({c}): {e or o}")
    return o.strip()


def restart_agent(lane):
    """The agent on the new build (through the processes API, so it outlives the request)."""
    lane.x("for p in $(pgrep -x ptxp); do grep -qa agent /proc/$p/cmdline && kill $p; done; sleep 1; true", 30)
    st, v = lane.http("POST", f"/v1/sandboxes/{lane.sid}/processes",
                      {"cmd": ["runuser", "-u", "dev", "--", "env", "HOME=/home/dev", "bash", "-c", "exec /usr/local/bin/ptxp agent >> /tmp/hk-agent.log 2>&1"],
                       "timeout_ms": 6 * 3600 * 1000})
    return st


def busy_procs(lane):
    """Three processes with their cwd in the busy worktrees, as an agent's shell would be."""
    for i in (22, 23, 24):
        lane.http("POST", f"/v1/sandboxes/{lane.sid}/processes",
                  {"cmd": ["runuser", "-u", "dev", "--", "bash", "-c", f"cd /work/e2e/app-wt{i}-busy/web && exec sleep 86400"], "timeout_ms": 6 * 3600 * 1000})


def wait_for(lane, cond, secs, every=10):
    end = time.time() + secs
    while time.time() < end:
        c, o, _ = lane.x(cond, 60)
        if c == 0:
            return o
        time.sleep(every)
    return None


def psi_stats(lane, t0, t1):
    _, o, _ = lane.x("cat /root/hk-psi.log", 60)
    rows = []
    for l in o.splitlines():
        f = l.split()
        if len(f) == 3:
            try:
                t, full, used = int(f[0]), float(f[1]), int(f[2])
            except ValueError:
                continue
            if t0 <= t <= t1:
                rows.append((t, full, used))
    fulls = sorted(r[1] for r in rows)
    over = sum(1 for r in rows if r[1] >= CEILING)
    return {"samples": len(rows), "io_full_avg10_max": max(fulls) if fulls else None,
            "io_full_avg10_p95": fulls[int(0.95 * (len(fulls) - 1))] if fulls else None,
            "samples_at_or_over_ceiling": over, "ceiling": CEILING,
            "work_used_pct_first": rows[0][2] if rows else None, "work_used_pct_last": rows[-1][2] if rows else None}


def run(a, key, tag):
    lane = stor.Lane(a.api, key, a.box or f"e2e-hk-{tag}")
    if a.ptxp:
        stor.PTXP = a.ptxp
    res = {"machine": lane.name}
    try:
        if a.box:
            st, v = lane.http("GET", "/v1/sandboxes?limit=200")
            rows = v if isinstance(v, list) else []
            lane.sid = next((r["id"] for r in rows if r.get("name") in (lane.name, "box-" + lane.name)), None)
        else:
            code, out, took = lane.ptxp("up", lane.name, "--fresh", "--cpu", "16", "--ram", "64g", timeout=1500)
            res["create_s"] = took
            if code != 0:
                res["error"] = "create: " + out[-300:]
                return res
            st, v = lane.http("GET", "/v1/sandboxes?limit=200")
            rows = v if isinstance(v, list) else []
            lane.sid = next((r["id"] for r in rows if r.get("name") in (lane.name, "box-" + lane.name)), None)
        st, v = lane.http("GET", f"/v1/sandboxes/{lane.sid}")
        lane.work_volume = ((v.get("work_disk") or {}).get("volume_id")) if isinstance(v, dict) else None
        res["sid"] = lane.sid
        reuse = a.reuse_fixture and lane.x("grep -q FIXTURE-DONE /root/hk-fixture.log && test -x /usr/local/bin/ptxp", 30)[0] == 0
        if reuse:
            _, o, _ = lane.x("/usr/local/bin/ptxp --version", 30)
            res["ptxp"], res["fixture_reused"] = o.strip(), True
        else:
            res["ptxp"] = install(lane, a.bin)
        # The fixture, while no agent of the new build runs.
        lane.x("for p in $(pgrep -x ptxp); do grep -qa agent /proc/$p/cmdline && kill $p; done; true", 30)
        if not reuse:
            lane.put(FIXTURE.encode(), "/root/hk-fixture.sh")
            lane.proc(f"FILL_PCT={FILL_PCT} BLOB_MB={a.blob_mb} CACHE_MB={a.cache_mb} bash /root/hk-fixture.sh", "hk-fixture-run")
            if not lane.wait_file("/root/hk-fixture.log", "FIXTURE-DONE", 3600):
                res["error"] = "fixture did not finish"
                return res
        # No agent may clean before the snapshot of what must never change.
        lane.x("for p in $(pgrep -x ptxp); do grep -qa agent /proc/$p/cmdline && kill $p; done; true", 30)
        lane.put(SNAPSHOT.encode(), "/root/hk-snapshot.sh")
        lane.put(PSI.encode(), "/root/hk-psi.sh")
        _, before, _ = lane.x("bash /root/hk-snapshot.sh", 280)
        res["unsaved_items"] = len(before.splitlines())
        _, o, _ = lane.x("df -Pk /work | tail -1; ls -d /work/e2e/app-wt* | wc -l", 60)
        res["before"] = o.strip()
        if not res.get("fixture_reused"):
            busy_procs(lane)
        lane.proc("bash /root/hk-psi.sh", "hk-psi-run")
        # Phase 1: the agent, by itself.
        s = stor.Sampler(lane)
        s.start()
        t0 = int(time.time())
        restart_agent(lane)
        # The agent must be the build under test (a box replaces an older-looking ptxp by the release).
        time.sleep(5)
        _, running, _ = lane.x("p=$(pgrep -x ptxp | while read p; do grep -qa agent /proc/$p/cmdline && echo $p; done | head -1); $(readlink /proc/$p/exe) --version", 30)
        res["agent_version"] = running.strip()
        if running.strip() != res["ptxp"]:
            res["error"] = f"the agent runs {running.strip()!r}, not the build under test {res['ptxp']!r}"
            return res
        rec = wait_for(lane, "cat /run/pt/clean.json 2>/dev/null | grep -q '\"why\":\"disk\"' && cat /run/pt/clean.json", 3600, 15)
        t1 = int(time.time())
        time.sleep(10)
        s.stop = True
        s.join(10)
        res["phase1_s"] = t1 - t0
        res["phase1_record"] = json.loads(rec) if rec else None
        res["phase1_during"] = s.summary()
        res["phase1_psi"] = psi_stats(lane, t0, t1)
        _, after, _ = lane.x("bash /root/hk-snapshot.sh", 280)
        b, af = set(before.splitlines()), set(after.splitlines())
        # A removed worktree's head line goes with it; its branch line stays.
        lost = sorted(l for l in b - af if not l.startswith("head "))
        heads_gone = sorted(l for l in b - af if l.startswith("head "))
        # Each removed worktree's commit is still its branch's head (`git worktree add <path> <branch>` makes it again).
        on_branch = [h for h in heads_gone if f"branch {os.path.basename(h.split()[1])[len('app-'):]} {h.split()[2]}" in af]
        res["never_lost"] = {"lost": lost, "removed_worktrees": len(heads_gone), "removed_heads_still_their_branch": len(on_branch)}
        _, o, _ = lane.x(r"""cd /work/e2e; for d in app-wt*; do
  s=gone; [ -d $d ] && { s=kept; [ -d $d/node_modules ] && [ -d $d/target ] && s=kept+build || s=kept-build; }; echo "$d $s"; done
df -Pk /work | tail -1; cat /work/.pt/clean.log | cut -f2,3,4 | head -40; tail -5 /tmp/hk-agent.log; cat /run/pt/context.md 2>/dev/null | grep -i housekeeping""", 120)
        res["phase1_state"] = o
        # Phase 2: caches only, past 90%; `ptxp work clean` now.
        lane.x(r"""want=$(df -Pk /work | awk 'NR == 2 { n = ($3 + $4) * 91 / 100 - $3; print (n > 0 ? int(n / 1024) + 256 : 0) }')
n=0; while [ "$want" -gt 0 ]; do n=$((n + 1)); s=$((want > 4096 ? 4096 : want)); f=/work/.cache/huggingface/hub/fill-$n.bin
  fallocate -l ${s}M $f; touch -a -d "$((60 - n)) days ago" $f; want=$((want - s)); done; chown -R dev:dev /work/.cache; df -P /work | tail -1""", 280)
        t2 = int(time.time())
        # Through a managed process (the exec API caps a request at 300 s).
        lane.proc("runuser -u dev -- env HOME=/home/dev bash -lc 'ptxp work clean --plan 2>&1 | tail -8; ptxp work clean 2>&1 | tail -3' > /root/hk-phase2.out 2>&1; df -P /work | tail -1 >> /root/hk-phase2.out; echo PHASE2-DONE >> /root/hk-phase2.out", "hk-phase2-run")
        lane.wait_file("/root/hk-phase2.out", "PHASE2-DONE", 3600)
        _, o, _ = lane.x("cat /root/hk-phase2.out", 60)
        res["phase2"] = {"out": o[-3000:], "s": int(time.time()) - t2, "psi": psi_stats(lane, t2, int(time.time()))}
        # Phase 3: placement on (what still holds build output kept as it is, so
        # the scans time finding and deciding, not copying gigabytes). The
        # agent's first scan, then scans timed by hand: settled, and with the
        # settled list dropped; and the walks the old scan made, for reference.
        lane.x(r"""cd /work/e2e; for p in app-wt*-busy app-wt*-locked app-wt*-fresh; do echo "keep /work/e2e/$p" >> /work/.pt/storage-rules; done
sed -i 's/^off$/on/' /work/.pt/storage-rules""", 30)
        res["phase3_agent"] = wait_for(lane, "grep '^placement: .*scan [0-9.]* s' /tmp/hk-agent.log", 1800, 15)
        time.sleep(90)
        timed = r"""t() { s=$(date +%s%N); runuser -u dev -- env HOME=/home/dev bash -lc 'ptxp work keep /work/e2e/app-wt25-keep' >/dev/null 2>&1; echo "$1 $(( ($(date +%s%N) - s) / 1000000 )) ms"; }
t settled; rm -f /scratch/.pt/settled; t full; t settled-again
s=$(date +%s%N); find /work -maxdepth 6 \( -name node_modules -o -name target -o -name .next -o -name '.ptxp-old*' -o -path /work/.cache -o -path /work/.recovered -o -path /work/.pt -o -name lost+found \) -prune -o -name .git -print -prune 2>/dev/null |
  while read -r g; do find "${g%/.git}" -maxdepth 5 \( -name .git -o -name node_modules -o -name target -o -name .next -o -name .turbo -o -name .venv -o -name dist -o -name build \) -prune -o -type f -name package.json -print >/dev/null 2>&1; done
echo "old-walks $(( ($(date +%s%N) - s) / 1000000 )) ms"
wc -l < /scratch/.pt/settled; wc -l < /run/pt/checkouts.tsv; grep '^placement:' /tmp/hk-agent.log | tail -5"""
        lane.put(timed.encode(), "/root/hk-phase3.sh")
        lane.proc("bash /root/hk-phase3.sh > /root/hk-phase3.out 2>&1; echo PHASE3-DONE >> /root/hk-phase3.out", "hk-phase3-run")
        lane.wait_file("/root/hk-phase3.out", "PHASE3-DONE", 3600)
        _, o, _ = lane.x("cat /root/hk-phase3.out", 60)
        res["phase3_scans"] = o
        return res
    except Exception as ex:  # the cleanup below still runs
        res["error"] = repr(ex)
        return res
    finally:
        if not a.keep:
            code, out, _ = lane.ptxp("rm", lane.name, "--yes", timeout=600)
            res["cleanup"] = code == 0
            for vol in [lane.home_volume, getattr(lane, "work_volume", None)]:
                if not vol:
                    continue
                for _ in range(30):
                    st, _ = lane.http("DELETE", f"/v1/volumes/{vol}")
                    if st in (200, 202, 204, 404):
                        break
                    time.sleep(10)
                res[f"cleanup_{vol[:4]}"] = st


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--bin", required=True, help="linux x86_64 ptxp under test")
    ap.add_argument("--ptxp", help="this computer's ptxp (default ~/.local/bin/ptxp)")
    ap.add_argument("--box", help="an existing e2e-* box to use instead of a new one")
    ap.add_argument("--blob-mb", type=int, default=1200, help="fallocated build output per worktree (MB)")
    ap.add_argument("--cache-mb", type=int, default=1024)
    ap.add_argument("--reuse-fixture", action="store_true", help="with --box: a fixture already built there is used as it is")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true", help="the founder approved throwaway 16/64 boxes in the Kortix org")
    a = ap.parse_args()
    if a.api.split("//")[-1].rstrip("/") == "api.platinum.dev" and not a.allow_prod:
        raise SystemExit("production needs --allow-prod")
    if a.box and not a.box.startswith("e2e-"):
        raise SystemExit("only a throwaway e2e-* box")
    key = stor.token(a.profile)
    res = run(a, key, secrets.token_hex(3))
    keys = ("machine", "agent_version", "before", "phase1_s", "phase1_record", "phase1_during", "phase1_psi", "never_lost", "phase1_state", "phase2", "phase3_agent", "phase3_scans", "error")
    print(json.dumps({k: res.get(k) for k in keys}, indent=1))
    if a.out:
        with open(a.out, "w") as f:
            json.dump(res, f, indent=1)
    ok = not res.get("error") and res.get("never_lost", {}).get("lost") == [] and (res.get("phase1_record") or {}).get("last")
    return 0 if ok else 1


if __name__ == "__main__":
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
