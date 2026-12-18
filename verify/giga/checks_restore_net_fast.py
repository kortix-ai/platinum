"""A warm fork's network move with flags.restore_net_fast_verify on (hosts/host-agent restore_net_fast.go).

restoreClone's net= runs from the clone's TAP joining the bridge until the guest answers on its new address (the IP
verify) and its link has settled (the settle wait). With the flag on, the verify asks for the new address itself (an
ARP request on the clone's TAP every 2-10 ms while its dial waits) instead of waiting for the kernel's next request,
and the settle starts at the reconfigure, in the guest, waiting there for the new address. What both protect must
hold as before: the sandbox answers on the address its host routes, and it is handed out with its link settled (eth0
up and, with IPv6 on, holding its link-local address).

sandbox.restore_net_fast_verify (heavy, serial, the operator key): the flag on (SETTLE_S for the config and the next
heartbeat), ROUNDS creates of the target's template. Every create that was a warm fork must have logged its net-fast
line (how its verify passed: dial or neigh; which settle held it: early or after), must have probed if its verify
waited PROBE_AFTER_MS or more, must hold on eth0 the newIp its host routes, and, in its first command, must have eth0
up with its link-local address when IPv6 is on (a sanity read: by then even a skipped settle has usually finished). At
least one restore's settle must have run early and seen the move complete (settle=early(saw=true ...)): with every
settle falling back to after the verify the flag would change nothing. Metrics: net= and the verify's time per
restore. When none of the ROUNDS creates was a warm fork (the load lane's template cold-boots at the lane's shape: no
capture is baked there), ROUNDS browsers take their place: a browser is a warm fork of the browser template's
capture, which is where the lane's restores come from. Only journal lines from after the flag's settle count, so a
browser a warm pool restored before it is noted, not judged. Without host access, or when no create and no browser
was a restore: Skip (the line is what tells on from off).
The flag's old value is put back (true again, else its stored row removed); for the check's ~1-2 minutes every warm
fork on the target takes the flag's value.
"""
import os
import re
import shlex
import time

import gutil as g
from checks_browsers import _create_running, browsers_on
from core import Fail, Skip, check, request_pause

FLAG = "flags.restore_net_fast_verify"
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node; hosts read it every 5 s
ROUNDS = 4
PROBE_AFTER_MS = 20  # the first probe goes out 2 ms into the verify, the next 4 ms later
READ_OK = "__journal_read__"
TOTAL = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone TOTAL=(\d+)ms .* net=(\d+)ms .*newIp=([0-9.]+)")
FAST = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone net-fast verify=(\d+)ms how=(\w+) dials=(\d+) probes=(\d+) "
                  r"resends=(\d+) settle=(early|after)\((saw=(true|false)[^)]*)\)")
# eth0's state as the first command sees it: operstate, IPv6 off (1/0), link-local present (1/0), the IPv4 address.
PROBE = ("s=$(cat /sys/class/net/eth0/operstate 2>/dev/null); d=$(cat /proc/sys/net/ipv6/conf/eth0/disable_ipv6 "
         "2>/dev/null || echo 1); l=0; grep -qE '^fe80[0-9a-f]* .* eth0$' /proc/net/if_inet6 2>/dev/null && l=1; "
         "echo \"oper=$s v6off=$d ll=$l\"")
# The IPv4 addresses the guest holds, one per line: eth0's from `ip` where the image has it, else every local address
# in the kernel's table but loopback (a browser image may ship without iproute2; its guest has eth0 and lo only).
ADDR = ("if command -v ip >/dev/null 2>&1; then ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1; "
        "else awk '/32 host LOCAL/ {print a} {a=$2}' /proc/net/fib_trie | grep -v '^127\\.' | sort -u; fi")


def parse_host(out, sid):
    """{'restore': (net ms, newIp) or None, 'fast': {...} or None} for sid from its host's journal lines."""
    got = {"restore": None, "fast": None}
    for line in (out or "").splitlines():
        m = TOTAL.search(line)
        if m and m.group(1) == sid:
            got["restore"] = (int(m.group(3)), m.group(4))
        m = FAST.search(line)
        if m and m.group(1) == sid:
            got["fast"] = {"verify_ms": int(m.group(2)), "how": m.group(3), "dials": int(m.group(4)),
                           "probes": int(m.group(5)), "resends": int(m.group(6)), "settle": m.group(7),
                           "saw": m.group(9) == "true", "seen": m.group(8)}
    return got


def parse_probe(out):
    """{'oper', 'v6off', 'll'} from PROBE's output."""
    d = dict(kv.split("=", 1) for kv in (out or "").split() if "=" in kv)
    return {"oper": d.get("oper", ""), "v6off": d.get("v6off", "1"), "ll": d.get("ll", "0")}


def verdict(host, eth0_ips, link):
    """What is wrong with one warm fork's move, or None. eth0_ips: the IPv4 addresses ADDR read (a str, one per
    line, or a list)."""
    ips = eth0_ips.split() if isinstance(eth0_ips, str) else list(eth0_ips)
    if host["fast"] is None:
        return "its host-agent logged no net-fast line (the flag off on its host, or an agent without restore_net_fast.go?)"
    if host["fast"]["how"] not in ("dial", "neigh"):
        return f"its verify passed by {host['fast']['how']!r}"
    if host["fast"]["verify_ms"] >= PROBE_AFTER_MS and host["fast"]["probes"] == 0:
        return f"its verify waited {host['fast']['verify_ms']} ms without one ARP probe (no packet socket on its host?)"
    net_ms, routed = host["restore"]
    if routed not in ips:
        return f"eth0 holds {', '.join(ips) or 'no IPv4 address'} but the host routes {routed}"
    if link["oper"] not in ("up", "unknown"):
        return f"eth0 was {link['oper'] or 'unreadable'} at its first command (the settle should have waited)"
    if link["v6off"] == "0" and link["ll"] != "1":
        return "eth0 had no link-local IPv6 address at its first command (the settle should have waited)"
    return None


def _flag(ctx, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204) or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _put_back(ctx, key, old):
    """The flag as it was: true again, else back to its code default (off) with no stored row."""
    if old is True:
        _flag(ctx, key, True)
        return
    code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", None, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204):
        raise Fail(f"DELETE /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


def _host_lines(ctx, sid, since):
    """sid's restoreClone lines from its host's agent journal since `since` (epoch s); Skip when it could not be
    read."""
    pat = shlex.quote(f"{sid} restoreClone ")
    out = g.host_ssh(f"J=$(sudo -n journalctl -u platinum-host-agent --since @{int(since)} --no-pager -o cat) && "
                     f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -F {pat} || true", timeout=60, ctx=ctx, sid=sid) or ""
    if READ_OK not in out:
        raise Skip(f"{sid}'s host-agent journal was not read (ssh or sudo refused: {out.strip()[:120]!r})")
    return out


def _judge(ctx, sid, since, seen):
    """1 when sid was a warm fork whose move held (its metrics recorded, its move appended to seen), 0 when it was
    not a warm fork; Fail when the move went wrong."""
    out, _, _ = ctx.exec(sid, ["sh", "-c", PROBE])
    link = parse_probe(out)
    ip, _, _ = ctx.exec(sid, ["sh", "-c", ADDR])
    host = parse_host(_host_lines(ctx, sid, since), sid)
    if host["restore"] is None:
        ctx.note(f"{sid} was not a warm fork (no restoreClone TOTAL line since the flag's settle)")
        return 0
    bad = verdict(host, ip, link)
    if bad:
        raise Fail(f"{sid}: {bad}")
    ctx.time("restore_net", host["restore"][0])
    ctx.time("restore_net_verify", host["fast"]["verify_ms"])
    seen.append({**host["fast"], "net_ms": host["restore"][0]})
    return 1


@check("sandbox.restore_net_fast_verify", "sandbox", kind="correctness", cost="heavy", serial=True)
def sandbox_restore_net_fast_verify(ctx):
    """flags.restore_net_fast_verify on: every warm fork logs how its probed verify passed and which settle held it,
    holds the address its host routes, and has its link settled at its first command. The flag's old value is put
    back."""
    key = _admin(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file): {FLAG} is global and off by default")
    old = _flag(ctx, key, True)
    ctx.metric("flag_old", old if isinstance(old, bool) else "unset")
    restores, seen, via = 0, [], "sandbox"
    try:
        request_pause(ctx, SETTLE_S)
        since = time.time() - 2  # past the settle: every host runs with the flag on from here
        for _ in range(ROUNDS):
            sid, _ = ctx.create()
            restores += _judge(ctx, sid, since, seen)
        if not restores:
            via = "browser"
            ctx.note(f"none of the {ROUNDS} creates of {ctx.t.template} was a warm fork: {ROUNDS} browsers instead "
                     "(each a warm fork of the browser template's capture)")
            for s in list(ctx.sandboxes):  # the cold ones prove nothing; their room is the browsers'
                ctx.delete(s)
            with browsers_on(ctx):
                for _ in range(ROUNDS):
                    bid, sid, _ = _create_running(ctx)
                    try:
                        restores += _judge(ctx, sid, since, seen)
                    finally:
                        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    finally:
        with ctx.cleanup_phase():
            try:  # first: a teardown past the cleanup budget must not leave a global flag on
                _put_back(ctx, key, old)
            except Exception as e:  # noqa: BLE001 - Fail, or the cleanup budget's Incomplete
                ctx.note(f"{FLAG} was not put back ({e}); set it by hand")
            for s in list(ctx.sandboxes):
                ctx.delete(s)
    ctx.metric("via", via)
    if not restores:
        raise Skip(f"none of the {ROUNDS} creates and none of the {ROUNDS} browsers was a warm fork (no restoreClone "
                   "TOTAL line since the flag's settle): the flag applies to restores only")
    if not any(m["settle"] == "early" and m["saw"] for m in seen):
        why = [f"{m['settle']}({m['seen']}) resends={m['resends']}" for m in seen]
        raise Fail(f"no restore's settle ran early on a complete move: every one fell back to the settle after the "
                   f"verify ({why}; a host-side retry of the first send also forces it), so the flag changed nothing")
    return {"restores": restores, "via": via, "moves": seen}
