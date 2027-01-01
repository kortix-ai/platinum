#!/usr/bin/env python3
"""What is prod's create tail made of? READ-ONLY.

Joins the last `--hours` of creates (DB, read-only transaction; env SIZES only,
never values) with each host-agent's `[perf]` lines, takes each create's FIRST
boot (resumes reuse the same ids later), and attributes every slow create to a
cause:

  p8_env_exec_limit  an env string > 128 KiB (E2BIG in pt-init) — PR #1569
  boot_ladder        >1 guest boot attempt for any other reason
  hot_gate_wait      materialize dominated but nothing was fetched: a wait on the
                     heavy-op gate with a hot template (P9) — PR #1571
  cold_fetch         materialize dominated and the host really fetched the
                     template ([cas] materialized within 30 s)
  clone_journal      cloneRootfs dominated by other= (the per-create journal add,
                     P11) — PR #1588
  clone_resize       cloneRootfs dominated by e2fsck+resize2fs (P12) — PR #1589
  clone_reflink      cloneRootfs dominated by the reflink itself — PR #1566
  clone_gate         cloneRootfs dominated by the wait for a clone slot
  startvm            startVM (CH launch, TAP) dominated
  guest_boot         one attempt, the guest itself was slow to answer

The first two clone labels used to be one "clone_queue" bucket and the first
two materialize labels one "cold_materialize" bucket; splitting them on
2026-10-15 showed both were mostly something else (BENCH.md).

It also prints the creates that never booted at all (DB only, every host, not
just the ones this key can reach), and flags a host or template where EVERY
create failed. A slow tail is the second question; on 2026-10-15 a new host on
another guest kernel failed 118 creates in two hours while this script, which
then only read successful boots on the five hosts it knew, saw nothing.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import subprocess
import sys

KEY = os.path.expanduser("~/.ssh/platinum_prod_ed25519")
CP = "ubuntu@51.158.243.127"
HOSTS = {"node-1": "51.158.248.121", "node-4": "51.158.248.124", "node-2": "51.158.248.125",
         "node-5": "51.158.248.122", "node-6": "51.158.248.126"}
LIMIT = 128 * 1024


def ssh(target, cmd, stdin=None, timeout=600):
    r = subprocess.run(["ssh", "-i", KEY, "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", target, cmd],
                       input=stdin, capture_output=True, text=True, timeout=timeout)
    return r.stdout


def creates(hours):
    sql = f"""SET default_transaction_read_only=on; SET statement_timeout='60s';
SELECT s.id, s.template_id, extract(epoch FROM s.created_at)::bigint,
  coalesce((SELECT max(octet_length(e.key)+2+octet_length(e.value #>> '{{}}')) FROM jsonb_each(s.env_vars::jsonb) e
            WHERE octet_length(e.value #>> '{{}}') > 100000), 0)
FROM sandboxes s WHERE s.created_at > now() - interval '{int(hours)} hours' AND s.forked_from_id IS NULL;"""
    out = psql(sql)
    rows = {}
    for line in out.splitlines():
        p = line.split("|")
        if len(p) == 4 and p[0].startswith("sbx_"):
            rows[p[0]] = {"tpl": p[1], "created": int(p[2]), "env_max": int(p[3] or 0)}
    return rows


def psql(sql):
    return ssh(CP, "sudo -n bash -c 'set -a; . /etc/platinum.env; set +a; psql \"$DATABASE_URL\" -X -q -At -F \"|\"'", stdin=sql)


def failures(hours, min_dead=5):
    """Creates that ended 'failed', by host x template, with both guest kernels."""
    sql = f"""SET default_transaction_read_only=on; SET statement_timeout='60s';
SELECT h.public_ip, coalesce(s.template_id, '-'), coalesce(t.guest_kernel, '-'), coalesce(h.guest_kernel, '-'), c.status,
       left(regexp_replace(regexp_replace(coalesce(c.error_message, ''), '(sbx|tpl|host|org|cmd)_[0-9A-Z]{{26}}', '\\1_X', 'g'),
                           '[0-9]+', 'N', 'g'), 70),
       count(*)
  FROM host_commands c JOIN hosts h ON h.id = c.host_id
  LEFT JOIN sandboxes s ON s.id = c.sandbox_id LEFT JOIN templates t ON t.id = s.template_id
 WHERE c.op = 'sandbox.create' AND c.status IN ('done', 'failed')
   AND c.created_at > now() - interval '{int(hours)} hours'
 GROUP BY 1, 2, 3, 4, 5, 6;"""
    pair, host, errs = {}, {}, {}
    for line in psql(sql).splitlines():
        p = line.split("|")
        if len(p) != 7:
            continue
        ip, tpl, tk, hk, st, err, n = p[0], p[1], p[2], p[3], p[4], p[5], int(p[6])
        d = pair.setdefault((ip, tpl), {"ok": 0, "failed": 0, "tk": tk, "hk": hk})
        d["ok" if st == "done" else "failed"] += n
        hd = host.setdefault(ip, {"ok": 0, "failed": 0, "hk": hk})
        hd["ok" if st == "done" else "failed"] += n
        if st == "failed":
            errs[err] = errs.get(err, 0) + n
    tot_f = sum(v["failed"] for v in host.values())
    tot = tot_f + sum(v["ok"] for v in host.values())
    print(f"failed creates: {tot_f} of {tot} ({100 * tot_f / max(1, tot):.2f}%)")
    for e, n in sorted(errs.items(), key=lambda kv: -kv[1])[:5]:
        print(f"  {n:5d}  {e}")
    for ip, v in sorted(host.items()):
        if v["failed"]:
            known = "" if ip in HOSTS.values() else "  (not in HOSTS: no journal read)"
            print(f"  host {ip:15s} guest_kernel {v['hk']:18s} failed {v['failed']:4d} ok {v['ok']:5d}{known}")
    dead = [(k, v) for k, v in pair.items() if v["failed"] >= min_dead and v["ok"] == 0]
    for (ip, tpl), v in sorted(dead, key=lambda kv: -kv[1]["failed"]):
        print(f"  DEAD {ip} x {tpl}: {v['failed']} failed, 0 ok (template kernel {v['tk']}, host kernel {v['hk']})")
    return {"failed": tot_f, "total": tot, "dead": [{"host": ip, "tpl": tpl, **v} for (ip, tpl), v in dead]}


def host_snapshot():
    """Every non-gone host: state, cordon, disk %, guest kernel, agent (read-only)."""
    sql = """SET default_transaction_read_only=on; SET statement_timeout='30s';
SELECT public_ip, state, coalesce(metadata->>'cordonReason', ''), coalesce(guest_kernel, ''), coalesce(agent_version, ''),
       round(((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100)::numeric, 1),
       extract(epoch FROM now() - last_heartbeat)::int
  FROM hosts WHERE state <> 'gone' ORDER BY public_ip;"""
    out = []
    for line in psql(sql).splitlines():
        p = line.split("|")
        if len(p) == 7:
            out.append({"ip": p[0], "state": p[1], "cordon": p[2] or None, "guest_kernel": p[3] or None,
                        "agent": p[4], "disk_pct": float(p[5]) if p[5] else None, "hb_age_s": int(p[6] or 0)})
    return out


PERF = re.compile(r"^(\S+ \S+ \S+) .*?\[perf\] (sbx_\w+) (.*)$")
ATT = re.compile(r"\(attempt (\d+)/(\d+)\)")


def host_lines(name, ip, hours):
    cmd = (f"sudo -n journalctl -u platinum-host-agent --since -{int(hours)}h --no-pager -o short-unix | "
           "grep -E '\\[perf\\] sbx_|\\[cas\\] materialized template='")
    out = ssh(f"ubuntu@{ip}", cmd)
    res, fetches = [], []
    for line in out.splitlines():
        ts, _, rest = line.partition(" ")
        try:
            t = float(ts)
        except ValueError:
            continue
        f = re.search(r"\[cas\] materialized template=(tpl_\w+)", rest)
        if f:
            fetches.append((t, name, f.group(1)))
            continue
        m = re.search(r"\[perf\] (sbx_\w+) (.*)$", rest)
        if m:
            res.append((t, m.group(1), m.group(2), name))
    return res, fetches


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=int, default=24)
    ap.add_argument("--slow-ms", type=int, default=5000)
    ap.add_argument("--json", help="write per-create rows here")
    ap.add_argument("--summary", help="write the structured summary here (pae observe -> the panel's PROD WATCH card)")
    a = ap.parse_args()
    cr = creates(a.hours)
    with cf.ThreadPoolExecutor(len(HOSTS)) as ex:
        got = [f.result() for f in [ex.submit(host_lines, n, ip, a.hours + 1) for n, ip in HOSTS.items()]]
    lines = sorted(x for res, _ in got for x in res)
    fetched = {}
    for _, fs in got:
        for t, host, tpl in fs:
            fetched.setdefault((host, tpl), []).append(t)
    boots = {}
    for t, sid, rest, host in lines:
        c = cr.get(sid)
        if not c or t < c["created"] - 5 or t > c["created"] + 600:
            continue  # not a create in the window, or a later resume of it
        b = boots.setdefault(sid, {"host": host, "attempts": 1, "ph": {}})
        if host != b["host"]:
            b.setdefault("hosts", {b["host"]}).add(host)
        m = ATT.search(rest)
        if m:
            b["attempts"] = max(b["attempts"], int(m.group(1)))
        head = rest.split("(")[0]
        if "materialize=" in head and "mat_t" not in b:
            b["mat_t"] = t
        if head.startswith("cloneRootfs=") and "clone.other" not in b["ph"]:
            for k, v in re.findall(r"([\w+]+)=(\d+)ms", rest[len(head):]):
                b["ph"]["clone." + k] = int(v)
        for k, v in re.findall(r"(\w[\w+]*)=(\d+)ms", head):
            if k == "total":
                b["ph"]["total"] = max(b["ph"].get("total", 0), int(v))
            elif k not in b["ph"]:
                b["ph"][k] = int(v)  # first attempt's phase values
    rows = []
    for sid, b in boots.items():
        c, ph = cr[sid], b["ph"]
        tot = ph.get("total")
        if tot is None:
            continue
        cause = None
        if tot >= a.slow_ms:
            if c["env_max"] > LIMIT:
                cause = "p8_env_exec_limit"
            elif b["attempts"] > 1 or len(b.get("hosts", ())) > 0:
                cause = "boot_ladder"
            elif ph.get("materialize", 0) >= max(1000, 0.3 * tot):
                mt = b.get("mat_t", c["created"])
                real = any(abs(x - mt) <= 30 for x in fetched.get((b["host"], c["tpl"]), ()))
                cause = "cold_fetch" if real else "hot_gate_wait"
            else:
                parts = {"clone": ph.get("cloneRootfs", 0), "startvm": ph.get("startVM", 0) - ph.get("cloneRootfs", 0),
                         "guest_boot": ph.get("waitGuestReady", 0)}
                cause = max(parts, key=parts.get)
                if cause == "clone":
                    cp = {"clone_journal": ph.get("clone.other", 0),
                          "clone_resize": ph.get("clone.e2fsck", 0) + ph.get("clone.resize2fs", 0),
                          "clone_reflink": ph.get("clone.work", ph.get("clone.cp", 0)),
                          "clone_gate": ph.get("clone.queue", 0)}
                    cause = max(cp, key=cp.get)
        rows.append({"id": sid, "host": b["host"], "tpl": c["tpl"], "total": tot, "attempts": b["attempts"],
                     "env_max": c["env_max"], "cause": cause, "created": c["created"], "mat_t": b.get("mat_t"),
                     **{k: ph.get(k) for k in ("materialize", "cloneRootfs", "startVM", "waitGuestReady",
                                               "clone.other", "clone.resize2fs", "clone.work", "clone.queue")}})

    def q(v, p):
        v = sorted(v)
        return v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None

    allt = [r["total"] for r in rows]
    nop8 = [r["total"] for r in rows if r["env_max"] <= LIMIT]
    print(f"creates in DB {len(cr)}, with a first-boot [perf] total {len(rows)}")
    for label, v in (("all", allt), ("without P8", nop8)):
        print(f"  {label:11s} n={len(v)} p50 {q(v,.5)} p90 {q(v,.9)} p99 {q(v,.99)} p99.9 {q(v,.999)} max {max(v) if v else None} ms")
    slow = [r for r in rows if r["cause"]]
    print(f"slow (>= {a.slow_ms} ms): {len(slow)} ({100*len(slow)/max(1,len(rows)):.2f}%)")
    by = {}
    for r in slow:
        by.setdefault(r["cause"], []).append(r["total"])
    for k, v in sorted(by.items(), key=lambda kv: -sum(kv[1])):
        print(f"  {k:18s} n={len(v):4d}  p50 {q(v,.5):>7} ms  max {max(v):>7} ms  share of slow time {100*sum(v)/sum(sum(x) for x in by.values()):5.1f}%")
    hosts = {}
    for r in slow:
        hosts.setdefault(r["host"], 0)
        hosts[r["host"]] += 1
    print("  slow by host:", dict(sorted(hosts.items())))
    fails = failures(a.hours)
    if a.summary:
        tot = sum(sum(v) for v in by.values()) or 1
        summary = {
            "ts": __import__("time").time(), "hours": a.hours, "creates_db": len(cr), "creates_measured": len(rows),
            "p50": q(allt, .5), "p90": q(allt, .9), "p99": q(allt, .99), "p999": q(allt, .999), "max": max(allt) if allt else None,
            "slow_ms": a.slow_ms, "slow": len(slow), "slow_pct": round(100 * len(slow) / max(1, len(rows)), 2),
            "causes": [{"cause": k, "n": len(v), "p50": q(v, .5), "max": max(v), "share_pct": round(100 * sum(v) / tot, 1)}
                       for k, v in sorted(by.items(), key=lambda kv: -sum(kv[1]))],
            "slow_by_host": hosts, "failures": fails, "hosts": host_snapshot(),
        }
        json.dump(summary, open(a.summary, "w"))
    if a.json:
        json.dump(rows, open(a.json, "w"))


if __name__ == "__main__":
    main()
