#!/usr/bin/env python3
"""giga alert: a prod correctness check that fails in TWO consecutive synthetic runs pages.

Delivery: the same Better Stack project prod's alert-cron raises into (Sentry
protocol, DSN in /etc/giga/alert.dsn, mode 600). One event per failing check,
message = fingerprint ("giga-eval: <check> failing on prod"), so each check
groups into its own issue. Re-raised every 6 h while it keeps failing; a check
that recovers clears. Always writes /var/lib/giga/watch.txt: one line the
hourly PAE watch reads ("OK ..." or "ALERT ...").

  python3 alert.py /var/lib/giga/results.jsonl [--test]   (installed as /opt/giga/alert.py)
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


def main():
    path = sys.argv[1]
    if "--test" in sys.argv:
        print("test event HTTP", send("giga-eval: alert path test (ignore)", level="info", tags={"alertKey": "giga.test"}))
        return
    rows = [json.loads(x) for x in open(path) if x.strip()]
    runs = [r["run"] for r in rows if r.get("header") and r.get("target") == "prod"][-2:]
    by_run = {run: {r["check"]: r for r in rows if r.get("run") == run and not r.get("header")} for run in runs}
    state = json.load(open(STATE)) if os.path.exists(STATE) else {}
    now = time.time()
    failing = []
    if len(runs) == 2:
        a, b = by_run[runs[0]], by_run[runs[1]]
        for chk, r in b.items():
            if r["kind"] == "correctness" and r["status"] in ("fail", "error") and a.get(chk, {}).get("status") in ("fail", "error"):
                failing.append(r)
    lines = []
    for r in failing:
        key = r["check"]
        last = state.get(key, 0)
        if now - last >= REALERT_S:
            try:
                code = send(f"giga-eval: {key} failing on prod", tags={"alertKey": f"giga.{key}", "severity": "critical"},
                            extra={"detail": r["detail"][:1000], "runs": runs})
                state[key] = now
                lines.append(f"ALERT {key} (raised, HTTP {code}): {r['detail'][:160]}")
            except Exception as e:  # noqa: BLE001
                lines.append(f"ALERT {key} (raise FAILED: {e}): {r['detail'][:160]}")
        else:
            lines.append(f"ALERT {key} (still failing; raised {int((now - last) / 60)} min ago): {r['detail'][:160]}")
    for key in list(state):
        if key not in {r["check"] for r in failing}:
            state.pop(key)
    json.dump(state, open(STATE, "w"))
    last_run = by_run.get(runs[-1], {}) if runs else {}
    summary = (f"prod synthetic {runs[-1] if runs else '-'}: {sum(r['status'] == 'pass' for r in last_run.values())} pass, "
               f"{sum(r['status'] in ('fail', 'error') for r in last_run.values())} fail")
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
