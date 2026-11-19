import json, statistics as st, glob, datetime as dt
def first(pairs):
    d = {}
    for k, v in pairs:
        d.setdefault(k, v)
    return d
rows = [json.loads(l, object_pairs_hook=first) for l in open("measure.jsonl")]
T = lambda s: dt.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").timestamp()
out = {}
# group: rows in file order; a bg-put closes each s3 phase (printed after the chunks)
pend = []
for r in rows:
    lab = r["label"]
    if lab.startswith("c1s"):
        pend.append(r); continue
    if lab in ("bg-put", "bg-put-mix"):
        b_end = T(r["ts"]); b_start = b_end - r["secs"]
        key = (r["mode"], r["family"])
        out.setdefault(key, {"put": [], "get": {}, "get_outside": 0})
        out[key]["put"].append((r["MBps"], r["retr_pct"], lab, r["round"]))
        for c in pend:
            c_end = T(c["ts"]); c_start = c_end - c["secs"]
            inside = c_start >= b_start - 1 and c_end <= b_end + 1
            if inside:
                out[key]["get"].setdefault(c["label"], []).append((c["retr_pct"], c["retrans"], c["data_segs_out"], c["lat_p99"], c["lat_p50"]))
            else:
                out[key]["get_outside"] += 1
        pend = []
    elif r.get("mode") in ("open", "prio") and "mbit_payload" in r:
        out.setdefault((r["mode"], "priv"), []).append((lab, round(r["mbit_payload"])))
for k in sorted(out, key=str):
    v = out[k]
    if k[1] == "priv":
        print(k, v); continue
    print(k, "PUT", [(round(a,1), round(b,2), l) for a,b,l,_ in v["put"]], "gets outside upload window:", v["get_outside"])
    for lab, xs in sorted(v["get"].items()):
        rt = sum(x[1] for x in xs); sg = sum(x[2] for x in xs)
        print("   ", lab, "n=%d" % len(xs), "GET-socket retr %d/%d = %.2f%%" % (rt, sg, 100*rt/max(sg,1)), "p99", [round(x[3]) for x in xs], "p50", [round(x[4]) for x in xs])
print()
for f in sorted(glob.glob("sample-*-*-*.txt")):
    L = [l.split() for l in open(f) if l[0].isdigit()]
    L = [list(map(float, x)) for x in L]
    if "prio" in f:
        busy = [x for x in L if x[4] > 500]
    else:
        busy = [x for x in L if x[1] > 500]
    if not busy: print(f, "no busy seconds"); continue
    med = lambda i: round(st.median(x[i] for x in busy))
    print(f, "busy_s=%d" % len(busy), "nic=%d" % med(1), "vlan=%d" % med(2), "e51=%d" % med(3), "e52(public)=%d" % med(4), "e52_max=%d" % max(x[4] for x in busy), "cake_drops=%d" % sum(x[5] for x in busy), "host_retr_med=%.2f%%" % st.median(x[6] for x in busy))
