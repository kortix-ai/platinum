#!/usr/bin/env python3
"""Placement's pnpm reinstall and the scratch disk's housekeeping, live.

On a throwaway machine `e2e-hks-<id>` (v2 layout) with the ptxp under test:

  fixture   a pnpm project (a few real packages) installed the old way: the
            store on /work (/work/.cache/pnpm-store), so every worktree's
            node_modules is hard links into it. Linked worktrees:
              idle1, idle2  an unsaved edit, idle for 3 days
              proc          a process has its cwd inside from the start
              later         a process comes after placement moved it
  phase A   placement on: each pnpm node_modules moves off /work by
            `pnpm install` from the store on the deps filesystem, never by a
            copy; `proc` waits (a process is in it). Measured: the deps
            filesystem's growth against the node_modules' own size, the
            install's link mode (nlink / shared extents), that every
            worktree still resolves its packages, that /work frees space.
  phase B   the deps filesystem filled past 85% (ballast): the agent, by
            itself, empties the placed node_modules of the idle worktrees;
            `later` (a process in it) and the busy one stay; the unsaved
            edits are identical; placement does not install them again.

The key is read in-process (never printed). The machine and its volumes are
deleted at the end (--keep keeps them).

    python3 -I verify/experience/housekeeping/scratch.py --api https://api.platinum.dev \\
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
_spec = importlib.util.spec_from_file_location("hk", os.path.join(HERE, "run.py"))
hk = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hk)
stor = hk.stor

FIXTURE = r'''#!/bin/bash
set -u
exec >>/root/hks-fixture.log 2>&1
W=/work/s
printf '[user]\n\temail = e2e@platinum.dev\n\tname = e2e\n[init]\n\tdefaultBranch = main\n' > /tmp/hk-gitconfig; chmod 644 /tmp/hk-gitconfig
asdev() { runuser -u dev -- env HOME=/home/dev GIT_CONFIG_GLOBAL=/tmp/hk-gitconfig bash -lc "$1"; }
rm -rf /tmp/hks-origin.git; mkdir -p $W /work/.cache && chown dev:dev $W /work/.cache
asdev "git init -q --bare /tmp/hks-origin.git"
asdev "set -e; cd $W && git init -q app && cd app
  printf 'node_modules/\n' > .gitignore
  echo '{\"name\":\"app\",\"private\":true,\"dependencies\":{\"lodash\":\"4.17.21\",\"react\":\"18.3.1\",\"react-dom\":\"18.3.1\",\"typescript\":\"5.6.3\",\"zod\":\"3.23.8\",\"date-fns\":\"4.1.0\",\"rxjs\":\"7.8.1\"}}' > package.json
  pnpm install --store-dir /work/.cache/pnpm-store --reporter=silent
  echo 'export const x = 1;' > index.ts
  git add -A && git commit -qm init && git remote add origin /tmp/hks-origin.git && git push -q -u origin main"
for n in idle1 idle2 proc later; do
  asdev "set -e; cd $W/app && git worktree add -q -b $n $W/app-$n main && cd $W/app-$n && CI=1 pnpm install --frozen-lockfile --offline --store-dir /work/.cache/pnpm-store --reporter=silent"
done
for n in idle1 idle2; do
  asdev "cd $W/app-$n && echo 'unsaved edit $n' >> index.ts"
  gd=$(runuser -u dev -- git -C $W/app-$n rev-parse --absolute-git-dir)
  touch -h -d '3 days ago' $W/app-$n $W/app-$n/index.ts $gd/index $gd/HEAD $gd/logs/HEAD
done
chown -R dev:dev /work/.cache
echo "nm_apparent_kb $(du -sk --apparent-size $W/app-idle1/node_modules | cut -f1)"
echo "nlink $(stat -c %h $(ls -d $W/app-idle1/node_modules/.pnpm/lodash*/node_modules/lodash/package.json))"
df -k /work | tail -1
echo FIXTURE-DONE
'''

RESOLVES = r'''for n in idle1 idle2 proc later; do
  r=$(runuser -u dev -- bash -lc "cd /work/s/app-$n && node -e \"require('lodash'); require('react'); require('zod'); console.log('ok')\"" 2>&1 | tail -1)
  m=work; mountpoint -q /work/s/app-$n/node_modules && m=scratch
  f=$(ls -d /work/s/app-$n/node_modules/.pnpm/lodash*/node_modules/lodash/package.json 2>/dev/null | head -1)
  echo "$n resolves=$r on=$m nlink=$( [ -n "$f" ] && stat -c %h "$f")"
done'''


def run(a, key, tag):
    lane = stor.Lane(a.api, key, f"e2e-hks-{tag}")
    if a.ptxp:
        stor.PTXP = a.ptxp
    res = {"machine": lane.name}
    try:
        code, out, took = lane.ptxp("up", lane.name, "--fresh", "--cpu", "16", "--ram", "64g", timeout=1500)
        if code != 0:
            res["error"] = "create: " + out[-300:]
            return res
        st, v = lane.http("GET", "/v1/sandboxes?limit=200")
        lane.sid = next((r["id"] for r in (v if isinstance(v, list) else []) if r.get("name") in (lane.name, "box-" + lane.name)), None)
        st, v = lane.http("GET", f"/v1/sandboxes/{lane.sid}")
        lane.work_volume = ((v.get("work_disk") or {}).get("volume_id")) if isinstance(v, dict) else None
        res["ptxp"] = hk.install(lane, a.bin)
        lane.x("for p in $(pgrep -x ptxp); do grep -qa agent /proc/$p/cmdline && kill $p; done; true", 30)
        lane.put(FIXTURE.encode(), "/root/hks-fixture.sh")
        lane.proc("bash /root/hks-fixture.sh", "hks-fixture-run")
        if not lane.wait_file("/root/hks-fixture.log", "FIXTURE-DONE", 1800):
            _, o, _ = lane.x("tail -20 /root/hks-fixture.log", 30)
            res["error"] = "fixture did not finish: " + o[-800:]
            return res
        _, o, _ = lane.x("grep -E 'nm_apparent|nlink|/work' /root/hks-fixture.log", 30)
        res["fixture"] = o.strip()
        _, before, _ = lane.x("cd /work/s && for n in idle1 idle2; do sha256sum app-$n/index.ts; done", 30)
        lane.http("POST", f"/v1/sandboxes/{lane.sid}/processes",
                  {"cmd": ["runuser", "-u", "dev", "--", "bash", "-c", "cd /work/s/app-proc && exec sleep 86400"], "timeout_ms": 6 * 3600 * 1000})
        # Phase A: placement on; the agent moves what it may.
        _, o, _ = lane.x("df -k /work | tail -1; df -k /scratch | tail -1", 30)
        res["A_before_df"] = o.strip()
        lane.x("echo on > /work/.pt/storage-rules", 30)
        hk.restart_agent(lane)
        time.sleep(5)
        _, running, _ = lane.x("p=$(pgrep -x ptxp | while read p; do grep -qa agent /proc/$p/cmdline && echo $p; done | head -1); $(readlink /proc/$p/exe) --version", 30)
        if running.strip() != res["ptxp"]:
            res["error"] = f"the agent runs {running.strip()!r}"
            return res
        ok = hk.wait_for(lane, "for n in idle1 idle2 later; do mountpoint -q /work/s/app-$n/node_modules || exit 1; done", 1800, 15)
        res["A_moved"] = ok is not None
        _, o, _ = lane.x("grep '^placement:' /tmp/hk-agent.log | tail -6; echo; grep -E 'pnpm install|cp -a' /scratch/.pt/rehydrate.log | tail -6; echo; cat /run/pt/placement.txt 2>/dev/null | grep -E 'moved|pending' | grep node_modules", 30)
        res["A_log"] = o
        _, o, _ = lane.x(RESOLVES + "; df -k /work | tail -1; du -sk /scratch/deps/store /scratch/deps/p 2>/dev/null; df -k /scratch/deps | tail -1; grep -c 'cp -a' /dev/null", 120)
        res["A_after"] = o
        # Phase B: the deps filesystem past 85%; a process comes into `later` first.
        lane.http("POST", f"/v1/sandboxes/{lane.sid}/processes",
                  {"cmd": ["runuser", "-u", "dev", "--", "bash", "-c", "cd /work/s/app-later && exec sleep 86400"], "timeout_ms": 6 * 3600 * 1000})
        # placement's move gave the folders back their time; idle1/2 are still 3 days idle
        _, o, _ = lane.x(r"""want=$(df -Pk /scratch/deps | awk 'NR == 2 { n = ($3 + $4) * 90 / 100 - $3; print (n > 0 ? int(n / 1024) : 0) }')
fallocate -l ${want}M /scratch/deps/ballast && df -Pk /scratch/deps | tail -1; stat -c '%y %n' /work/s/app-idle1 /work/s/app-idle2""", 120)
        res["B_fill"] = o.strip()
        t0 = time.time()
        rec = hk.wait_for(lane, "grep -q 'build output' /run/pt/clean.json 2>/dev/null || grep -q '\"trimmed\":[1-9]' /run/pt/clean.json && cat /run/pt/clean.json", 1200, 15)
        res["B_s"] = round(time.time() - t0)
        res["B_record"] = json.loads(rec) if rec else None
        _, o, _ = lane.x(r"""for n in idle1 idle2 proc later; do c=$(ls -A /work/s/app-$n/node_modules 2>/dev/null | wc -l); m=work; mountpoint -q /work/s/app-$n/node_modules && m=scratch; echo "$n entries=$c on=$m"; done
grep -E 'cleanup' /tmp/hk-agent.log | tail -3; cut -f2,3,4,7 /work/.pt/clean.log; cat /work/.pt/placed-installed; df -k /scratch/deps | tail -1""", 60)
        res["B_after"] = o
        _, after, _ = lane.x("cd /work/s && for n in idle1 idle2; do sha256sum app-$n/index.ts; done", 30)
        res["unsaved_identical"] = before.strip() == after.strip() and bool(before.strip())
        # Placement must not install the trimmed ones again by itself (a scan or two later).
        time.sleep(150)
        _, o, _ = lane.x("for n in idle1 idle2; do echo $n $(ls -A /work/s/app-$n/node_modules | wc -l); done; grep -c '' /scratch/.pt/rehydrate.log", 30)
        res["B_not_reinstalled"] = o
        return res
    except Exception as ex:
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
    ap.add_argument("--bin", required=True)
    ap.add_argument("--ptxp")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true")
    a = ap.parse_args()
    if a.api.split("//")[-1].rstrip("/") == "api.platinum.dev" and not a.allow_prod:
        raise SystemExit("production needs --allow-prod")
    res = run(a, stor.token(a.profile), secrets.token_hex(3))
    print(json.dumps(res, indent=1))
    if a.out:
        with open(a.out, "w") as f:
            json.dump(res, f, indent=1)
    return 0 if not res.get("error") and res.get("unsaved_identical") else 1


if __name__ == "__main__":
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
