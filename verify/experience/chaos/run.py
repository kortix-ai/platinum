#!/usr/bin/env python3
"""Every way a box can wedge, live: detection, remediation, bounded time, data, status.

Creates ONE throwaway machine `e2e-chaos-<id>` (its own home volume, its own
/work), runs the chosen cases against it one after another, and for each one
records:

  detect_s   from the fault to the platform seeing it (agent_ready false, or
             the restart record appearing)
  heal_s     from the fault to the box answering again
  record     the restart record (reason, data statement, fenced, losses)
  data       whether a marker written and synced before the fault is kept
  status     the `ptxp status` line while it was broken

Guest-side cases run through the box's own exec (no host access):
  guest_hang      SIGSTOP of the in-VM agent: nothing answers, CH and host healthy
  agent_dead      SIGKILL of the in-VM agent (does it come back by itself?)
  fs_frozen       fsfreeze of /work and / (a freeze whose thaw never came)
  write_storm     a heavy small-file write burst for 4 min (the 11-04 freeze storm)
  guest_disk_full fill /work and / to ENOSPC (the box must keep answering)
  guest_oom       allocate past the machine's RAM (the OOM killer, not a hang)
  kernel_panic    sysrq-c: the guest kernel dies; CH stays up

Host-side cases (Development or Staging only) run host-inject.sh on the box's
host over SSH (--ssh-hosts: the environment's hosts; the one holding the box's
jail is used), alongside the control-plane watch: host_agent_restart,
vold_restart, vold_stall, ch_kill, cp_partition, guest_hang_host. CI runs all
of it as box-chaos-drill.yml.

The ptxp under test runs with a temporary HOME and config. The operator's key
is read in-process from ~/.config/platinum/credentials (--profile) and reaches
the child only through its environment; nothing secret is printed or put in
argv. The machine is deleted at the end, also on failure (--keep keeps it).

    python3 -I verify/experience/chaos/run.py --bin ptxp/target/debug/ptxp \\
        --api https://api-dev.platinum.dev --profile dev --cases guest_hang,fs_frozen,write_storm \\
        [--env Development --host-cases vold_stall,ch_kill] [--out evidence.json]

Production only with --allow-prod (the founder approved throwaway e2e boxes in
the Kortix org) and only guest-side cases.
"""
import argparse
import importlib.util
import json
import os
import secrets
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("hang_run", os.path.join(HERE, "..", "hang", "run.py"))
hang = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hang)
Lane, root_exec, get, token = hang.Lane, hang.root_exec, hang.get, hang.token

RESULTS = []

# Each runs in the FOREGROUND of one exec, from a thread: the in-VM agent ends
# whatever an exec started once the exec returns (a `setsid … &` never ran),
# and a stopped or killed agent never answers this exec at all, which is fine.
# name: (script, exec timeout ms, expect: 'heal' = the platform restarts it;
#        'answers' = it must keep answering throughout)
GUEST = {
    "guest_hang": ("sleep 1; pkill -STOP -x invm-agent", 20000, "heal"),
    # pt-init respawns a killed agent: the box must keep answering (prod
    # 2026-11-04 on .122: worst gap 11.9 s, no restart).
    "agent_dead": ("sleep 1; pkill -KILL -x invm-agent", 20000, "answers"),
    # The guest's freeze watchdog thaws a freeze nobody ends: the box must keep
    # answering (prod 2026-11-04 on .122: worst gap 12.8 s, no restart).
    "fs_frozen": ("fsfreeze -f /work && fsfreeze -f /", 20000, "answers"),
    "kernel_panic": ("echo 1 > /proc/sys/kernel/sysrq; sleep 1; echo c > /proc/sysrq-trigger", 20000, "heal"),
    "write_storm": ("end=$(($(date +%s)+240)); mkdir -p /work/.storm; "
                    "while [ $(date +%s) -lt $end ]; do for i in $(seq 1 2000); do head -c 4096 /dev/urandom > /work/.storm/f$i; "
                    "head -c 4096 /dev/urandom > /home/dev/.storm-$i 2>/dev/null; done; done; rm -rf /work/.storm /home/dev/.storm-*", 300000, "answers"),
    "guest_disk_full": ("fallocate -l $(( $(df --output=avail -B1 /work | tail -1) + 4096 )) /work/.full 2>/dev/null || "
                        "dd if=/dev/zero of=/work/.full bs=1M 2>/dev/null; sleep 120; rm -f /work/.full", 200000, "answers"),
    "guest_oom": ("python3 -c 'b=[]\nwhile True: b.append(bytearray(256<<20))' ; echo oom-$?", 180000, "answers"),
}
HOST = {"host_agent_restart": "answers", "vold_restart": "answers", "vold_stall": "answers", "ch_kill": "heal",
        "cp_partition": "answers", "guest_hang_host": "heal"}


def record(case, **facts):
    facts["case"] = case
    RESULTS.append(facts)
    print(f"{'PASS' if facts.get('ok') else 'FAIL'} {case} {json.dumps(facts)[:600]}", flush=True)


def answers(lane, sid, timeout_ms=8000):
    st, code, _ = root_exec(lane, sid, "true", timeout_ms=timeout_ms)
    return st == 200 and code == 0


def status_line(lane):
    code, out, _ = lane.ptxp("status", timeout=60)
    return next((l.strip() for l in out.splitlines() if "answer" in l or "restart" in l or "healed" in l), "")


def marker(lane, sid):
    m = f"kept-{secrets.token_hex(4)}"
    st, c, _ = root_exec(lane, sid, f"echo {m} > /work/e2e-chaos-marker && sync")
    # The next cadence commit carries it off the host (the RPO of /work is 60 s).
    time.sleep(75)
    return m if c == 0 else None


def watch(lane, sid, t0, expect, budget_s):
    """Polls until the box answers again (heal) or the budget ends; for 'answers', every miss counts."""
    detect = heal = None
    misses, worst_gap, last_ok = 0, 0.0, time.time()
    seen_status = ""
    rec = {}
    while time.time() - t0 < budget_s:
        v = get(lane, sid)
        r = v.get("restart") or {}
        if r.get("requested_at") and r.get("requested_at", "") >= time.strftime("%Y-%m-%dT%H:%M", time.gmtime(t0)):
            rec = r
        if detect is None and (v.get("agent_ready") is False or rec):
            detect = round(time.time() - t0, 1)
            seen_status = status_line(lane)
        ok = answers(lane, sid)
        if ok:
            worst_gap = max(worst_gap, time.time() - last_ok)
            last_ok = time.time()
            if expect == "heal" and (rec.get("phase") == "done" or detect is not None):
                heal = round(time.time() - t0, 1)
                break
            if expect == "answers" and time.time() - t0 > min(budget_s, 300):
                break
        else:
            misses += 1
        time.sleep(10)
    return {"detect_s": detect, "heal_s": heal, "misses": misses, "worst_gap_s": round(worst_gap, 1),
            "status": seen_status, "record": {k: rec.get(k) for k in ("reason", "phase", "data", "note", "fenced", "losses", "requested_at", "finished_at", "error")}}


def find_host(hosts, sid):
    """The host (of `hosts`) that holds the box's running jail."""
    for h in hosts:
        probe = ('d=$(sed -n "s/^DATA_ROOT=//p" /etc/platinum/host.env 2>/dev/null | tr -d \'"\' | tail -1)\n'
                 f'test -S "${{d:-/var/platinum/data}}/vms/{sid}/vsock.sock"\n')
        try:
            p = subprocess.run(["ssh", "-o", "BatchMode=yes", h, "sudo bash -s"], input=probe, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            continue
        if p.returncode == 0:
            return h
    return None


def host_inject(host, sid, case, seconds):
    """Starts host-inject.sh on `host`; the caller watches the box meanwhile and reads the output after."""
    script = open(os.path.join(HERE, "host-inject.sh"), "rb")
    return subprocess.Popen(["ssh", "-o", "BatchMode=yes", host, f"PT_SBX='{sid}' PT_CASE='{case}' PT_SECS='{int(seconds)}' sudo -E bash -s"],
                            stdin=script, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--key-env", default="", help="read the key from this environment variable instead of ~/.config/platinum/credentials")
    ap.add_argument("--ssh-hosts", default="", help="space-separated hosts to find the box's host among (host cases)")
    ap.add_argument("--cases", default="guest_hang,fs_frozen,write_storm,guest_disk_full,guest_oom,kernel_panic,agent_dead")
    ap.add_argument("--host-cases", default="")
    ap.add_argument("--env", default="Development", choices=["Development", "Staging"])
    ap.add_argument("--seconds", default="60")
    ap.add_argument("--pin-host", default="", help="host id to run the box on (an operator's restart there, ?host=; needs --admin-key-env)")
    ap.add_argument("--admin-key-env", default="", help="environment variable holding an operator key (never argv)")
    ap.add_argument("--host-ip", default="", help="the public IP of the box's host, for host cases (the workflow refuses a host without the box's jail)")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true")
    a = ap.parse_args()
    prod = a.api.split("//")[-1].rstrip("/") == "api.platinum.dev"
    if prod and not a.allow_prod:
        raise SystemExit("production needs --allow-prod: this test breaks a machine on purpose")
    if prod and a.host_cases:
        raise SystemExit("host-side cases never run on production")
    tag = secrets.token_hex(3)
    name = f"e2e-chaos-{tag}"
    key = os.environ.get(a.key_env, "") if a.key_env else token(a.profile)
    if not key:
        raise SystemExit(f"no key in ${a.key_env}")
    lane = Lane(a.api, key, a.bin, f"home-e2e-chaos-{tag}")
    sid = None
    try:
        code, out, took = lane.ptxp("up", name, "--fresh", "--cpu", "2", "--ram", "4g", timeout=1200)
        if code != 0:
            record("create", ok=False, tail=out[-300:])
            return 1
        code, out, _ = lane.ptxp("-o", "json", "status", "-v", timeout=60)
        j = json.loads(out[out.index("{"):]) if "{" in out else {}
        rows = j.get("boxes", j.get("machines", [])) if isinstance(j, dict) else j
        sid = next((r.get("id") for r in rows if r.get("name") == name), None)
        record("create", ok=bool(sid), sid=sid, took_s=took)
        if not sid:
            return 1
        if a.pin_host:
            # A canary: the box moves to the host under test. ?host= is an
            # operator primitive (sandboxes.ts startRootVolumeSandbox).
            akey = os.environ.get(a.admin_key_env, "") if a.admin_key_env else ""
            if not akey:
                record("pin", ok=False, why="--pin-host needs --admin-key-env")
                return 1
            admin = Lane(a.api, akey, a.bin, lane.home_volume)
            st, _ = lane.http("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=300)
            st2, v = admin.http("POST", f"/v1/sandboxes/{sid}/start?host={a.pin_host}&wait_for_state=running", {}, timeout=600)
            t0 = time.time()
            while time.time() - t0 < 300 and get(lane, sid).get("state") != "running":
                time.sleep(5)
            on = (get(admin, sid).get("hostId") or get(admin, sid).get("host_id"))
            ok = get(lane, sid).get("state") == "running" and on == a.pin_host and answers(lane, sid, 15000)
            record("pin", ok=ok, stop=st, start=st2, host=on)
            if not ok:
                return 1
        plan = [(c, "guest") for c in a.cases.split(",") if c] + [(c, "host") for c in a.host_cases.split(",") if c]
        for case, side in plan:
            # Each case starts from a box that answers.
            if not answers(lane, sid, 15000):
                lane.ptxp("restart", "--box", name, "--force", timeout=1200)
            m = marker(lane, sid)
            t0 = time.time()
            if side == "guest":
                script, tmo, expect = GUEST[case]
                inj = threading.Thread(target=root_exec, args=(lane, sid, script, tmo), daemon=True)
                inj.start()
                run_id = None
            else:
                expect = HOST[case]
                host_ip = a.host_ip or find_host(a.ssh_hosts.split(), sid)
                if not host_ip:
                    record(case, ok=False, why="the box's host is not among --ssh-hosts (or --host-ip)")
                    continue
                run_id = host_inject(host_ip, sid, case, a.seconds)
            budget = 25 * 60 if expect == "heal" else 8 * 60
            w = watch(lane, sid, t0, expect, budget)
            host_log = None
            if run_id is not None:
                try:
                    host_log, _ = run_id.communicate(timeout=20 * 60)
                except subprocess.TimeoutExpired:
                    run_id.kill()
                    host_log, _ = run_id.communicate()
                print(host_log, flush=True)
                run_id = {"host": host_ip, "exit": run_id.returncode, "events": [l for l in host_log.splitlines() if l.startswith(("===", "---", "ch_pid", "d_state", "ublk_"))][:40]}
            st, c, o = root_exec(lane, sid, "cat /work/e2e-chaos-marker", timeout_ms=15000)
            kept = c == 0 and o.strip() == m
            rec = w["record"]
            if expect == "heal":
                ok = w["heal_s"] is not None and (kept or rec.get("data") == "lost")
            else:
                ok = w["worst_gap_s"] < 60 and kept
            record(case, ok=ok, side=side, expect=expect, data_kept=kept, host=run_id, **w)
    finally:
        if sid and not a.keep:
            code, out, _ = lane.ptxp("rm", name, "--yes", timeout=600)
            record("cleanup", ok=code == 0, said=out.strip()[-160:])
            # Its home volume (made for this run only), once its mount is gone.
            st = 0
            for _ in range(30):
                st, _v = lane.http("DELETE", f"/v1/volumes/{lane.home_volume}")
                if st in (200, 202, 204, 404):
                    break
                time.sleep(10)
            record("cleanup_home_volume", ok=st in (200, 202, 204, 404), status=st)
        if a.out:
            with open(a.out, "w") as f:
                json.dump(RESULTS, f, indent=1)
    return 0 if all(r.get("ok") for r in RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
