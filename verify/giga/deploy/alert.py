#!/usr/bin/env python3
"""giga alert: prod synthetic failures and slowdowns that page.

Two rules, both needing TWO consecutive bad runs (one bad sample is noise, two is a trend):
  correctness  a prod check fails (or errors) in the last two runs that CONTAIN it; the 15-min
               pulse and the hourly journey run different sets, so "consecutive" is per check
  perf         a prod start kind or journey step (a *_ttfc timing) is slower than 2x its 7-day
               median in each of its last two runs (needs >= 12 earlier runs as the baseline;
               the run value is its worst sample)

Delivery: the same Better Stack project prod's alert-cron raises into (Sentry
protocol, DSN in /etc/giga/alert.dsn, mode 600). One event per failing check,
message = fingerprint ("giga-eval: <check> failing on prod"), so each check
groups into its own issue. Re-raised every 6 h while it keeps failing; a check
that recovers clears. Always writes /var/lib/giga/watch.txt: one line the
hourly PAE watch reads ("OK ..." or "ALERT ...").

  python3 alert.py /var/lib/giga/results.jsonl [--series /var/lib/giga/prod-series.jsonl] [--test]
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
import uuid

STATE = "/var/lib/giga/alerted.json"
WATCH = "/var/lib/giga/watch.txt"
DSN_FILE = "/etc/giga/alert.dsn"
REALERT_S = 6 * 3600


def send(message, level="error", tags=None, extra=None):
    dsn = open(DSN_FILE).read().strip()
    proto, rest = dsn.split("://", 1)
    key, hostpath = rest.split("@", 1)
    host, project = hostpath.rsplit("/", 1)
    url = f"{proto}://{host}/api/{project}/store/"
    ev = {"event_id": uuid.uuid4().hex, "timestamp": time.time(), "level": level, "platform": "python",
          "logger": "giga-eval", "message": {"formatted": message}, "fingerprint": [message],
          "tags": {"source": "giga-eval", **(tags or {})}, "extra": extra or {}, "server_name": os.uname().nodename}
    req = urllib.request.Request(url, data=json.dumps(ev).encode(), method="POST", headers={
        "Content-Type": "application/json",
        "X-Sentry-Auth": f"Sentry sentry_version=7, sentry_key={key.split(':')[0]}, sentry_client=giga-eval/1"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status


PERF_FACTOR = 2.0
PERF_MIN_BASE = 12


def correctness_failures(rows):
    """[(check, last result)] for prod checks whose last two results (runs containing them) failed."""
    per = {}
    for r in rows:
        if r.get("header") or r.get("target") != "prod" or r.get("kind") != "correctness":
            continue
        per.setdefault(r["check"], []).append(r)
    out = []
    for chk, rs in per.items():
        rs.sort(key=lambda r: r["ts"])
        if len(rs) >= 2 and all(x["status"] in ("fail", "error") for x in rs[-2:]):
            out.append((chk, rs[-1], [x["run"] for x in rs[-2:]]))
    return out


def perf_regressions(series_path, now=None):
    """[(key, detail)] for *_ttfc timings over 2x their 7-day median in both of their last two runs."""
    now = now or time.time()
    runs = {}
    for line in open(series_path):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if r.get("status") != "pass" or now - r["ts"] > 7 * 86400:
            continue
        for k, v in (r.get("t") or {}).items():
            if k.endswith("_ttfc") and v:
                runs.setdefault(k, []).append((r["ts"], max(v), r["run"]))
    out = []
    for k, vs in runs.items():
        vs.sort()
        base = [v for _, v, _ in vs[:-2]]
        if len(vs) < 2 or len(base) < PERF_MIN_BASE:
            continue
        med = sorted(base)[len(base) // 2]
        last = vs[-2:]
        if all(v > PERF_FACTOR * med for _, v, _ in last):
            out.append((f"perf.{k}", f"{k}: last two runs {', '.join(f'{v:.0f} ms' for _, v, _ in last)} > "
                                     f"{PERF_FACTOR:.0f}x the 7-day median {med:.0f} ms ({len(base)} runs)",
                        [run for _, _, run in last]))
    return out


def main():
    path = sys.argv[1]
    series = sys.argv[sys.argv.index("--series") + 1] if "--series" in sys.argv else None
    if "--test" in sys.argv:
        print("test event HTTP", send("giga-eval: alert path test (ignore)", level="info", tags={"alertKey": "giga.test"}))
        return
    rows = [json.loads(x) for x in open(path) if x.strip()]
    state = json.load(open(STATE)) if os.path.exists(STATE) else {}
    now = time.time()
    failing = [(chk, r["detail"], runs) for chk, r, runs in correctness_failures(rows)]
    if series and os.path.exists(series):
        failing += perf_regressions(series, now)
    lines = []
    for key, detail, runs in failing:
        last = state.get(key, 0)
        what = "slower than 2x its 7-day median on prod" if key.startswith("perf.") else "failing on prod"
        if now - last >= REALERT_S:
            try:
                code = send(f"giga-eval: {key} {what}", tags={"alertKey": f"giga.{key}", "severity": "critical"},
                            extra={"detail": detail[:1000], "runs": runs})
                state[key] = now
                lines.append(f"ALERT {key} (raised, HTTP {code}): {detail[:160]}")
            except Exception as e:  # noqa: BLE001
                lines.append(f"ALERT {key} (raise FAILED: {e}): {detail[:160]}")
        else:
            lines.append(f"ALERT {key} (still {'slow' if key.startswith('perf.') else 'failing'}; raised {int((now - last) / 60)} min ago): {detail[:160]}")
    for key in list(state):
        if key not in {k for k, _, _ in failing}:
            state.pop(key)
    json.dump(state, open(STATE, "w"))
    heads = [r for r in rows if r.get("header") and r.get("target") == "prod"]
    parts = []
    for label in ("prod", "prod-journey"):
        hs = [h for h in heads if (h.get("label") or "prod") == label]
        if not hs:
            continue
        run = hs[-1]["run"]
        rs = [r for r in rows if r.get("run") == run and not r.get("header")]
        parts.append(f"{label} {run}: {sum(r['status'] == 'pass' for r in rs)} pass, "
                     f"{sum(r['status'] in ('fail', 'error') for r in rs)} fail")
    summary = "prod synthetic " + ("; ".join(parts) or "-")
    open(WATCH, "w").write("\n".join(lines or [f"OK {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())} {summary}"]) + "\n")
    try:  # served next to the summary so `pae status` (the hourly watch) reads it without ssh
        with open("/var/lib/bench-suite/giga-watch.txt.tmp", "w") as fh:
            fh.write(open(WATCH).read())
        os.replace("/var/lib/bench-suite/giga-watch.txt.tmp", "/var/lib/bench-suite/giga-watch.txt")
    except OSError:
        pass
    print(open(WATCH).read().strip())


if __name__ == "__main__":
    main()
