"""A burst's restores prefault their memory at SCHED_IDLE when the host asks, and at SCHED_OTHER, as before, when it does
not (host env PT_PREFAULT_SCHED_IDLE, off by default; hosts/host-agent prefault_sched_idle.go).

An on-demand restore returns while CH's uffd-prefault thread(s) still copy the snapshot in; in a burst they compete with
the vCPUs that decide time to ready (Prod OVH host, 2026-12-26: ~28% of a 100-burst's CPU). With the flag the agent
switches the restored CH's uffd-prefault and uffd-prefault-<n> threads to SCHED_IDLE as they appear, and no other
thread.

lifecycle.prefault_sched_idle starts a sampler on each of the target's hosts (root, bounded, stopped by the check) that
reads every 5 ms the scheduling policy (/proc/<pid>/task/<tid>/stat field 41) of every uffd-prefault* thread of every
cloud-hypervisor, and every 50 ms that of the other threads of a CH while it prefaults; the sandbox comes from the
CH's cgroup scope. It reads the agent's flag from the running agent's own environment, makes BURST browsers at once
(the load lane restores them from its browser template; its sandbox template boots cold), or sandboxes where browsers
cannot be had, and reads, per create, the agent's `[perf] <sid> prefault-sched-idle ...` line and whether it was a
restore. Per restore:
  - any thread of its CH that is not a prefault thread reading SCHED_IDLE fails;
  - a host whose agent runs with the flag and switched threads (`threads=N`, N >= 1): its prefault threads must read
    SCHED_IDLE (policy 5) in the samples (judged from MIN_SAMPLES samples on);
  - with the flag, a restore it did not switch (`threads=0`: none found, or "prefault done" first; or
    `off(recording the wake-up list)`): no sample at SCHED_IDLE;
  - with the flag, no line at all: the watch did not end (or never started) for a restore: fail;
  - a host without the flag (every host by default, the lane): no sample at SCHED_IDLE and no agent line.
A create that was not a restore must have no agent line. The check does not skip where the hosts can be read (a skip
fails the pre-prod gate's feature accounting): no restore, or no prefault thread caught by the sampler, passes with a
note once nothing was switched; hosts that are configured but cannot be read fail. Only a target with no host access
at all skips.
"""
import base64
import contextlib
import re
import secrets
import subprocess
import time

import gutil as g
from checks_browsers import browsers_on, failure_metric
from core import Fail, Skip, check

BURST = 4
SAMPLE_MAX_S = 120
LINE_WAIT_S = 20
SCHED_IDLE = 5
READ_OK = "__giga_prefault_idle_read__"
AGENT = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) prefault-sched-idle (?:threads=(\d+) window=\d+ms end=([a-z-]+)|(off\([^)]*\)))")
RESTORE = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
SAMPLE = re.compile(r"^PF (sbx_[0-9A-Za-z]+) (\d+) (\S+) ((?:\d+:\d+,?)+)$")
OTHER_IDLE = re.compile(r"^XI (sbx_[0-9A-Za-z]+) (\d+) (\S+) (\d+)$")
SID = re.compile(r"^sbx_[0-9A-Za-z]+$")
MIN_SAMPLES = 2
_sleep = time.sleep  # a seam for the offline run (test_lifecycle_prefault_sched_idle.py)

# The sampler: argv secs, out, stop [cmdline]. Every 50 ms the CH processes (by comm) and the sandbox each serves,
# from its cgroup (pt-vm-<sid>-<n>.scope; no cmdline read, which a CH wedged in its own exit would hold; "cmdline"
# reads --api-socket's directory instead, for the offline test). Every 5 ms each CH's thread list; a thread's name is
# read once (again while it still reads uffd-handler: a new thread carries its creator's name until it names itself),
# and the policy of each uffd-prefault* thread is read; every 50 ms, in a CH with a prefault thread, the policy of its
# other threads too. Ends at secs or when stop exists, and writes PF <sid> <tid> <comm> <policy>:<samples>,... per
# prefault thread and XI <sid> <tid> <comm> <samples> per other thread seen at SCHED_IDLE.
SAMPLER = r'''
import os, re, sys, time
secs, out, stop = float(sys.argv[1]), sys.argv[2], sys.argv[3]
by_cmdline = len(sys.argv) > 4 and sys.argv[4] == 'cmdline'
SCOPE = re.compile(r'/pt-vm-(sbx_[0-9A-Za-z]+)-\d+\.scope')
end, seen, other, chs, comms, last, lastx = time.time() + secs, {}, {}, {}, {}, 0.0, {}
def sid_of(pid):
    try:
        if not by_cmdline:
            m = SCOPE.search(open('/proc/%s/cgroup' % pid).read())
            return m.group(1) if m else None
        argv = open('/proc/%s/cmdline' % pid, 'rb').read().split(b'\0')
    except OSError:
        return None
    for i, a in enumerate(argv[:-1]):
        if a == b'--api-socket':
            parts = argv[i + 1].decode('utf-8', 'replace').split('/')
            return parts[-2] if len(parts) >= 2 and parts[-2].startswith('sbx_') else None
    return None
def is_pf(comm):
    return comm == 'uffd-prefault' or (comm.startswith('uffd-prefault-') and comm[14:].isdigit())
def policy(p, t):
    st = open('/proc/%s/task/%s/stat' % (p, t)).read()
    return int(st[st.rindex(')') + 2:].split()[38])
while time.time() < end and not os.path.exists(stop):
    now = time.time()
    if now - last >= 0.05:
        cur = {}
        for p in os.listdir('/proc'):
            if p.isdigit():
                try:
                    if open('/proc/%s/comm' % p).read().startswith('cloud-hyperviso'):
                        cur[p] = chs[p] if p in chs else sid_of(p)
                except OSError:
                    pass
        chs, last = cur, now
    for p, sid in chs.items():
        if not sid:
            continue
        try:
            tids = os.listdir('/proc/%s/task' % p)
        except OSError:
            continue
        pfs = []
        for t in tids:
            comm = comms.get((p, t))
            if comm is None or comm == 'uffd-handler':
                try:
                    comm = comms[(p, t)] = open('/proc/%s/task/%s/comm' % (p, t)).read().strip()
                except OSError:
                    continue
            if is_pf(comm):
                pfs.append((t, comm))
        for t, comm in pfs:
            try:
                pol = policy(p, t)
            except (OSError, ValueError, IndexError):
                continue
            e = seen.setdefault((sid, t), [comm, {}])
            e[1][pol] = e[1].get(pol, 0) + 1
        if pfs and now - lastx.get(p, 0.0) >= 0.05:
            lastx[p] = now
            for t in tids:
                comm = comms.get((p, t))
                if comm is None or is_pf(comm):
                    continue
                try:
                    if policy(p, t) == 5:
                        k = (sid, t, comm)
                        other[k] = other.get(k, 0) + 1
                except (OSError, ValueError, IndexError):
                    continue
    time.sleep(0.005)
with open(out + '.tmp', 'w') as f:
    for (sid, t), (comm, pols) in sorted(seen.items()):
        f.write('PF %s %s %s %s\n' % (sid, t, comm, ','.join('%d:%d' % kv for kv in sorted(pols.items()))))
    for (sid, t, comm), n in sorted(other.items()):
        f.write('XI %s %s %s %d\n' % (sid, t, comm, n))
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
    sids = [s for s in sids if SID.match(s)]  # they go into a root shell command
    if not sids:
        return f"echo {READ_OK}"
    pats = " ".join(f"-e {s}" for s in sids)
    return (f"echo {READ_OK}; sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat | "
            f"grep -F {pats} | grep -E 'prefault-sched-idle|restoreClone TOTAL='")


def stop_cmd(base):
    """Stop the sampler, wait for its file (bounded), print it, and remove what the check left."""
    return (f"sudo -n touch {base}.stop; for i in $(seq 1 50); do sudo -n test -e {base}.out && break; sleep 0.2; done; "
            f"echo {READ_OK}; sudo -n cat {base}.out 2>/dev/null; sudo -n rm -f {base}.py {base}.out {base}.stop")


def parse_flag(out):
    """The agent's flag from start_cmd's answer: True, False, or None when the host or its agent was not read."""
    words = (out or "").split()
    if READ_OK not in words or not {"FLAG=0", "FLAG=1"} & set(words):
        return None
    return "FLAG=1" in words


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
    """{sid: {policy: samples}} over the sid's prefault threads, or None when the sampler's file was not read. A
    thread of sid that is not a prefault thread and read SCHED_IDLE counts under the key ("other", comm)."""
    if "SAMPLER_DONE" not in (out or ""):
        return None
    got = {}
    for line in out.splitlines():
        x = OTHER_IDLE.match(line.strip())
        if x:
            got.setdefault(x.group(1), {})[("other", x.group(3))] = int(x.group(4))
            continue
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
    others = sorted(k[1] for k in pols if isinstance(k, tuple))
    if others:
        return f"threads that are not prefault threads read SCHED_IDLE: {others}"
    idle = pols.get(SCHED_IDLE, 0)
    if not flag:
        if agent:
            return f"the host runs without the flag, yet the agent logged {agent}"
        return f"a prefault thread read SCHED_IDLE {idle} times with the flag off" if idle else None
    if not agent:
        return "the host runs with the flag, but the agent logged no prefault-sched-idle line for this restore"
    if agent[0] != "on" or agent[1] == 0:
        return f"a prefault thread read SCHED_IDLE {idle} times though the agent switched none ({agent})" if idle else None
    if sum(pols.values()) >= MIN_SAMPLES and not idle:
        return (f"the agent switched {agent[1]} prefault thread(s) (end={agent[2]}), but every sample read "
                f"policy {sorted(pols)} ({sum(pols.values())} samples), never SCHED_IDLE")
    return None


def _run(ctx, host, key, cmd):
    """A host command's stdout; "" (noted) when ssh fails or times out, so one host never stops the others' cleanup."""
    try:
        return g._ssh(host, key, cmd, 60).stdout or ""
    except (subprocess.TimeoutExpired, OSError) as e:
        ctx.note(f"{host}: {type(e).__name__}: {str(e)[:120]}")
        return ""


def _burst(ctx, browsers):
    """BURST creates at once, as [(sandbox id, delete path or None)]: browsers, which the load lane restores from its
    browser template (its sandbox template boots cold); sandboxes where browsers cannot be had (noted)."""
    if not browsers:
        return [(sid, None) for sid in g.parallel(BURST, lambda i: ctx.create(metadata={"giga_prefault_idle": str(i)})[0])]

    def browser(i):
        ctx.reserve()
        code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-prefault-idle-{i}", "console_events": True},
                             timeout=240, retry_503=False)
        if code == 201 and isinstance(b, dict) and b.get("sandbox_id") and b.get("id"):
            return b["sandbox_id"], f"/v1/browsers/{b['id']}"
        return None, f"browser create -> {code}: {str(b)[:160]}"
    got = g.parallel(BURST, browser)
    made = [(sid, path) for sid, path in got if sid]
    if made:
        for sid, why in got:
            if not sid:
                ctx.note(why)
        return made
    ctx.note(f"no browser here ({got[0][1]}); a burst of sandboxes instead")
    return [(sid, None) for sid in g.parallel(BURST, lambda i: ctx.create(metadata={"giga_prefault_idle": str(i)})[0])]


@check("lifecycle.prefault_sched_idle", "lifecycle", kind="correctness", cost="heavy", serial=True)
def prefault_sched_idle(ctx):
    """BURST restores at once: each one's uffd-prefault threads read SCHED_IDLE where the host's agent runs with
    PT_PREFAULT_SCHED_IDLE=1 and switched them, and never where it does not. Judged on the lane in both states: it does
    not skip where the hosts can be read."""
    hosts = g.target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the threads' policy is host-side")
    with failure_metric(ctx), contextlib.ExitStack() as stack:
        browsers = True
        try:
            stack.enter_context(browsers_on(ctx))
        except Skip as e:
            browsers = False
            ctx.note(f"browsers not available here ({e}); a burst of sandboxes instead")
        return _judge(ctx, hosts, browsers)


def _judge(ctx, hosts, browsers):
    base = f"/tmp/giga-prefault-idle-{secrets.token_hex(6)}"
    flags, started = {}, []
    agent, restored, samples = {}, {}, {}
    made = []
    try:
        for host, key in hosts:
            out = _run(ctx, host, key, start_cmd(base))
            started.append((host, key))  # stopped and cleaned up below whatever it answered
            flag = parse_flag(out)
            if flag is None:
                ctx.note(f"{host}: sampler or agent not read (ssh, sudo or systemctl refused: {(out or '').strip()[:120]!r})")
            else:
                flags[(host, key)] = flag
        if not flags:
            raise Fail(f"none of the {len(hosts)} hosts could be read (ssh, sudo or systemctl refused): see the notes")
        made = _burst(ctx, browsers)
        sids = [sid for sid, _ in made]
        deadline = time.monotonic() + LINE_WAIT_S
        while True:
            for (host, key), flag in flags.items():
                out = _run(ctx, host, key, journal_cmd(sids))
                if READ_OK not in out:
                    continue
                for sid in parse_restored(out):
                    restored[sid] = (host, key)
                agent.update(parse_agent(out))
            waiting = [s for s, h in restored.items() if flags.get(h) and s not in agent]
            if (restored and not waiting) or time.monotonic() >= deadline:
                break
            _sleep(2)
    finally:
        for (host, key) in started:
            got = parse_samples(_run(ctx, host, key, stop_cmd(base)))
            if got is None:
                ctx.note(f"{host}: the sampler's file was not read")
            elif (host, key) in flags:
                samples[(host, key)] = got
        for _, path in made:
            if path:
                ctx.req("DELETE", path, timeout=120)
    sids = [sid for sid, _ in made]
    for sid in sids:
        if sid not in restored:
            ctx.note(f"{sid} was not a restore (no restoreClone TOTAL line): nothing to prefault")
    bad = []
    for sid in sids:  # a line for a create that was no restore, or a stray idle thread, is wrong either way
        if sid not in restored and sid in agent:
            bad.append(f"{sid}: the agent logged {agent[sid]} for a create that was not a restore")
    seen, idle_seen, on = 0, 0, 0
    for sid, h in sorted(restored.items()):
        if h not in samples:
            bad.append(f"{sid} on {h[0]}: its host's sampler file was not read")
            continue
        pols = samples[h].get(sid, {})
        seen += any(not isinstance(k, tuple) for k in pols)
        idle_seen += bool(pols.get(SCHED_IDLE))
        on += bool(flags.get(h))
        why = verdict(flags.get(h), agent.get(sid), pols)
        if why:
            bad.append(f"{sid} on {h[0]}: {why}")
    ctx.metric("prefault_idle_creates", len(sids))
    ctx.metric("prefault_idle_restores", len(restored))
    ctx.metric("prefault_idle_flag_on", on)
    ctx.metric("prefault_idle_threads_seen", seen)
    ctx.metric("prefault_idle_seen_idle", idle_seen)
    if bad:
        raise Fail("; ".join(bad[:3]))
    state = "on" if any(flags.values()) else "off"
    if not restored:
        ctx.note(f"none of {len(sids)} creates was a restore: no prefault ran, and the agent switched nothing (flag {state})")
    elif not seen:
        ctx.note(f"{len(restored)} restores, but the sampler caught none of their prefault threads (each prefault ended "
                 f"inside 5 ms of sampling, or ran none); the agent's lines agree (flag {state})")
    elif not on:
        ctx.note("no host runs with PT_PREFAULT_SCHED_IDLE (off, the default): every prefault thread at SCHED_OTHER")
    return {"creates": len(sids), "restores": len(restored), "flag_on": on, "threads_seen": seen, "seen_idle": idle_seen}
