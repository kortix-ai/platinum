"""giga report: one scorecard per run, what changed since the run before, and which checks flake.

A run is the header line `giga.py run` writes plus one row per check (core.run_check).
Everything here is computed from those JSONL files alone, so the same code serves the
scheduled bench/prod runs, the per-deploy Dev watch and a hand-run area pass.

  scorecard  counts per area, the failing checks, start-kind TTFC, load/flow numbers,
             API coverage, wall time
  diff       each check of this run against ITS most recent earlier result on the same
             target (a run may cover only some checks):
               regression   pass before, fail/error now, and not flaky
               flaky        pass before, fail/error now, but the check flips (or passed on retry)
               fixed        fail/error before, pass now
               known        fail/error before and now
               new_failing  no earlier result, fail/error now
             perf drift: a start-kind timing whose p50 moved more than max(15%, 100 ms)
             against the median p50 of the last 5 runs that measured it (needs >= 3 such runs)
  flaky      per check over its last N results (retries included): a check whose
             pass/fail state flipped >= 3 times, or that failed and then passed on a
             retry, is FLAKY. Flaky checks stay visible; they are never alerted on as
             regressions and the release gate does not charge them.
"""
from __future__ import annotations

import glob
import os
import json
import re
import statistics
import time

BAD = ("fail", "error")
FLAKY_FLIPS = 3          # pass<->fail flips within the window that make a check flaky
FLAKY_WINDOW = 10        # results per check considered
DRIFT_RUNS = 5           # perf: baseline = median p50 of this many earlier runs
DRIFT_MIN_RUNS = 3       # ... and no drift call on fewer (one Dev run against another is noise: ±40% seen)
DRIFT_PCT, DRIFT_MS = 0.15, 100.0
# load/flow metrics worth a line in the text scorecard (all of them are in the JSON)
KEY_METRIC = r"(\.p90|\.p99|err_rate|refused\w*|^shed|slowdown\w*|MBps|all_running_s|host_cpu_s_per_op)$"


# ---------------------------------------------------------------- loading
def load_rows(paths):
    rows = []
    for p in paths:
        for f in sorted(glob.glob(p)) or [p]:
            try:
                with open(f) as fh:
                    for line in fh:
                        if line.strip():
                            try:
                                rows.append(json.loads(line))
                            except ValueError:
                                pass
            except OSError:
                pass
    return rows


def runs_of(rows, target):
    """[(run_id, {"header", "rows": {check: row}, "retry": {check: row}})] for one target, oldest first.
    A run whose header says rerun_of=X is folded into X as retries, not counted as a run."""
    runs, reruns = {}, {}
    for r in rows:
        if r.get("target") != target or not r.get("run"):
            continue
        e = runs.setdefault(r["run"], {"header": None, "rows": {}, "retry": {}})
        if r.get("header"):
            e["header"] = r
            if r.get("rerun_of"):
                reruns[r["run"]] = r["rerun_of"]
        else:
            e["rows"][r["check"]] = r
    for rid, parent in reruns.items():
        child = runs.pop(rid)
        if parent in runs:
            runs[parent]["retry"].update(child["rows"])

    def started(item):
        e = item[1]
        if e["header"] and e["header"].get("ts"):
            return e["header"]["ts"]
        return min((r.get("ts", 0) for r in e["rows"].values()), default=0)
    return sorted((it for it in runs.items() if it[1]["rows"]), key=started)


def _pct(v, q):
    v = sorted(v)
    return v[min(len(v) - 1, int(q * (len(v) - 1) + 0.5))] if v else None


def _flat_numbers(d, prefix="", out=None, depth=0):
    """Numeric leaves of a metrics dict, dotted keys, two levels deep (lists of dicts by their 'c'/'n' key)."""
    out = {} if out is None else out
    if depth > 3:
        return out
    if isinstance(d, dict):
        for k, v in d.items():
            key = f"{prefix}{k}"
            if isinstance(v, bool):
                continue
            if isinstance(v, (int, float)):
                out[key] = v
            elif isinstance(v, (dict, list)):
                _flat_numbers(v, key + ".", out, depth + 1)
    elif isinstance(d, list):
        for i, v in enumerate(d):
            tag = v.get("c", i) if isinstance(v, dict) else i
            _flat_numbers(v, f"{prefix}{tag}.", out, depth + 1)
    return out


def effective(e, check):
    """(status, retry_status) of a check in a run entry."""
    r = e["rows"].get(check)
    t = e["retry"].get(check)
    return (r["status"] if r else None), (t["status"] if t else None)


# ---------------------------------------------------------------- flaky
def history(runs, check, upto=None):
    """Non-skip statuses of a check, oldest first, retries placed right after their run."""
    seq = []
    for rid, e in runs:
        st, rt = effective(e, check)
        if st and st != "skip":
            seq.append(st)
        if rt and rt != "skip":
            seq.append(rt)
        if rid == upto:
            break
    return seq


def measured_flaky(target=None, path=None):
    """{check: {"baseline_rate", "baseline_dir"}} from flake.py's N-rounds-in-a-row baseline
    (GIGA_FLAKES, default /var/lib/giga/flakes.json) for the same target. History needs ~10
    runs to see a 1-in-5 flake; the baseline has measured it already."""
    path = path or os.environ.get("GIGA_FLAKES", "/var/lib/giga/flakes.json")
    try:
        b = json.load(open(path))
    except (OSError, ValueError):
        return {}
    if target and b.get("target") and target not in b["target"].split(","):
        return {}
    return {r["check"]: {"baseline_rate": r["flake_rate"], "baseline_dir": b.get("dir")}
            for r in b.get("rows", []) if r.get("flake_rate", 0) > 0}


def flaky(runs, upto=None, window=FLAKY_WINDOW, target=None):
    """{check: {"flips", "n", "fails", "retry_pass"}} for every check judged flaky, from this
    target's history plus the measured flake baseline (measured_flaky)."""
    checks = {c for _, e in runs for c in e["rows"]}
    out = {}
    if target is None and runs:
        target = (runs[-1][1].get("header") or {}).get("target")
    for c, m in measured_flaky(target).items():
        out[c] = {"flips": None, "n": None, "fails": None, "retry_pass": 0, **m}
    for c in sorted(checks):
        seq = history(runs, c, upto)[-window:]
        flips = sum((a in BAD) != (b in BAD) for a, b in zip(seq, seq[1:]))
        retry_pass = 0
        tail = runs if upto is None else runs[:[r for r, _ in runs].index(upto) + 1]
        for _, e in tail[-window:]:
            st, rt = effective(e, c)
            retry_pass += st in BAD and rt == "pass"
        if flips >= FLAKY_FLIPS or retry_pass:
            out[c] = {"flips": flips, "n": len(seq), "fails": sum(s in BAD for s in seq), "retry_pass": retry_pass}
    return out


# ---------------------------------------------------------------- scorecard
def scorecard(rid, e, ops=None):
    h = e["header"] or {}
    rows = list(e["rows"].values())
    counts = {s: sum(r["status"] == s for r in rows) for s in ("pass", "fail", "error", "skip")}
    areas = {}
    for r in rows:
        a = areas.setdefault(r["category"], {"pass": 0, "fail": 0, "error": 0, "skip": 0})
        a[r["status"]] += 1
    failing = [{"check": r["check"], "area": r["category"], "status": r["status"],
                "retry": e["retry"].get(r["check"], {}).get("status"),
                "detail": " ".join((r.get("detail") or "").split())[:200]}
               for r in sorted(rows, key=lambda r: (r["category"], r["check"])) if r["status"] in BAD]
    start_kinds = {}
    for r in rows:
        if r["category"] == "startkind" and r["status"] == "pass":
            for k, v in r["timings"].items():
                start_kinds.setdefault(k, []).extend(v)
    start_kinds = {k: {"n": len(v), "p50": _pct(v, .5), "p90": _pct(v, .9)} for k, v in sorted(start_kinds.items()) if v}
    load = {}
    for r in rows:
        if r["category"] in ("load", "flow"):
            load[r["check"]] = {"status": r["status"],
                                "timings": {k: {"n": len(v), "p50": _pct(v, .5), "p90": _pct(v, .9)} for k, v in r["timings"].items() if v},
                                "metrics": _flat_numbers(r.get("metrics") or {})}
    t0 = h.get("ts") or min((r.get("ts", 0) - r.get("wall_ms", 0) / 1000 for r in rows), default=0)
    t1 = max((r.get("ts", 0) for r in rows), default=t0)
    card = {"target": h.get("target") or (rows[0]["target"] if rows else None), "run": rid, "sha": h.get("sha"),
            "started": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(t0)) if t0 else None,
            "wall_s": round(t1 - t0) if t0 else None, "planned": len(h.get("checks") or []) or None,
            "n": len(rows), "counts": counts, "areas": dict(sorted(areas.items())), "failing": failing,
            "start_kinds": start_kinds, "load": load, "incomplete": bool(h.get("checks")) and len(rows) < len(h["checks"])}
    if ops:
        card["coverage"] = coverage(ops, rows)
    mats = matrices(e)
    if mats:
        card["continuity"] = {k: {kk: m.get(kk) for kk in ("rows", "cols", "reps", "intensity", "cells", "severity1")}
                              for k, m in mats.items()}
    return card


# ---------------------------------------------------------------- continuity (CONTINUITY.md)
GRADE = {"✓": 0, "~": 1, "?": 2, "✗": 3}


def matrices(e):
    """{check: matrix} of every continuity run in one run's rows."""
    out = {}
    for r in e["rows"].values():
        m = (r.get("metrics") or {}).get("continuity")
        if isinstance(m, dict) and m.get("cells"):
            out[r["check"]] = m
    return out


def matrix_text(m):
    cols = m["cols"]
    lines = [f"    continuity: {m.get('intensity')} intensity, {m.get('reps')} reps per cell (✓ uninterrupted, ~ degraded, ? unproven, ✗ interrupted, — n/a)",
             "          " + "".join(f"{c:>5}" for c in cols)]
    for r in m["rows"]:
        lines.append(f"    {r:>5} " + "".join(f"{m['cells'].get(f'{r}|{c}', {}).get('grade', ' '):>5}" for c in cols))
    for k, v in m["cells"].items():
        if v.get("grade") in ("~", "✗", "?", "—"):
            lines.append(f"    {k.replace('|', '×')} {v['grade']}: " + "; ".join(v.get("reasons") or [])[:160])
    if m.get("severity1"):
        lines.append("    SEVERITY-1 state loss: " + "; ".join(m["severity1"])[:300])
    return lines


def continuity_diff(runs, rid):
    """Each cell against the most recent comparable matrix; losing proof is a regression,
    never a passing/ignored cell. Proven interruptions remain the worst grade."""
    idx = [r for r, _ in runs].index(rid)
    cur = matrices(runs[idx][1])
    worse, better = [], []
    for chk, m in cur.items():
        for cell, v in m["cells"].items():
            now = v.get("grade")
            if now not in GRADE:
                continue
            for prid, e in reversed(runs[:idx]):
                pm = matrices(e).get(chk)
                if not pm or pm.get("intensity") != m.get("intensity"):
                    continue
                prev = (pm["cells"].get(cell) or {}).get("grade")
                if prev not in GRADE:
                    continue
                item = {"cell": cell.replace("|", "×"), "prev": prev, "now": now, "prev_run": prid,
                        "reasons": (v.get("reasons") or [])[:3]}
                if GRADE[now] > GRADE[prev]:
                    worse.append(item)
                elif GRADE[now] < GRADE[prev]:
                    better.append(item)
                break
    return {"worse": worse, "better": better}


def coverage(ops, rows):
    hit = set()
    for r in rows:
        if r["status"] != "pass":
            continue
        for call in r.get("calls", []):
            m, p, _ = call.split(" ", 2)
            for _tag, om, tpl, rx in ops:
                if om == m and rx.match(p):
                    hit.add(f"{om} {tpl}")
                    break
    total = len({f"{om} {tpl}" for _t, om, tpl, _r in ops})
    return {"total": total, "passing": len(hit), "pct": round(100.0 * len(hit) / max(total, 1), 1)}


# ---------------------------------------------------------------- diff
def diff(runs, rid, flaky_set=None):
    """This run's checks against their most recent earlier result on the same target."""
    idx = [r for r, _ in runs].index(rid)
    cur = runs[idx][1]
    earlier = runs[:idx]
    flaky_set = flaky(runs, upto=rid) if flaky_set is None else flaky_set
    out = {"regression": [], "flaky": [], "fixed": [], "known": [], "new_failing": [], "drift": [],
           "against": earlier[-1][0] if earlier else None}
    for c, r in sorted(cur["rows"].items()):
        now, retry = effective(cur, c)
        if now == "skip":
            continue
        prev, prev_run = None, None
        for prid, e in reversed(earlier):
            st, rt = effective(e, c)
            st = rt if (st in BAD and rt == "pass") else st  # a run that passed on retry counts as pass
            if st and st != "skip":
                prev, prev_run = st, prid
                break
        item = {"check": c, "area": r["category"], "now": now, "retry": retry, "prev": prev, "prev_run": prev_run,
                "detail": " ".join((r.get("detail") or "").split())[:200]}
        if now in BAD:
            if prev == "pass":
                (out["flaky"] if (c in flaky_set or retry == "pass") else out["regression"]).append(item)
            elif prev in BAD:
                out["known"].append(item)
            else:
                out["new_failing"].append(item)
        elif now == "pass" and prev in BAD:
            out["fixed"].append(item)
    # perf: start-kind p50 against the median p50 of the last DRIFT_RUNS runs that measured it
    def p50s(e):
        got = {}
        for r in e["rows"].values():
            if r["category"] == "startkind" and r["status"] == "pass":
                for k, v in r["timings"].items():
                    got.setdefault(k, []).extend(v)
        return {k: _pct(v, .5) for k, v in got.items() if v}
    now_p50 = p50s(cur)
    for k, v in sorted(now_p50.items()):
        base = [p for _, e in earlier for kk, p in p50s(e).items() if kk == k][-DRIFT_RUNS:]
        if len(base) < DRIFT_MIN_RUNS:
            continue
        b = statistics.median(base)
        if abs(v - b) > max(DRIFT_PCT * b, DRIFT_MS):
            out["drift"].append({"timing": k, "p50": round(v, 1), "baseline_p50": round(b, 1), "runs": len(base),
                                 "pct": round(100.0 * (v - b) / b, 1) if b else None,
                                 "direction": "slower" if v > b else "faster"})
    cd = continuity_diff(runs, rid)
    out["continuity_worse"], out["continuity_better"] = cd["worse"], cd["better"]
    return out


# ---------------------------------------------------------------- text
def text(card, d=None, fl=None):
    c = card["counts"]
    cov = card.get("coverage")
    lines = [f"giga {card['target']} run {card['run']}  sha {card.get('sha') or '-'}  {card.get('started') or ''}  "
             f"wall {round((card.get('wall_s') or 0) / 60)} min  {card['n']} checks"
             + (f" of {card['planned']} planned (INCOMPLETE: still running, or cut short)" if card.get("incomplete") else "")
             + (" (the run hit its wall cap)" if card.get("timed_out") else ""),
             f"  {c['pass']} pass  {c['fail']} fail  {c['error']} error  {c['skip']} skip"
             + (f"   API coverage {cov['pct']}% ({cov['passing']}/{cov['total']} ops by a passing check)" if cov else "")]
    if d is not None:
        lines.append(f"  vs earlier results (latest earlier run {d.get('against') or 'none'}):")
        for key, label in (("regression", "REGRESSION"), ("flaky", "FLAKY"), ("new_failing", "NEW FAILING"),
                           ("fixed", "FIXED"), ("known", "KNOWN FAILING")):
            items = d[key]
            if not items:
                continue
            lines.append(f"    {label} ({len(items)})")
            for i in items[:25]:
                extra = f" retry={i['retry']}" if i.get("retry") else ""
                lines.append(f"      {i['check']}  {i['prev'] or '-'} -> {i['now']}{extra}  {i['detail'][:110]}")
        for dr in d["drift"]:
            lines.append(f"    PERF {dr['direction'].upper()} {dr['timing']}: p50 {dr['p50']:.0f} ms vs {dr['baseline_p50']:.0f} ms "
                         f"(median of {dr['runs']} runs, {dr['pct']:+.0f}%)")
        for i in d.get("continuity_worse") or []:
            lines.append(f"    CONTINUITY WORSE {i['cell']}: {i['prev']} -> {i['now']}  " + "; ".join(i["reasons"])[:120])
        for i in d.get("continuity_better") or []:
            lines.append(f"    continuity better {i['cell']}: {i['prev']} -> {i['now']}")
        if not any(d.get(k) for k in ("regression", "flaky", "new_failing", "fixed", "known", "drift",
                                      "continuity_worse", "continuity_better")):
            lines.append("    nothing changed")
    elif card["failing"]:
        lines.append(f"  failing ({len(card['failing'])}):")
        for f in card["failing"][:40]:
            lines.append(f"    {f['status'].upper():5s} {f['check']}  {f['detail'][:110]}")
    lines.append("  area           pass fail  err skip")
    for a, v in card["areas"].items():
        lines.append(f"    {a:13s} {v['pass']:4d} {v['fail']:4d} {v['error']:4d} {v['skip']:4d}")
    if card["start_kinds"]:
        lines.append("  start kinds (ms)                 p50     p90    n")
        for k, v in card["start_kinds"].items():
            lines.append(f"    {k:28s} {v['p50']:7.0f} {v['p90']:7.0f} {v['n']:4d}")
    for chk, v in card["load"].items():
        t = " ".join(f"{k}={x['p50']:.0f}" for k, x in list(v["timings"].items())[:8])
        m = [f"{k}={x:g}" for k, x in v["metrics"].items() if re.search(KEY_METRIC, k)][:10]
        lines.append(f"  {v['status'].upper():5s} {chk}: {t}" + (f"\n          {' '.join(m)}" if m else ""))
    for chk, m in (card.get("continuity") or {}).items():
        lines.append(f"  {chk}:")
        lines += matrix_text(m)
    if fl:
        lines.append(f"  flaky checks ({len(fl)}): " + ", ".join(
            f"{k} (" + (f"{v['flips']} flips/{v['n']}" if v.get("flips") is not None
                        else f"baseline {100 * v['baseline_rate']:.0f}%")
            + (f", {v['retry_pass']} retry-pass" if v.get('retry_pass') else "") + ")"
            for k, v in sorted(fl.items())))
    return "\n".join(lines)
