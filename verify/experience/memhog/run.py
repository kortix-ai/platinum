#!/usr/bin/env python3
"""A box short of memory stays usable (main2 2026-11-05 16:45-16:52).

main2 froze for minutes when something took ~30 GB of anonymous memory: no
swap, so the kernel evicted page cache, every binary was read back from disk,
load 190, memory PSI full 43-50 %, nothing answered. This reproduces it on a
throwaway machine `e2e-memhog-<id>` and measures whether the box answers:

  load     a dev-like load: a tree of small files read and hashed over and
           over (page cache), plus a CPU loop
  hog      one process allocating and touching memory in 256 MiB steps up to
           384 MiB short of the box's RAM, then holding it: no OOM kill, the
           page cache squeezed out, as on main2
  probe    an exec of `true` every 2 s through the API for --seconds: the
           worst answer time and the misses
  guard    with --guard, this checkout's pt-guard.sh is installed in the box
           first (as the host agent installs it), and with --zram the host's
           zram swap snippet is run too; pass means the hog alone was slowed,
           paused or stopped (never a shell or the agent), the user was told
           in one line, and the box answered every probe within --max-gap

Run once without --guard for the baseline and once with it. The operator's
key is read in-process from ~/.config/platinum/credentials (--profile) and
reaches the child only through its environment; nothing secret is printed or
put in argv. The machine and its home volume are deleted at the end, also on
failure (--keep keeps them).

    python3 -I verify/experience/memhog/run.py --bin ~/.local/bin/ptxp \\
        --api https://api.platinum.dev --profile default --allow-prod --guard [--zram]
"""
import argparse
import base64
import json
import os
import re
import secrets
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "hang"))
import run as hang  # noqa: E402  (Lane, token, root_exec, check)

REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
GUARD = os.path.join(REPO, "hosts", "host-agent", "cmd", "host-agent", "pt-guard.sh")
GUARD_GO = os.path.join(REPO, "hosts", "host-agent", "cmd", "host-agent", "guest_guard.go")

LOAD = r"""
mkdir -p /scratch/e2e-load 2>/dev/null || mkdir -p /tmp/e2e-load
d=/scratch/e2e-load; [ -w "$d" ] || d=/tmp/e2e-load
i=0; while [ $i -lt 4000 ]; do head -c 8192 /dev/urandom > "$d/f$i"; i=$((i+1)); done
nohup sh -c "while :; do cat $d/f* /usr/bin/* 2>/dev/null | sha1sum >/dev/null; done" >/dev/null 2>&1 &
nohup sh -c 'while :; do :; done' >/dev/null 2>&1 &
echo load-started
"""

HOG = r"""
cat > /run/e2e-hog.py <<'PY'
import mmap, time
t = 0
with open('/proc/meminfo') as f:
    for l in f:
        if l.startswith('MemTotal:'):
            t = int(l.split()[1]) * 1024
step, got, held = 256 << 20, 0, []
while got < t - (384 << 20):
    m = mmap.mmap(-1, step)
    for o in range(0, step, 4096):
        m[o] = 1
    held.append(m); got += step
    time.sleep(0.2)
time.sleep(3600)
PY
nohup python3 /run/e2e-hog.py >/dev/null 2>&1 &
echo hog-started $!
"""


def zram_snippet():
    s = open(GUARD_GO).read()
    m = re.search(r"const guestZram = `(.*?)`", s, re.S)
    return "R=\n" + m.group(1)


def install_guard(lane, sid):
    b = base64.b64encode(open(GUARD, "rb").read()).decode()
    script = (
        "mkdir -p /run/pt; grep -qs ' /run/pt tmpfs ' /proc/mounts || mount -t tmpfs -o size=16m,mode=0755 pt-run /run/pt; "
        f"echo {b} | base64 -d > /run/pt/pt-guard.new && chmod 755 /run/pt/pt-guard.new && mv -f /run/pt/pt-guard.new /run/pt/pt-guard; "
        "cp -L $(command -v sleep) /run/pt/sleep 2>/dev/null; "
        "gp=$(cat /run/pt/guard.pid 2>/dev/null); [ -n \"$gp\" ] && kill $gp 2>/dev/null; "
        "setsid /run/pt/pt-guard </dev/null >/dev/null 2>&1 & sleep 1; echo e2e > /run/pt/guard.version; "
        "cat /sys/fs/cgroup/pt-work/memory.high"
    )
    return hang.root_exec(lane, sid, script, timeout_ms=30000)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--ram", default="4g")
    ap.add_argument("--seconds", type=int, default=240)
    ap.add_argument("--max-gap", type=float, default=15.0)
    ap.add_argument("--guard", action="store_true")
    ap.add_argument("--zram", action="store_true")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true", help="the founder approved throwaway e2e-* boxes on production")
    a = ap.parse_args()
    if a.api.split("//")[-1].rstrip("/") == "api.platinum.dev" and not a.allow_prod:
        raise SystemExit("production needs --allow-prod: this test starves a machine of memory on purpose")
    tag = secrets.token_hex(3)
    name = f"e2e-memhog-{tag}"
    lane = hang.Lane(a.api, hang.token(a.profile), a.bin, f"home-e2e-memhog-{tag}")
    ok = True
    try:
        code, out, took = lane.ptxp("up", name, "--fresh", "--cpu", "2", "--ram", a.ram, timeout=1200)
        if not hang.check("create", code == 0, machine=name, took_s=took, tail=out[-300:]):
            return 1
        code, out, _ = lane.ptxp("-o", "json", "status", "-v", timeout=60)
        j = json.loads(out[out.index("{"):]) if "{" in out else {}
        rows = j.get("boxes", j.get("machines", [])) if isinstance(j, dict) else j
        sid = next((r.get("id") for r in rows if r.get("name") == name), None)
        if not hang.check("found", bool(sid), sid=sid):
            return 1
        if a.zram:
            st, c, o = hang.root_exec(lane, sid, zram_snippet() + "\ncat /proc/swaps", timeout_ms=30000)
            hang.check("zram", c == 0 and "zram0" in o, out=o.strip()[-200:])
        if a.guard:
            st, c, o = install_guard(lane, sid)
            hang.check("guard_installed", c == 0 and o.strip().isdigit(), work_high=o.strip())
        st, c, o = hang.root_exec(lane, sid, LOAD, timeout_ms=120000)
        hang.check("load", "load-started" in o)
        st, c, o = hang.root_exec(lane, sid, HOG, timeout_ms=30000)
        hang.check("hog", "hog-started" in o, out=o.strip())
        worst, misses, n, t_end = 0.0, 0, 0, time.time() + a.seconds
        while time.time() < t_end:
            t0 = time.time()
            st, c, _ = hang.root_exec(lane, sid, "true", timeout_ms=int(a.max_gap * 1000))
            dt = time.time() - t0
            n += 1
            worst = max(worst, dt)
            if not (st == 200 and c == 0):
                misses += 1
            time.sleep(max(0, 2 - dt))
        st, c, ev = hang.root_exec(lane, sid, "cat /run/pt/events 2>/dev/null | tail -20; echo ---; cat /proc/pressure/memory; grep -E 'MemAvailable|SwapTotal|SwapFree' /proc/meminfo; pgrep -f e2e-hog.py >/dev/null && echo hog-alive || echo hog-gone", timeout_ms=60000)
        hang.check("evidence", st == 200, out=ev[-1500:])
        answered = misses == 0 and worst <= a.max_gap
        ok &= hang.check("answers", answered, probes=n, misses=misses, worst_s=round(worst, 1), max_gap_s=a.max_gap)
        if a.guard:
            mem_lines = [l for l in ev.splitlines() if "short of memory" in l or "out of memory" in l or "paused" in l]
            named_hog = any("python3" in l for l in mem_lines)
            spared = not any(re.search(r"\b(zsh|bash|invm-agent|ptxp)\b", l) for l in mem_lines)
            ok &= hang.check("guard_acted", bool(mem_lines) and named_hog and spared, lines=mem_lines[-4:])
        return 0 if ok else 1
    finally:
        if not a.keep:
            code, out, _ = lane.ptxp("rm", name, "--yes", timeout=300)
            hang.check("cleanup", code == 0, said=out.strip()[-160:])
            st = 0
            for _ in range(30):
                st, _v = lane.http("DELETE", f"/v1/volumes/{lane.home_volume}")
                if st in (200, 202, 204, 404):
                    break
                time.sleep(10)
            hang.check("cleanup_home_volume", st in (200, 202, 204, 404), status=st)
        if a.out:
            json.dump(hang.EVIDENCE, open(a.out, "w"), indent=1)


if __name__ == "__main__":
    sys.exit(main())
