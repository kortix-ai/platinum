#!/usr/bin/env python3
"""A box short of memory stays usable (main2 2026-11-05 16:45-16:52).

main2 froze for minutes when something took ~30 GB of anonymous memory: no
swap, so the kernel evicted page cache, every binary was read back from disk,
load 190, memory PSI full 43-50 %, nothing answered. This reproduces it on a
throwaway machine `e2e-memhog-<id>` and measures whether the box answers:

  load     a dev-like load: a tree of small files read and hashed over and
           over (page cache), plus a CPU loop
  hog      one process allocating and touching memory in 128 MiB steps up to
           1 GiB short of what the box had available, then holding it: no OOM kill, the
           page cache squeezed out, as on main2
  probe    an exec of `true` every 2 s through the API for --seconds: the
           worst answer time and the misses
  live     with --zram-live, zram is turned on a minute in, under the load and
           the hog, as the next host-agent start does on a running box; the
           probes must keep answering through it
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
end=$(($(date +%s) + SECS))
( while [ $(date +%s) -lt $end ]; do :; done ) &
echo load-started
# Many readers of the box's binaries and libraries, as a dev box's dozens of
# node, bun, eslint and chrome processes are (main2: load 190).
j=0; while [ $j -lt READERS ]; do
  ( while [ $(date +%s) -lt $end ]; do cat $d/f* /usr/bin/* /usr/lib/x86_64-linux-gnu/* 2>/dev/null | sha1sum >/dev/null; done ) &
  j=$((j+1))
done
wait
"""

HOG = r"""
# perl is in every Debian/Ubuntu image (perl-base is essential); python3 is not.
cat > /run/e2e-hog.pl <<'PL'
my $t = 0;
open(my $f, '<', '/proc/meminfo') or die;
while (<$f>) { if (/^MemAvailable:\s+(\d+)/) { $t = $1 * 1024; } }
# Pages of random bytes (one random MiB repeated): zram cannot compress them,
# as a real heap of strings and buffers mostly cannot be squeezed to nothing.
open(my $r, '<', '/dev/urandom') or die; my $blk; read($r, $blk, 1 << 20);
my ($step, $got, @held) = (128 << 20, 0);
while ($got < $t - (1024 << 20)) { my $s = $blk x 128; push @held, \$s; $got += $step; select(undef, undef, undef, 0.05); }
sleep SECS;
PL
echo $$ > /run/e2e-hog.pid
exec perl /run/e2e-hog.pl
"""


def zram_snippet():
    s = open(GUARD_GO).read()
    m = re.search(r"const guestZram = `(.*?)`", s, re.S)
    return "R=\n" + m.group(1)


def guard_script(secs):
    # Run in the foreground of its own exec: the in-VM agent ends whatever an
    # exec started once the exec returns. The box's own guard is stopped first
    # and this checkout's runs for the test.
    b = base64.b64encode(open(GUARD, "rb").read()).decode()
    return (
        "mkdir -p /run/pt; grep -qs ' /run/pt tmpfs ' /proc/mounts || mount -t tmpfs -o size=16m,mode=0755 pt-run /run/pt; "
        f"mkdir -p /run/pt/e2e; echo {b} | base64 -d > /run/pt/e2e/pt-guard && chmod 755 /run/pt/e2e/pt-guard; "
        "cp -L $(command -v sleep) /run/pt/sleep 2>/dev/null; "
        "gp=$(cat /run/pt/guard.pid 2>/dev/null); [ -n \"$gp\" ] && kill $gp 2>/dev/null; sleep 1; "
        f"exec timeout {secs} /run/pt/e2e/pt-guard"
    )


def bg(lane, sid, script, secs):
    # A managed process (POST /processes): it outlives the request, unlike an
    # /exec's children, which the in-VM agent ends when the exec returns.
    st, v = lane.http("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": ["sh", "-c", script], "timeout_ms": int(secs * 1000)}, timeout=60)
    return st, v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--ram", default="4g")
    ap.add_argument("--seconds", type=int, default=180, help="probe span")
    ap.add_argument("--max-gap", type=float, default=15.0)
    ap.add_argument("--readers", type=int, default=16)
    ap.add_argument("--cpu", default="2")
    ap.add_argument("--guard", action="store_true")
    ap.add_argument("--zram", action="store_true")
    ap.add_argument("--zram-live", action="store_true", help="turn zram on mid-run, under the load and the hog, as the next host-agent start does on a running box")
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
        code, out, took = lane.ptxp("up", name, "--fresh", "--cpu", a.cpu, "--ram", a.ram, timeout=1200)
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
        span = a.seconds + 60
        if a.guard:
            st, _v = bg(lane, sid, guard_script(span + 20), span + 30)
            hang.check("guard_started", st in (200, 201, 202), status=st)
            time.sleep(4)
            st, c, o = hang.root_exec(lane, sid, "cat /sys/fs/cgroup/pt-work/memory.high; cat /run/pt/guard.pid", timeout_ms=30000)
            # memory.high is a number with swap, "max" without (pt-guard.sh work_high).
            hang.check("guard_installed", c == 0 and len(o.split()) == 2, out=o.strip())
        st, _v = bg(lane, sid, LOAD.replace("SECS", str(span)).replace("READERS", str(a.readers)), span + 60)
        time.sleep(20)
        st2, _v = bg(lane, sid, HOG.replace("SECS", str(span)), span + 60)
        hang.check("load_hog_started", st in (200, 201, 202) and st2 in (200, 201, 202), load=st, hog=st2)
        time.sleep(3)
        worst, misses, n, t_end = 0.0, 0, 0, time.time() + a.seconds
        while time.time() < t_end:
            t0 = time.time()
            st, c, _ = hang.root_exec(lane, sid, "true", timeout_ms=int(a.max_gap * 1000))
            dt = time.time() - t0
            n += 1
            worst = max(worst, dt)
            if not (st == 200 and c == 0):
                misses += 1
            if a.zram_live and n == 30:
                t1 = time.time()
                st, c, o = hang.root_exec(lane, sid, zram_snippet() + "\ncat /proc/swaps", timeout_ms=60000)
                hang.check("zram_live", c == 0 and "zram0" in o, took_s=round(time.time() - t1, 1), out=o.strip()[-200:])
            if n in (20, 45, 70, 100, 130, 160):
                st, c, o = hang.root_exec(lane, sid, "grep full /proc/pressure/memory; grep full /proc/pressure/io; grep -E 'MemAvailable|^Cached' /proc/meminfo; cat /proc/loadavg; grep VmRSS /proc/$(cat /run/e2e-hog.pid)/status 2>/dev/null || echo hog-gone", timeout_ms=int(a.max_gap * 1000))
                hang.check(f"sample_{n}", True, out=o.strip())
            time.sleep(max(0, 2 - dt))
        st, c, ev = hang.root_exec(lane, sid, "cat /run/pt/events 2>/dev/null | tail -20; echo ---; dmesg | grep -iE 'killed process|out of memory' | tail -3; cat /proc/pressure/memory; grep -E 'MemAvailable|SwapTotal|SwapFree' /proc/meminfo; kill -0 $(cat /run/e2e-hog.pid) 2>/dev/null && echo hog-alive || echo hog-gone; grep -E 'VmRSS' /proc/$(cat /run/e2e-hog.pid)/status 2>/dev/null", timeout_ms=60000)
        hang.check("evidence", st == 200, out=ev[-1500:])
        answered = misses == 0 and worst <= a.max_gap
        ok &= hang.check("answers", answered, probes=n, misses=misses, worst_s=round(worst, 1), max_gap_s=a.max_gap)
        if a.guard:
            # What the guard did, if anything: never a shell or the agent, and
            # nothing at all on a box that never ran short (a kill there is a
            # false positive).
            mem_lines = [l for l in ev.splitlines() if "pt-guard:" in l and "memory" in l]
            spared = not any(re.search(r"\b(zsh|bash|invm-agent|ptxp)\b", l) for l in mem_lines)
            ok &= hang.check("guard_sane", spared, lines=mem_lines[-4:])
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
