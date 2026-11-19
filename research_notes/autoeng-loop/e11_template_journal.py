#!/usr/bin/env python3
"""E11: the template carries its journal (perf/template-journal-once) vs every
create giving its own clone a 64 MB journal (prod code).

Both arms are fresh builds of the bench's code (9082a45e0ba0); B adds only the
patch. Blocks interleave A/B. Every block starts from a pristine, journal-less
template (its file and sidecars removed, so the block's warm-up create
re-materializes it and, in arm B, schedules the one-time preparation); the
warm-up is excluded. Measured creates run under an optional synthetic disk
load (4 x dd oflag=dsync on the data root), a stand-in for prod's backups and
snapshot uploads that keeps the XFS log busy. It is a stress proxy, not prod's
exact mix.

Per create, from the twin's own lines: cloneRootfs other= (the journal add
lives there), cloneRootfs, host total, and whether "rootfs journal added" was
logged for it. Arm B also gets a deep check on one sandbox: the guest's root
has the inherited journal in use, a live disk grow (the reason the journal is
64 MB) succeeds, and a 200 MB fsync'd write works.

Restores the original agent binary and a re-materialized template at the end,
so the 24/7 suite measures prod code on a prod-shaped template again.

  python3 e11_template_journal.py --ledger e11.jsonl            (on the bench CP)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, one_task, wait_idle  # noqa: E402
from ab_analyze import mwu  # noqa: E402
import twin  # noqa: E402

TPL = "kortix-twin"
SHAPE = (4, 8192, 20)
TPL_FILE = "/var/platinum/data/templates/kortix-twin/rootfs.ext4"
LOAD_DIR = "/var/platinum/data/e11load"
EXP = "E11"  # --exp E12 runs the pre-grow arms (A = #1588, B = #1588 + pre-grow) at --disk-gb 40
DISK_GB = SHAPE[2]
WARM = 1


def sh(cmd, timeout=180):
    return twin.ssh("epyc", cmd, timeout=timeout)


def now():
    return sh("date '+%Y-%m-%d %H:%M:%S'").strip()


def push_binaries():
    for arm in "AB":
        p = f"/root/host-agent.{EXP}{arm}"
        subprocess.run(["scp", "-q", "-i", twin.KEY, p, f"{twin.HOSTS['epyc']}:/tmp/host-agent.{EXP}{arm}"], check=True)
        sh(f"sudo -n install -m755 /tmp/host-agent.{EXP}{arm} /usr/local/bin/host-agent.{EXP}{arm} && rm -f /tmp/host-agent.{EXP}{arm}")
    sh("sudo -n test -f /usr/local/bin/host-agent.orig || sudo -n cp -p /usr/local/bin/host-agent /usr/local/bin/host-agent.orig")


def use_binary(t, path):
    sh(f"sudo -n install -m755 {path} /usr/local/bin/host-agent && sudo -n systemctl restart platinum-host-agent")
    time.sleep(12)
    wait_idle(t, timeout_s=120)


def reset_template():
    sh(f"sudo -n sh -c 'rm -f {TPL_FILE} {TPL_FILE}.manifest-etag {TPL_FILE}.manifest-sha256 {TPL_FILE}.prepared.tmp {TPL_FILE}.grown-*'")


def template_state():
    out = sh(f"sudo -n dumpe2fs -h {TPL_FILE} 2>/dev/null | grep -E 'journal size' ; sudo -n stat -c 'alloc_kb=%b' {TPL_FILE}")
    j = re.search(r"journal size:\s+(\S+)", out)
    a = re.search(r"alloc_kb=(\d+)", out)
    return {"journal": j.group(1) if j else None, "alloc_mb": round(int(a.group(1)) * 512 / 2**20, 1) if a else None}


def load(on):
    if on:
        sh(f"sudo -n mkdir -p {LOAD_DIR} && sudo -n systemd-run --quiet --unit=e11-load /bin/sh -c "
           f"'while :; do for i in 1 2 3 4; do dd if=/dev/zero of={LOAD_DIR}/f$i bs=1M count=1024 oflag=dsync 2>/dev/null & done; wait; done'")
    else:
        sh(f"sudo -n systemctl stop e11-load 2>/dev/null; sudo -n rm -rf {LOAD_DIR}")


def lines_for(since, ids, pattern):
    if not ids:
        return []
    out = sh(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | grep -E '{pattern}'")
    return [ln for ln in out.splitlines() if any(i in ln for i in ids)]


def block(t, arm, n, load_on, label):
    use_binary(t, f"/usr/local/bin/host-agent.{EXP}{arm}")
    reset_template()
    since_warm = now()
    for _ in range(WARM):
        warm = one_task(t, TPL, SHAPE[0], SHAPE[1], DISK_GB, f"{EXP.lower()}-{label}-warm", hold_s=1.0, ready_timeout=180.0, retries=8)
        time.sleep(10)  # arm B: the one-time preparation runs now
    prep = [ln for ln in sh(f"sudo -n journalctl -u platinum-host-agent --since '{since_warm}' --no-pager -o cat").splitlines()
            if "template journal:" in ln or "template pregrow:" in ln]
    tstate = template_state()
    load(load_on)
    time.sleep(5 if load_on else 0)
    since = now()
    recs = []
    for _ in range(n):
        recs.append(one_task(t, TPL, SHAPE[0], SHAPE[1], DISK_GB, f"{EXP.lower()}-{label}", hold_s=2.0, ready_timeout=180.0, retries=8))
        time.sleep(3)
    load(False)
    time.sleep(3)
    ids = {r["id"] for r in recs if r.get("id")}
    perf = {sid: d for sid, d in twin.host_perf("epyc", since).items() if sid in ids}
    jadds = lines_for(since, ids, "rootfs journal (added|replaced)")
    grows = lines_for(since, ids, "rootfs grown to")
    pregrown = lines_for(since, ids, "reflink=pregrown")
    out = {"arm": arm, "label": label, "load": load_on, "n": len(recs),
           "verified": sum(1 for r in recs if r.get("outcome") == "verified"),
           "warm_outcome": warm.get("outcome"), "prep_log": prep[-3:], "template_after_warm": tstate,
           "journal_adds": len(jadds), "grows": len(grows), "pregrown_clones": len(pregrown), "disk_gb": DISK_GB,
           "resize2fs": [d.get("resize2fs") for d in perf.values()],
           "other": [d.get("other") for d in perf.values()],
           "cloneRootfs": [d.get("cloneRootfs") for d in perf.values()],
           "total": [d.get("total") for d in perf.values()]}
    print(f"{label:8s} arm {arm} load={load_on} verified {out['verified']}/{out['n']} journal_adds {out['journal_adds']} grows {out['grows']} pregrown {out['pregrown_clones']} "
          f"template {tstate} | other p50 {q(out['other'], .5)} max {mx(out['other'])} | resize2fs p50 {q(out['resize2fs'], .5)} max {mx(out['resize2fs'])} | clone p50 {q(out['cloneRootfs'], .5)} "
          f"| total p50 {q(out['total'], .5)} p90 {q(out['total'], .9)} max {mx(out['total'])} | prep {prep[-1][:150] if prep else '-'}",
          flush=True)
    return out


def deep_check(t):
    """Arm B: the guest boots on the inherited journal, grows live, and writes."""
    res = {}
    c, b, _ = t.req("POST", "/v1/sandboxes", {"template": TPL, "cpu": SHAPE[0], "ram_mb": SHAPE[1], "disk_gb": DISK_GB,
                                              "metadata": {"bench_run": f"{EXP.lower()}-deep"}}, timeout=90)
    sid = (b or {}).get("id") if isinstance(b, dict) else None
    if not sid:
        return {"error": f"create {c}"}
    try:
        for _ in range(240):
            c, row, _ = t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
            if isinstance(row, dict) and row.get("state") in ("running", "failed-start", "failed"):
                break
            time.sleep(0.5)
        res["state"] = (row or {}).get("state")
        sb = sh(f"sudo -n dumpe2fs -h /var/platinum/data/vms/{sid}/rootfs.ext4 2>/dev/null | "
                "grep -E '(journal size|Filesystem features)'")
        res["host_view"] = sb.strip().splitlines()
        res["journal_in_use"] = "needs_recovery" in sb and "has_journal" in sb
        jl = sh(f"sudo -n journalctl -u platinum-host-agent --since '-3min' --no-pager -o cat | grep -F {sid} | "
                "grep -E 'rootfs journal (added|replaced)' | wc -l").strip()
        res["create_wrote_journal"] = jl != "0"

        def ex(cmd, timeout_ms=60000):
            c, e, _ = t.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": timeout_ms}, timeout=90)
            r = (e.get("result") or e) if isinstance(e, dict) else {}
            return r.get("exit_code"), str(r.get("stdout", "")).strip()

        res["df_before"] = ex("df -BG / | tail -1")[1]
        c, b, _ = t.req("POST", f"/v1/sandboxes/{sid}/resize", {"disk_gb": DISK_GB + 10}, timeout=120)
        res["resize_http"] = c
        for _ in range(60):
            res["df_after"] = ex("df -BG / | tail -1")[1]
            if grew_to(res["df_after"], DISK_GB + 10):
                break
            time.sleep(2)
        res["df_before_ok"] = grew_to(res["df_before"], DISK_GB)
        res["grew"] = grew_to(res.get("df_after"), DISK_GB + 10)
        res["fsync_write"] = ex("dd if=/dev/zero of=/root/e11 bs=1M count=200 conv=fsync 2>&1 | tail -1 && rm -f /root/e11 && echo ok")
        res["dmesg_ext4"] = ex("dmesg 2>/dev/null | grep -iE 'EXT4-fs|JBD2' | tail -4")[1].splitlines()
    finally:
        t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    print("deep check:", json.dumps(res), flush=True)
    return res


def grew_to(df_line, gb):
    m = re.search(r"\s(\d+)G\s", df_line or "")
    return bool(m) and abs(int(m.group(1)) - gb) <= 1


def q(v, p):
    v = sorted(x for x in v if x is not None)
    return v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None


def mx(v):
    v = [x for x in v if x is not None]
    return max(v) if v else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ledger", default="e11.jsonl")
    ap.add_argument("--n", type=int, default=10)
    ap.add_argument("--loaded-pairs", type=int, default=3)
    ap.add_argument("--exp", default="E11")
    ap.add_argument("--disk-gb", type=int, default=SHAPE[2])
    ap.add_argument("--warm", type=int, default=1)
    a = ap.parse_args()
    global EXP, DISK_GB, WARM
    EXP, DISK_GB, WARM = a.exp, a.disk_gb, a.warm
    t = BenchTarget()
    push_binaries()
    results = []
    try:
        plan = [("A", False, "idle-A"), ("B", False, "idle-B")]
        for k in range(a.loaded_pairs):
            plan += [("A", True, f"load{k}-A"), ("B", True, f"load{k}-B")]
        for arm, load_on, label in plan:
            results.append(block(t, arm, a.n if load_on else max(4, a.n // 2), load_on, label))
            with open(a.ledger, "a") as f:
                f.write(json.dumps({"ts": time.time(), **results[-1]}) + "\n")
        deep = deep_check(t)  # the agent is still arm B, the template prepared
        with open(a.ledger, "a") as f:
            f.write(json.dumps({"ts": time.time(), "deep_check": deep}) + "\n")
    finally:
        load(False)
        use_binary(t, "/usr/local/bin/host-agent.orig")
        reset_template()
        one_task(t, TPL, *SHAPE, f"{EXP.lower()}-restore", hold_s=1.0, ready_timeout=180.0, retries=8)
        sh(f"sudo -n rm -f /usr/local/bin/host-agent.{EXP}A /usr/local/bin/host-agent.{EXP}B")
        print("restored: original agent", sh("md5sum /usr/local/bin/host-agent | cut -c1-12").strip(),
              "template", template_state(), flush=True)
    for load_on in (False, True):
        A = [x for r in results if r["arm"] == "A" and r["load"] == load_on for x in r["total"] if x is not None]
        B = [x for r in results if r["arm"] == "B" and r["load"] == load_on for x in r["total"] if x is not None]
        oA = [x for r in results if r["arm"] == "A" and r["load"] == load_on for x in r["other"] if x is not None]
        oB = [x for r in results if r["arm"] == "B" and r["load"] == load_on for x in r["other"] if x is not None]
        rA = [x for r in results if r["arm"] == "A" and r["load"] == load_on for x in r.get("resize2fs", []) if x is not None]
        rB = [x for r in results if r["arm"] == "B" and r["load"] == load_on for x in r.get("resize2fs", []) if x is not None]
        if rA and rB:
            print(f"load={load_on}: resize2fs A p50 {statistics.median(rA)} max {max(rA)} | B p50 {statistics.median(rB)} max {max(rB)}", flush=True)
        if A and B:
            print(f"load={load_on}: total A p50 {statistics.median(A)} p90 {q(A, .9)} max {max(A)} (n={len(A)}) | "
                  f"B p50 {statistics.median(B)} p90 {q(B, .9)} max {max(B)} (n={len(B)}) | MWU p={mwu(A, B):.2g} | "
                  f"other A p50 {statistics.median(oA)} max {max(oA)} | B p50 {statistics.median(oB)} max {max(oB)}", flush=True)


if __name__ == "__main__":
    main()
