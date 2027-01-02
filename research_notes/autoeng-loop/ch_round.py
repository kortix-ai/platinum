#!/usr/bin/env python3
"""Per-host proof after a cloud-hypervisor roll on Dev: every host resumes boxes it stopped, and
boxes whose local stop snapshot is gone (remote resume from S3), with the same RAM and process,
and no VM dies of a seccomp kill ("bad system call", SIGSYS) afterwards.

  python3 ch_round.py                 # 3 Dev hosts, 8 local + 6 remote cycles each, 60 s alive
  python3 ch_round.py --local 2 --remote 1 --alive 10   # smoke
  python3 ch_round.py --lane --local 3 --remote 2 --alive 30   # the giga load lane; ON the bench CP, under its lock

Pass per host: local N/N, remote M/M (each one the same machine: RAM sha + process + exec),
0 'bad system call'/SIGSYS lines on the host since the round started, the box alive >= --alive s
after its last resume. Reads the Dev API key from the bench CP into memory (never printed);
Dev host keys are pinned from the Development environment's HOSTS_KNOWN_HOSTS.

--lane runs the same round against the giga load lane (load-lane.md). It runs on the bench CP, where
the lane's keys live: API http://78.232.61.154:3000 with /etc/giga/lane-user.key (operator migrate:
/etc/giga/lane-admin.token), the lane CP's DB over /root/.ssh/lane_cp_ed25519 (its /root/lane-roll-q.sh,
which lane-roll.sh installs), the hosts over
/root/.ssh/lane_hosts_ed25519 with the bench CP's known_hosts. Hold the lane lock (lane-run) around it.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import subprocess
import time
import urllib.error
import urllib.request

API = "https://api-dev.platinum.dev"
BENCH = ["ssh", "-i", os.path.expanduser("~/.ssh/pt_bench_ed25519"), "-o", "BatchMode=yes", "root@78.232.61.137"]
DEV_CP = ["ssh", "-i", os.path.expanduser("~/.ssh/daytonah_ed25519"), "-o", "BatchMode=yes", "ubuntu@151.115.144.133"]
HOST_KEY = os.path.expanduser("~/.ssh/daytonah_ed25519")
DB_CMD = "sudo sh -c '. /etc/platinum.env; psql \"$DATABASE_URL\" -At -F\"|\"'"
KEY_FILE, ADMIN_FILE = "/etc/giga/dev.key", "/etc/giga/dev-admin.key"
LOCAL_KEYS = False  # True: the key files are on this machine (the lane profile runs on the bench CP)


def use_lane():
    """Point every endpoint at the giga load lane. Called before anything connects."""
    global API, DEV_CP, HOST_KEY, DB_CMD, KEY_FILE, ADMIN_FILE, LOCAL_KEYS
    API = "http://78.232.61.154:3000"
    DEV_CP = ["ssh", "-i", "/root/.ssh/lane_cp_ed25519", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
              "root@78.232.61.154"]
    HOST_KEY = "/root/.ssh/lane_hosts_ed25519"
    DB_CMD = "/root/lane-roll-q.sh"  # installed by lane-roll.sh: SQL on stdin, the DB URL never in argv
    KEY_FILE, ADMIN_FILE = "/etc/giga/lane-user.key", "/etc/giga/lane-admin.token"
    LOCAL_KEYS = True


VMS = "/var/platinum/data/vms"
SIGSYS = r"bad system call|SIGSYS|sig=31"


class Fail(Exception):
    pass


def known_hosts():
    path = os.path.join(os.environ.get("TMPDIR", "/tmp"), "ch_round_known_hosts")
    with open(path, "w") as f:
        f.write(subprocess.run(["gh", "variable", "get", "HOSTS_KNOWN_HOSTS", "--env", "Development"],
                               capture_output=True, text=True, check=True).stdout)
    return path


def sh(argv, inp=None, timeout=120):
    return subprocess.run(argv, input=inp, capture_output=True, text=True, timeout=timeout).stdout


def db(sql):
    """Read-only query on the Dev CP's database; rows as lists of strings."""
    out = sh(DEV_CP + [DB_CMD],
             inp=f"BEGIN READ ONLY;\n{sql};\nROLLBACK;\n")
    return [r.split("|") for r in out.splitlines() if r not in ("BEGIN", "ROLLBACK") and r]


class Host:
    def __init__(self, hid, ip, kh):
        self.id, self.ip = hid, ip
        self.ssh = (["ssh", "-i", HOST_KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
                    + (["-o", f"UserKnownHostsFile={kh}"] if kh else []) + [f"ubuntu@{ip}"])

    def run(self, cmd, timeout=120):
        return sh(self.ssh + [cmd], timeout=timeout)


class Api:
    def __init__(self, key):
        self.key = key

    def req(self, method, path, body=None, timeout=180):
        for attempt in range(6):
            r = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                       headers={"Authorization": f"Bearer {self.key}", "Content-Type": "application/json",
                                                "User-Agent": "giga-ch-round/1"})
            try:
                with urllib.request.urlopen(r, timeout=timeout) as resp:
                    return resp.status, json.loads(resp.read() or b"null")
            except urllib.error.HTTPError as e:
                b = e.read()
                if e.code == 429 and attempt < 5:
                    time.sleep(float(e.headers.get("Retry-After") or 2))
                    continue
                try:
                    return e.code, json.loads(b or b"null")
                except ValueError:
                    return e.code, b.decode(errors="replace")[:300]
        return 429, "rate limited"

    def exec(self, sid, cmd, check=True):
        code, b = self.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": 60000}, timeout=90)
        out = (b.get("result") or b) if isinstance(b, dict) else {}
        if code != 200 or (check and out.get("exit_code") != 0):
            raise Fail(f"exec {cmd[:50]!r} -> HTTP {code} exit {out.get('exit_code')}: {str(b)[:200]}")
        return str(out.get("stdout") or ""), out.get("exit_code")

    def state(self, sid):
        code, b = self.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        return b.get("state") if isinstance(b, dict) else None

    def wait(self, sid, want, timeout=300):
        end = time.time() + timeout
        while time.time() < end:
            s = self.state(sid)
            if s in want:
                return s
            if s in ("failed", "failed-start", "error"):
                raise Fail(f"{sid} went {s} waiting for {want}")
            time.sleep(0.5)
        raise Fail(f"{sid} not {want} after {timeout}s (last {self.state(sid)})")


def host_of(sid):
    rows = db(f"SELECT host_id FROM sandboxes WHERE id = '{sid}'")
    return rows[0][0] if rows else None


def arm(api, sid, mb=64):
    api.exec(sid, f"head -c {mb}M /dev/urandom > /dev/shm/chround && sync")
    api.exec(sid, "setsid sh -c 'echo $$ > /run/chround.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & "
                  "i=0; while [ ! -s /run/chround.pid ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done")
    pid = api.exec(sid, "cat /run/chround.pid")[0].strip()
    sha = api.exec(sid, "sha256sum /dev/shm/chround | cut -c1-64")[0].strip()
    if not pid.isdigit() or len(sha) != 64:
        raise Fail(f"{sid}: state probe not set up (pid {pid!r})")
    return sha, pid


def same_machine(api, sid, sha, pid, what):
    got = api.exec(sid, "sha256sum /dev/shm/chround 2>/dev/null | cut -c1-64", check=False)[0].strip()
    if got != sha:
        raise Fail(f"{what}: RAM changed (cold boot or corruption)")
    if api.exec(sid, f"kill -0 {pid}", check=False)[1] != 0:
        raise Fail(f"{what}: the process from before the stop is gone")


def stop(api, sid):
    code, b = api.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {})
    if code not in (200, 202):
        raise Fail(f"stop -> HTTP {code}: {str(b)[:160]}")
    api.wait(sid, {"stopped"}, timeout=180)


def start(api, sid):
    t0 = time.time()
    code, b = api.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
    if code not in (200, 202):
        raise Fail(f"start -> HTTP {code}: {str(b)[:200]}")
    if code == 202:
        api.wait(sid, {"running"}, timeout=300)
    api.exec(sid, "true")
    return round((time.time() - t0) * 1000)


def evict(h, sid, since, timeout=300):
    """Remove the local stop snapshot once it is published to S3 and the CP holds its refs
    (what prod's evictor waits for), so the next start must resume from S3."""
    end = time.time() + timeout
    while time.time() < end:
        out = h.run(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | "
                    f"grep -E 'sandbox {sid} (snap → S3 elapsed=|snap→S3 failed)' | tail -1")
        if "snap → S3 elapsed=" in out and " mem=0B" not in out:
            rows = db(f"SELECT (snap_refs_uploaded_at IS NOT NULL AND snap_refs_uploaded_at >= stopped_at) "
                      f"FROM sandboxes WHERE id = '{sid}'")
            if rows and rows[0][0] == "t":
                h.run(f"sudo -n rm -rf {VMS}/{sid}/stop-snap /var/platinum/data/snap-upload/{sid}")
                time.sleep(1.0)
                return True
        if "snap→S3 failed" in out:
            return False
        time.sleep(2)
    return False


def resume_mode(hosts, sid, since):
    """The [resume-timing] mode of the latest start of sid, from whichever host ran it."""
    for h in hosts:
        out = h.run(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | "
                    f"grep -F '{sid}' | grep -F '[resume-timing]' | tail -1")
        if "{" in out:
            try:
                return json.loads(out[out.index("{"):]).get("mode") or "?"
            except ValueError:
                return "?"
    return None


def round_on(api, h, hosts, a, log):
    res = {"host": h.ip, "host_id": h.id, "local": [0, a.local], "remote": [0, a.remote], "errors": [],
           "ttfc_local_ms": [], "ttfc_remote_ms": [], "remote_modes": [], "moved": 0}
    res["ch"] = h.run("cloud-hypervisor --version 2>&1 | head -1; sha256sum /usr/local/bin/cloud-hypervisor | cut -c1-12").split()
    t_round = h.run("date '+%Y-%m-%d %H:%M:%S'").strip()
    sid = None
    # A box on this host: create until the scheduler places one here (extras are deleted at the end).
    # The scheduler prefers the emptiest host, so a busy host may never be picked: then an operator
    # migrate (admin key) moves the last box there, stopped, the way an admin drain would.
    for _ in range(3):
        code, b = api.req("POST", "/v1/sandboxes", {"template": a.template, "cpu": a.cpu, "ram_mb": a.ram_mb, "disk_gb": a.disk_gb,
                                                     "wait": True, "metadata": {"giga_run": "ch-round"}})
        if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            res["errors"].append(f"create -> HTTP {code}: {str(b)[:160]}")
            time.sleep(3)
            continue
        api.wait(b["id"], {"running"}, timeout=180)
        if host_of(b["id"]) == h.id:
            sid = b["id"]
            break
        a.strays.append(b["id"])
    if not sid and a.strays and a.admin:
        cand = a.strays.pop()
        end = time.time() + 420
        try:
            stop(api, cand)
            while True:
                code, b = a.admin.req("POST", f"/v1/sandboxes/{cand}/migrate", {"target_host_id": h.id}, timeout=300)
                if "cross-host snapshot" not in str(b) or time.time() > end:
                    break
                time.sleep(5)  # the stop's snapshot is still on its way to S3
            if code not in (200, 504):  # 504: the edge gave up at ~100 s; the migrate keeps going
                raise Fail(f"HTTP {code}: {str(b)[:160]}")
            while time.time() < end and not (host_of(cand) == h.id and api.state(cand) == "stopped"):
                time.sleep(3)
            start(api, cand)
        except Fail as e:
            res["errors"].append(f"migrate {cand}: {e}")
        if host_of(cand) == h.id:
            sid = cand
            res["placed_by"] = "migrate"
        else:
            a.strays.append(cand)
    if not sid:
        res["errors"].append("no box could be placed on this host (3 creates + a migrate)")
        return res
    a.mine.append(sid)
    log(f"{h.ip}: {sid}")
    sha, pid = arm(api, sid)
    for i in range(a.local):
        try:
            stop(api, sid)
            res["ttfc_local_ms"].append(start(api, sid))
            same_machine(api, sid, sha, pid, f"local {i}")
            res["local"][0] += 1
        except Fail as e:
            res["errors"].append(f"local {i}: {e}")
            api.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
    for i in range(a.remote):
        try:
            since = h.run("date '+%Y-%m-%d %H:%M:%S'").strip()
            stop(api, sid)
            src = host_of(sid)
            src_h = next((x for x in hosts if x.id == src), h)
            if not evict(src_h, sid, since):
                res["errors"].append(f"remote {i}: snapshot publication not confirmed (harness; not counted as a resume)")
                res["remote"][1] -= 1
                start(api, sid)
                continue
            res["ttfc_remote_ms"].append(start(api, sid))
            same_machine(api, sid, sha, pid, f"remote {i}")
            res["remote_modes"].append(resume_mode(hosts, sid, since))
            if host_of(sid) != src:
                res["moved"] += 1
            res["remote"][0] += 1
        except Fail as e:
            res["errors"].append(f"remote {i}: {e}")
            api.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
    time.sleep(a.alive)
    try:
        same_machine(api, sid, sha, pid, f"alive after {a.alive}s")
        res["alive_s"] = a.alive
    except Fail as e:
        res["errors"].append(str(e))
        res["alive_s"] = 0
    res["sigsys_lines"] = sum(int(x.run(f"sudo -n journalctl --since '{t_round}' --no-pager -o cat | grep -ciE '{SIGSYS}'").strip() or 0)
                              for x in hosts if x.id in (h.id, host_of(sid)))
    res["pass"] = (res["local"][0] == a.local and res["remote"][0] == res["remote"][1] == a.remote
                   and res["sigsys_lines"] == 0 and res["alive_s"] >= a.alive)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--local", type=int, default=8)
    ap.add_argument("--remote", type=int, default=6)
    ap.add_argument("--alive", type=int, default=60)
    ap.add_argument("--template", default="pt-base")
    ap.add_argument("--cpu", type=int, default=1)
    ap.add_argument("--ram-mb", type=int, default=1024)
    ap.add_argument("--disk-gb", type=int, default=10)
    ap.add_argument("--lane", action="store_true", help="the giga load lane instead of Dev (run on the bench CP)")
    ap.add_argument("--hosts", help="comma-separated host IPs (default: every ready host)")
    ap.add_argument("--out", default="ch_round.json")
    a = ap.parse_args()
    a.strays, a.mine = [], []
    if a.lane:
        use_lane()
    kh = None if a.lane else known_hosts()
    rows = db("SELECT id, public_ip FROM hosts WHERE state = 'ready' ORDER BY public_ip")
    hosts = [Host(r[0], r[1], kh) for r in rows if not a.hosts or r[1] in a.hosts.split(",")]
    read = (lambda f: open(f).read()) if LOCAL_KEYS else (lambda f: sh(BENCH + [f"cat {f}"]))
    key = read(KEY_FILE).strip()
    if not key:
        raise SystemExit(f"could not read the API key {KEY_FILE}")
    api = Api(key)
    try:
        admin = read(ADMIN_FILE).strip()
    except OSError:
        admin = ""
    a.admin = Api(admin) if admin else None
    log =lambda m: print(f"[{time.strftime('%H:%M:%S')}] {m}", flush=True)
    try:
        with cf.ThreadPoolExecutor(len(hosts)) as ex:
            results = list(ex.map(lambda h: round_on(api, h, hosts, a, log), hosts))
    finally:
        for sid in a.strays + a.mine:
            api.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    ok = all(r.get("pass") for r in results)
    json.dump({"ts": time.time(), "pass": ok, "hosts": results}, open(a.out, "w"), indent=1)
    for r in results:
        print(f"{r['host']}: {'PASS' if r.get('pass') else 'FAIL'}  local {r['local'][0]}/{r['local'][1]}  "
              f"remote {r['remote'][0]}/{r['remote'][1]} (modes {sorted(set(map(str, r['remote_modes'])))}, moved {r['moved']})  "
              f"sigsys {r.get('sigsys_lines')}  alive {r.get('alive_s')}s  ch {' '.join(r['ch'])}"
              + (f"\n   errors: {'; '.join(r['errors'])[:600]}" if r["errors"] else ""))
    print("ROUND", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
