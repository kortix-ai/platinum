#!/usr/bin/env python3
"""report.py — the pre-prod gate's verdict, metrics.json and report.html from one run's evidence.

  report.py --dir <run-dir> [--ref <reference-run-dir>] [--known known-failures.txt]
            [--repo <checkout> --base <prod sha> --head <candidate sha>]

<run-dir> holds what preprod-gate.sh collected for one candidate:
  meta.json      candidate/reference SHAs, timestamps, lane-roll status line, CH hash
  giga.jsonl     giga correctness, light tier, on the lane (lane-roll --proof)
  giga-full.jsonl giga correctness, heavy + destructive tiers (absent with --quick)
  parity.json    lane vs prod boot-path settings, informational
  ch_round.json  CH resume round (lane-roll --proof), optional
  perf.json      lane-perf.py output
  prod.json      the same probe against prod, optional (context, never gating)

With --repo/--base/--head the Features gate reads every PR in base..head that ships an
evidence/<pr>-<feature>.json and requires each dynamic test it names to have PASSED in this run.

Writes <run-dir>/metrics.json and <run-dir>/report.html; exit 0 PASS, 1 FAIL, 3 REVIEW.
"""
import argparse, html, json, os, re, subprocess, sys, time

# A feature's dynamic test: tests[] {"kind": "giga", "id": "verify/giga/checks_<area>.py::<check id>"}.
GIGA_ID = re.compile(r"verify/giga/checks_[\w-]+\.py::([\w.:-]+)")
PR_REF = re.compile(r"\(#(\d+)\)\s*$")
# A feature is a feat/perf commit, or any PR that ships evidence. Every one in a release must name a
# dynamic test and pass it here: no grandfathering by PR number (#3047 was opened before the rule and
# merged after it, with a waiver, 2026-11-08), no waiver.
FEATURE_TITLE = re.compile(r"^(feat|perf)(\(|:|!)")
# A revert in the release takes its PR's feature out: git titles a revert `Revert "<subject>"`, and a squash-merged
# revert PR adds its own " (#M)". The reverted code does not ship, so its dynamic test is not the release's to pass
# (its check and evidence leave with it). 2026-12-07: #4245 was reverted after its check failed the gate on
# 6fbc33093; without this the release carrying the revert failed "#4245 no evidence".
REVERT_OF = re.compile(r'^Revert "(.*)"(?:\s*\(#\d+\))?\s*$')


REVERT_TITLE = re.compile(r"^revert\b", re.I)
EVIDENCE_OF = re.compile(r"^(\d+)-.+\.json$")


def reverted_by_evidence(git, base, head, files_at_head):
    """PR numbers a revert in base..head takes back, told by what it changed rather than by its subject. A squash-merged
    revert PR is titled as its author chose (#5573 `revert: the home page's moving 3D block scenes`), not git's
    `Revert "<subject>"`. It counts when its subject starts with "revert", it deleted evidence/<N>-*.json, head still lacks
    that file, and it changed a file of #N's own commit beside the evidence: the code left with the evidence.
    2026-12-30: every gate after #5573 failed "#5341 no evidence", for a feature that no longer ships."""
    log = git("log", "--format=%H %s", f"{base}..{head}")
    if log.returncode != 0:
        return set()
    own = {int(m.group(1)): sha for line in log.stdout.splitlines() for sha, _, s in [line.partition(" ")] for m in [PR_REF.search(s)] if m}
    def changed(sha, *flt):
        return set(git("show", *flt, "--name-only", "--format=", sha).stdout.split())
    out = set()
    for line in log.stdout.splitlines():
        sha, _, subject = line.partition(" ")
        if not REVERT_TITLE.match(subject):
            continue
        took = changed(sha) - {f for f in changed(sha) if f.startswith("evidence/")}
        for f in changed(sha, "--diff-filter=D"):
            m = f.startswith("evidence/") and EVIDENCE_OF.match(os.path.basename(f))
            pr = m and int(m.group(1))
            if pr and pr in own and f not in files_at_head and took & changed(own[pr]):
                out.add(pr)
    return out


def reverted_prs(subjects):
    """PR numbers whose own commit a later `Revert "... (#N)"` subject in this list takes back."""
    out = set()
    for line in subjects:
        m = REVERT_OF.match(line.strip())
        inner = m and PR_REF.search(m.group(1))
        if inner:
            out.add(int(inner.group(1)))
    return out

# Regression limits: a value is a regression only past BOTH the ratio and the absolute margin,
# so noise on a fast step (a 4 ms pickup going to 6 ms) never fails a release.
LIMITS = {
    "client.create": (1.15, 40), "client.start": (1.15, 40), "client.stop": (1.25, 80),
    "host.create": (1.20, 30), "host.start": (1.20, 30), "boot.waitGuestReady": (1.20, 30),
}


def load(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


GIGA_FILES = ("giga.jsonl", "giga-full.jsonl", "giga-features.jsonl")
# Named checks that need an org feature every prod org has off (node share, GPU access) skip as the main lane
# org and run as lane org B (target lane-ns). Same list as pr-dynamic.py FEATURE_ORG_CHECKS (test_report_features
# holds them equal). The gate runs a release's such checks again as lane-ns into giga-features.jsonl, read last,
# so their result stands: 2026-11-14 the 37c92f358 gate failed Features on #3255's
# errors.capacity_refusal_names_resource, "skip: this org has no GPU access", which passes as lane-ns.
FEATURE_ORG_CHECKS = ("node_share", "errors.capacity_refusal_names_resource", "account.capacity_refusal_hides_hosts")


def feature_org_checks(feats):
    """The named dynamic tests of a release's features that must run as lane org B, sorted."""
    return sorted({c for f in (feats or {}).values() for c in f.get("checks") or []
                   if any(k in c for k in FEATURE_ORG_CHECKS)})
TIERS = ("light", "heavy", "destructive")


def load_giga(d):
    """Every giga result in a run dir: the roll's light run, the heavy + destructive run, then the feature
    checks run as lane org B (a later file's result for a check replaces an earlier one's).
    Returns (results, planned, versions): each check's result, every check a run header planned,
    and (file, version) for each run header, so a run that saw another commit is caught."""
    out, planned, versions = {}, set(), []
    for name in GIGA_FILES:
        try:
            f = open(os.path.join(d, name))
        except OSError:
            continue
        with f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("header"):
                    planned.update(r.get("checks") or [])
                    versions.append((name, str(r.get("sha") or "")))
                elif "check" in r:
                    out[r["check"]] = {"status": r.get("status"), "category": r.get("category"), "cost": r.get("cost"),
                                       "detail": str(r.get("detail") or r.get("reason") or r.get("error") or "")[:240]}
    return out, planned, versions


def release_features(repo, base, head):
    """Every PR merged in base..head that ships evidence/<pr>-<feature>.json, with the dynamic tests it
    names: {pr: {"file", "feature", "checks"}}. None when the range cannot be read (a FAIL, not a pass)."""
    def git(*a):
        return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True)
    log = git("log", "--format=%s", f"{base}..{head}")
    if log.returncode != 0:
        return None
    titled = {int(m.group(1)): line for line in log.stdout.splitlines() for m in [PR_REF.search(line)] if m}
    files = git("ls-tree", "--name-only", head, "evidence/").stdout.split()
    reverted = reverted_prs(log.stdout.splitlines()) | reverted_by_evidence(git, base, head, set(files))
    prs = [pr for pr in titled if pr not in reverted]
    out = {}
    for pr in prs:
        if FEATURE_TITLE.match(titled[pr]):
            # A feature with no evidence file at all is still a feature: it fails below, it is not skipped.
            out[pr] = {"file": None, "feature": titled[pr][:80], "checks": []}
        for f in files:
            name = os.path.basename(f)
            if not (name.startswith(f"{pr}-") and name.endswith(".json")):
                continue
            try:
                doc = json.loads(git("show", f"{head}:{f}").stdout)
            except ValueError:
                continue
            checks = [m.group(1) for t in doc.get("tests") or [] if isinstance(t, dict) and t.get("kind") == "giga"
                      for m in [GIGA_ID.search(str(t.get("id", "")))] if m]
            out[pr] = {"file": f, "feature": doc.get("feature"), "checks": checks}
    return out


def features_gate(feats, giga):
    """(rows, problems): each feature's named dynamic tests as this run saw them. A feature with no
    evidence, or evidence that names no dynamic test, fails the release; so does any named test that
    did not pass here (fail, error, skip or not run)."""
    rows, bad = [], []
    for pr, f in sorted(feats.items()):
        if not f["checks"]:
            why = "no evidence" if not f["file"] else "no dynamic test"
            rows.append({"pr": pr, "feature": f["feature"], "check": None, "status": why})
            bad.append(f"#{pr} {why}")
        for c in f["checks"]:
            st = (giga.get(c) or {}).get("status") or "not run"
            rows.append({"pr": pr, "feature": f["feature"], "check": c, "status": st, "detail": (giga.get(c) or {}).get("detail", "")})
            if st != "pass":
                bad.append(f"#{pr} {c}: {st}")
    return rows, bad


def same_commit(seen, sha):
    """'git:<12+ hex>' names the candidate when it is a prefix of the candidate's full SHA."""
    v = (seen or "").removeprefix("git:")
    return len(v) >= 12 and bool(sha) and sha.startswith(v)


def load_known(path):
    known = {}
    try:
        for line in open(path):
            line = line.strip()
            if line and not line.startswith("#"):
                name, _, why = line.partition(" ")
                known[name] = why.strip()
    except OSError:
        pass
    return known


def metric(perf, key):
    if not perf:
        return None
    side, name = key.split(".", 1)
    if side == "client":
        return (perf.get("client", {}).get(name) or {}).get("p50")
    if side == "host":
        op = {"create": "sandbox.create", "start": "sandbox.start", "stop": "sandbox.stop"}[name]
        return (perf.get("host_commands", {}).get(op) or {}).get("exec_p50")
    if side == "boot":
        return perf.get("boot", {}).get(name)
    return None


def judge(cand, ref, key):
    if cand is None or ref is None:
        return "n/a"
    ratio, margin = LIMITS[key]
    if cand > ref * ratio and cand - ref > margin:
        return "regressed"
    if cand < ref / ratio and ref - cand > margin:
        return "improved"
    return "steady"


def signal_rows(sig, ref):
    """Control plane log signals during the run, against the reference. Reported, not judged: no
    threshold is set until a few gates have run at prod's database round trip."""
    if not sig:
        return []
    now, was = sig.get("counts", {}), (ref or {}).get("counts", {})
    return [{"key": k, "candidate": v, "reference": was.get(k)} for k, v in now.items()]


def build(run, refdir, knownpath, rng=None):
    meta = load(os.path.join(run, "meta.json"), {})
    giga, planned, versions = load_giga(run)
    perf = load(os.path.join(run, "perf.json"))
    prod = load(os.path.join(run, "prod.json"))
    chr_ = load(os.path.join(run, "ch_round.json"))
    parity = load(os.path.join(run, "parity.json"), []) or []
    if perf or prod:
        parity = parity + [{"key": "probe template", "lane": (perf or {}).get("template", "?"), "prod": (prod or {}).get("template", "?")}]
    known = load_known(knownpath) if knownpath else {}
    ref_meta = load(os.path.join(refdir, "meta.json"), {}) if refdir else {}
    ref_giga = load_giga(refdir)[0] if refdir else {}
    ref_perf = load(os.path.join(refdir, "perf.json")) if refdir else None
    sig = load(os.path.join(run, "cp-signals.json"))
    ref_sig = load(os.path.join(refdir, "cp-signals.json")) if refdir else None

    counts = {}
    for v in giga.values():
        counts[v["status"]] = counts.get(v["status"], 0) + 1
    fails = sorted(k for k, v in giga.items() if v["status"] in ("fail", "error"))
    new_fail = [k for k in fails if k not in known and (not ref_giga or ref_giga.get(k, {}).get("status") not in ("fail", "error"))]
    known_fail = [k for k in fails if k in known or (ref_giga and ref_giga.get(k, {}).get("status") in ("fail", "error"))]
    fixed = sorted(k for k, v in ref_giga.items() if v["status"] in ("fail", "error") and giga.get(k, {}).get("status") == "pass")
    # A check the gate planned but never ran (a run that died, a sandbox budget skip) is a hole, not a pass.
    budget = {k for k, v in giga.items() if v["status"] == "skip" and v["detail"].startswith("run budget")}
    not_run = sorted((planned - set(giga)) | budget)
    skipped = counts.get("skip", 0) - len(budget)
    tiers = {}
    for v in giga.values():
        s = "pass" if v["status"] == "pass" else "skip" if v["status"] == "skip" else "fail"
        tier = tiers.setdefault(v["cost"] or "other", {"checks": 0, "pass": 0, "fail": 0, "skip": 0})
        tier["checks"] += 1; tier[s] += 1
    suite = meta.get("suite", "full")
    full_ran = any(n == "giga-full.jsonl" for n, _ in versions)
    full_missing = suite == "full" and not full_ran

    rows = []
    for key in LIMITS:
        c, r, p = metric(perf, key), metric(ref_perf, key), metric(prod, key)
        rows.append({"key": key, "candidate": c, "reference": r, "prod": p, "state": judge(c, r, key)})
    regressed = [x["key"] for x in rows if x["state"] == "regressed"]

    roll = meta.get("roll_status", "")
    roll_ok = roll.startswith("PASS")
    ch_ok = (chr_ or {}).get("ok", roll_ok and "ch_round: PASS" in roll) if chr_ is not None else ("ch_round: PASS" in roll)
    perf_errors = (perf or {}).get("errors", [])
    # Every measurement must have seen the candidate: the lane is shared, and the lock is released between steps.
    seen = versions + ([("perf.json", str((perf.get("version") or {}).get("sourceVersion") or ""))] if perf else [])
    moved = [f"{n} saw {v or 'no version'}" for n, v in seen if not same_commit(v, meta.get("sha", ""))]

    feats = release_features(*rng) if rng else {}
    feature_rows, feature_bad = features_gate(feats, giga) if feats is not None else ([], ["the release's PR range could not be read"])
    gates = [
        {"name": "Release", "ok": roll_ok and ch_ok and not moved,
         "line": ("Lane moved off the candidate: " + "; ".join(moved)) if roll_ok and ch_ok and moved else
                 "Rolled, version proven on CP, hosts and every measurement, CH resume round clean" if roll_ok and ch_ok else
                 (roll or "no lane-roll status")},
        {"name": "Tests", "ok": not new_fail and not not_run and not full_missing,
         "line": (f"Heavy + destructive tiers did not run (exit {meta.get('full_rc', '?')}). " if full_missing else "")
                 + f"{counts.get('pass', 0)} pass, {len(fails)} fail ({len(new_fail)} new), {len(not_run)} not run, {skipped} skipped"
                 + ("" if suite == "full" else " · quick: light tier only")},
        {"name": "Latency", "ok": not regressed and not perf_errors,
         "line": ("No regression against the reference" if ref_perf else "No reference yet: measured, not compared")
                 if not regressed and not perf_errors else
                 ("Regressed: " + ", ".join(regressed) if regressed else f"{len(perf_errors)} probe errors")},
        {"name": "Features", "ok": not feature_bad,
         "line": ("Not proven: " + "; ".join(feature_bad[:4])) if feature_bad else
                 (f"{sum(1 for r in feature_rows if r['status'] == 'pass')} dynamic test(s) of "
                  f"{len({r['pr'] for r in feature_rows})} feature PR(s) passed on the lane"
                  + ("; " + ", ".join(f"#{r['pr']}" for r in feature_rows if r["check"] is None) + " predate the rule (#3058)"
                     if any(r["check"] is None for r in feature_rows) else "") if feature_rows else
                  ("No feature PR in this release" if rng else "Not checked: no release range given"))},
    ]
    if not all(g["ok"] for g in gates):
        verdict = "FAIL"
    elif not refdir or not ref_perf or suite != "full":
        verdict = "REVIEW"  # nothing to compare with, or a --quick run (light tier only)
    else:
        verdict = "PASS"
    return {
        # evidence/gate_eval.py (main) turns this into a feature-evidence eval block.
        "schema": "platinum.preprod-gate/v1",
        "verdict": verdict, "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "meta": meta, "ref_meta": ref_meta, "gates": gates, "counts": counts, "suite": suite,
        "tiers": tiers, "not_run": not_run, "skipped": skipped, "lane_versions": seen, "features": feature_rows,
        "fails": {k: giga[k]["detail"] for k in fails}, "new_fail": new_fail, "known_fail": known_fail,
        "known_reason": {k: known.get(k, "failed on the reference too") for k in known_fail}, "fixed": fixed,
        "cp_signals": signal_rows(sig, ref_sig), "cp_signal_lines": (sig or {}).get("lines", 0),
        "latency": rows, "parity": parity, "parity_diffs": sum(1 for p in parity if p["lane"] != p["prod"]), "perf": perf, "ref_perf": ref_perf, "prod": prod, "ch_round": chr_, "perf_errors": perf_errors,
    }


# ── HTML ──────────────────────────────────────────────────────────────────────
LABEL = {
    "client.create": "Create, client", "client.start": "Resume, client", "client.stop": "Stop, client",
    "host.create": "Create, host run", "host.start": "Resume, host run", "boot.waitGuestReady": "Guest boot",
}
E = html.escape


def ms(v):
    return "—" if v is None else f"{v:,} ms"


def delta(c, r):
    if c is None or r is None or not r:
        return ""
    d = c - r
    pct = 100.0 * d / r
    sign = "+" if d > 0 else ""
    return f"{sign}{d:,} ms ({sign}{pct:.0f}%)"


def waterfall(perf, op):
    """One stacked bar for create or resume: control plane, pickup, host run, the rest of the client wait."""
    if not perf:
        return ""
    client = (perf.get("client", {}).get("create" if op == "create" else "start") or {}).get("p50")
    hc = perf.get("host_commands", {}).get("sandbox." + ("create" if op == "create" else "start"), {})
    cp_tag = "create-timing" if op == "create" else "start-timing"
    cp_total = perf.get("cp", {}).get(cp_tag, {}).get("total")
    if op == "start" and cp_total is not None:
        cp_total = max(0, cp_total - (perf.get("cp", {}).get(cp_tag, {}).get("wait") or 0))
    pick, run = hc.get("pick_p50"), hc.get("exec_p50")
    if not client:
        return ""
    parts = [("Control plane", cp_total or 0, "seg-cp"), ("Queue pickup", pick or 0, "seg-pick"), ("Host run", run or 0, "seg-run")]
    used = sum(p[1] for p in parts)
    parts.append(("Network and response", max(0, client - used), "seg-net"))
    total = max(client, used)
    x, rects, legend = 0.0, [], []
    for name, v, cls in parts:
        w = 100.0 * v / total if total else 0
        if w > 0:
            rects.append(f'<rect class="{cls}" x="{x:.2f}%" y="0" width="{w:.2f}%" height="100%"><title>{E(name)}: {v:,} ms</title></rect>')
        legend.append(f'<li><span class="sw {cls}"></span>{E(name)} <b>{v:,} ms</b></li>')
        x += w
    title = "Create" if op == "create" else "Resume"
    return (f'<div class="wf"><div class="wf-head"><span>{title}</span><b>{client:,} ms</b></div>'
            f'<svg class="bar" viewBox="0 0 100 10" preserveAspectRatio="none" role="img" aria-label="{title} breakdown">{"".join(rects)}</svg>'
            f'<ul class="legend">{"".join(legend)}</ul></div>')


def ch_summary(chr_):
    """One line per host from ch_round.json: local and remote resumes, their median first-command time."""
    if not chr_:
        return "—"
    parts = []
    for h in chr_.get("hosts") or []:
        lo, re_ = h.get("local") or [0, 0], h.get("remote") or [0, 0]
        tl, tr = sorted(h.get("ttfc_local_ms") or []), sorted(h.get("ttfc_remote_ms") or [])
        med = lambda v: f"{v[len(v) // 2]:,} ms" if v else "—"
        parts.append(f"{h.get('host', '?')}: local {lo[0]}/{lo[1]} ({med(tl)}), remote {re_[0]}/{re_[1]} ({med(tr)})"
                     + (f", {len(h['errors'])} errors" if h.get("errors") else ""))
    return E(("PASS" if chr_.get("pass") else "FAIL") + " · " + " · ".join(parts))


CSS = """
/* Layout: one column release sheet. Verdict band, three gate cards, then evidence sections. */
:root{
  --bg:#f4f6f8; --surface:#ffffff; --ink:#151a21; --muted:#5d6675; --line:#dfe4ea; --accent:#2f5d8a;
  --pass:#1d7f55; --pass-bg:#e3f3ea; --fail:#b8322b; --fail-bg:#fae6e4; --warn:#9a6a12; --warn-bg:#f8efd9;
  --seg-cp:#2f5d8a; --seg-pick:#7c93ad; --seg-run:#c58b2b; --seg-net:#cfd6df;
  --f-display:"Archivo", "Helvetica Neue", Arial, sans-serif;
  --f-body:"Source Sans 3", "Segoe UI", system-ui, sans-serif;
  --f-mono:"JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, monospace;
}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){
  --bg:#0f1318; --surface:#161b22; --ink:#e6e9ee; --muted:#9aa3b0; --line:#273039; --accent:#8fb5dc;
  --pass:#52c48f; --pass-bg:#16301f; --fail:#ff7a70; --fail-bg:#3a1a18; --warn:#e2b35a; --warn-bg:#352a12;
  --seg-cp:#6f9cc9; --seg-pick:#4b5f75; --seg-run:#d9a347; --seg-net:#2c3540; color-scheme:dark}}
:root[data-theme="dark"]{
  --bg:#0f1318; --surface:#161b22; --ink:#e6e9ee; --muted:#9aa3b0; --line:#273039; --accent:#8fb5dc;
  --pass:#52c48f; --pass-bg:#16301f; --fail:#ff7a70; --fail-bg:#3a1a18; --warn:#e2b35a; --warn-bg:#352a12;
  --seg-cp:#6f9cc9; --seg-pick:#4b5f75; --seg-run:#d9a347; --seg-net:#2c3540; color-scheme:dark}
body{background:var(--bg); color:var(--ink); font-family:var(--f-body); font-size:15px; line-height:1.5}
.page{max-width:980px; margin:0 auto; padding-block:28px 56px;
  padding-left:max(16px, env(safe-area-inset-left, 0px)); padding-right:max(16px, env(safe-area-inset-right, 0px));
  display:grid; gap:28px}
h1,h2{font-family:var(--f-display); text-wrap:balance; margin:0; letter-spacing:-.01em}
h1{font-size:clamp(26px,4vw,34px); font-weight:700}
h2{font-size:19px; font-weight:650}
.eyebrow{font:600 11px/1 var(--f-body); letter-spacing:.14em; text-transform:uppercase; color:var(--muted)}
.mono{font-family:var(--f-mono); font-size:.92em}
.head{display:grid; gap:14px}
.headline{display:flex; flex-wrap:wrap; align-items:center; gap:14px}
.verdict{font:700 13px/1 var(--f-display); letter-spacing:.08em; padding:8px 14px; border-radius:999px}
.v-PASS{background:var(--pass-bg); color:var(--pass)} .v-FAIL{background:var(--fail-bg); color:var(--fail)} .v-REVIEW{background:var(--warn-bg); color:var(--warn)}
.facts{display:flex; flex-wrap:wrap; gap:8px 22px; color:var(--muted); font-size:14px}
.facts b{color:var(--ink); font-weight:600}
.gates{display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:14px}
@media (max-width:720px){.gates{grid-template-columns:1fr}}
.gate{background:var(--surface); border:1px solid var(--line); border-radius:10px; padding:16px; display:grid; gap:8px; min-width:0}
.gate .top{display:flex; justify-content:space-between; align-items:center; gap:10px}
.chip{font:600 12px/1 var(--f-body); padding:5px 9px; border-radius:6px}
.ok{background:var(--pass-bg); color:var(--pass)} .bad{background:var(--fail-bg); color:var(--fail)}
.gate p{margin:0; color:var(--muted); font-size:14px}
section{display:grid; gap:14px}
.card{background:var(--surface); border:1px solid var(--line); border-radius:10px; padding:18px; min-width:0}
.wfs{display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:22px}
@media (max-width:720px){.wfs{grid-template-columns:1fr}}
.wf{display:grid; gap:10px; min-width:0}
.wf-head{display:flex; justify-content:space-between; font-family:var(--f-display); font-weight:650}
.wf-head b{font-variant-numeric:tabular-nums}
svg.bar{width:100%; height:18px; border-radius:4px; overflow:hidden; display:block}
.seg-cp{fill:var(--seg-cp); background:var(--seg-cp)} .seg-pick{fill:var(--seg-pick); background:var(--seg-pick)}
.seg-run{fill:var(--seg-run); background:var(--seg-run)} .seg-net{fill:var(--seg-net); background:var(--seg-net)}
.legend{list-style:none; margin:0; padding:0; display:grid; gap:4px; font-size:13.5px; color:var(--muted)}
.legend b{color:var(--ink); font-weight:600; font-variant-numeric:tabular-nums}
.sw{display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:8px; vertical-align:-1px}
.tablewrap{overflow-x:auto}
table{width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; font-size:14px}
th{font:600 11px/1.2 var(--f-body); letter-spacing:.1em; text-transform:uppercase; color:var(--muted); text-align:right; padding:8px 10px; border-bottom:1px solid var(--line)}
th:first-child,td:first-child{text-align:left}
td{padding:9px 10px; border-bottom:1px solid var(--line); text-align:right; white-space:nowrap}
tr:last-child td{border-bottom:0}
.st{font:600 12px/1 var(--f-body); padding:4px 8px; border-radius:5px}
.st-steady{color:var(--muted); background:transparent; border:1px solid var(--line)}
.st-improved{color:var(--pass); background:var(--pass-bg)} .st-regressed{color:var(--fail); background:var(--fail-bg)}
.st-na{color:var(--muted)} .st-differs{color:var(--warn); background:var(--warn-bg)}
td.mono{white-space:normal; overflow-wrap:anywhere; text-align:left}
.list{display:grid; gap:8px; margin:0; padding:0; list-style:none}
.list li{display:grid; gap:2px; padding:10px 12px; border-radius:8px; background:var(--bg); min-width:0}
.list .name{font-family:var(--f-mono); font-size:13px; overflow-wrap:anywhere}
.list .why{color:var(--muted); font-size:13.5px; overflow-wrap:anywhere}
.new li{background:var(--fail-bg)}
.empty{color:var(--muted); margin:0}
.counts{display:flex; flex-wrap:wrap; gap:10px 26px}
.count{display:grid; gap:2px} .count b{font:700 26px/1 var(--f-display); font-variant-numeric:tabular-nums}
.count span{color:var(--muted); font-size:13px}
.kv{display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 18px; margin:0; font-size:14px}
.kv dt{color:var(--muted)} .kv dd{margin:0; overflow-wrap:anywhere}
footer{color:var(--muted); font-size:13px}
a{color:var(--accent)}
:focus-visible{outline:2px solid var(--accent); outline-offset:2px}
"""


def feature_card_html(m):
    rows = m.get("features") or []
    if not rows:
        return "<p class='empty'>No feature PR in this release.</p>"
    def st(v):
        ok = v == "pass" or v.endswith("(before #3058)")
        return f"<span class='st st-{'steady' if ok else 'regressed'}'>{E(v)}</span>"
    body = "".join(f"<tr><td class='mono'>#{r['pr']}</td><td class='mono'>{E(r.get('feature') or '')}</td>"
                   f"<td class='mono'>{E(r['check'] or '—')}</td><td>{st(r['status'])}</td></tr>" for r in rows)
    return ("<div class='card tablewrap'><table><thead><tr><th>PR</th><th>Feature</th><th>Dynamic test</th><th>This run</th></tr></thead>"
            f"<tbody>{body}</tbody></table></div>")


def render(m):
    feature_card = feature_card_html(m)
    meta, ref = m["meta"], m["ref_meta"]
    sha12 = meta.get("sha12", "?")
    gates = "".join(
        f'<div class="gate"><div class="top"><h2>{E(g["name"])}</h2><span class="chip {"ok" if g["ok"] else "bad"}">{"Pass" if g["ok"] else "Fail"}</span></div><p>{E(g["line"])}</p></div>'
        for g in m["gates"])
    lat_rows = "".join(
        f'<tr><td>{E(LABEL[r["key"]])}</td><td>{ms(r["candidate"])}</td><td>{ms(r["reference"])}</td>'
        f'<td>{E(delta(r["candidate"], r["reference"]))}</td><td>{ms(r["prod"])}</td>'
        f'<td><span class="st st-{"na" if r["state"] == "n/a" else r["state"]}">{E(r["state"])}</span></td></tr>'
        for r in m["latency"])
    counts = m["counts"]
    new = "".join(f'<li><span class="name">{E(k)}</span><span class="why">{E(m["fails"].get(k, ""))}</span></li>' for k in m["new_fail"])
    known = "".join(f'<li><span class="name">{E(k)}</span><span class="why">{E(m["known_reason"].get(k, ""))}</span></li>' for k in m["known_fail"])
    fixed = "".join(f'<li><span class="name">{E(k)}</span></li>' for k in m["fixed"])
    notrun = "".join(f'<li><span class="name">{E(k)}</span></li>' for k in m.get("not_run", []))
    order = [t for t in TIERS if t in m.get("tiers", {})] + [t for t in m.get("tiers", {}) if t not in TIERS]
    tier_rows = "".join(
        f'<tr><td>{E(t.capitalize())}</td><td>{v["checks"]}</td><td>{v["pass"]}</td>'
        f'<td>{v["fail"]}</td><td>{v["skip"]}</td></tr>' for t in order for v in [m["tiers"][t]])
    perf = m["perf"] or {}
    boot = perf.get("boot", {})
    boot_line = ", ".join(f"{k} {v:,} ms" for k, v in sorted(boot.items())) or "—"
    chr_ = m["ch_round"]
    ch_line = ch_summary(chr_)
    errs = "".join(f"<li><span class='why'>{E(e)}</span></li>" for e in m["perf_errors"])
    par_rows = "".join(
        f'<tr><td class="mono">{E(p["key"])}</td><td class="mono">{E(p["lane"])}</td><td class="mono">{E(p["prod"])}</td>'
        f'<td><span class="st {"st-steady" if p["lane"] == p["prod"] else "st-differs"}">{"same" if p["lane"] == p["prod"] else "differs"}</span></td></tr>'
        for p in m.get("parity", []))
    sig_rows = "".join(
        f'<tr><td class="mono">{E(r["key"])}</td><td>{r["candidate"]:,}</td>'
        f'<td>{"—" if r["reference"] is None else format(r["reference"], ",")}</td></tr>' for r in m.get("cp_signals", []))
    sig_section = f"""<section>
    <h2>Control plane health</h2>
    <p class="empty">What the lane control plane logged during this run ({m.get("cp_signal_lines", 0):,} lines). Reported, not judged.</p>
    <div class="card tablewrap"><table>
      <thead><tr><th>Signal</th><th>Candidate</th><th>Reference</th></tr></thead>
      <tbody>{sig_rows}</tbody></table></div>
  </section>""" if sig_rows else ""
    started, finished = meta.get("started", ""), meta.get("finished", "")
    return f"""<title>Pre-prod Gate</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@600;700&family=JetBrains+Mono:wght@400;500&family=Source+Sans+3:wght@400;600&display=swap">
<style>{CSS}</style>
<main class="page">
  <header class="head">
    <span class="eyebrow">Load lane · pre-prod gate</span>
    <div class="headline"><h1>Release candidate <span class="mono">{E(sha12)}</span></h1><span class="verdict v-{E(m["verdict"])}">{E(m["verdict"])}</span></div>
    <div class="facts">
      <span>Compared with <b class="mono">{E(ref.get("run_id") or ref.get("sha12", "no reference"))}</b></span>
      <span>Ran <b>{E(started)}</b> → <b>{E(finished)}</b></span>
      <span>Lane <b>{E(meta.get("lane", "78.232.61.154 + 2 hosts"))}</b></span>
      <span>Prod CH <b class="mono">{E(meta.get("ch_want", "?"))}</b></span>
      {f'<span>Database round trip <b>{E(str(meta["db_rtt_ms"]))} ms</b></span>' if meta.get("db_rtt_ms") else ""}
    </div>
  </header>
  <div class="gates">{gates}</div>
  <section>
    <h2>Where the time goes</h2>
    <div class="card wfs">{waterfall(perf, "create")}{waterfall(perf, "start")}</div>
    <div class="card tablewrap"><table>
      <thead><tr><th>Step (p50)</th><th>Candidate</th><th>Reference</th><th>Change</th><th>Prod now ({E((m["prod"] or {}).get("template", "?"))})</th><th>State</th></tr></thead>
      <tbody>{lat_rows}</tbody></table></div>
    <p class="empty">{perf.get("client", {}).get("create", {}).get("n", 0)} create → stop → resume cycles of a {E(str(perf.get("shape", "?")))} {E(perf.get("template", "?"))} sandbox, kept-alive connection. A step counts as regressed only past both its ratio and its absolute margin. Host boot phases: {E(boot_line)}.</p>
    {"<ul class='list new'>" + errs + "</ul>" if errs else ""}
  </section>
  <section>
    <h2>Feature dynamic tests</h2>
    <p class="empty">Each PR in this release that ships evidence names its dynamic tests; every one must pass here, on the lane, or the release fails.</p>
    {feature_card}
  </section>
  <section>
    <h2>Dynamic tests</h2>
    <div class="card counts">
      <div class="count"><b>{counts.get("pass", 0)}</b><span>pass</span></div>
      <div class="count"><b>{len(m["fails"])}</b><span>fail</span></div>
      <div class="count"><b>{len(m["new_fail"])}</b><span>new failures</span></div>
      <div class="count"><b>{len(m["fixed"])}</b><span>fixed since reference</span></div>
      <div class="count"><b>{len(m.get("not_run", []))}</b><span>not run</span></div>
      <div class="count"><b>{m.get("skipped", counts.get("skip", 0))}</b><span>skipped by the check</span></div>
    </div>
    <div class="card tablewrap"><table>
      <thead><tr><th>Tier</th><th>Checks</th><th>Pass</th><th>Fail</th><th>Skipped</th></tr></thead>
      <tbody>{tier_rows}</tbody></table></div>
    {"<div class='card'><h2>Not run</h2><ul class='list new'>" + notrun + "</ul></div>" if notrun else ""}
    <div class="card"><h2>New failures</h2>{"<ul class='list new'>" + new + "</ul>" if new else "<p class='empty'>None. Every failing check is known or failed on the reference too.</p>"}</div>
    <div class="card"><h2>Known failures</h2>{"<ul class='list'>" + known + "</ul>" if known else "<p class='empty'>None.</p>"}</div>
    {"<div class='card'><h2>Fixed since the reference</h2><ul class='list'>" + fixed + "</ul></div>" if fixed else ""}
  </section>
  {sig_section}
  <section>
    <h2>Prod parity</h2>
    <p class="empty">{m.get("parity_diffs", 0)} boot-path setting(s) differ between the lane and prod. Lane latency is compared with the lane's own reference; where a setting differs, the lane cannot catch a regression in that path, and its absolute times are not prod's.</p>
    <div class="card tablewrap"><table>
      <thead><tr><th>Setting</th><th>Lane</th><th>Prod</th><th>State</th></tr></thead>
      <tbody>{par_rows}</tbody></table></div>
  </section>
  <section>
    <h2>Release proof</h2>
    <div class="card"><dl class="kv">
      <dt>Candidate</dt><dd class="mono">{E(meta.get("sha", "?"))}</dd>
      <dt>Lane roll</dt><dd>{E(meta.get("roll_status", "—"))}</dd>
      <dt>Test harness</dt><dd class="mono">verify/giga @ {E(meta.get("giga", "/opt/giga"))}</dd>
      <dt>Each step saw</dt><dd class="mono">{E(" · ".join(f"{n} {v}" for n, v in m.get("lane_versions", [])) or "—")}</dd>
      <dt>CH resume round</dt><dd>{ch_line}</dd>
      <dt>Source</dt><dd>{E(meta.get("source", ""))}</dd>
    </dl></div>
  </section>
  <footer>Generated {E(m["generated"])} by research_notes/autoeng-loop/preprod/preprod-gate.sh. Evidence: /var/lib/giga/preprod/{E(meta.get("run_id", sha12))}/ on the bench CP.</footer>
</main>
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--ref")
    ap.add_argument("--known")
    ap.add_argument("--repo", help="a checkout holding base and head, for the Features gate")
    ap.add_argument("--base", help="what prod runs: the release is base..head")
    ap.add_argument("--head", help="the candidate")
    a = ap.parse_args()
    rng = (a.repo, a.base, a.head) if a.repo and a.base and a.head else None
    m = build(a.dir, a.ref, a.known, rng)
    with open(os.path.join(a.dir, "metrics.json"), "w") as f:
        json.dump(m, f, indent=1)
    with open(os.path.join(a.dir, "report.html"), "w") as f:
        f.write(render(m))
    print(f"{m['verdict']}  " + "  ".join(f"{g['name']}={'pass' if g['ok'] else 'FAIL'}" for g in m["gates"]))
    sys.exit({"PASS": 0, "FAIL": 1, "REVIEW": 3}[m["verdict"]])


if __name__ == "__main__":
    main()
