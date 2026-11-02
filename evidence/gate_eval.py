#!/usr/bin/env python3
"""gate_eval.py — print a pre-prod gate run as an evidence `eval` entry, numbers copied, not retyped.

  python3 evidence/gate_eval.py ~/.cache/platinum-preprod/<run_id>/metrics.json

The gate (research_notes/autoeng-loop/preprod/preprod-gate.sh on bench/main) writes metrics.json next to
its report. Paste the printed object into the evidence file's "eval" list. A run that did not PASS, or
left a check unrun, prints anyway and evidence/check.py then refuses it.
"""
import json, sys


def gate_eval(m):
    meta, ref = m.get("meta") or {}, m.get("ref_meta") or {}
    tiers = m.get("tiers") or {}
    total = sum(t.get("checks", 0) for t in tiers.values())
    passed = (m.get("counts") or {}).get("pass", 0)
    not_run = len(m.get("not_run") or [])
    fails = len(m.get("fails") or {})
    run_id = meta.get("run_id") or meta.get("sha12", "")
    ref_id = ref.get("run_id") or ref.get("sha12") or "none"
    latency = {r["key"]: {"candidate": r.get("candidate"), "reference": r.get("reference"), "state": r.get("state")}
               for r in m.get("latency") or []}
    steady = sum(1 for r in latency.values() if r["state"] in ("steady", "improved"))
    return {
        "kind": "preprod-gate",
        "commit": meta.get("sha", ""),
        "run_id": run_id,
        "verdict": m.get("verdict"),
        "reference": ref_id,
        "giga": meta.get("giga", ""),
        "tests": {"pass": passed, "fail": fails, "not_run": not_run, "skipped": m.get("skipped", 0), "total": total,
                  "tiers": tiers},
        "latency_p50_ms": latency,
        "detail": f"{passed}/{total} dynamic tests pass, {fails} fail, {not_run} not run; "
                  f"{steady}/{len(latency)} latency steps steady or better against {ref_id}",
        "source": f"research_notes/autoeng-loop/preprod/preprod-gate.sh {meta.get('rev', meta.get('sha', ''))} "
                  f"(bench CP: /var/lib/giga/preprod/{run_id}/metrics.json)",
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1]) as f:
        print(json.dumps(gate_eval(json.load(f)), indent=2))
