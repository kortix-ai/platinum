"""Rescore every rating ledger with two evalspec versions; print verdict changes."""
import glob, importlib.util, json, sys

def load(d, name):
    spec = importlib.util.spec_from_file_location(name, f"{d}/evalspec.py")
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m

old, new = load(sys.argv[1], "es_old"), load(sys.argv[2], "es_new")
suite = [json.loads(l) for l in open(sys.argv[3]) if l.strip()]
for p in sorted(glob.glob("ledgers/rate-*.jsonl")):
    rows = [json.loads(l) for l in open(p) if l.strip()]
    rows = [r for r in rows if "block" in r and "scenario" in r]
    out = []
    for m in (old, new):
        try:
            c = m.score(rows, "default", m.EXAM_VERSION, suite)
            out.append((c["verdict"], c.get("speedup_pct"), c.get("ci_pct"), (c.get("gates") or c.get("invalid") or [""])[0][:90],
                        c.get("score_client_confirmed")))
        except Exception as e:  # noqa: BLE001
            out.append((f"error {e}", None, None, "", None))
    flag = "  <== CHANGED" if out[0][0] != out[1][0] else ""
    print(f"{p[13:60]:48s} old {out[0][0]:8s} {out[0][1]}% {out[0][2]}  new {out[1][0]:8s} {out[1][1]}% {out[1][2]} conf={out[1][4] and round(out[1][4], 4)}{flag}")
    if flag or out[1][3]:
        print(f"{'':48s} new reason: {out[1][3]}")
