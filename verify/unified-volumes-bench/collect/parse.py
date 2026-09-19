#!/usr/bin/env python3
"""Turn one read-only host probe into a uvbench/collect/v1 NDJSON record.

Anything the probe could not observe is emitted as null, and the report prints null as
NOT MEASURED. Nothing here estimates a value it did not read.

Exits 4 when a disk floor was crossed, so the sampler can abort the run.
"""
import argparse
import json
import sys

ROOT_MIN_FREE_PCT = 15
ROOT_MIN_FREE_GIB = 20
BENCH_MIN_FREE_PCT = 10


def parse(text, bench_fs):
    out = {
        "epoch": None,
        "load1": None,
        "cores": None,
        "mem_total_kb": None,
        "mem_available_kb": None,
        "dirty_kb": None,
        "writeback_kb": None,
        "filesystems": {},
        "disks": [],
        "net": [],
        "md_rebuild": None,
        "staging_files": None,
        "staging_bytes": None,
    }
    section = None
    for line in text.splitlines():
        line = line.rstrip()
        if line.startswith("--- ") and line.endswith(" ---"):
            section = line[4:-4]
            continue
        if section is None:
            if "=" in line:
                k, _, v = line.partition("=")
                if k == "epoch":
                    out["epoch"] = int(v) if v.isdigit() else None
                elif k == "load":
                    parts = v.split()
                    out["load1"] = float(parts[0]) if parts else None
                elif k == "cores":
                    out["cores"] = int(v) if v.isdigit() else None
                elif k == "memtotal":
                    out["mem_total_kb"] = int(v)
                elif k == "memavailable":
                    out["mem_available_kb"] = int(v)
                elif k == "dirty":
                    out["dirty_kb"] = int(v)
                elif k == "writeback":
                    out["writeback_kb"] = int(v)
            continue
        if section == "df":
            f = line.split()
            if len(f) >= 6:
                total_k, used_k, avail_k = int(f[1]), int(f[2]), int(f[3])
                mount = f[5]
                out["filesystems"][mount] = {
                    "total_gib": round(total_k / 1048576, 2),
                    "used_gib": round(used_k / 1048576, 2),
                    "free_gib": round(avail_k / 1048576, 2),
                    "free_pct": round(100.0 * avail_k / total_k, 1) if total_k else None,
                }
        elif section == "diskstats":
            f = line.split()
            if len(f) == 4:
                out["disks"].append({
                    "device": f[0], "reads_completed": int(f[1]),
                    "writes_completed": int(f[2]), "io_in_flight": int(f[3]),
                })
        elif section == "net":
            f = line.split()
            if len(f) == 3:
                out["net"].append({"iface": f[0], "rx_bytes": int(f[1]), "tx_bytes": int(f[2])})
        elif section == "mdstat":
            out["md_rebuild"] = None if line.strip() == "none" else line.strip()
        elif section == "backlog":
            k, _, v = line.partition("=")
            if v == "NOT_MEASURED":
                continue  # stays None, and prints as NOT MEASURED
            if k == "staging_files":
                out["staging_files"] = int(v) if v.isdigit() else None
            elif k == "staging_bytes":
                out["staging_bytes"] = int(v) * 1024 if v.isdigit() else None
    return out


def floors_crossed(rec, bench_fs):
    problems = []
    root = rec["filesystems"].get("/")
    if root:
        if root["free_pct"] is not None and root["free_pct"] < ROOT_MIN_FREE_PCT:
            problems.append(f"root free {root['free_pct']}% < {ROOT_MIN_FREE_PCT}%")
        if root["free_gib"] < ROOT_MIN_FREE_GIB:
            problems.append(f"root free {root['free_gib']} GiB < {ROOT_MIN_FREE_GIB} GiB")
    bench = rec["filesystems"].get(bench_fs)
    if bench and bench["free_pct"] is not None and bench["free_pct"] < BENCH_MIN_FREE_PCT:
        problems.append(f"{bench_fs} free {bench['free_pct']}% < {BENCH_MIN_FREE_PCT}%")
    if rec["load1"] is not None and rec["cores"]:
        if rec["load1"] > 2 * rec["cores"]:
            problems.append(f"load {rec['load1']} > 2x {rec['cores']} cores")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runid", required=True)
    ap.add_argument("--host", required=True)
    ap.add_argument("--bench-fs", default="/")
    args = ap.parse_args()

    rec = parse(sys.stdin.read(), args.bench_fs)
    problems = floors_crossed(rec, args.bench_fs)
    doc = {
        "schema": "uvbench/collect/v1",
        "runid": args.runid,
        "host": args.host,
        "state": "measured",
        "abort": problems or None,
        **rec,
    }
    print(json.dumps(doc))
    # S3 request counts and cost drivers are not observable from the host; they are left
    # unset rather than guessed, and the report prints them as NOT MEASURED.
    return 4 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
