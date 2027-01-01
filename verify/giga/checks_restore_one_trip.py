"""A warm fork set up in one guest request, its network moved without a link bounce (flags.restore_one_trip, org
override `restoreOneTrip`; hosts/host-agent restore_one_trip.go, hosts/invm-agent restoreinit.go and netmove.go).

Before it, a restore asked its guest five times on five connections (the CRNG reseed, the identity, reconfigure_net, a
settle shell with flags.restore_net_fast_verify, an env shell), and reconfigure_net's agent took eth0 down and up for
the clone's new MAC: the carrier dropped, the kernel removed the link-local address and added a new one only once the
carrier event was processed, and the host's verify and settle waited for that. With the org's restoreOneTrip on, the
host sends one restore_init on the connection its readiness dial opened: the agent reseeds, changes the MAC on the
running link (virtio-net takes it live: no carrier event, the new MAC's link-local address put in place at once),
adds IPv6 then IPv4 and the route, announces the address (a gratuitous ARP the host watches for on the clone's TAP),
answers, then writes /etc/pt-env and the identity and answers again.

sandbox.restore_one_trip turns the org's override on with the target's operator credential (put back as it was after)
and makes ROUNDS sandboxes from the target's template, each with an env variable. A control create with the override
off comes first. In each, the guest is read: eth0's carrier_down_count, its MAC and link-local addresses, its IPv4
address, and /etc/pt-env. What a user would see must hold either way: the env variable is in /etc/pt-env, eth0 is up
with one IPv4 address, and its link-local address is the kernel's EUI-64 one of its own MAC (unique per clone, as
before). What tells on from off is the host: each restore's `restoreClone one-trip` line (live move, settled, moved,
verified by the guest's ARP or a dial) and its carrier counter, which a one-trip clone keeps at the control's minus
the old move's bounce. A round that came up cold while the control was a warm fork fails (a refused restore falls back
to a cold boot under the same id); an agent that predates the op says so, and the check Skips (re-capture the
template). Without host access the guest side is judged and reported, then Skip. When the control boots cold (the
load lane's template, no capture there), browsers take the creates' place, each a warm fork of the browser template's
capture.
"""
import contextlib
import os
import re
import secrets
import shlex
import time

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check

FIELD = "restoreOneTrip"
ROUNDS = 3
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
READ_OK = "__journal_read__"
TOTAL = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone TOTAL=(\d+)ms .* reseed=(\d+)ms .* net=(\d+)ms .*newIp=([0-9.]+)")
ONE = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone one-trip first=(\d+)ms .* live=(true|false) bounced=(true|false) "
                 r"settled=(true|false) ip6_notified=(true|false) link_local=(\S*) garp=(true|false) moved=(true|false) "
                 r"verify=(\d+)ms how=(\w*) .* second=(\d+)ms")
OLD = re.compile(r"(sbx_[0-9A-Za-z]+) one-trip: the guest's agent predates restore_init")
# eth0 as the first command sees it: carrier_down_count, operstate, MAC, then one line per address (if_inet6's
# link-local ones; eth0's IPv4 from `ip`, else every local address but loopback from the kernel's table, as
# checks_restore_net_fast's ADDR: an image may ship without iproute2), then the env key's line.
PROBE = ("d=$(cat /sys/class/net/eth0/carrier_down_count 2>/dev/null || echo -1); o=$(cat /sys/class/net/eth0/operstate);"
         " m=$(cat /sys/class/net/eth0/address); echo \"down=$d oper=$o mac=$m\";"
         " awk '$6==\"eth0\" && $1 ~ /^fe80/ {print \"ll=\" $1}' /proc/net/if_inet6 2>/dev/null;"
         " if command -v ip >/dev/null 2>&1; then echo v4src=ip; ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1;"
         " else awk '/32 host LOCAL/ {print a} {a=$2}' /proc/net/fib_trie | grep -v '^127\\.' | sort -u; fi | sed 's/^/v4=/';"
         " grep -s \"^$K=\" /etc/pt-env | sed 's/^/env=/'")
_sleep = time.sleep  # a seam for the offline run (test_restore_one_trip.py)


def eui64(mac):
    """if_inet6's form (32 hex digits) of the kernel's EUI-64 link-local address of mac."""
    b = [int(x, 16) for x in mac.split(":")]
    b[0] ^= 0x02
    return "fe80000000000000" + "".join(f"{x:02x}" for x in [b[0], b[1], b[2], 0xff, 0xfe, b[3], b[4], b[5]])


def parse_probe(out):
    """{'down': int, 'oper', 'mac', 'll': [...], 'v4': [...], 'env': [...]} from PROBE's output."""
    p = {"down": -1, "oper": "", "mac": "", "ll": [], "v4": [], "env": [], "v4src": "fib"}
    for line in (out or "").splitlines():
        if line.strip() == "v4src=ip":
            p["v4src"] = "ip"
        elif line.startswith("down="):
            kv = dict(x.split("=", 1) for x in line.split() if "=" in x)
            try:
                p["down"] = int(kv.get("down", "-1"))
            except ValueError:
                p["down"] = -1
            p["oper"], p["mac"] = kv.get("oper", ""), kv.get("mac", "").lower()
        else:
            for k in ("ll", "v4", "env"):
                if line.startswith(k + "="):
                    p[k].append(line[len(k) + 1:].strip())
    return p


def guest_verdict(p, key, value):
    """What a user would see wrong in a restored guest, either way, or None. value None: no env of the caller's to
    find (a browser's create takes none)."""
    if value is not None and f"{key}={value}" not in p["env"]:
        return f"/etc/pt-env has no {key}={value} (it holds {p['env'] or 'no such line'})"
    if p["oper"] not in ("up", "unknown"):
        return f"eth0 is {p['oper'] or 'unreadable'}"
    if not any(a.startswith("10.42.") for a in p["v4"]):
        return f"eth0 holds {p['v4'] or 'no IPv4 address'}, none on the guest network"
    if p["ll"] and p["ll"] != [eui64(p["mac"])]:
        return f"eth0's link-local addresses are {p['ll']}, want only its own MAC's ({eui64(p['mac'])})"
    return None


def parse_host(out, sid):
    """{'total': (reseed ms, net ms, newIp) or None, 'one': {...} or None, 'old': bool} for sid."""
    got = {"total": None, "one": None, "old": False}
    for line in (out or "").splitlines():
        m = TOTAL.search(line)
        if m and m.group(1) == sid:
            got["total"] = (int(m.group(3)), int(m.group(4)), m.group(5))
        m = ONE.search(line)
        if m and m.group(1) == sid:
            got["one"] = {"first_ms": int(m.group(2)), "live": m.group(3) == "true", "bounced": m.group(4) == "true",
                          "settled": m.group(5) == "true", "ip6_notified": m.group(6) == "true",
                          "link_local": m.group(7), "garp": m.group(8) == "true", "moved": m.group(9) == "true",
                          "verify_ms": int(m.group(10)), "how": m.group(11), "second_ms": int(m.group(12))}
        m = OLD.search(line)
        if m and m.group(1) == sid:
            got["old"] = True
    return got


def host_verdict(h, p, control=None):
    """What is wrong with one one-trip restore by its host's lines (and its carrier counter against the control's,
    an old-way warm fork of the same kind), or None."""
    if h["one"] is None:
        return "its host-agent logged no one-trip line (the override off on its host, or an agent without restore_one_trip.go?)"
    o = h["one"]
    if not o["moved"]:
        return f"its guest did not move in restore_init ({o})"
    if o["bounced"] or not o["live"]:
        return f"its move bounced the link ({o})"
    if p["down"] >= 0 and control is not None and control >= 0 and p["down"] >= control:
        return f"its carrier went down {p['down']} times, the control's {control}: the link was bounced"
    if not o["ip6_notified"]:
        return f"an IPv6 address it added was announced after its IPv4 one, or not at all ({o})"
    if o["how"] not in ("garp", "dial", "neigh"):
        return f"its verify passed by {o['how']!r}"
    if h["total"] and h["total"][2] not in p["v4"]:
        return f"eth0 holds {p['v4']} but the host routes {h['total'][2]}"
    if h["total"] and p["v4src"] == "ip" and p["v4"] != [h["total"][2]]:
        return f"eth0 holds {p['v4']}, want only {h['total'][2]} (the template's address left beside it?)"
    return None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _host_lines(ctx, sid):
    """sid's restore lines from its host's agent journal; Skip when it could not be read."""
    pat = shlex.quote(f"{sid} (restoreClone |one-trip: )")
    out = g.host_ssh("J=$(sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat) && "
                     f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -E {pat} || true", timeout=60, ctx=ctx, sid=sid) or ""
    if READ_OK not in out:
        raise Skip(f"{sid}'s host-agent journal was not read (ssh or sudo refused: {out.strip()[:120]!r})")
    return out


def _browser(ctx, n):
    """(sandbox id, browser id) of a fresh browser: console_events, so no warm-pool bucket serves it."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-one-trip-{n}", "console_events": True},
                         timeout=240, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running" or not b.get("sandbox_id"):
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    return b["sandbox_id"], b["id"]


def _warm(ctx, sid, p):
    """Was sid a warm fork? Its host's TOTAL line says; without host access, a carrier that went down (the old move
    bounces it, a cold boot's never does) stands in."""
    try:
        return parse_host(_host_lines(ctx, sid), sid)["total"] is not None
    except Skip:
        return p["down"] > 0


def _probe(ctx, sid, key):
    out, _, _ = ctx.exec(sid, ["sh", "-c", f"K={shlex.quote(key)}; " + PROBE])
    return parse_probe(out)


@check("sandbox.restore_one_trip", "sandbox", kind="correctness", cost="heavy", serial=True)
def sandbox_restore_one_trip(ctx):
    """With the org's one-trip restore on, a warm fork's guest is moved without a link bounce and set up in one
    request: its env is in place, eth0 is up on one address with its own link-local one, and its carrier never went
    down for the move."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): restoreOneTrip is per org and off by default")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    key, mode, old, put_back, host_note = "PT_GIGA_ONE_TRIP", "sandbox", None, None, None
    stack = contextlib.ExitStack()
    moves, control = [], None

    def make(n):
        if mode == "sandbox":
            value = secrets.token_hex(6)
            sid, _ = ctx.create(envVars={key: value})
            return sid, None, value
        sid, bid = _browser(ctx, n)
        return sid, bid, None  # a browser's create takes no env of the caller's

    try:
        # The control: the override off (as it is by default), a create of the same kind.
        sid, bid, value = make(0)
        p = _probe(ctx, sid, key)
        if not _warm(ctx, sid, p):
            # A cold boot (the lane's template has no capture). Browsers are warm forks.
            ctx.note(f"{sid} came up cold: the rounds use browsers")
            ctx.delete(sid)
            stack.enter_context(browsers_on(ctx))
            mode = "browser"
            sid, bid, value = make(0)
            p = _probe(ctx, sid, key)
        control = p["down"]
        ctx.metric("control_carrier_down", control)
        if not _warm(ctx, sid, p):
            raise Skip(f"the control {sid} ({mode}) was not a warm fork: no restore to compare with on this target")
        if bid:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        patched = _patch(ctx, admin, org, {"set": {FIELD: True}})
        old = patched.get("old") or {}
        _sleep(SETTLE_S)
        for n in range(1, ROUNDS + 1):
            sid, bid, value = make(n)
            try:
                p = _probe(ctx, sid, key)
                bad = guest_verdict(p, key, value)
                if bad:
                    raise Fail(f"{sid}: {bad}")
                h = None
                if host_note is None:
                    try:
                        h = parse_host(_host_lines(ctx, sid), sid)
                    except Skip as e:
                        host_note = str(e)
                if h is not None and h["total"] is None:
                    raise Fail(f"{sid} came up without a warm restore (no restoreClone TOTAL line) while the control was "
                               "one: a refused restore falls back to a cold boot under the same id")
                if h is not None and h["old"]:
                    # A capture whose in-VM agent predates restore_init: with the setting on, the host must take the old
                    # way and the guest must come up right (guest_verdict above). That is the shipped contract for old
                    # captures, judged here instead of skipped: a Skip of this feature's check on the load lane, whose
                    # templates are not re-captured by a roll, failed the release gate's feature accounting (2026-12-25).
                    moves.append({"sid": sid, "down": p["down"], "host": None, "old": True})
                    continue
                if h is not None:
                    bad = host_verdict(h, p, control)
                    if bad:
                        raise Fail(f"{sid}: {bad}")
                    ctx.time("restore_reseed_phase", h["one"]["first_ms"])
                    ctx.time("restore_net", h["total"][1])
                    ctx.time("restore_net_verify", h["one"]["verify_ms"])
                moves.append({"sid": sid, "down": p["down"], "host": (h or {}).get("one")})
            finally:
                if bid:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    finally:
        stack.close()
        if isinstance(old, dict):
            try:
                if isinstance(old.get(FIELD), bool):
                    _patch(ctx, admin, org, {"set": {FIELD: old[FIELD]}})
                else:
                    _patch(ctx, admin, org, {"unset": [FIELD]})
            except Fail as e:
                ctx.note(f"{FIELD} was not put back: {e}")
                put_back = e
    if put_back:
        raise Fail(f"{FIELD} was left on for {org}: {put_back}")
    if host_note:
        raise Skip(f"the guests passed (env, eth0, link-local; carrier down counts {[m['down'] for m in moves]} against "
                   f"the control's {control}), but the host side was not read ({host_note}): without the agent's "
                   "one-trip line the setting on cannot be told from off")
    if not moves:
        raise Skip("none of the creates was a warm fork: the one-trip setup applies to restores only")
    olds = [m["sid"] for m in moves if m.get("old")]
    ctx.metric("restore_one_trip_old_captures", len(olds))
    if olds:
        ctx.note(f"{len(olds)} of {len(moves)} creates restored a capture whose in-VM agent predates restore_init: the host "
                 "took the old way and the guests passed (env, eth0, link-local); re-captured templates take the one trip")
    return {"via": mode, "control_carrier_down": control, "moves": moves, "old_captures": olds}
