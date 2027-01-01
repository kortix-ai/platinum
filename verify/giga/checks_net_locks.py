"""Sandboxes started while others on their host are being deleted come up without waiting for every teardown
(flags.net_locks_create_first).

A VM start takes two host-wide network locks for about a millisecond each (the egress meter bind and the anti-spoof
bridge staging); a TAP teardown takes the same two for its nft processes, ~34 ms and ~31 ms on a prod host. On Prod
us-east (c100 burst, 2026-12-14 06:33Z) every restore that attached while the burst's first sandboxes were being
deleted waited for the whole queue: restoreClone attach= p90 9 ms with no delete in flight on its host, 980 ms with
deletes in flight (n=38). With the flag on, a going-away VM's teardown lets queued starts go first (host-agent
netlocks_create_first.go).

N_OLD sandboxes are created, then all deleted at once while N_NEW more are created. Every delete must be accepted and
every new one must answer running, run a command and hold an address no other has. With host access, each host's
journal is read: every old sandbox's delete (received to stopped) and every new one's network bring-up, each with
netlocks= (the order it ran under). A warm fork's bring-up is its restoreClone TOTAL attach= window (the meter bind,
rcRelayEnsure, the bridge staging and the join: 2-10 ms when nothing waits); a cold boot's is setupTAP= + meter=,
which also holds the TAP, its shaping and its policy, so it is reported, not judged. A warm fork under netlocks=first
whose attach ran while at least one of the old sandboxes' teardowns was in flight on its host must have waited at most
ATTACH_FIRST_MAX_MS: one teardown step per lock, never the queue. Starts under netlocks=fifo (the flag off) report the
baseline. The bound catches a start that waited for many teardowns; on a host whose ruleset is small (the lane's) a
few plain-order teardowns can stay under it, so the real signal is the pair of metrics
bringup_*_fork_fifo_beside_teardowns against bringup_*_fork_first_beside_teardowns.
"""
from __future__ import annotations

import datetime
import re
import shlex
import threading

import gutil as g
from core import Fail, check

N_OLD = 16
N_NEW = 6
ATTACH_FIRST_MAX_MS = 250
STAMP = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)")
TOTAL = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone TOTAL=\d+ms.* attach=(\d+)ms.*?(?: netlocks=(\w+))?(?: \(oldIp=|$)")
# A cold boot's line (host-agent main.go): "[perf] <sbx> setupTAP=<ms>ms meter=<ms>ms netlocks=<order>".
COLD = re.compile(r"(sbx_[0-9A-Za-z]+) setupTAP=(\d+)ms meter=(\d+)ms netlocks=(\w+)")
DELETE = re.compile(r"op=sandbox\.delete sbx=(sbx_[0-9A-Za-z]+)")
STOPPED = re.compile(r"sandbox (sbx_[0-9A-Za-z]+) stopped")
# The restore's phases that run after attach= (snapshot.go: the IP verify and settle, the env write, the CA, then
# the identity half of the clone hygiene); the TOTAL line is logged right after the last.
AFTER_ATTACH = ("net", "env", "ca", "identity_wait")
# A delete with a receipt and no "stopped" line (a VM the agent no longer held, a deferral never retried) counts as in
# flight for at most this long, not to the end of the journal.
TEARDOWN_MAX_S = 30


def _pct(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(round(p / 100 * (len(v) - 1))))]


def _ts(line):
    m = STAMP.match(line)
    return datetime.datetime.fromisoformat(m.group(1)).replace(tzinfo=datetime.timezone.utc).timestamp() if m else None


def parse_total(out, sid):
    """(bring-up ms, netlocks, kind) from sid's restoreClone TOTAL line (attach=, kind "fork") or its cold boot's
    setupTAP= line (setupTAP= + meter=, kind "cold"), or None when it logged neither (a pool claim, or an agent older
    than meter=). A TOTAL line from an agent older than netlocks= ran the plain order: fifo."""
    for line in (out or "").splitlines():
        m = TOTAL.search(line)
        if m and m.group(1) == sid:
            return int(m.group(2)), m.group(3) or "fifo", "fork"
        m = COLD.search(line)
        if m and m.group(1) == sid:
            return int(m.group(2)) + int(m.group(3)), m.group(4), "cold"
    return None


def parse_host(out, old, new):
    """{new sid: (bring-up ms, netlocks, kind, teardowns of `old` in flight on this host while it brought its network
    up)} from one host's journal (short-iso-precise). A warm fork's attach window ends where the phases after it
    (AFTER_ATTACH) began; a cold boot's bring-up has no window here and counts 0 teardowns."""
    lines = (out or "").splitlines()
    dels = {}
    for line in lines:
        t = _ts(line)
        if t is None:
            continue
        m = DELETE.search(line)
        if m and m.group(1) in old:
            dels.setdefault(m.group(1), [t, None])[0] = t
        m = STOPPED.search(line)
        if m and m.group(1) in old:
            dels.setdefault(m.group(1), [None, t])[1] = t
    found = {}
    for line in lines:
        t = _ts(line)
        for sid in new:
            if t is None or f"{sid} " not in line:
                continue
            got = parse_total(line, sid)
            if not got:
                continue
            ms, mode, kind = got
            overlap = 0
            if kind == "fork":
                after = sum(int(x) for x in re.findall(r" (?:%s)=(\d+)ms" % "|".join(AFTER_ATTACH), line))
                a1 = t - after / 1000
                a0 = a1 - ms / 1000
                overlap = sum(1 for got_at, gone_at in dels.values()
                              if got_at is not None and got_at < a1
                              and (gone_at if gone_at is not None else got_at + TEARDOWN_MAX_S) > a0)
            found[sid] = (ms, mode, kind, overlap)
    return found


def judge(found):
    """Metrics for {sid: (bring-up ms, netlocks, kind, teardowns in flight)}, or Fail when a warm fork under
    netlocks=first that attached beside teardowns still waited for the queue."""
    out = {"bring_ups": len(found),
           "forks_beside_teardowns": sum(1 for _, _, kind, n in found.values() if kind == "fork" and n > 0)}
    by = {}
    for sid, (ms, mode, kind, n) in found.items():
        key = f"{kind}_{mode}" + ("_beside_teardowns" if kind == "fork" and n > 0 else "")
        by.setdefault(key, []).append((ms, sid))
    for key, rows in sorted(by.items()):
        ms = [r[0] for r in rows]
        out[f"starts_{key}"] = len(ms)
        out[f"bringup_p50_ms_{key}"], out[f"bringup_max_ms_{key}"] = _pct(ms, 50), max(ms)
    slow = sorted(by.get("fork_first_beside_teardowns", []))
    slow = [r for r in slow if r[0] > ATTACH_FIRST_MAX_MS]
    if slow:
        raise Fail(f"{len(slow)} warm forks under netlocks=first waited behind the teardowns on their host: attach= "
                   f"{slow[-1][0]} ms ({slow[-1][1]}), want at most {ATTACH_FIRST_MAX_MS}")
    return out


def _create(ctx, i, ids, errs):
    try:
        code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(None, None, {"net_locks": str(i)}, True), timeout=180)
        if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            errs.append(f"create {i}: HTTP {code} {str(b)[:120]}")
            return
        ctx.adopt(b["id"])
        ids[i] = b["id"]
    except Exception as e:  # noqa: BLE001 - reported below as the check's failure
        errs.append(f"create {i}: {e}")


def _all(fn, n):
    ts = [threading.Thread(target=fn, args=(i,)) for i in range(n)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()


# Destructive: 22 sandboxes in one burst, judged on time, need a quiet lane and do not fit the heavy run's budget
# (2026-12-14: with them in it, three later checks were skipped as "run budget" and the release gate failed).
@check("sandbox.create_beside_teardowns", "sandbox", kind="correctness", cost="destructive")
def create_beside_teardowns(ctx):
    """Sixteen sandboxes are deleted at once while six more are created: every delete is accepted, every new one
    answers running, runs a command and has its own address. With host access, a warm fork under netlocks=first that
    attached while those teardowns were in flight on its host waited at most 250 ms (one teardown step per lock);
    cold boots and netlocks=fifo starts report the baseline."""
    ctx.reserve(N_OLD + N_NEW)
    old, new, errs = [None] * N_OLD, [None] * N_NEW, []
    _all(lambda i: _create(ctx, i, old, errs), N_OLD)
    if errs:
        raise Fail("; ".join(errs[:3]))
    for sid in old:
        ctx.wait_state(sid, {"running"}, timeout=180)
    del_codes, del_errs = [], []

    def delete(i):
        try:
            del_codes.append(ctx.delete(old[i]))
        except Exception as e:  # noqa: BLE001 - reported below as the check's failure
            del_errs.append(f"delete {old[i]}: {e}")

    # The deletes go first, so their teardowns are queued on the hosts while the new sandboxes attach.
    deletes = threading.Thread(target=_all, args=(delete, N_OLD))
    deletes.start()
    _all(lambda i: _create(ctx, i, new, errs), N_NEW)
    deletes.join()
    if errs:
        raise Fail("; ".join(errs[:3]))
    if del_errs or len(del_codes) != N_OLD:
        raise Fail(f"{len(del_codes)} of {N_OLD} deletes answered: " + "; ".join(del_errs[:3]))
    bad = [c for c in del_codes if c not in (200, 202, 204, 404)]
    if bad:
        raise Fail(f"{len(bad)} of {N_OLD} deletes answered {bad[:3]}")
    ips = {}
    for sid in new:
        ctx.wait_state(sid, {"running"}, timeout=180)
        out, _, _ = ctx.exec(sid, ["sh", "-c", "ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1"])
        ip = out.strip()
        if not ip:
            raise Fail(f"{sid}: no IPv4 address on eth0 (exec answered {out[:80]!r})")
        if ip in ips:
            raise Fail(f"{sid} and {ips[ip]} both report {ip}")
        ips[ip] = sid
    hosts = g.target_hosts(ctx)
    if not hosts:
        ctx.note("no host access: the bring-ups, the teardowns beside them and netlocks= not read")
        return {"created": N_NEW, "deleted": N_OLD, "bring_ups": -1}
    pick = "|".join(old + new)
    read = ("journalctl -u platinum-host-agent --since '-15min' --no-pager -o short-iso-precise | "
            f"grep -E '({pick})( |$)' | grep -E 'op=sandbox.delete|stopped|restoreClone TOTAL=|setupTAP=' || true")
    found = {}
    for host, key in hosts:
        r = g._ssh(host, key, f"sudo -n sh -c {shlex.quote(read)}", 60)
        if r.returncode != 0:
            raise Fail(f"{host}: the journal read exited {r.returncode}: {(r.stderr or '').strip()[:200]}")
        found.update(parse_host(r.stdout, set(old), set(new)))
    out = judge(found)
    for k, v in out.items():
        ctx.metric(k, v)
    ctx.note(f"{len(found)} of {N_NEW} new sandboxes logged their bring-up, {out['forks_beside_teardowns']} warm forks "
             "beside teardowns; " + ", ".join(f"{k}={v}" for k, v in sorted(out.items()) if k.startswith("bringup_")))
    return {"created": N_NEW, "deleted": N_OLD, **out}
