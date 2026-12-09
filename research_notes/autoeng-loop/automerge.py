#!/usr/bin/env python3
"""Self-merge with an end-to-end verdict on Dev (owner, 2026-10-18: "be autonomous, self merge, e2e").

  python3 automerge.py              # one pass: verify pending merges on Dev, then merge what is ready
  python3 automerge.py --dry-run    # say what a pass would do, change nothing

A pass:
1. VERIFY every merge still waiting for its verdict. Once Dev's control plane (and, for host
   code, every Dev host agent) runs a main build that contains it, and the Dev regression watch
   (giga devwatch, /var/lib/bench-suite/giga-dev-regressions.json on the bench CP) has compared
   that build with the one before:
     - PASS when no check newly fails after devwatch's own retry;
     - otherwise each newly failing check runs twice more on Dev. Any pass makes it flaky (noted,
       no action). Still failing in a range that holds only our merges: open a revert PR (git
       revert of the squash commit) and merge it once its CI is green. A range with someone
       else's commits is reported, never reverted.
2. MERGE what ship.py says is ready ("merge to main…", CI green; never a BLOCKED row), squashed
   with an explicit subject and body, so no Co-authored-by trailer (and never Claude attribution)
   reaches main. At most ONE behaviour-changing merge waits for its Dev verdict at a time, so a
   regression names one PR; merges marked `noop` in ship_track.json (flag off, env unset) go
   alongside. At most 3 merges per pass.

Prod is untouched: promotions and host rolls keep their own gates (ship.py, pae wins).
State: automerge_state.json. Log: automerge.jsonl (one line per decision).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
STATE = os.path.join(HERE, "automerge_state.json")
LOG = os.path.join(HERE, "automerge.jsonl")
TRACK = os.path.join(HERE, "ship_track.json")
BENCH = ["ssh", "-i", os.path.expanduser("~/.ssh/pt_bench_ed25519"), "-o", "BatchMode=yes", "root@78.232.61.137"]
DEV_CP = ["ssh", "-i", os.path.expanduser("~/.ssh/daytonah_ed25519"), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
          "ubuntu@151.115.144.133"]
MAX_MERGES = 3
FREEZE = os.path.join(HERE, "automerge_freeze.json")  # {"until": epoch, "why": "..."}: verify only, push nothing to main
STALE_H = 4
CAPACITY = re.compile(r"no capacity|host saturated|cannot place|'code': 'capacity'|ram_allocation_limit|cpu_saturated|memory_saturated")  # a merge whose Dev build has not landed after this long is reported


def run(argv, cwd=REPO, inp=None, timeout=300, check=False):
    r = subprocess.run(argv, cwd=cwd, input=inp, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode:
        raise RuntimeError(f"{argv[0]} {' '.join(argv[1:3])}: {r.stderr.strip()[:300]}")
    return r.stdout


def git(*a, **kw):
    return run(["git", *a], **kw)


def is_ancestor(a, b):
    return subprocess.run(["git", "merge-base", "--is-ancestor", a, b], cwd=REPO, capture_output=True).returncode == 0


def log(**row):
    row["ts"] = time.time()
    with open(LOG, "a") as f:
        f.write(json.dumps(row) + "\n")
    print(json.dumps(row), flush=True)


def load_state():
    try:
        return json.load(open(STATE))
    except (OSError, ValueError):
        return {"pending": [], "reverts": [], "verdicts": []}


def save_state(s):
    tmp = STATE + ".tmp"
    json.dump(s, open(tmp, "w"), indent=1)
    os.replace(tmp, STATE)


def dev_versions():
    """(CP sha, [host agent shas]) Dev runs now, as 12-char git prefixes; None when unreadable."""
    cp = run(DEV_CP + ["sudo journalctl -u 'platinum-control-plane@*' --since '-6h' --no-pager -o cat | "
                       "grep -oE 'source-version = git:[0-9a-f]+' | tail -1 | sed 's/.*git://'"]).strip() or None
    rows = run(DEV_CP + ["sudo sh -c '. /etc/platinum.env; psql \"$DATABASE_URL\" -At'"],
               inp="BEGIN READ ONLY;\nselect agent_version from hosts where state = 'ready';\nROLLBACK;\n")
    hosts = [r.split("git:")[-1] for r in rows.splitlines() if r.startswith("git:")]
    return cp, hosts


def devwatch():
    out = run(BENCH + ["cat /var/lib/bench-suite/giga-dev-regressions.json"])
    try:
        d = json.loads(out)
    except ValueError:
        return None
    for k in ("newly_failing", "newly_passing", "flaky", "known"):
        if isinstance(d.get(k), str):  # older writers stored a repr
            try:
                import ast
                d[k] = ast.literal_eval(d[k])
            except (ValueError, SyntaxError):
                d[k] = []
    return d


def recheck(check, n=2):
    """Run one giga check n more times on Dev; returns the list of statuses."""
    got = []
    for _ in range(n):
        out = run(BENCH + [f"cd /opt/giga && timeout 1500 python3 giga.py run --target dev --check {check} "
                           f"--cost light,heavy --label automerge-recheck --out /var/lib/giga/automerge-recheck.jsonl"],
                  timeout=1600)
        m = re.search(r"^(PASS|FAIL|ERROR|SKIP)\s+" + re.escape(check), out, re.M)
        got.append(m.group(1).lower() if m else "unknown")
    return got


def range_commits(frm, to):
    """Commits in frm..to that can change behaviour: docs, research notes and the eval itself can't."""
    out = []
    for l in git("log", "--format=%H %s", f"{frm}..{to}").splitlines():
        if not l:
            continue
        h, subj = l.split(" ", 1)
        paths = [x for x in git("show", "--name-only", "--format=", h).splitlines() if x]
        if paths and all(x.startswith(("docs/", "research_notes/", "verify/")) or x.endswith(".md") for x in paths):
            continue
        out.append([h, subj])
    return out


def verify(state, dry):
    if not state["pending"]:
        return
    git("fetch", "-q", "gh", "main")
    cp, hosts = dev_versions()
    dw = devwatch()
    for p in list(state["pending"]):
        sha = p["sha"]
        age_h = (time.time() - p["ts"]) / 3600
        cp_ok = bool(cp) and is_ancestor(sha, cp)
        hosts_ok = (not p.get("host_code")) or (hosts and all(is_ancestor(sha, h) for h in hosts))
        if not (cp_ok and hosts_ok):
            if age_h > STALE_H and not p.get("stale_reported"):
                log(event="stale", pr=p["pr"], sha=sha[:9], dev_cp=cp, dev_hosts=hosts,
                    why=f"Dev has not run a build with this merge after {age_h:.1f} h (main pipeline red or not dispatched?)")
                p["stale_reported"] = True
            continue
        to = (dw or {}).get("sha_to", "").replace("git:", "")
        if not to or not is_ancestor(sha, to):
            continue  # Dev runs it, devwatch has not compared that build yet
        frm = dw.get("sha_from", "").replace("git:", "")
        fails = [x for x in dw.get("newly_failing") or [] if x.get("retry") in ("fail", "error", None)]
        cap = [x for x in fails if CAPACITY.search(x.get("detail") or "")]
        if fails and len(cap) >= max(3, len(fails) // 2):
            # Dev was full (another org's load test: 2026-10-18 18:20, 268 boxes and 4,297 refusals/h made
            # 148 checks "newly fail"). Capacity refusals say nothing about our code; re-running them would
            # only hammer a saturated Dev. Wait for the next devwatch run instead.
            if not p.get("saturated_reported"):
                log(event="dev_saturated", pr=p["pr"], devwatch_run=dw.get("run"), capacity_fails=len(cap), fails=len(fails),
                    why="most newly failing checks are capacity refusals; the verdict waits for a run on an unsaturated Dev")
                p["saturated_reported"] = dw.get("run")
            continue
        if not fails:
            log(event="verified", pr=p["pr"], sha=sha[:9], devwatch_run=dw.get("run"), range=f"{frm}..{to}",
                newly_passing=len(dw.get("newly_passing") or []), verdict="PASS")
            state["verdicts"].append({"pr": p["pr"], "sha": sha, "verdict": "PASS", "run": dw.get("run"), "ts": time.time()})
            state["pending"].remove(p)
            continue
        real = []
        for f in fails:
            again = ["skipped (dry run)"] if dry else recheck(f["check"])
            if "pass" in again:
                log(event="flaky", pr=p["pr"], check=f["check"], first=f.get("detail", "")[:200], rerun=again)
            else:
                real.append({**f, "rerun": again})
        if not real:
            log(event="verified", pr=p["pr"], sha=sha[:9], devwatch_run=dw.get("run"), verdict="PASS (flaky checks only)")
            state["verdicts"].append({"pr": p["pr"], "sha": sha, "verdict": "PASS", "run": dw.get("run"), "ts": time.time()})
            state["pending"].remove(p)
            continue
        ours = {x["sha"] for x in state["pending"]} | {v["sha"] for v in state["verdicts"]}
        others = [c for c in range_commits(frm, to) if c[0] not in ours]
        detail = "; ".join(f"{r['check']}: {r.get('detail', '')[:120]}" for r in real)
        if others:
            log(event="regression_shared_range", pr=p["pr"], sha=sha[:9], range=f"{frm}..{to}", checks=detail,
                other_commits=[f"{c[0][:9]} {c[1][:70]}" for c in others][:8], action="reported, not reverted")
            p["regression"] = detail
            state["verdicts"].append({"pr": p["pr"], "sha": sha, "verdict": "REGRESSION (shared range)", "checks": detail, "ts": time.time()})
            state["pending"].remove(p)
            continue
        log(event="regression", pr=p["pr"], sha=sha[:9], checks=detail, action="revert PR" if not dry else "would revert")
        if not dry:
            n = open_revert(p, detail)
            state["reverts"].append({"of": p["pr"], "sha": sha, "revert_pr": n, "ts": time.time()})
        state["verdicts"].append({"pr": p["pr"], "sha": sha, "verdict": "REGRESSION", "checks": detail, "ts": time.time()})
        state["pending"].remove(p)


def open_revert(p, detail):
    br = f"revert/pr-{p['pr']}"
    wt = tempfile.mkdtemp(prefix="automerge-revert-")
    git("worktree", "add", "-q", "-B", br, wt, "gh/main", check=True)
    try:
        git("revert", "--no-edit", p["sha"], cwd=wt, check=True)
        git("push", "-q", "gh", f"HEAD:{br}", cwd=wt, check=True)
    finally:
        git("worktree", "remove", "--force", wt)
    body = (f"Dev end-to-end regression after #{p['pr']} ({p['sha'][:9]}). The regression watch flagged these "
            f"checks, and each still failed when re-run twice on Dev:\n\n- {detail}\n\n"
            f"This reverts the squash commit. Re-land #{p['pr']} with a fix and a test for the failing check.")
    url = run(["gh", "pr", "create", "--base", "main", "--head", br, "--title",
               f"revert: #{p['pr']} — it broke {detail.split(':')[0]} on Dev", "--body", body], check=True).strip()
    n = int(url.rstrip("/").rsplit("/", 1)[-1])
    run(["gh", "pr", "edit", str(n), "--add-label", "ready-for-test"])
    return n


def ci_green(n):
    out = run(["gh", "pr", "view", str(n), "--json", "statusCheckRollup,state"])
    d = json.loads(out)
    pl = [c for c in d.get("statusCheckRollup") or [] if str(c.get("name") or c.get("context") or "").startswith("Platinum /")]
    return d.get("state") == "OPEN" and pl and all((c.get("conclusion") or c.get("state")) in ("SUCCESS", "SKIPPED", "NEUTRAL") for c in pl)


def squash(n, dry):
    pr = json.loads(run(["gh", "pr", "view", str(n), "--json", "title,body,headRefName"]))
    body = re.sub(r"(?im)^\s*co-authored-by:.*$", "", pr.get("body") or "").strip()
    body = re.sub(r"(?im)^.*generated with .*claude.*$", "", body).strip()[:6000]
    if dry:
        return None
    run(["gh", "pr", "merge", str(n), "--squash", "--subject", f"{pr['title']} (#{n})", "--body", body], check=True)
    sha = json.loads(run(["gh", "pr", "view", str(n), "--json", "mergeCommit"]))["mergeCommit"]["oid"]
    git("fetch", "-q", "gh", "main")
    if "claude" in git("log", "-1", "--format=%B", sha).lower():
        log(event="warning", pr=n, sha=sha[:9], why="the merge commit mentions Claude; check its message")
    return sha


def merge_ready(state, dry):
    track = json.load(open(TRACK))
    for r in state["reverts"]:  # our own reverts first, once their CI is green
        if not r.get("merged") and r.get("revert_pr") and ci_green(r["revert_pr"]):
            sha = squash(r["revert_pr"], dry)
            log(event="revert_merged", pr=r["revert_pr"], of=r["of"], sha=(sha or "")[:9])
            r["merged"] = not dry
    out = os.path.join(tempfile.gettempdir(), "automerge-wins.json")
    run([sys.executable, os.path.join(HERE, "ship.py"), "--json", out], cwd=HERE, timeout=900)
    rows = json.load(open(out))["rows"]
    ready = [r for r in rows if not r.get("merged") and r.get("ci") == "green"
             and str(r.get("next", "")).startswith("merge to main") and "BLOCKED" not in str(r.get("next", ""))]
    busy = any(not p.get("noop") for p in state["pending"])
    merged = 0
    # Our own eval-sync PRs are eval-only by construction: merge them on green without needing a
    # ship_track row (a row written only to the local copy was lost to a later sync, 2026-10-18 #1723).
    # Eval-only PRs of ours (every changed file under verify/, research_notes/ or docs/) cannot change
    # what Platinum does: merge them on green like the sync PRs, no ship_track row needed (the
    # workflow-test PRs, 2026-10-18).
    me = run(["gh", "api", "user", "--jq", ".login"]).strip()
    tracked = {str(r["pr"]) for r in rows}
    for op in json.loads(run(["gh", "pr", "list", "--state", "open", "--author", me, "--label", "ready-for-test",
                              "--json", "number,files,isDraft,headRefName", "--limit", "60"]) or "[]"):
        files = [f["path"] for f in op.get("files") or []]
        if op.get("isDraft") or not files or str(op["number"]) in tracked or op.get("headRefName", "").startswith("eval/sync-"):
            continue
        if all(f.startswith(("verify/", "research_notes/", "docs/")) for f in files) and ci_green(op["number"]) and merged < MAX_MERGES:
            sha = squash(op["number"], dry)
            log(event="merged" if not dry else "would_merge", pr=op["number"], sha=(sha or "")[:9], kind="eval-only", noop=True)
            if not dry:
                state["pending"].append({"pr": op["number"], "sha": sha, "ts": time.time(), "noop": True, "host_code": False})
            merged += 1
    syncs = json.loads(run(["gh", "pr", "list", "--state", "open", "--search", "head:eval/sync-", "--json", "number,headRefName"]) or "[]")
    for sp in syncs:
        if sp["headRefName"].startswith("eval/sync-") and ci_green(sp["number"]) and merged < MAX_MERGES:
            sha = squash(sp["number"], dry)
            log(event="merged" if not dry else "would_merge", pr=sp["number"], sha=(sha or "")[:9], kind="eval-sync", noop=True)
            if not dry:
                state["pending"].append({"pr": sp["number"], "sha": sha, "ts": time.time(), "noop": True, "host_code": False})
            merged += 1
    for r in ready:
        if merged >= MAX_MERGES:
            break
        t = track.get(str(r["pr"])) or {}
        noop = bool(t.get("noop"))
        if busy and not noop:
            log(event="wait", pr=r["pr"], why="a behaviour-changing merge is still waiting for its Dev verdict")
            continue
        if not ci_green(r["pr"]):
            continue
        sha = squash(r["pr"], dry)
        log(event="merged" if not dry else "would_merge", pr=r["pr"], sha=(sha or "")[:9], kind=r.get("kind"), noop=noop)
        if dry:
            merged += 1
            continue
        state["pending"].append({"pr": r["pr"], "sha": sha, "ts": time.time(), "noop": noop,
                                 "host_code": "agent" in str(r.get("kind")) or "guest" in str(r.get("kind"))})
        busy = busy or not noop
        merged += 1


EVAL_PATHS = ["research_notes/autoeng-loop", "verify"]


def eval_sync(dry):
    """Main holds the eval toolchain (#1711) but its fixes land on bench/main first: keep one open
    PR that brings research_notes/autoeng-loop and verify/ from bench/main to main (eval-only, noop,
    gitleaks-clean), merged by a later pass once CI is green."""
    git("fetch", "-q", "gh", "main", "bench/main")
    if not is_ancestor("gh/main", "gh/bench/main"):
        # bench/main must contain main first, or copying its verify/ would revert newer files on main
        if dry:
            log(event="would_merge_main_into_bench")
            return
        wt = tempfile.mkdtemp(prefix="automerge-benchmerge-")
        git("worktree", "add", "-q", "--detach", wt, "gh/bench/main", check=True)
        try:
            r = subprocess.run(["git", "merge", "--no-edit", "-q", "gh/main"], cwd=wt, capture_output=True, text=True)
            if r.returncode:
                # Each sync squash-merges bench/main's eval files onto main, so the next catch-up sees the
                # same edits twice. research_notes/ is authored on bench/main: keep ours. verify/ fixes land
                # on main by PR: keep theirs. Anything else is a real conflict for a human.
                bad = []
                for f in git("diff", "--name-only", "--diff-filter=U", cwd=wt).split():
                    if f.startswith("research_notes/"):
                        git("checkout", "--ours", "--", f, cwd=wt)
                    elif f.startswith("verify/"):
                        git("checkout", "--theirs", "--", f, cwd=wt)
                    else:
                        bad.append(f)
                        continue
                    git("add", "--", f, cwd=wt)
                if bad:
                    git("merge", "--abort", cwd=wt)
                    log(event="eval_sync_blocked", why="merging main into bench/main conflicts outside the eval paths", detail=" ".join(bad)[:300])
                    return
                git("commit", "-q", "--no-edit", cwd=wt, check=True)
            git("push", "-q", "gh", "HEAD:bench/main", cwd=wt, check=True)
            log(event="bench_main_caught_up", sha=git("rev-parse", "--short=9", "HEAD", cwd=wt).strip())
        finally:
            git("worktree", "remove", "--force", wt)
        git("fetch", "-q", "gh", "bench/main")
    if not git("diff", "--name-only", "gh/main", "gh/bench/main", "--", *EVAL_PATHS).strip():
        return
    openprs = json.loads(run(["gh", "pr", "list", "--state", "open", "--search", "head:eval/sync-", "--json", "number,headRefName"]) or "[]")
    if any(p["headRefName"].startswith("eval/sync-") for p in openprs):
        return  # one at a time; the next sync starts after it merges
    if dry:
        log(event="would_open_eval_sync")
        return
    br = "eval/sync-" + time.strftime("%Y%m%d-%H%M", time.gmtime())
    wt = tempfile.mkdtemp(prefix="automerge-evalsync-")
    git("worktree", "add", "-q", "-B", br, wt, "gh/main", check=True)
    try:
        git("checkout", "gh/bench/main", "--", *EVAL_PATHS, cwd=wt, check=True)
        if not git("diff", "--cached", "--name-only", cwd=wt).strip():
            return
        leaks = subprocess.run(["gitleaks", "protect", "--staged", "--redact", "--no-banner"], cwd=wt, capture_output=True, text=True)
        if leaks.returncode != 0:
            log(event="eval_sync_blocked", why="gitleaks found something in the staged eval tree", detail=leaks.stdout[-400:])
            return
        n_files = len(git("diff", "--cached", "--name-only", cwd=wt).splitlines())
        git("commit", "-q", "-m", "eval: sync the benchmark and eval toolchain from bench/main", cwd=wt, check=True)
        git("push", "-q", "gh", f"HEAD:{br}", cwd=wt, check=True)
    finally:
        git("worktree", "remove", "--force", wt)
    url = run(["gh", "pr", "create", "--base", "main", "--head", br, "--title", "eval: sync the benchmark and eval toolchain from bench/main",
               "--body", f"Routine sync of eval and test tooling only ({n_files} files under research_notes/autoeng-loop and verify/) from bench/main, "
                         "where the rater, panel, Load Lab and giga fixes land first. No product code. gitleaks: clean."], check=True).strip()
    n = url.rstrip("/").rsplit("/", 1)[-1]
    run(["gh", "pr", "edit", n, "--add-label", "ready-for-test"])
    track = json.load(open(TRACK))
    track[n] = {"gate": "release", "noop": True, "note": "eval toolchain sync from bench/main (eval-only)"}
    json.dump(track, open(TRACK, "w"), indent=1)
    log(event="eval_sync_opened", pr=int(n), files=n_files)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    state = load_state()
    verify(state, a.dry_run)
    try:
        fz = json.load(open(FREEZE))
    except (OSError, ValueError):
        fz = {}
    if fz.get("until", 0) > time.time():
        # Any push to main supersedes main's queued pipeline (CI controller): an urgent fix on its way
        # to prod waits a whole extra pipeline for each merge made now.
        log(event="frozen", why=fz.get("why"), until=time.strftime("%H:%M UTC", time.gmtime(fz["until"])))
    else:
        merge_ready(state, a.dry_run)
        eval_sync(a.dry_run)
    if not a.dry_run:
        save_state(state)
    pend = ", ".join(f"#{p['pr']}" for p in state["pending"]) or "none"
    print(f"automerge: pending Dev verdict: {pend}; verdicts so far: {len(state['verdicts'])}; reverts: {len(state['reverts'])}")


if __name__ == "__main__":
    main()
