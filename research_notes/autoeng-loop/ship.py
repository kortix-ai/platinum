#!/usr/bin/env python3
"""The wins pipeline: every candidate that beat prod on the eval, walked to prod.

A WIN on the twin is worth nothing until users feel it. For each tracked PR this
reads, from the systems of record (never from memory):

  rated     the eval's verdict and effect (leaderboard on the bench CP)
  confirmed the BAAB re-run of a WIN, when one finished
  pr        draft/ready, the Platinum CI checks, merged (gh)
  promoted  the merge commit on gh/staging, gh/prod (git)
  live      prod hosts whose agent build contains it / the prod CP's build (prod DB + CP, read-only)
  measured  the prod effect recorded in calibration.jsonl (prod_effect.py)

and names ONE next action per PR. The stage a PR stalls at is the machine's
bottleneck; `--json FILE` writes the table for the panel's WINS card.

  python3 ship.py                 # table
  python3 ship.py --json /tmp/wins.json
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import calendar
import json
import os
import subprocess
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "../.."))
BENCH = "http://78.232.61.137:8080"
GH = "kortix-ai/platinum"
KEY = os.path.expanduser("~/.ssh/platinum_prod_ed25519")
CP = "ubuntu@51.158.243.127"
CALIB = os.path.join(HERE, "calibration.jsonl")
STATE = os.path.join(HERE, "ship_state.json")  # when each PR was first seen live on prod, and where
CANARY = "51.158.248.122"  # general-pool prod host that takes an agent build first; the other hosts are the DiD control
CANARY_HOURS = 24
# Fleet-wide changes rolled host by host (no canary/control split): any DiD window overlapping one drops it.
FLEET_EXCLUDES = [("2026-10-18 01:53", "2026-10-18 04:28")]  # CVE CH 0001-0006, ch_only, last flip + 1 h
TRACK = os.path.join(HERE, "ship_track.json")  # {"<pr>": {"note": ..., "measure": "<prod metric/command>"}}
PROD_WAIT_S_PER_DAY = 130_000  # evalspec exam-v4: the prod user-wait the score is a share of


def sh(*cmd, timeout=60):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=REPO)
    return r.returncode, r.stdout


def is_ancestor(a, b):
    return bool(a and b) and sh("git", "merge-base", "--is-ancestor", a, b)[0] == 0


def has_commit(sha):
    return sh("git", "cat-file", "-e", f"{sha}^{{commit}}")[0] == 0


def prod_versions():
    """{host_id: agent sha12} and the CP's source sha, read-only."""
    q = ("SET default_transaction_read_only=on; BEGIN READ ONLY; "
         "SELECT id || ' ' || coalesce(public_ip::text,'') || ' ' || coalesce(agent_version,'') FROM hosts "
         "WHERE state NOT IN ('deleted','retired'); COMMIT;")
    cmd = ("sudo -n bash -c 'set -a; . /etc/platinum.env; set +a; psql \"$DATABASE_URL\" -X -A -t -q' <<'SQL'\n" + q +
           "\nSQL\nsudo -n grep -oE '^PT_SOURCE_VERSION=git:[0-9a-f]+' /etc/platinum.env")
    _, out = sh("ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", CP, cmd, timeout=60)
    hosts, cp = {}, None
    for line in out.splitlines():
        if line.startswith("PT_SOURCE_VERSION="):
            cp = line.split("git:")[1]
        elif line.startswith("host_") and "git:" in line:
            hid, ip, ver = line.split(" ", 2)
            hosts[hid] = {"ip": ip, "sha": ver.split("git:")[1].strip()}
    return hosts, cp


def agent_installed_ts(ip):
    """When this host's agent binary was installed, read-only: deploy-hosts installs it with
    `install` (no -p), which stamps the file's mtime, so this is the roll time of the build."""
    _, out = sh("ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", f"ubuntu@{ip}",
                "stat -c %Y /usr/local/bin/host-agent", timeout=25)
    try:
        return float(out.split()[0])
    except (IndexError, ValueError):
        return None


def host_builds(hosts, state):
    """Since when each host runs its agent build, kept in ship_state["_hosts"]. A changed (or never
    dated) build is dated by its binary's install time; a host we cannot read is dated by the first
    run that saw the change (at most one pae wins interval late), or left undated on first sight."""
    known = state.setdefault("_hosts", {})
    for v in hosts.values():
        k = known.get(v["ip"])
        if k and k.get("sha") == v["sha"] and k.get("since"):
            v.update(since=k["since"], since_src=k.get("src"))
            continue
        ts = agent_installed_ts(v["ip"])
        if ts:
            src = "agent binary installed"
        elif k and k.get("sha") and k.get("sha") != v["sha"]:
            ts, src = time.time(), "first seen by ship.py"
        else:
            src = None
        known[v["ip"]] = {"sha": v["sha"], "since": ts, "src": src}
        v.update(since=ts, since_src=src)


def canary_state(rows, hosts, head):
    """The canary = the hosts running exactly the prod head's agent build while the others do not.
    Its gate is due CANARY_HOURS after the first canary host got the build; the verdict is the
    full-roll gate ship.py applied to the measured PRs a full roll would ship."""
    if not head or not hosts:
        return None
    on = sorted((v for v in hosts.values() if v["sha"] and head.startswith(v["sha"])), key=lambda v: v["ip"])
    c = {"build": head[:12], "hosts": [v["ip"] for v in on], "total": len(hosts),
         "others": sorted({v["sha"] for v in hosts.values() if v not in on})}
    if not on:
        return dict(c, state="none")
    if len(on) == len(hosts):
        return dict(c, state="rolled")
    dated = [v["since"] for v in on if v.get("since")]
    c["since"] = min(dated) if dated else None
    c["since_src"] = next((v.get("since_src") for v in on if v.get("since") == c["since"]), None)
    c["gate_ts"] = c["since"] + CANARY_HOURS * 3600 if c["since"] else None
    ship = [r for r in rows if r.get("on_prod") and "agent" in r["kind"].split("+")]
    blocked = [r for r in ship if r["next"].startswith("full-roll gate BLOCKED")]
    passed = [r for r in ship if r["next"].startswith("roll the rest")]
    why = []
    for r in blocked:
        for w in r["next"].split(":", 1)[1].split(" — ")[0].split(";"):
            if w.strip() and w.strip() not in why:
                why.append(w.strip())
    c["verdict"] = "BLOCKED" if blocked else "PASS" if passed else None
    c["why"], c["blocked_prs"], c["passed_prs"] = why, [r["pr"] for r in blocked], [r["pr"] for r in passed]
    if c["gate_ts"] and time.time() < c["gate_ts"]:
        c["state"] = "soaking"
    else:
        c["state"] = {"BLOCKED": "blocked", "PASS": "pass"}.get(c["verdict"], "measure")
    return c


def dev_cp_version():
    """The Development CP's deployed source sha (stamped only by a successful blue-green swap)."""
    _, out = sh("ssh", "-i", os.path.expanduser("~/.ssh/daytonah_ed25519"), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                "ubuntu@151.115.144.133", "sudo -n grep -oE '^PT_SOURCE_VERSION=git:[0-9a-f]+' /etc/platinum.env", timeout=30)
    return out.strip().split("git:")[1] if "git:" in out else None


def pr_view(n):
    _, out = sh("gh", "pr", "view", str(n), "-R", GH, "--json",
                "number,title,state,isDraft,mergedAt,mergeCommit,headRefName,headRefOid,files,statusCheckRollup")
    try:
        return json.loads(out)
    except ValueError:
        return None


def ci_of(p):
    checks = [c for c in p.get("statusCheckRollup") or [] if str(c.get("name") or c.get("context") or "").startswith("Platinum /")]
    if not checks:
        return "none"
    st = [(c.get("name") or c.get("context"), (c.get("conclusion") or c.get("state") or c.get("status") or "").upper()) for c in checks]
    bad = [n.split("/ ", 1)[-1] for n, s in st if s in ("FAILURE", "ERROR", "CANCELLED", "TIMED_OUT")]
    if bad:
        return "red: " + ",".join(bad[:3])
    if any(s not in ("SUCCESS", "SKIPPED", "NEUTRAL") for _, s in st):
        return "running"
    return "green"


def kind_of(p):
    paths = [f["path"] for f in p.get("files") or []]
    k = set()
    for x in paths:
        if x.startswith("hosts/host-agent/"):
            k.add("agent")
        elif x.startswith(("apps/api/", "packages/")):
            k.add("cp")
        elif x.startswith(("hosts/invm-agent/", "infra/guest", "hosts/pt-init", "infra/scripts/build-guest")):
            k.add("guest")
    return k or {"other"}


def bench_rows(lb, n, head, branch=None):
    """The eval's entries for PR n: by pr field, the head sha in the id, or the branch
    slug (submit.sh names a ref gh/<branch> as gh-<branch>-<sha7>; a branch updated
    from main has a new head but is still the same candidate)."""
    slug = "gh-" + branch.replace("/", "-") + "-" if branch else None
    mine = lambda x: (x.get("pr") == n or (head and head[:7] in (x.get("id") or ""))
                      or (slug and (x.get("id") or "").startswith(slug)))
    es = [e for e in lb.get("entries") or [] if mine(e)]
    first = [e for e in es if not e.get("confirm_of")]
    conf = [e for e in es if e.get("confirm_of")]
    now = lb.get("now") or {}
    pending = (lb.get("queue") or []) + ([{"id": now["id"], "pr": None}] if now.get("state") == "rating" and now.get("id") else [])
    queued = [q for q in pending if mine(q)]
    return first, conf, queued


def stage(n, p, lb, hosts, cp, calib, track, state, dev_cp=None):
    head = p.get("headRefOid")
    first, conf, queued = bench_rows(lb, n, head, p.get("headRefName"))
    best = sorted(first, key=lambda e: (e.get("exam") or "", e.get("ts") or 0))[-1] if first else None
    kinds = kind_of(p)
    merge = (p.get("mergeCommit") or {}).get("oid")
    row = {"pr": n, "title": p.get("title", "")[:70], "kind": "+".join(sorted(kinds)), "state": p.get("state"),
           "draft": p.get("isDraft"), "ci": ci_of(p), "merged": bool(p.get("mergedAt")), "note": track.get("note")}
    if best:
        sp = best.get("speedup_pct")
        row["eval"] = {"id": best["id"], "exam": best.get("exam"), "verdict": best.get("verdict"), "speedup_pct": sp,
                       "ci_pct": best.get("ci_pct")}
        if best.get("exam") == "exam-v4" and sp is not None:
            row["eval"]["user_h_per_day"] = round(sp / 100 * PROD_WAIT_S_PER_DAY / 3600, 2)
    if conf:
        row["confirm"] = sorted(conf, key=lambda e: e.get("ts") or 0)[-1].get("verdict")
    if queued:
        row["queued"] = [q["id"] for q in queued]
    on = {"staging": False, "prod": False}
    if merge:
        sh("git", "fetch", "-q", "gh", "staging", "prod", timeout=120) if not getattr(stage, "_fetched", False) else None
        stage._fetched = True
        on = {b: is_ancestor(merge, f"gh/{b}") for b in on}
    row.update({f"on_{b}": v for b, v in on.items()})
    live = {}
    if merge and "agent" in kinds:
        known = {h: v for h, v in hosts.items() if has_commit(v["sha"])}
        on_ips = sorted(v["ip"] for v in known.values() if is_ancestor(merge, v["sha"]))
        live["agent_hosts"] = f"{len(on_ips)}/{len(hosts)}"
        if len(known) < len(hosts):
            live["agent_unknown"] = len(hosts) - len(known)
        st = state.setdefault(str(n), {})
        if on_ips and not st.get("first_live_ts"):
            st.update(first_live_ts=time.time(), first_live_ips=on_ips)  # the canary start: the DiD's --at
    if merge and "cp" in kinds and cp:
        live["cp"] = is_ancestor(merge, cp) if has_commit(cp) else None
    row["live"] = live
    meas = [c for c in calib if c.get("pr") == n]
    if meas:
        row["measured"] = meas[-1]

    # The release gate for an agent change: a twin rating of a main build that contains it.
    rel = None
    if merge and "agent" in kinds:
        rels = [e for e in lb.get("entries") or [] if (e.get("id") or "").startswith(("release-main-", "release-prod-"))
                and e.get("sha") and has_commit(e["sha"]) and is_ancestor(merge, e["sha"])]
        rel = sorted(rels, key=lambda e: e.get("ts") or 0)[-1] if rels else None
        if rel:
            row["release_gate"] = {"id": rel["id"], "verdict": rel.get("verdict"), "speedup_pct": rel.get("speedup_pct")}

    # ONE next action: the first stage that is not done.
    v = (row.get("eval") or {}).get("verdict")
    agent_all = live.get("agent_hosts", "").split("/")
    agent_done = len(agent_all) == 2 and agent_all[0] == agent_all[1]
    if track.get("blocked"):
        nxt = "BLOCKED: " + track["blocked"]
    elif p.get("state") == "CLOSED":
        nxt = "closed — nothing to ship"
    elif track.get("gate") == "release" and p.get("isDraft"):
        nxt = "mark ready + label ready-for-test"
    elif track.get("gate") == "release" and row["ci"] != "green" and not row["merged"]:
        nxt = "CI " + row["ci"]
    elif track.get("gate") == "release" and not row["merged"]:
        nxt = "merge to main (correctness fix: gated by the release rating of main, not its own)"
    elif not best and not queued and kinds & {"agent", "guest"} and not row["merged"]:
        nxt = "rate it: pae submit gh/" + p.get("headRefName", "?") + f" --pr {n} --base prod"
    elif queued and not row["merged"] and (not best or v not in ("WIN",)):
        nxt = "wait: rating queued"
    elif not row["merged"] and (v in ("INVALID", "FAIL", "FAILED") or (v == "NEUTRAL" and not track.get("ship_anyway"))):
        nxt = f"eval said {v}: fix or drop, do not ship"
    elif v == "WIN" and not conf and not row["merged"]:
        nxt = "wait: confirmation re-run" if any("confirm" in q for q in row.get("queued", [])) else "queue the BAAB confirmation"
    elif conf and row.get("confirm") not in ("CONFIRMED", "WIN") and not row["merged"]:
        nxt = f"confirmation said {row['confirm']}: do not ship on this evidence"
    elif p.get("isDraft"):
        nxt = "mark ready + label ready-for-test"
    elif row["ci"] != "green" and not row["merged"]:
        nxt = "CI " + row["ci"]
    elif not row["merged"]:
        nxt = "merge to main"
    elif not on["staging"] and "cp" in kinds and dev_cp and not (has_commit(dev_cp) and is_ancestor(merge, dev_cp)):
        nxt = f"Dev deploy: the Development CP runs {dev_cp[:9]}, not yet this merge (main pipeline failed or running) — re-dispatch it"
    elif not on["staging"]:
        nxt = "promote main -> staging"
    elif not on["prod"]:
        nxt = "promote staging -> prod"
    elif "agent" in kinds and agent_all[0] == "0" and rel is None:
        nxt = ("release gate: rate the prod head (submit.sh gh/prod --guest --id release-prod-<sha7>) before any prod host gets it; "
               "deploy-hosts can only roll a ref's HEAD, so rate exactly what the canary will run")
    elif "agent" in kinds and agent_all[0] == "0" and rel.get("verdict") not in ("WIN", "NEUTRAL", "CONFIRMED"):
        nxt = f"release gate said {rel.get('verdict')} ({rel['id']}): fix main before a canary"
    elif "agent" in kinds and agent_all[0] == "0":
        nxt = f"canary: deploy-hosts.yml environment=Production hosts={CANARY} (one host; the rest are the control)"
    elif "agent" in kinds and not agent_done and not meas:
        st = state.get(str(n), {})
        at = time.strftime("%Y-%m-%d %H:%M", time.gmtime(st.get("first_live_ts", time.time())))
        due = st.get("first_live_ts", time.time()) + CANARY_HOURS * 3600
        cmd = f"prod_effect.py --metric {track.get('metric', 'fetch')} --treated {','.join(st.get('first_live_ips', [CANARY]))} --at '{at}' --hours {CANARY_HOURS}"
        t0 = st.get("first_live_ts", time.time())
        if st.get("base_ts"):  # a canary re-rolled over an earlier canary build: compare with the fleet's last day
            cmd += f" --base '{time.strftime('%Y-%m-%d %H:%M', time.gmtime(st['base_ts']))}'"
        for lo, hi in FLEET_EXCLUDES:
            lo_t, hi_t = (calendar.timegm(time.strptime(x, "%Y-%m-%d %H:%M")) for x in (lo, hi))
            if lo_t < t0 + CANARY_HOURS * 3600 and hi_t > t0 - CANARY_HOURS * 3600:
                cmd += f" --exclude '{lo},{hi}'"
        nxt = (f"measure canary now: {cmd}" if time.time() >= due
               else f"wait: canary soaking until {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(due))}, then {cmd} (also --metric fetch, restore, create)")
    elif "agent" in kinds and not agent_done:
        # The full-roll gate (owner's rule, 2026-10-16): measured >= 24 h; the PR's PRIMARY
        # metric 95% CI upper <= +2%; every SECONDARY metric point <= +3% and CI upper <= +15%.
        # A looser "canary measured -76%" let ship.py recommend a roll the rule forbids.
        prim = track.get("metric", "fetch")
        last = {}
        for c in meas:
            last[c.get("metric")] = c
        why = []
        for m, c in sorted(last.items()):
            ci = c.get("prod_ci") or [None, None]
            if (c.get("hours") or 24) < 24:
                why.append(f"{m} measured {c.get('hours')} h < 24 h")
            if ci[1] is None:
                why.append(f"{m} has no CI")
            elif m == prim and ci[1] > 2:
                why.append(f"primary {m} CI upper {ci[1]:+.1f}% > +2%")
            elif m != prim and (c.get("prod_pct", 0) > 3 or ci[1] > 15):
                why.append(f"secondary {m} {c.get('prod_pct'):+.1f}% CI upper {ci[1]:+.1f}% (rule <= +3% / <= +15%)")
        if prim not in last:
            why.append(f"primary {prim} not measured")
        nxt = (f"full-roll gate BLOCKED: {'; '.join(why)} — re-measure the current canary build after 24 h"
               if why else f"roll the rest (deploy-hosts.yml environment=Production): full-roll gate passed on {live.get('agent_hosts')}")
    elif "cp" in kinds and live.get("cp") is False:
        nxt = "deploy-cp to prod: the CP is behind"
    elif not meas:
        nxt = "measure on prod: " + (track.get("measure") or "prod_effect.py (DiD vs a control host)")
    else:
        nxt = "done: shipped and measured"
    row["next"] = nxt
    return row


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", help="write the table here (the panel's WINS card)")
    ap.add_argument("--prs", help="comma-separated PRs (default: ship_track.json + every PR the leaderboard names)")
    a = ap.parse_args()
    lb = json.loads(urllib.request.urlopen(BENCH + "/leaderboard.json", timeout=20).read())
    track = json.load(open(TRACK)) if os.path.exists(TRACK) else {}
    prs = {int(x) for x in a.prs.split(",")} if a.prs else (
        {int(k) for k in track if k.isdigit()} | {e["pr"] for e in lb.get("entries") or [] if e.get("pr")}
        | {q["pr"] for q in lb.get("queue") or [] if q.get("pr")})
    calib = [json.loads(x) for x in open(CALIB)] if os.path.exists(CALIB) else []
    sh("git", "fetch", "-q", "gh", "main", "staging", "prod", timeout=180)
    stage._fetched = True
    with cf.ThreadPoolExecutor(8) as ex:
        fut_v = ex.submit(prod_versions)
        fut_d = ex.submit(dev_cp_version)
        views = dict(zip(sorted(prs), ex.map(pr_view, sorted(prs))))
        hosts, cp = fut_v.result()
        dev_cp = fut_d.result()
    state = json.load(open(STATE)) if os.path.exists(STATE) else {}
    host_builds(hosts, state)
    rows = [stage(n, p, lb, hosts, cp, calib, track.get(str(n), {}), state, dev_cp) for n, p in sorted(views.items()) if p]
    # Train freeze during a canary: deploy-hosts can only roll the prod branch's HEAD,
    # so promoting new host-side code while a canary soaks would make the full roll
    # ship a build nobody canaried. Hold host-side promotions until the canary build
    # is on every host (or rolled back).
    canary = next((r for r in rows if "/" in r["live"].get("agent_hosts", "")
                   and 0 < int(r["live"]["agent_hosts"].split("/")[0]) < int(r["live"]["agent_hosts"].split("/")[1])), None)
    if canary:
        # Main is linear: promoting even a CP-only PR carries every host commit main has.
        # If main's host code differs from the canary build's, ANY promotion would move the
        # prod head off the canaried build.
        build = next((v["sha"] for v in hosts.values() if v["sha"] and has_commit(v["sha"]) and
                      int(canary["live"]["agent_hosts"].split("/")[0]) > 0 and
                      sum(1 for w in hosts.values() if w["sha"] == v["sha"]) == int(canary["live"]["agent_hosts"].split("/")[0])), None)
        host_drift = bool(build) and sh("git", "diff", "--quiet", build, "gh/main", "--", "hosts/")[0] != 0
        for r in rows:
            if r["next"].startswith("promote") and (host_drift or set(r["kind"].split("+")) & {"agent", "guest"}):
                r["next"] = (f"hold: a canary is soaking ({canary['live']['agent_hosts']} hosts); promoting new host code now "
                             f"would make the full roll ship an un-canaried build")
    json.dump(state, open(STATE, "w"), indent=1)
    order = ["BLOCKED", "mark ready", "CI", "merge", "Dev deploy", "promote", "release gate", "canary", "measure", "roll", "hold", "deploy", "queue", "wait", "rate", "eval said",
             "confirmation said", "closed", "done"]
    rows.sort(key=lambda r: next((i for i, k in enumerate(order) if r["next"].startswith(k)), 99))
    canary = canary_state(rows, hosts, sh("git", "rev-parse", "gh/prod")[1].strip())
    for r in rows:
        ev = r.get("eval") or {}
        eff = f"{ev.get('verdict', '-'):8s} {ev.get('speedup_pct') if ev.get('speedup_pct') is not None else '-':>6}% [{(ev.get('exam') or '-')[-2:]}]"
        uh = f" {ev['user_h_per_day']} user-h/d" if ev.get("user_h_per_day") is not None else ""
        live = " ".join(f"{k}={v}" for k, v in r["live"].items())
        print(f"#{r['pr']:<5} {r['kind']:9s} {eff}{uh:>14}  ci={r['ci'][:14]:14s} {'M' if r['merged'] else '-'}"
              f"{'S' if r['on_staging'] else '-'}{'P' if r['on_prod'] else '-'} {live:22s} -> {r['next']}")
    shipped = sum(1 for r in rows if r["on_prod"])
    print(f"{len(rows)} PRs tracked · {shipped} on prod · prod CP {cp} · host agents "
          f"{sorted(set(v['sha'] for v in hosts.values()))}")
    if canary:
        at = lambda t: time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(t)) if t else "?"
        print(f"canary {canary['state']}: {canary['build'][:9]} on {','.join(canary['hosts']) or '-'} of {canary['total']}"
              f" · since {at(canary.get('since'))} · gate {at(canary.get('gate_ts'))}"
              f"{' · full-roll gate ' + canary['verdict'] if canary.get('verdict') else ''}")
    if a.json:
        json.dump({"ts": time.time(), "rows": rows, "cp": cp, "hosts": hosts, "canary": canary}, open(a.json, "w"))


if __name__ == "__main__":
    main()
