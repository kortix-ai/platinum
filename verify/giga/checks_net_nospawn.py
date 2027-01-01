"""A burst's TAPs with and without helper processes (hosts/host-agent net_nospawn.go, PT_NET_NOSPAWN).

With PT_NET_NOSPAWN=1 on a host the agent makes each sandbox's TAP, brings it up, joins it to the bridge, reads the
IP verify's neighbour entry and deletes the TAP with netlink requests of its own, where it ran `ip` for each, and it
stops networkd-dispatcher (whose only hook is chrony's), which ran networkctl and chronyc for every TAP. A native
step that fails runs the command instead and logs it. Off (the lane's hosts), every step is the `ip` command it
always was. The check judges both and never skips on the flag:

  - a burst of creates comes up, every guest reaches the internet, and every delete is accepted;
  - where the hosts can be read, while the guests run: each guest's TAP (found by the guest's MAC in pt-br0's
    forwarding table) is a persistent TAP, up, and a forwarding port of pt-br0, as either path makes it;
  - after the deletes, from the agents' own per-minute counts: with the flag, no restore/boot/delete step started
    a process, none fell back, and the TAPs were made natively; without it, the TAPs were made by `ip` and no
    TAP, delete or neighbour step ran natively (off is off).

Without host access (Dev from a box without host keys) the burst alone is the check.
"""
from __future__ import annotations

import re
import time

import gutil as g
from core import Fail, check

BURST = 8

# A TCP connect to port 443 of three public resolvers, the first that answers wins: no DNS, so a resolver hiccup
# cannot fail it, and three independent anycast addresses all refusing at once is the guest's network, not theirs.
REACH = ("for ip in 1.1.1.1 8.8.8.8 9.9.9.9; do "
         "if command -v bash >/dev/null 2>&1; then "
         "timeout 5 bash -c \"exec 3<>/dev/tcp/$ip/443\" 2>/dev/null && { echo REACH $ip; exit 0; }; "
         "elif command -v python3 >/dev/null 2>&1; then "
         "python3 -c 'import socket,sys; socket.create_connection((sys.argv[1], 443), 5)' $ip 2>/dev/null "
         "&& { echo REACH $ip; exit 0; }; "
         "else echo NOTOOL; exit 0; fi; done; echo NONE")

# The guest's MAC first (its TAP is found by it on the host), then REACH.
MAC_AND_REACH = "echo MAC $(cat /sys/class/net/eth0/address 2>/dev/null); " + REACH

HOST_OK = "__giga_nospawn_host_read__"
_MAC = re.compile(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}")
IFF_UP, IFF_TAP, IFF_PERSIST = 0x1, 0x2, 0x800
BR_STATE_FORWARDING = "3"
# The lines net_nospawn.go (at most once a minute per step) and restore_attach_fast.go log when a native step fails
# and its command runs instead, and the minute's count of helper processes.
FALLBACK_LINES = ("PT_NET_NOSPAWN=1: native", "native bridge join failed")
HELPERS_LINE = "[perf] net-helpers 60s"
# The steps a restore and a delete take; fairtc is the fair-share-off IFB scan's minute tick, not theirs.
BURST_STEPS = ("tap", "join", "del", "neigh")


def host_cmd(since):
    """What the host says: the agent process's own environment (PT_NET_NOSPAWN as the running agent has it), the
    fallback lines and the helper-count lines since `since` (epoch s), and networkd-dispatcher's state."""
    j = f"sudo -n journalctl -u platinum-host-agent --since @{int(since)} --no-pager -o cat"
    return ("PID=$(systemctl show -p MainPID --value platinum-host-agent) && sudo -n true && "
            f"echo {HOST_OK}; "
            "echo AGENT_UP_S=$(ps -o etimes= -p $PID 2>/dev/null | tr -d ' '); "
            "sudo -n cat /proc/$PID/environ 2>/dev/null | tr '\\0' '\\n' | grep -qx 'PT_NET_NOSPAWN=1' && echo NOSPAWN_ON; "
            f"echo FALLBACKS=$({j} | grep -cF {' '.join(f'-e {chr(39)}{x}{chr(39)}' for x in FALLBACK_LINES)}); "
            f"{j} | grep -F '{HELPERS_LINE}' | tail -n 20; "
            "echo DISPATCHER=$(systemctl is-active networkd-dispatcher 2>/dev/null)")


def ports_cmd(macs):
    """One PORT line per guest MAC: the pt-br0 port its frames were learned on, that device's tun_flags and
    flags, and its bridge port state ("PORT <mac> -" when pt-br0 has not learned it). Only well-formed MACs go
    into the command."""
    ms = " ".join(m for m in macs if _MAC.fullmatch(m))
    return (f"sudo -n true && command -v bridge >/dev/null && echo {HOST_OK}; for m in {ms}; do "
            "d=$(bridge fdb show br pt-br0 2>/dev/null | awk -v m=\"$m\" '$1==m && $2==\"dev\" {print $3; exit}'); "
            "if [ -n \"$d\" ]; then echo PORT $m $d $(cat /sys/class/net/$d/tun_flags 2>/dev/null || echo -) "
            "$(cat /sys/class/net/$d/flags 2>/dev/null || echo -) $(cat /sys/class/net/$d/brport/state 2>/dev/null || echo -); "
            "else echo PORT $m -; fi; done")


def judge_ports(out, macs):
    """(found, problems) for the guests' TAPs from ports_cmd's answer, or None when the host was not read. A
    TAP must be a persistent TAP (tun_flags IFF_TAP|IFF_PERSIST), up, and a forwarding port of pt-br0."""
    if HOST_OK not in out:
        return None
    found, problems = 0, []
    seen = {}
    for line in out.splitlines():
        f = line.split()
        if len(f) >= 3 and f[0] == "PORT":
            seen[f[1]] = f[2:]
    for m in macs:
        f = seen.get(m)
        if not f or f[0] == "-":
            continue
        found += 1
        dev = f[0]
        try:
            tun, flags = int(f[1], 16), int(f[2], 16)
        except (IndexError, ValueError):
            problems.append(f"{dev}: unreadable ({' '.join(f[1:])})")
            continue
        state = f[3] if len(f) > 3 else "-"
        if not dev.startswith("pt-"):
            problems.append(f"{m} is on {dev}, not a guest TAP")
        if tun & (IFF_TAP | IFF_PERSIST) != IFF_TAP | IFF_PERSIST:
            problems.append(f"{dev}: tun_flags {f[1]} (want a persistent TAP)")
        if not flags & IFF_UP:
            problems.append(f"{dev}: down (flags {f[2]})")
        if state != BR_STATE_FORWARDING:
            problems.append(f"{dev}: bridge port state {state} (want 3, forwarding)")
    return found, problems


_STEP = re.compile(r"\b(tap|join|del|neigh|fairtc)=(\d+)/(\d+)/(\d+)")


def parse_host(out):
    """host_cmd's answer: {"on", "fallbacks", "spawned", "native", "dispatcher"}; spawned and native are summed
    over the helper-count lines, per step. None when the host was not read."""
    if HOST_OK not in out:
        return None
    st = {"on": "NOSPAWN_ON" in out.split(), "fallbacks": 0, "spawned": {}, "native": {}, "dispatcher": "", "up_s": None}
    for line in out.splitlines():
        if line.startswith("AGENT_UP_S="):
            try:
                st["up_s"] = int(line.split("=", 1)[1].strip())
            except ValueError:
                pass
        if line.startswith("FALLBACKS="):
            try:
                st["fallbacks"] = int(line.split("=", 1)[1].strip() or 0)
            except ValueError:
                st["fallbacks"] = 0
        elif line.startswith("DISPATCHER="):
            st["dispatcher"] = line.split("=", 1)[1].strip()
        elif HELPERS_LINE in line:
            for step, spawned, native, _ in _STEP.findall(line):
                st["spawned"][step] = st["spawned"].get(step, 0) + int(spawned)
                st["native"][step] = st["native"].get(step, 0) + int(native)
    return st


def judge_host(st, taps=0):
    """Metrics from one read host that held `taps` of the burst's sandboxes.

    With the flag: Fail when a native step fell back, or when a restore's, boot's or delete's step still started a
    process (the guests work either way, but the host then spawns what the flag exists to stop). Without it: Fail
    when a TAP, delete or neighbour step ran natively (off must be the old path; a restore's join may be native
    under flags.restore_attach_fast). Either way the burst's TAPs must have been counted on the path the flag picks
    (at least one: a create served from a warm pool made its TAP before the burst)."""
    spawned = sum(st["spawned"].get(k, 0) for k in BURST_STEPS)
    native = sum(st["native"].get(k, 0) for k in BURST_STEPS)
    m = {"nospawn_on": st["on"], "native_fallbacks": st["fallbacks"], "helper_spawned": spawned,
         "helper_native": native, "networkd_dispatcher": st["dispatcher"] or "unknown"}
    if st["on"]:
        if st["fallbacks"]:
            raise Fail(f"PT_NET_NOSPAWN=1 but {st['fallbacks']} native network step(s) fell back to their command")
        if spawned:
            raise Fail(f"PT_NET_NOSPAWN=1 but the burst's network steps started {spawned} ip process(es): {st['spawned']}")
        if taps and not st["native"].get("tap", 0):
            raise Fail(f"PT_NET_NOSPAWN=1 but no TAP was made natively for the burst's {taps} sandbox(es) here")
    else:
        off_native = {k: st["native"].get(k, 0) for k in ("tap", "del", "neigh") if st["native"].get(k, 0)}
        if off_native:
            raise Fail(f"PT_NET_NOSPAWN is off but network steps ran natively: {off_native}")
        if taps and not st["spawned"].get("tap", 0):
            raise Fail(f"PT_NET_NOSPAWN is off but no TAP was made by ip for the burst's {taps} sandbox(es) here")
    return m


def reach_verdict(out):
    """'ok', 'untested' (no bash or python3 in the guest) or 'none' from REACH's output."""
    if "REACH " in out:
        return "ok"
    if "NOTOOL" in out:
        return "untested"
    return "none"


@check("network.restore_burst_nospawn", "network", kind="correctness", cost="heavy", serial=True)
def restore_burst_nospawn(ctx):
    """BURST sandboxes created at once all boot, each guest opens a TCP connection to the internet (one retry each,
    noted), and every delete is accepted. Where the hosts can be read, with the flag on or off: each guest's TAP is
    a persistent TAP, up, forwarding on pt-br0 (judge_ports), and the agents' counts match the path the flag picks
    (judge_host); recorded: the flag per host, fallbacks, helper processes and native requests, and
    networkd-dispatcher's state. Never skips: without host access the burst is the whole check."""
    since = time.time() - 60  # the host's clock: a minute's margin for skew

    def one(i):
        t0 = time.monotonic()
        try:
            sid = ctx.create(metadata={"giga_nospawn_burst": str(i)})[0]
        except Fail as e:
            return None, str(e)[:200], 0
        return sid, None, round((time.monotonic() - t0) * 1000)

    res = g.parallel(BURST, one)
    failed = [why for sid, why, _ in res if sid is None]
    if failed:
        raise Fail(f"{len(failed)} of {BURST} creates at once failed: {failed[:2]}")
    ms = sorted(m for _, _, m in res)
    ctx.metric("nospawn_burst_n", BURST)
    ctx.metric("nospawn_burst_create_p50_ms", ms[len(ms) // 2])
    ctx.metric("nospawn_burst_create_max_ms", ms[-1])
    sids = [sid for sid, _, _ in res]

    def reach(sid):
        out = ctx.exec(sid, ["sh", "-c", MAC_AND_REACH], timeout_ms=40000, check_rc=False)[0]
        mac = next((ln.split()[1].lower() for ln in out.splitlines() if ln.startswith("MAC ") and len(ln.split()) == 2), "")
        v = reach_verdict(out)
        if v == "none":
            ctx.note(f"{sid}: no public address answered on 443; once more")
            v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        return sid, v, mac

    verdicts = g.parallel(BURST, lambda i: reach(sids[i]))
    macs = {sid: mac for sid, _, mac in verdicts}
    dead = [sid for sid, v, _ in verdicts if v == "none"]
    untested = [sid for sid, v, _ in verdicts if v == "untested"]
    ctx.metric("nospawn_burst_reached", BURST - len(dead) - len(untested))
    if untested:
        ctx.note(f"{len(untested)} guests have neither bash nor python3: their network was not tried")
    if dead:
        raise Fail(f"{len(dead)} of {BURST} guests restored in one burst cannot reach the internet: {dead[:3]}")

    # The hosts, found while the sandboxes still exist (sandbox_host finds a sandbox by its VM directory), and
    # each guest's TAP read there. No host access (a Skip from gutil) leaves hosts empty: never a Skip here.
    hosts, keys = {}, {}
    for sid in sids:
        try:
            host, key = g.sandbox_host(ctx, sid)
        except Exception:
            continue
        hosts.setdefault(host, []).append(sid)
        keys[host] = key
    ports_found, ports_bad = 0, []
    for host, hs in hosts.items():
        want = [macs[s] for s in hs if macs.get(s)]
        try:
            out = g._ssh(host, keys[host], ports_cmd(want), 60).stdout or ""
        except Exception as e:
            ctx.note(f"{host} ports not read: {str(e)[:120]}")
            continue
        r = judge_ports(out, want)
        if r is None:
            ctx.note(f"{host} ports not read: {out.strip()[:120]!r}")
            continue
        found, problems = r
        ports_found += found
        ports_bad += [f"{host}: {p}" for p in problems]
        if want and not found:
            ports_bad.append(f"{host}: none of its {len(want)} guests' MACs is on a pt-br0 port")
    if hosts:
        ctx.metric("nospawn_ports_checked", ports_found)
    if ports_bad:
        raise Fail(f"guest TAPs not as either path makes them: {ports_bad[:4]}")

    codes = g.parallel(BURST, lambda i: ctx.delete(sids[i]))
    refused = [c for c in codes if c not in (200, 202, 204, 404)]
    if refused:
        raise Fail(f"{len(refused)} of {BURST} deletes refused: {refused[:3]}")

    ctx.metric("nospawn_burst_hosts", len(hosts))
    if not hosts:  # no host access: the burst is the whole check
        ctx.metric("nospawn_hosts_on", "unread")
        return
    # The minute's helper-count line needs its minute.
    time.sleep(65)
    read = []
    for host, hs in hosts.items():
        try:
            # By the host itself: the sandboxes, and their VM directories, are gone by now.
            out = g._ssh(host, keys[host], host_cmd(since), 60).stdout or ""
        except Exception as e:  # Skip (no host access) or ssh trouble: the burst is still judged
            ctx.note(f"{host} not read: {str(e)[:120]}")
            continue
        st = parse_host(out)
        if st is None:
            ctx.note(f"{host} not read: {out.strip()[:120]!r}")
            continue
        if st["up_s"] is not None and st["up_s"] < time.time() - since:
            # The agent restarted after the burst began: its counts start over, so they are not the burst's.
            ctx.note(f"{host}: agent up {st['up_s']} s, restarted during the burst; its counts not judged")
            continue
        read.append(judge_host(st, len(hs)))
    if not read:
        ctx.metric("nospawn_hosts_on", "unread")
        return
    ctx.metric("nospawn_hosts_on", sum(1 for m in read if m["nospawn_on"]))
    ctx.metric("nospawn_native_fallbacks", sum(m["native_fallbacks"] for m in read))
    ctx.metric("nospawn_helper_spawned", sum(m["helper_spawned"] for m in read))
    ctx.metric("nospawn_helper_native", sum(m["helper_native"] for m in read))
    ctx.metric("nospawn_networkd_dispatcher", ",".join(sorted({m["networkd_dispatcher"] for m in read})))
