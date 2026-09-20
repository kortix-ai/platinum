#!/usr/bin/env python3
"""Reduce one fio JSON output to the uvbench/fio/v1 shape the report consumes.

A field fio did not report comes out as null, and the report prints null as
NOT MEASURED. Nothing here substitutes a zero or derives a missing percentile.
"""
import argparse
import json
import sys


def pick_lat_us(job, key):
    """Return a completion-latency percentile in microseconds, or None."""
    for section in ("clat_ns", "lat_ns"):
        block = job.get(section) or {}
        pct = block.get("percentile") or {}
        # fio keys these as e.g. "50.000000"
        for k, v in pct.items():
            try:
                if abs(float(k) - key) < 1e-6:
                    return v / 1000.0
            except (TypeError, ValueError):
                continue
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", required=True)
    ap.add_argument("--host", required=True)
    ap.add_argument("--profile", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    with open(args.raw) as fh:
        doc = json.load(fh)

    jobs = doc.get("jobs") or []
    if not jobs:
        print(f"summarize: {args.raw} has no jobs", file=sys.stderr)
        return 1
    job = jobs[0]

    # A write profile reports under "write"; a read profile under "read".
    side = "write" if "write" in args.profile else "read"
    stats = job.get(side) or {}

    out = {
        "schema": "uvbench/fio/v1",
        "host": args.host,
        "profile": args.profile,
        "fsync": args.profile.endswith("-fsync"),
        "iops": stats.get("iops"),
        "bw_mib_s": (stats.get("bw") / 1024.0) if stats.get("bw") is not None else None,
        "lat_p50_us": pick_lat_us(stats, 50.0),
        "lat_p99_us": pick_lat_us(stats, 99.0),
        "note": (
            "raw device characterization; not comparable to any end-to-end volume result. "
            "Only the -fsync profiles have any relationship to the D1 rung."
        ),
    }
    with open(args.out, "w") as fh:
        json.dump(out, fh, indent=2)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
