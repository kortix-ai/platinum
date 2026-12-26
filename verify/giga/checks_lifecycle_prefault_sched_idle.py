"""A burst's restores prefault their memory at SCHED_IDLE when the host asks, and at SCHED_OTHER, as before, when it does
not (host env PT_PREFAULT_SCHED_IDLE, off by default; hosts/host-agent prefault_sched_idle.go).

An on-demand restore returns while CH's uffd-prefault thread(s) still copy the snapshot in; in a burst they compete with
the vCPUs that decide time to ready (Prod OVH host, 2026-12-26: ~28% of a 100-burst's CPU). With the flag the agent
switches the restored CH's uffd-prefault and uffd-prefault-<n> threads to SCHED_IDLE as they appear, and no other
thread.

lifecycle.prefault_sched_idle starts a sampler on each of the target's hosts (root, bounded, stopped by the check) that
reads, every 5 ms, the scheduling policy (/proc/<pid>/task/<tid>/stat field 41) of every uffd-prefault* thread of
every cloud-hypervisor and the sandbox it serves; then makes BURST sandboxes at once and reads, per sandbox, the
agent's `[perf] <sid> prefault-sched-idle ...` line and whether its create was a restore. Per restore:
  - a host whose agent runs with the flag and switched threads (`threads=N`, N >= 1): its prefault threads must read
    SCHED_IDLE (policy 5) in the samples;
  - with the flag, a restore it did not switch (`threads=0`: none found, or "prefault done" first; or
    `off(recording the wake-up list)`): no sample at SCHED_IDLE;
  - with the flag, no line at all: the watch did not end (or never started) for a restore: fail;
  - a host without the flag (every host by default, the lane): no sample at SCHED_IDLE and no agent line.
A create that was not a restore is not counted. No host access, or no restore's prefault thread caught by the sampler,
is a Skip.
"""
import base64
import re
import secrets
import time

import gutil as g
from core import Fail, Skip, check

BURST = 4
SAMPLE_MAX_S = 120
LINE_WAIT_S = 20
SCHED_IDLE = 5
READ_OK = "__giga_prefault_idle_read__"
AGENT = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) prefault-sched-idle (?:threads=(\d+) window=\d+ms end=([a-z-]+)|(off\([^)]*\)))")
RESTORE = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
SAMPLE = re.compile(r"^PF (sbx_[0-9A-Za-z]+) (\d+) (\S+) ((?:\d+:\d+,?)+)$")
_sleep = time.sleep  # a seam for the offline run (test_lifecycle_prefault_sched_idle.py)

# The sampler: argv secs, out, stop. Every 50 ms the CH processes and the sandbox each serves (its --api-socket's
# directory); every 5 ms the policy of each of their uffd-prefault* threads. Ends at secs or when stop exists, and
# writes one line per thread seen: PF <sid> <tid> <comm> <policy>:<samples>,...
SAMPLER = r'''
import os, sys, time
secs, out, stop = float(sys.argv[1]), sys.argv[2], sys.argv[3]
end, seen, chs, last = time.time() + secs, {}, {}, 0.0
def sid_of(pid):
    try:
        argv = open('/proc/%s/cmdline' % pid, 'rb').read().split(b'\0')
    except OSError:
        return None
    for i, a in enumerate(argv[:-1]):
        if a == b'--api-socket':
            parts = argv[i + 1].decode('utf-8', 'replace').split('/')
            return parts[-2] if len(parts) >= 2 and parts[-2].startswith('sbx_') else None
    return None
while time.time() < end and not os.path.exists(stop):
    if time.time() - last >= 0.05:
        cur = {}
        for p in os.listdir('/proc'):
            if p.isdigit():
                try:
                    if open('/proc/%s/comm' % p).read().startswith('cloud-hyperviso'):
                        cur[p] = chs[p] if p in chs else sid_of(p)
                except OSError:
                    pass
        chs, last = cur, time.time()
    for p, sid in chs.items():
        if not sid:
            continue
        try:
            tids = os.listdir('/proc/%s/task' % p)
        except OSError:
            continue
        for t in tids:
            try:
                comm = open('/proc/%s/task/%s/comm' % (p, t)).read().strip()
                if comm != 'uffd-prefault' and not comm.startswith('uffd-prefault-'):
                    continue
                st = open('/proc/%s/task/%s/stat' % (p, t)).read()
                pol = int(st[st.rindex(')') + 2:].split()[38])
            except (OSError, ValueError, IndexError):
                continue
            e = seen.setdefault((sid, t), [comm, {}])
            e[1][pol] = e[1].get(pol, 0) + 1
    time.sleep(0.005)
with open(out + '.tmp', 'w') as f:
    for (sid, t), (comm, pols) in sorted(seen.items()):
        f.write('PF %s %s %s %s\n' % (sid, t, comm, ','.join('%d:%d' % kv for kv in sorted(pols.items()))))
    f.write('SAMPLER_DONE\n')
os.replace(out + '.tmp', out)
'''


def start_cmd(base):
    """Start the sampler on a host in the background; prints READ_OK and FLAG=0|1 (the running agent's own
    environment) when sudo works."""
    b64 = base64.b64encode(SAMPLER.encode()).decode()
    return (f"sudo -n true && echo {READ_OK} && "
            "PID=$(systemctl show -p MainPID --value platinum-host-agent) && "
            "if sudo -n cat /proc/$PID/environ 2>/dev/null | tr '\\0' '\\n' | grep -qx 'PT_PREFAULT_SCHED_IDLE=1'; "
            "then echo FLAG=1; else echo FLAG=0; fi && "
            f"echo {b64} | base64 -d > {base}.py && "
            f"(sudo -n setsid nohup python3 -I {base}.py {SAMPLE_MAX_S} {base}.out {base}.stop "
            "</dev/null >/dev/null 2>&1 &)")


def journal_cmd(sids):
    pats = " ".join(f"-e {s}" for s in sids)
    return (f"echo {READ_OK}; sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat | "
            f"grep -F {pats} | grep -E 'prefault-sched-idle|restoreClone TOTAL='")


def stop_cmd(base):
    """Stop the sampler, wait for its file (bounded), print it, and remove what the check left."""
    return (f"sudo -n touch {base}.stop; for i in $(seq 1 50); do sudo -n test -e {base}.out && break; sleep 0.2; done; "
            f"echo {READ_OK}; sudo -n cat {base}.out 2>/dev/null; sudo -n rm -f {base}.py {base}.out {base}.stop")


def parse_flag(out):
    """The agent's flag from start_cmd's answer: True, False, or None when the host was not read."""
    if READ_OK not in (out or ""):
        return None
    return "FLAG=1" in (out or "").split()


def parse_agent(out):
    """{sid: ("on", threads, end) or (decision,)} from the agent's prefault-sched-idle lines (the last one per sid)."""
    got = {}
    for line in (out or "").splitlines():
        m = AGENT.search(line)
        if m:
            got[m.group(1)] = ("on", int(m.group(2)), m.group(3)) if m.group(2) is not None else (m.group(4),)
    return got


def parse_restored(out):
    return {m.group(1) for line in (out or "").splitlines() if (m := RESTORE.search(line))}


def parse_samples(out):
    """{sid: {policy: samples}} over the sid's prefault threads, or None when the sampler's file was not read."""
    if "SAMPLER_DONE" not in (out or ""):
        return None
    got = {}
    for line in out.splitlines():
        m = SAMPLE.match(line.strip())
        if not m:
            continue
        pols = got.setdefault(m.group(1), {})
        for kv in m.group(4).split(","):
            if kv:
                p, n = kv.split(":")
                pols[int(p)] = pols.get(int(p), 0) + int(n)
    return got


def verdict(flag, agent, pols):
    """What is wrong with one restore, by its host's flag, its agent line and its prefault threads' sampled policies
    ({} when the sampler saw none), or None."""
    idle = pols.get(SCHED_IDLE, 0)
    if not flag:
        if agent:
            return f"the host runs without the flag, yet the agent logged {agent}"
        return f"a prefault thread read SCHED_IDLE {idle} times with the flag off" if idle else None
    if not agent:
        return "the host runs with the flag, but the agent logged no prefault-sched-idle line for this restore"
    if agent[0] != "on" or agent[1] == 0:
        return f"a prefault thread read SCHED_IDLE {idle} times though the agent switched none ({agent})" if idle else None
    if pols and not idle:
        return (f"the agent switched {agent[1]} prefault thread(s) (end={agent[2]}), but every sample read "
                f"policy {sorted(pols)} ({sum(pols.values())} samples), never SCHED_IDLE")
    return None


@check("lifecycle.prefault_sched_idle", "lifecycle", kind="correctness", cost="heavy", serial=True)
def prefault_sched_idle(ctx):
    """BURST sandboxes at once: each restore's uffd-prefault threads read SCHED_IDLE where the host's agent runs with
    PT_PREFAULT_SCHED_IDLE=1 and switched them, and never where it does not."""
    hosts = g.target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the threads' policy is host-side")
    base = f"/tmp/giga-prefault-idle-{secrets.token_hex(6)}"
    flags = {}
    for host, key in hosts:
        out = g._ssh(host, key, start_cmd(base), 60).stdout
        flag = parse_flag(out)
        if flag is None:
            ctx.note(f"{host}: sampler not started (ssh or sudo refused: {(out or '').strip()[:120]!r})")
        else:
            flags[(host, key)] = flag
    if not flags:
        raise Skip("no host's sampler started (ssh or sudo refused)")
    agent, restored, samples = {}, {}, {}
    try:
        made = g.parallel(BURST, lambda i: ctx.create(metadata={"giga_prefault_idle": str(i)})[0])
        deadline = time.monotonic() + LINE_WAIT_S
        while True:
            for (host, key), flag in flags.items():
                out = g._ssh(host, key, journal_cmd(made), 60).stdout or ""
                if READ_OK not in out:
                    continue
                for sid in parse_restored(out):
                    restored[sid] = (host, key)
                agent.update(parse_agent(out))
            waiting = [s for s, h in restored.items() if flags[h] and s not in agent]
            if (restored and not waiting) or time.monotonic() >= deadline:
                break
            _sleep(2)
    finally:
        for (host, key) in flags:
            got = parse_samples(g._ssh(host, key, stop_cmd(base), 60).stdout)
            if got is None:
                ctx.note(f"{host}: the sampler's file was not read")
            else:
                samples[(host, key)] = got
    for sid in made:
        if sid not in restored:
            ctx.note(f"{sid} was not a restore (no restoreClone TOTAL line): not counted")
    bad, seen, idle_seen, on = [], 0, 0, 0
    for sid, h in sorted(restored.items()):
        if h not in samples:
            continue
        pols = samples[h].get(sid, {})
        seen += bool(pols)
        idle_seen += bool(pols.get(SCHED_IDLE))
        on += bool(flags[h])
        why = verdict(flags[h], agent.get(sid), pols)
        if why:
            bad.append(f"{sid} on {h[0]}: {why}")
    ctx.metric("prefault_idle_restores", len(restored))
    ctx.metric("prefault_idle_flag_on", on)
    ctx.metric("prefault_idle_threads_seen", seen)
    ctx.metric("prefault_idle_seen_idle", idle_seen)
    if bad:
        raise Fail("; ".join(bad[:3]))
    if not restored:
        raise Skip(f"none of {BURST} creates was a restore of a template capture")
    if not seen:
        raise Skip(f"{len(restored)} restores, but the sampler caught none of their prefault threads")
    if not on:
        ctx.note("no host runs with PT_PREFAULT_SCHED_IDLE (off, the default): every prefault thread at SCHED_OTHER")
    return {"restores": len(restored), "flag_on": on, "threads_seen": seen, "seen_idle": idle_seen}
