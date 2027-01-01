"""Reversible fault injectors for load.chaos (L17). Not a check file.

Every injector:
  1. schedules a DEAD-MAN restore on the machine it touches (systemd-run --on-active)
     BEFORE it injects, so a lost ssh session or a crashed runner still restores;
  2. injects, holds for its duration, restores in `finally`, then cancels the dead-man;
  3. records its phase times, so the scenario can split user-visible results into
     before / during / after the fault.

  agent_restart   (a) systemctl restart platinum-host-agent on one host
  agent_kill          SIGKILL to that agent and all it runs in its unit, the volume daemon too
  cp_bluegreen    (b) a real blue→green→blue swap of the bench CP on :3000 (SO_REUSEPORT,
                      SIGTERM drain), the same mechanism as infra/cp-swap.sh on prod
  kill_vmm        (c) SIGKILL one sandbox's cloud-hypervisor scope
  s3_degrade      (d) +500 ms and 5% packet loss on the hosts' traffic to S3 (tc netem)
  db_latency      (e) +20 ms on every CP→postgres packet (tc netem on lo, dport 5432)
  cp_link_drop    (f) drop host↔CP traffic (ssh kept) for 30 s (nft table inet giga_chaos)

restored(ctx) asserts the environment is back: agents up with fresh heartbeats, one CP
on :3000, no netem qdisc, no giga_chaos table, no dead-man timer left.

Never on prod: these run only where the target allows "destructive" and names a host.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import time
import urllib.parse
import urllib.request

import loadmix as lm
from core import Fail, Skip

NETEM_BANDS = "prio bands 4 priomap 1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1"
DEFAULT_QDISCS = ("mq", "fq_codel", "noqueue", "pfifo_fast", "fq", "cake")


# ----------------------------------------------------------------------------- where commands run

def _local_cp(ctx):
    return urllib.parse.urlparse(ctx.t.api).hostname in ("127.0.0.1", "localhost")


def cp_run(ctx, cmd, timeout=120, check=False, stdin=None):
    """Run on the control-plane box: locally when the runner sits on it (bench), else over
    meta.cp_ssh {"host", "key"} (the load lane). A secret goes in stdin: cmd is in every process list on the way."""
    if _local_cp(ctx):
        r = subprocess.run(["bash", "-c", cmd], input=stdin, capture_output=True, text=True, timeout=timeout)
    else:
        cs = ctx.t.meta.get("cp_ssh") or {}
        if not cs.get("host"):
            raise Skip("no CP shell: the runner is not on the CP box and meta.cp_ssh is unset")
        r = subprocess.run(["ssh", "-i", cs.get("key", ""), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", cs["host"],
                            "sudo -n bash -c " + shlex.quote(cmd)], input=stdin, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise Fail(f"CP command failed ({r.returncode}): {cmd[:80]!r}: {r.stderr.strip()[:200]}")
    return r.stdout


def host_run(host, cmd, timeout=120, check=False):
    r = subprocess.run(["ssh", "-i", host[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10",
                        host[0], "sudo -n bash -c " + shlex.quote(cmd)], capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise Fail(f"host {host[0]} command failed ({r.returncode}): {cmd[:80]!r}: {r.stderr.strip()[:200]}")
    return r.stdout


def db(ctx, sql, timeout=30):
    """Read-only query against the CP's own database (bench CP / lane CP). Rows as lists."""
    q = "BEGIN READ ONLY; " + sql.rstrip("; ") + "; ROLLBACK;"
    out = cp_run(ctx, "set -a; . /etc/platinum/control-plane.env 2>/dev/null || . /etc/platinum.env; set +a; "
                      f"psql \"$DATABASE_URL\" -X -q -A -t -F'|' -c {shlex.quote(q)}", timeout=timeout)
    return [line.split("|") for line in out.splitlines() if line.strip() and line not in ("BEGIN", "ROLLBACK")]


# ----------------------------------------------------------------------------- dead-man

def _deadman(run, name, seconds, restore):
    run(f"systemctl stop {name}.timer 2>/dev/null; systemctl reset-failed {name}.service 2>/dev/null; "
        f"systemd-run --quiet --unit={name} --on-active={int(seconds)}s --timer-property=AccuracySec=1s "
        f"/bin/sh -c {shlex.quote(restore)}", check=True)


def _cancel(run, name):
    run(f"systemctl stop {name}.timer 2>/dev/null; systemctl reset-failed {name}.service 2>/dev/null; true")


class Fault:
    """with Fault(...) as f: ... — f.t_inject / f.t_restored mark the fault window."""
    name = "fault"

    def __init__(self, ctx):
        self.ctx = ctx
        self.details = {}
        self.t_inject = self.t_restored = None
        self.restored_ok = None

    def __enter__(self):
        self.inject()
        return self

    def __exit__(self, *exc):
        try:
            self.restore()
            self.restored_ok = True
        except Exception as e:  # noqa: BLE001 — never mask the scenario's own error
            self.restored_ok = False
            self.details["restore_error"] = f"{type(e).__name__}: {e}"[:300]
        self.t_restored = self.t_restored or time.time()
        return False

    def report(self):
        return {"fault": self.name, "t_inject": self.t_inject, "t_restored": self.t_restored,
                "duration_s": round((self.t_restored or time.time()) - (self.t_inject or time.time()), 1),
                "restored_ok": self.restored_ok, **self.details}


# ----------------------------------------------------------------------------- (a) host-agent restart

def host_id_of(ctx, host):
    out = host_run(host, "grep -oE '^HOST_ID=.*' /etc/platinum/host.env | cut -d= -f2- | tr -d '\"'", timeout=30).strip()
    if out:
        return out
    ip = host[0].split("@")[-1]
    rows = db(ctx, f"SELECT id FROM hosts WHERE public_ip = '{ip}' LIMIT 1")
    return rows[0][0] if rows else None


class AgentRestart(Fault):
    name = "agent_restart"
    how = "systemctl restart platinum-host-agent"

    def __init__(self, ctx, host):
        super().__init__(ctx)
        self.host = host

    def preflight(self):
        st = host_run(self.host, "systemctl is-active platinum-host-agent", timeout=30).strip()
        if st != "active":
            raise Skip(f"{self.host[0]}: platinum-host-agent is {st!r}")
        self.details["host_id"] = host_id_of(self.ctx, self.host)
        return st

    def inject(self):
        self.preflight()
        run = lambda c, check=False: host_run(self.host, c, check=check)  # noqa: E731
        _deadman(run, "giga-chaos-agent", 300, "systemctl start platinum-host-agent")
        self.details["host"] = self.host[0]
        self.details["host_id"] = host_id_of(self.ctx, self.host)
        self.t_inject = time.time()
        run(self.how, check=True)
        t0 = time.time()
        while time.time() - t0 < 90:
            if host_run(self.host, "systemctl is-active platinum-host-agent", timeout=30).strip() == "active":
                break
            time.sleep(1)
        self.details["active_after_s"] = round(time.time() - t0, 1)
        self.t_restored = time.time()

    def restore(self):
        if host_run(self.host, "systemctl is-active platinum-host-agent", timeout=30).strip() != "active":
            host_run(self.host, "systemctl start platinum-host-agent", check=True)
        _cancel(lambda c, check=False: host_run(self.host, c, check=check), "giga-chaos-agent")

    def orphaned_claims(self):
        """Commands the restarted agent's PREDECESSOR claimed and nobody finished: still
        in_progress with picked_at before the restart (the 2026-09-26 wedge)."""
        hid = self.details.get("host_id")
        t_new = getattr(self, "t_restored", None) or self.t_inject
        if not hid or not t_new:
            return None
        # Bounded by when the NEW agent was up, not by the SIGTERM: the old agent can still
        # claim in its last poll (prod .122, 2026-10-17 00:17:24, #1651).
        rows = db(self.ctx, "SELECT id, op, round(extract(epoch FROM now() - picked_at)) FROM host_commands "
                            f"WHERE host_id = '{hid}' AND status = 'in_progress' "
                            f"AND picked_at < to_timestamp({t_new:.3f}) ORDER BY picked_at LIMIT 50")
        return [{"id": r[0], "op": r[1], "age_s": int(float(r[2] or 0))} for r in rows]


class AgentKill(AgentRestart):
    """All that runs in the agent's unit dies at once, its volume daemon too. systemd starts the agent again."""
    name = "agent_kill"
    how = "kill -9 $(cat /sys/fs/cgroup$(systemctl show -P ControlGroup platinum-host-agent)/cgroup.procs)"


# ----------------------------------------------------------------------------- (b) CP blue-green

def _systemd_show(ctx, unit, *props):
    out = cp_run(ctx, f"systemctl show {unit} " + " ".join(f"-p {p}" for p in props) + " --no-pager")
    d = {}
    for line in out.splitlines():
        k, _, v = line.partition("=")
        d[k] = v
    return d


def _health(ctx, port, path="/", timeout=2):
    """A colour's own health listener (or the API's /health) as seen ON the CP box."""
    try:
        if _local_cp(ctx):
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        out = cp_run(ctx, f"curl -s -m {timeout} http://127.0.0.1:{port}{path}", timeout=timeout + 15)
        return json.loads(out or "{}")
    except Exception:  # noqa: BLE001
        return {}


class CpBlueGreen(Fault):
    """The CP is one systemd unit (meta.cp_unit, default platinum-bench-cp) serving :3000
    with reusePort. A real swap, twice: start GREEN (a transient unit, same env, health :3002),
    gate it, stop BLUE (SIGTERM drain), hold, start BLUE again (health :3001 through a runtime
    drop-in), gate it, stop GREEN. Users must see no failure at either cut."""
    name = "cp_bluegreen"
    GREEN = "giga-cp-green"

    def __init__(self, ctx, hold_s=30):
        super().__init__(ctx)
        self.unit = ctx.t.meta.get("cp_unit") or "platinum-bench-cp"
        self.hold_s = hold_s
        self.dropin = f"/run/systemd/system/{self.unit}.service.d/giga-health.conf"

    def _run(self, c, check=False):
        return cp_run(self.ctx, c, check=check)

    def _gate(self, port, path="/", timeout=90):
        t0 = time.time()
        while time.time() - t0 < timeout:
            h = _health(self.ctx, port, path)
            if h.get("status") == "ok":
                return round(time.time() - t0, 1)
            time.sleep(0.5)
        raise Fail(f"cp_bluegreen: nothing healthy on :{port} after {timeout}s")

    def _pids_on_api(self):
        port = urllib.parse.urlparse(self.ctx.t.api).port or 3000
        out = cp_run(self.ctx, f"ss -ltnpH 'sport = :{port}'")
        return sorted(set(re.findall(r"pid=(\d+)", out)))

    def preflight(self):
        show = _systemd_show(self.ctx, self.unit, "ExecStart", "EnvironmentFiles", "WorkingDirectory", "ActiveState")
        if show.get("ActiveState") != "active":
            raise Skip(f"{self.unit} is not active")
        m = re.search(r"argv\[\]=([^;]+);", show.get("ExecStart", ""))
        envf = (show.get("EnvironmentFiles", "").split(" ") or [""])[0]
        wd = show.get("WorkingDirectory", "")
        if not m or not envf or not wd:
            raise Skip(f"cannot read {self.unit}'s ExecStart/EnvironmentFiles/WorkingDirectory")
        if self._run(f"systemctl is-active {self.GREEN}").strip() == "active":
            raise Skip(f"{self.GREEN} is already running (a previous run's leftover?)")
        api_pids = self._pids_on_api()
        if len(api_pids) != 1:
            raise Skip(f"expected exactly one CP process on the API port, found {api_pids}")
        for port in (3001, 3002):
            held = cp_run(self.ctx, f"ss -ltnpH 'sport = :{port}' | head -1").strip()
            if not held:
                continue
            # Blue itself on :3001 is this fault's own leftover: the previous swap restarted blue
            # with PT_HEALTH_PORT=3001 and restore() only removes the drop-in, so the running blue
            # keeps that port until its next restart. Treating it as "taken" made every C16 after
            # the first one Skip — the 2026-10-18 nightly got 1 deploy in 600 s, and the rerun got
            # none and graded W5/W6/W7 ✓ "under a CP deploy" that never happened.
            if port == 3001 and set(re.findall(r"pid=(\d+)", held)) <= set(api_pids) and re.search(r"pid=\d+", held):
                continue
            raise Skip(f"port {port} is taken; the colours' health ports must be free")
        self.details["argv"], self.details["env_file"], self.details["wd"] = m.group(1).strip(), envf, wd
        return m.group(1).strip(), envf, wd

    def inject(self):
        argv, envf, wd = self.preflight()
        # Dead-men: blue always comes back, green never outlives the scenario.
        _deadman(self._run, "giga-chaos-cp-blue", 600, f"systemctl start {self.unit}")
        _deadman(self._run, "giga-chaos-cp-green", 900, f"systemctl stop {self.GREEN}")
        ph = self.details.setdefault("phases", {})
        self.t_inject = time.time()
        self._run(f"systemctl stop {self.GREEN} 2>/dev/null; systemctl reset-failed {self.GREEN} 2>/dev/null; "
                  f"systemd-run --quiet --unit={self.GREEN} -p EnvironmentFile={envf} -p WorkingDirectory={wd} "
                  f"-p MemoryMax=5G -p KillSignal=SIGTERM -p TimeoutStopSec=45 --setenv=PT_HEALTH_PORT=3002 {argv}", check=True)
        ph["green_started"] = time.time()
        self.details["green_gate_s"] = self._gate(3002)
        ph["green_healthy"] = time.time()
        self.details["pids_both"] = self._pids_on_api()
        ph["blue_stop"] = time.time()
        self._run(f"systemctl stop {self.unit}", check=True)        # SIGTERM: drain in-flight, close WS 1012
        ph["blue_stopped"] = time.time()
        self.details["pids_green_only"] = self._pids_on_api()
        time.sleep(self.hold_s)
        self._run(f"mkdir -p {os.path.dirname(self.dropin)} && printf '[Service]\\nEnvironment=PT_HEALTH_PORT=3001\\n' > {self.dropin} "
                  f"&& systemctl daemon-reload && systemctl start {self.unit}", check=True)
        ph["blue_started"] = time.time()
        self.details["blue_gate_s"] = self._gate(3001)
        ph["blue_healthy"] = time.time()
        ph["green_stop"] = time.time()
        self._run(f"systemctl stop {self.GREEN}", check=True)
        ph["green_stopped"] = time.time()
        self.t_restored = time.time()

    def restore(self):
        if self._run(f"systemctl is-active {self.unit}").strip() != "active":
            self._run(f"systemctl start {self.unit}", check=True)
            self._gate(urllib.parse.urlparse(self.ctx.t.api).port or 3000, path="/health", timeout=120)
        self._run(f"systemctl stop {self.GREEN} 2>/dev/null; systemctl reset-failed {self.GREEN} 2>/dev/null; "
                  f"rm -f {self.dropin}; systemctl daemon-reload; true")
        _cancel(self._run, "giga-chaos-cp-blue")
        _cancel(self._run, "giga-chaos-cp-green")


# ----------------------------------------------------------------------------- (c) kill one VMM

def vmm_units(host, sid=None):
    """{sid: (unit, guest_ip)} of the cloud-hypervisor scopes on a host (no ps/pgrep: they
    hang behind a VMM wedged in exit_mm)."""
    pat = f"pt-vm-{sid}-*" if sid else "pt-vm-*"
    out = host_run(host, f"systemctl list-units --plain --no-legend --no-pager '{pat}' 2>/dev/null", timeout=60)
    res = {}
    for line in out.splitlines():
        f = line.split()
        if not f or not f[0].startswith("pt-vm-sbx_"):
            continue
        unit = f[0]
        s = re.match(r"pt-vm-(sbx_[A-Za-z0-9]+)-", unit)
        ip = re.search(r"pt_ip=([0-9.]+)", line)
        if s:
            res[s.group(1)] = (unit, ip.group(1) if ip else None, f[2] if len(f) > 2 else "")
    return res


class KillVmm(Fault):
    name = "kill_vmm"

    def __init__(self, ctx, sid):
        super().__init__(ctx)
        self.sid = sid

    def preflight(self):
        for h in lm.hosts_of(self.ctx):
            u = vmm_units(h, self.sid).get(self.sid)
            if u:
                return h, u
        raise Skip(f"kill_vmm: no VMM scope for {self.sid} on any host")

    def inject(self):
        for h in lm.hosts_of(self.ctx):
            u = vmm_units(h, self.sid).get(self.sid)
            if u:
                self.details.update(host=h[0], unit=u[0])
                self.t_inject = time.time()
                # `systemctl kill` on a pt-vm scope can refuse ("Failed to send signal SIGKILL to
                # auxiliary processes: Invalid argument", load lane 2026-10-16), also when it did kill the
                # VMM. So every pid the scope's cgroup had is killed directly too — what a host OOM-kill
                # or a crash does to the VMM.
                cg = f"/sys/fs/cgroup/pt.slice/pt-vms.slice/{u[0]}/cgroup.procs"
                out = host_run(h, f"p=$(cat {cg} 2>/dev/null || cat $(find /sys/fs/cgroup -name {u[0]} -type d | head -1)/cgroup.procs); "
                                  f"systemctl kill -s SIGKILL {u[0]} 2>&1; kill -9 $p 2>/dev/null; [ -n \"$p\" ] && echo KILLED", timeout=60)
                self.details["kill"] = out.strip()[-120:]
                if "KILLED" not in out:
                    raise Fail(f"kill_vmm: could not kill {u[0]}: {out.strip()[-200:]}")
                self.t_restored = time.time()
                return
        raise Fail(f"kill_vmm: no VMM scope for {self.sid} on any host")

    def restore(self):
        pass          # the box is the casualty on purpose; the scenario judges how the CP handles it


# ----------------------------------------------------------------------------- tc netem helpers

def _netem_apply(run, dev, netem, filters):
    root = run(f"tc qdisc show dev {dev} root").split()
    kind = root[1] if len(root) > 1 else ""
    if kind not in DEFAULT_QDISCS:
        raise Skip(f"{dev} has a non-default root qdisc ({kind!r}); not replacing it")
    cmds = [f"tc qdisc add dev {dev} root handle 1: {NETEM_BANDS}",
            f"tc qdisc add dev {dev} parent 1:4 handle 40: netem {netem}"] + filters
    run(" && ".join(cmds), check=True)


def _netem_clear(run, dev):
    run(f"tc qdisc show dev {dev} root | grep -q 'prio 1:' && tc qdisc del dev {dev} root; true")


class S3Degrade(Fault):
    """(d) Every host's packets to the S3 endpoint get +delay and loss (TCP turns the loss
    into retransmits and stalls, which is what a sick S3 looks like from a host)."""
    name = "s3_degrade"

    def __init__(self, ctx, delay_ms=500, loss_pct=5, duration_s=300):
        super().__init__(ctx)
        self.netem = f"delay {int(delay_ms)}ms loss {loss_pct}%"
        self.duration_s, self.state = duration_s, []

    def preflight(self):
        """Read-only: resolve the S3 endpoint and the route on every host, and refuse a host
        whose uplink already has a non-default root qdisc. Returns the plan."""
        hosts = lm.hosts_of(self.ctx)
        if not hosts:
            raise Skip("s3_degrade needs host access")
        plan = []
        for h in hosts:
            ep = host_run(h, "grep -oE '^PT_S3_ENDPOINT=.*' /etc/platinum/host.env | cut -d= -f2- | tr -d '\"'", timeout=30).strip()
            name = urllib.parse.urlparse(ep if "://" in ep else f"https://{ep}").hostname
            if not name:
                raise Skip(f"{h[0]}: no PT_S3_ENDPOINT in host.env")
            v4 = sorted(set(host_run(h, f"getent ahostsv4 {name} | awk '{{print $1}}'", timeout=30).split()))
            v6 = sorted(set(host_run(h, f"getent ahostsv6 {name} | awk '{{print $1}}' | grep : ", timeout=30).split()))
            dev = (re.search(r"dev (\S+)", host_run(h, f"ip route get {v4[0]}" if v4 else "ip route get 1.1.1.1", timeout=30)) or [None, None])[1]
            if not v4 or not dev:
                raise Skip(f"{h[0]}: could not resolve {name} or its route")
            filt = [f"tc filter add dev {dev} parent 1: protocol ip prio 1 u32 match ip dst {ip}/32 flowid 1:4" for ip in v4]
            filt += [f"tc filter add dev {dev} parent 1: protocol ipv6 prio 2 u32 match ip6 dst {ip}/128 flowid 1:4" for ip in v6]
            root = host_run(h, f"tc qdisc show dev {dev} root", timeout=30).split()
            if (root[1] if len(root) > 1 else "") not in DEFAULT_QDISCS:
                raise Skip(f"{h[0]}: {dev} has a non-default root qdisc ({root[1:2]}); not replacing it")
            plan.append((h, dev, filt, name, v4, v6))
        self.details["targets"] = [{"host": h[0], "dev": dev, "s3": name, "ips": v4 + v6} for h, dev, _, name, v4, v6 in plan]
        return plan

    def inject(self):
        plan = self.preflight()
        for h, dev, filt, *_ in plan:
            run = lambda c, check=False, h=h: host_run(h, c, check=check)  # noqa: E731
            _deadman(run, "giga-chaos-s3", self.duration_s + 120, f"tc qdisc del dev {dev} root")
            self.state.append((h, dev))
        self.t_inject = time.time()
        for h, dev, filt, *_ in plan:
            _netem_apply(lambda c, check=False, h=h: host_run(h, c, check=check), dev, self.netem, filt)
        time.sleep(self.duration_s)
        for h, dev in self.state:
            _netem_clear(lambda c, check=False, h=h: host_run(h, c, check=check), dev)
        self.t_restored = time.time()

    def restore(self):
        for h, dev in self.state:
            run = lambda c, check=False, h=h: host_run(h, c, check=check)  # noqa: E731
            _netem_clear(run, dev)
            _cancel(run, "giga-chaos-s3")


class DbLatency(Fault):
    """(e) +delay on every packet the CP sends to postgres (127.0.0.1:5432): each query's
    round trip grows by `delay_ms`, the way a farther database would (prod's is 14.4 ms away)."""
    name = "db_latency"

    def __init__(self, ctx, delay_ms=20, duration_s=180, port=5432):
        super().__init__(ctx)
        self.delay_ms, self.duration_s, self.port = delay_ms, duration_s, port

    def _run(self, c, check=False):
        return cp_run(self.ctx, c, check=check)

    def preflight(self):
        url = cp_run(self.ctx, "set -a; . /etc/platinum/control-plane.env 2>/dev/null || . /etc/platinum.env; set +a; "
                               "echo \"$DATABASE_URL\" | sed -E 's#^[a-z]+://[^@]*@##; s#/.*##'").strip()
        if not url.startswith(("127.0.0.1", "localhost")):
            raise Skip(f"the CP's database is not on its loopback ({url.split(':')[0]}); tc on lo would not reach it")
        root = cp_run(self.ctx, "tc qdisc show dev lo root").split()
        if (root[1] if len(root) > 1 else "") not in DEFAULT_QDISCS:
            raise Skip(f"lo has a non-default root qdisc ({root[1:2]})")
        self.details["db"] = url.split("@")[-1]
        return url

    def inject(self):
        self.preflight()
        _deadman(self._run, "giga-chaos-db", self.duration_s + 120, "tc qdisc del dev lo root")
        self.t_inject = time.time()
        _netem_apply(self._run, "lo", f"delay {int(self.delay_ms)}ms",
                     [f"tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip dport {self.port} 0xffff flowid 1:4"])
        self.details["netem"] = f"lo dport {self.port} +{self.delay_ms}ms"
        time.sleep(self.duration_s)
        _netem_clear(self._run, "lo")
        self.t_restored = time.time()

    def restore(self):
        _netem_clear(self._run, "lo")
        _cancel(self._run, "giga-chaos-db")


class CpLinkDrop(Fault):
    """(f) Every host drops all traffic to and from the CP except ssh, for duration_s: the
    agent's polls, heartbeats and the CP's calls into the host all go dark."""
    name = "cp_link_drop"
    TABLE = "inet giga_chaos"

    def __init__(self, ctx, duration_s=30):
        super().__init__(ctx)
        self.duration_s, self.hosts = duration_s, []

    def rules(self, ips):
        r = [f"nft add table {self.TABLE}",
             f"nft add chain {self.TABLE} out '{{ type filter hook output priority -10 ; }}'",
             f"nft add chain {self.TABLE} in '{{ type filter hook input priority -10 ; }}'"]
        for ip in ips:
            r += [f"nft add rule {self.TABLE} out ip daddr {ip} tcp sport 22 accept",
                  f"nft add rule {self.TABLE} out ip daddr {ip} drop",
                  f"nft add rule {self.TABLE} in ip saddr {ip} tcp dport 22 accept",
                  f"nft add rule {self.TABLE} in ip saddr {ip} drop"]
        return r

    def preflight(self):
        hosts = lm.hosts_of(self.ctx)
        if not hosts:
            raise Skip("cp_link_drop needs host access")
        plans = []
        for h in hosts:
            url = host_run(h, "grep -oE '^CONTROL_PLANE_URL=.*' /etc/platinum/host.env | cut -d= -f2- | tr -d '\"'", timeout=30).strip()
            name = urllib.parse.urlparse(url).hostname
            ips = sorted(set(host_run(h, f"getent ahostsv4 {name} | awk '{{print $1}}'", timeout=30).split())) if name else []
            if not ips:
                raise Skip(f"{h[0]}: cannot resolve the CP ({url!r})")
            rules = self.rules(ips)
            if host_run(h, f"nft list table {self.TABLE} 2>/dev/null | head -1", timeout=30).strip():
                raise Skip(f"{h[0]}: a {self.TABLE} table already exists (a previous run's leftover?)")
            plans.append((h, rules, ips))
        self.details["targets"] = [{"host": h[0], "cp_ips": ips} for h, _, ips in plans]
        return plans

    def inject(self):
        plans = self.preflight()
        for h, rules, _ in plans:
            run = lambda c, check=False, h=h: host_run(h, c, check=check)  # noqa: E731
            _deadman(run, "giga-chaos-link", self.duration_s + 60, f"nft delete table {self.TABLE}")
            self.hosts.append(h)
        self.t_inject = time.time()
        for h, rules, _ in plans:
            host_run(h, " && ".join(rules), check=True)
        time.sleep(self.duration_s)
        for h in self.hosts:
            host_run(h, f"nft delete table {self.TABLE} 2>/dev/null; true")
        self.t_restored = time.time()

    def restore(self):
        for h in self.hosts:
            run = lambda c, check=False, h=h: host_run(h, c, check=check)  # noqa: E731
            run(f"nft delete table {self.TABLE} 2>/dev/null; true")
            _cancel(run, "giga-chaos-link")


# ----------------------------------------------------------------------------- is everything back?

def restored(ctx, settle_s=90):
    """{check: ok|why} that the environment is as it was before any fault; waits up to
    settle_s for agents to heartbeat again."""
    out = {}
    end = time.time() + settle_s
    while True:
        rows = db(ctx, "SELECT id, state, round(extract(epoch FROM now() - last_heartbeat)) FROM hosts "
                       "WHERE state NOT IN ('removed', 'decommissioned')")
        stale = [f"{r[0]}:{r[1]}:{r[2]}s" for r in rows if r[1] != "ready" or float(r[2] or 1e9) > 30]
        if not stale or time.time() > end:
            break
        time.sleep(5)
    out["hosts_heartbeating"] = "ok" if not stale else f"stale: {stale}"
    for h in lm.hosts_of(ctx):
        k = h[0].split("@")[-1]
        agent = host_run(h, "systemctl is-active platinum-host-agent", timeout=30).strip()
        out[f"{k}:agent"] = "ok" if agent == "active" else agent
        out[f"{k}:nft"] = "ok" if not host_run(h, "nft list table inet giga_chaos 2>/dev/null | head -1", timeout=30).strip() else "giga_chaos table present"
        q = host_run(h, "for d in $(ls /sys/class/net); do tc qdisc show dev $d root | grep -q netem && echo $d; "
                        "tc qdisc show dev $d | grep -q netem && echo $d; done | sort -u", timeout=30).split()
        out[f"{k}:netem"] = "ok" if not q else f"netem on {q}"
        t = host_run(h, "systemctl list-timers --all --no-legend 'giga-chaos-*' 2>/dev/null | grep -c giga-chaos", timeout=30).strip()
        out[f"{k}:deadman"] = "ok" if t in ("", "0") else f"{t} dead-man timer(s) left"
    try:
        port = urllib.parse.urlparse(ctx.t.api).port or 3000
        pids = sorted(set(re.findall(r"pid=(\d+)", cp_run(ctx, f"ss -ltnpH 'sport = :{port}'"))))
        out["cp_instances"] = "ok" if len(pids) == 1 else f"{len(pids)} processes on :{port}"
        out["cp_green"] = "ok" if cp_run(ctx, f"systemctl is-active {CpBlueGreen.GREEN}").strip() != "active" else "green still running"
        lo = cp_run(ctx, "tc qdisc show dev lo | grep -c netem").strip()
        out["cp_netem"] = "ok" if lo in ("", "0") else "netem on lo"
        t = cp_run(ctx, "systemctl list-timers --all --no-legend 'giga-chaos-*' 2>/dev/null | grep -c giga-chaos").strip()
        out["cp_deadman"] = "ok" if t in ("", "0") else f"{t} dead-man timer(s) left"
    except Skip as e:
        out["cp"] = f"not checked: {e}"
    code, _, _ = ctx.req("GET", "/health", timeout=10, retry_503=False, retry_429=False)
    out["api_health"] = "ok" if code == 200 else f"HTTP {code}"
    return out
