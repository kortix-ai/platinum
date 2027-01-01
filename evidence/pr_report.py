#!/usr/bin/env python3
"""pr_report.py — one sticky comment per PR: every CI job with the tests it really ran, the
feature evidence (evidence/README.md) and the pre-prod gate, in one place.

  python3 evidence/pr_report.py --repo kortix-ai/platinum --pr 2487              print the report
  python3 evidence/pr_report.py --repo kortix-ai/platinum --pr 2487 --post       create or update the comment
  python3 evidence/pr_report.py ... --run 41482555948                           a specific Tests run

Test counts come from each job's own log: bun (`N pass` / `N fail` / `N skip`), Python
unittest (`Ran N tests in` + OK/FAILED), pytest (`N passed, M skipped`), shell suites
(`N passed, M failed`) and Go's -json events. A job whose log has none of them says so; it is
never counted as tests that passed. Token: GH_TOKEN or GITHUB_TOKEN, else `gh auth token`.
Standard library only: CI runners need nothing installed.
"""
import argparse, base64, json, os, re, subprocess, sys, time, urllib.error, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import check  # noqa: E402
from gate_eval import gate_eval  # noqa: E402

MARKER = "<!-- platinum-pr-report -->"
# The PR runner's status: a PR's own head on the load lane. Information only since 2026-12-06 (owner: the
# load lane gates prod, not main; infra/ci/test_lanes.py): a PR merges on CI, and its dynamic tests run at
# the pre-prod gate with everything else merged.
DYNAMIC_CONTEXT = "Benchmaxxer / dynamic"
PR_DYNAMIC_EMBED = re.compile(r"<!-- pr-dynamic:(\{.*?\}) -->", re.S)


def pr_dynamic_embed(d):
    """The runner's result, compact, as a hidden line in the report: a later CI post of the same head keeps it."""
    keep = {"sha": d.get("sha"), "verdict": d.get("verdict"), "proof": d.get("proof"), "at": d.get("at"),
            "baseline": d.get("baseline"), "lifecycle": d.get("lifecycle"), "suite": d.get("suite"), "full": d.get("full"),
            "edited": d.get("edited"),
            "checks": {c: {k: r.get(k) for k in ("status", "timings", "metrics", "wall_ms", "before")} for c, r in (d.get("checks") or {}).items()}}
    return "<!-- pr-dynamic:" + json.dumps(keep, separators=(",", ":")).replace("--", "- -") + " -->"


def pr_dynamic_from(body, sha):
    m = PR_DYNAMIC_EMBED.search(body or "")
    if not m:
        return None
    try:
        d = json.loads(m.group(1))
    except ValueError:
        return None
    return d if d.get("sha") == sha else None
API = "https://api.github.com"
TESTS_WORKFLOW = "tests.yml"

# ── log parsing ───────────────────────────────────────────────────────────────
TS = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z ?")
BUN = re.compile(r"^\s*(\d+) (pass|fail|skip|todo)$")
UNITTEST_RAN = re.compile(r"^Ran (\d+) tests? in [\d.]+s$")
UNITTEST_END = re.compile(r"^(OK|FAILED)(?: \((.*)\))?$")
PYTEST = re.compile(r"^=+ (.*?) in [\d.]+s(?: \([^)]*\))? =+$")
SHELL = re.compile(r"(?:^|: )(\d+) passed, (\d+) failed(?:, (\d+) skipped)?\s*$")
# tests.yml infra-sh's own tally counts suite FILES, each of which printed its cases above.
SHELL_SUITES = re.compile(r"^infra shell suites: (\d+) passed, (\d+) failed")
GO_PKG = re.compile(r"^(ok|FAIL)\s+(\S+)\s+(?:[\d.]+s|\(cached\))")
EVIDENCE = re.compile(r"^evidence: (\d+) file\(s\), (\d+) problem\(s\)$")


def parse_log(text):
    """{'pass', 'fail', 'skip', 'notes'} summed over every test runner the log shows."""
    out = {"pass": 0, "fail": 0, "skip": 0, "notes": []}
    seen = False
    ran = None
    go_tests = {"pass": 0, "fail": 0, "skip": 0}
    go_pkgs = {"ok": 0, "FAIL": 0}
    go_json_pkgs = {"pass": 0, "fail": 0, "skip": 0}
    evidence_note = None
    for raw in text.splitlines():
        line = TS.sub("", raw).rstrip()
        j = line.find('{"') if '"Action":' in line else -1   # a go test -json event, any key order
        if j >= 0:
            try:
                e = json.loads(line[j:])
            except ValueError:
                e = None
            if isinstance(e, dict) and e.get("Action") in ("pass", "fail", "skip"):
                (go_tests if e.get("Test") else go_json_pkgs)[e["Action"]] += 1
            continue
        if '"kind":"native-http-calibration"' in line:
            v = re.search(r'"verdict":"(\w+)"', line)
            out["notes"].append(f"runtime calibration {v.group(1) if v else '?'}")
            seen = True
            continue
        m = BUN.match(line)
        if m:
            n, kind = int(m.group(1)), m.group(2)
            out["skip" if kind in ("skip", "todo") else kind] += n
            seen = True
            continue
        m = UNITTEST_RAN.match(line)
        if m:
            ran = int(m.group(1))
            continue
        m = UNITTEST_END.match(line)
        if m and ran is not None:
            extra = dict((k, int(v)) for k, v in re.findall(r"(\w+)=(\d+)", m.group(2) or ""))
            bad = extra.get("failures", 0) + extra.get("errors", 0)
            skipped = extra.get("skipped", 0) + extra.get("expected failures", 0)
            out["pass"] += ran - bad - skipped
            out["fail"] += bad
            out["skip"] += skipped
            ran, seen = None, True
            continue
        m = PYTEST.match(line)
        if m and re.search(r"\d+ (passed|failed)", m.group(1)):
            for n, kind in re.findall(r"(\d+) (passed|failed|skipped|errors?)", m.group(1)):
                out[{"passed": "pass", "failed": "fail", "skipped": "skip"}.get(kind, "fail")] += int(n)
            seen = True
            continue
        m = SHELL_SUITES.match(line)
        if m:
            out["notes"].append(f"{m.group(1)} shell suites ok" + (f", {m.group(2)} failed" if int(m.group(2)) else ""))
            out["fail"] += int(m.group(2))
            seen = True
            continue
        m = SHELL.search(line)
        if m:
            out["pass"] += int(m.group(1)); out["fail"] += int(m.group(2)); out["skip"] += int(m.group(3) or 0)
            seen = True
            continue
        m = GO_PKG.match(line)
        if m:
            go_pkgs[m.group(1)] += 1
            continue
        m = EVIDENCE.match(line)
        if m:
            # The validator's own CLI tests print this too: the job's last line is check.py's.
            evidence_note = f"{m.group(1)} evidence file(s), {m.group(2)} problem(s)"
            seen = True
    if any(go_tests.values()):
        for k in go_tests:
            out[k] += go_tests[k]
        seen = True
    elif go_pkgs["ok"] or go_pkgs["FAIL"]:
        out["notes"].append(f"{go_pkgs['ok']} Go package(s) ok" + (f", {go_pkgs['FAIL']} FAIL" if go_pkgs["FAIL"] else ""))
        out["fail"] += go_pkgs["FAIL"]
        seen = True
    elif any(go_json_pkgs.values()):
        out["notes"].append("no Go tests in the package" if not go_json_pkgs["pass"] and not go_json_pkgs["fail"]
                            else f"{go_json_pkgs['pass']} Go package(s) pass, {go_json_pkgs['fail']} fail")
        out["fail"] += go_json_pkgs["fail"]
        seen = True
    if evidence_note:
        out["notes"].append(evidence_note)
    if not seen:
        out["notes"].append("no test summary in the log")
    return out


# ── GitHub ────────────────────────────────────────────────────────────────────
def _blob(url, tries=3, wait=2.0):
    """A job log from GitHub's signed blob storage. That storage refuses at
    times (2026-11-04: "HTTP 503: Egress is over the account limit" while a gate
    posted reports on 18 PRs): try again, then fail as RuntimeError, which
    build() turns into "log unavailable" for that one job instead of a report
    that never posts."""
    for i in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=120) as r:
                return r.read()
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as e:
            last = e
            if isinstance(e, urllib.error.HTTPError) and e.code < 500 and e.code != 429:
                break
            if i + 1 < tries:
                time.sleep(wait * (i + 1))
    raise RuntimeError(f"job log blob: {getattr(last, 'code', '')} {str(last)[:80]}")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        return None


def _token():
    t = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if t:
        return t
    try:
        return subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


class GitHub:
    def __init__(self, repo, token=None):
        self.repo, self.token = repo, token if token is not None else _token()

    def _req(self, method, path, body=None, raw=False):
        url = path if path.startswith("http") else f"{API}{path}"
        data = json.dumps(body).encode() if body is not None else None
        h = {"Accept": "application/vnd.github+json", "User-Agent": "platinum-pr-report", "X-GitHub-Api-Version": "2022-11-28"}
        if self.token:
            h["Authorization"] = f"Bearer {self.token}"
        if data:
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, method=method, headers=h)
        opener = urllib.request.build_opener(_NoRedirect)
        try:
            with opener.open(req, timeout=60) as r:
                payload = r.read()
        except urllib.error.HTTPError as e:
            if e.code in (301, 302, 303, 307, 308) and e.headers.get("Location"):
                # Job logs redirect to signed blob storage: fetch it without our token.
                payload = _blob(e.headers["Location"])
            else:
                raise RuntimeError(f"GitHub {method} {path}: HTTP {e.code} {e.read()[:200]!r}") from None
        return payload.decode("utf-8", "replace") if raw else json.loads(payload or b"null")

    def pr(self, n):
        return self._req("GET", f"/repos/{self.repo}/pulls/{n}")

    def tests_run(self, sha, run_id=None):
        """The given run, else the newest completed Tests run for this head that ran any job."""
        if run_id:
            return self._req("GET", f"/repos/{self.repo}/actions/runs/{run_id}")
        runs = self._req("GET", f"/repos/{self.repo}/actions/workflows/{TESTS_WORKFLOW}/runs?head_sha={sha}&per_page=20")["workflow_runs"]
        for r in runs:
            if r["status"] == "completed" and r["conclusion"] not in ("skipped", "cancelled"):
                return r
        return runs[0] if runs else None

    def jobs(self, run_id):
        out, page = [], 1
        while True:
            got = self._req("GET", f"/repos/{self.repo}/actions/runs/{run_id}/jobs?per_page=100&page={page}")["jobs"]
            out += got
            if len(got) < 100:
                return out
            page += 1

    def job_log(self, job_id):
        return self._req("GET", f"/repos/{self.repo}/actions/jobs/{job_id}/logs", raw=True)

    def evidence(self, pr_number, ref):
        """[(path, document)] for evidence/<pr>-*.json at the PR head."""
        try:
            listing = self._req("GET", f"/repos/{self.repo}/contents/evidence?ref={urllib.parse.quote(ref)}")
        except RuntimeError:
            return []
        out = []
        for f in listing:
            if re.match(rf"^{pr_number}-[a-z0-9-]+\.json$", f["name"]):
                blob = self._req("GET", f"/repos/{self.repo}/contents/{f['path']}?ref={urllib.parse.quote(ref)}")
                try:
                    out.append((f["path"], json.loads(base64.b64decode(blob["content"]))))
                except ValueError as e:
                    out.append((f["path"], {"$invalid": str(e)}))
        return out

    def dynamic_status(self, sha):
        """The head's newest `Benchmaxxer / dynamic` status (the PR runner, pr-dynamic.py): (state, description) or None."""
        try:
            rows = self._req("GET", f"/repos/{self.repo}/commits/{urllib.parse.quote(sha)}/statuses?per_page=100")
        except RuntimeError:
            return None
        rows = [r for r in rows or [] if r.get("context") == DYNAMIC_CONTEXT]
        if not rows:
            return None
        r = max(rows, key=lambda r: r.get("created_at") or "")
        return r.get("state"), r.get("description") or ""

    def report_body(self, pr_number):
        """The body of this PR's report comment, or ''."""
        page = 1
        while True:
            cs = self._req("GET", f"/repos/{self.repo}/issues/{pr_number}/comments?per_page=100&page={page}")
            for c in cs:
                if MARKER in (c.get("body") or ""):
                    return c.get("body") or ""
            if len(cs) < 100:
                return ""
            page += 1

    def contains(self, head, base):
        """Whether commit `head` contains `base` (base is head or an ancestor of it)."""
        c = self._req("GET", f"/repos/{self.repo}/compare/{urllib.parse.quote(base)}...{urllib.parse.quote(head)}")
        return c.get("status") in ("ahead", "identical")

    def prod_state(self, commit, look=5):
        """When a merged PR reached prod: {"sha", "at", "url"} of the EARLIEST successful prod deploy-cp run whose
        commit contains `commit`, or None while none has. A green deploy run, not the prod branch: a promotion is
        live only once its deployment passed (AGENTS.md). Prod only moves forward, so the newest runs are checked
        first and the walk stops at the first one that does not contain the commit."""
        runs = self._req("GET", f"/repos/{self.repo}/actions/workflows/deploy-cp.yml/runs?branch=prod&status=success&per_page={look}")
        first = None
        for r in (runs or {}).get("workflow_runs") or []:
            if not r.get("head_sha") or not self.contains(r["head_sha"], commit):
                break
            first = {"sha": r["head_sha"], "at": r.get("updated_at") or r.get("created_at"), "url": r.get("html_url")}
        return first

    def upsert_comment(self, pr_number, body):
        page = 1
        while True:
            cs = self._req("GET", f"/repos/{self.repo}/issues/{pr_number}/comments?per_page=100&page={page}")
            for c in cs:
                if MARKER in (c.get("body") or ""):
                    self._req("PATCH", f"/repos/{self.repo}/issues/comments/{c['id']}", {"body": body})
                    return c["html_url"], "updated"
            if len(cs) < 100:
                break
            page += 1
        c = self._req("POST", f"/repos/{self.repo}/issues/{pr_number}/comments", {"body": body})
        return c["html_url"], "created"


# ── charts ────────────────────────────────────────────────────────────────────
# The Benchmaxxer's own look (verify/giga/pr_benchmark_github.py mermaid_xy_chart): GitHub draws
# a mermaid xychart inline, so a report needs no image host. Bars are the candidate, a line the
# reference.
def _chart_theme(colors):
    axis = {k: v for k, v in (("xAxisLabelColor", "#cccccc"), ("xAxisTitleColor", "#cccccc"), ("xAxisTickColor", "#707070"),
                              ("xAxisLineColor", "#707070"), ("yAxisLabelColor", "#cccccc"), ("yAxisTitleColor", "#cccccc"),
                              ("yAxisTickColor", "#707070"), ("yAxisLineColor", "#707070"))}
    return {"theme": "base", "themeVariables": {"background": "#080808", "primaryTextColor": "#e8e8e8", "fontFamily": "monospace",
            "fontSize": "13px", "xyChart": {"backgroundColor": "#080808", "titleColor": "#e8e8e8", **axis, "plotColorPalette": colors}},
            "xyChart": {"width": 640, "height": 280, "showTitle": True}}


def chart(title, labels, bars, line=None, y="", colors="#f4a261, #af8de8"):
    """A mermaid xychart block, or '' when there is nothing to draw."""
    vals = [v for v in list(bars) + list(line or []) if isinstance(v, (int, float))]
    if not labels or not vals:
        return ""
    clean = lambda t: str(t).replace('"', "'")
    num = lambda v: str(round(v, 2) if isinstance(v, float) else v) if isinstance(v, (int, float)) else "0"
    top = max(vals) * 1.15 or 1
    out = ["```mermaid", "%%{init: " + json.dumps(_chart_theme(colors), separators=(",", ":")) + "}%%", "xychart-beta",
           f'  title "{clean(title)}"', "  x-axis [" + ", ".join('"' + clean(l) + '"' for l in labels) + "]",
           f'  y-axis "{clean(y)}" 0 --> {num(round(top, 1))}', "  bar [" + ", ".join(num(v) for v in bars) + "]"]
    if line:
        out.append("  line [" + ", ".join(num(v) for v in line) + "]")
    out.append("```")
    return "\n".join(out)


# Units that name a state, not an amount: 503 -> 200 is a table row, not a bar.
NOT_AMOUNTS = {"http status", "status", "state", "bool", "boolean", "verdict"}


def effect_chart(doc):
    """The feature's own effect: its metrics measured before AND after, in their most common
    unit (bars after, line before, as the gate panel draws candidate against reference)."""
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    by = {}
    for m in doc.get("metrics") or []:
        if isinstance(m, dict) and num(m.get("before")) and num(m.get("after")) and str(m.get("unit", "")).lower() not in NOT_AMOUNTS:
            by.setdefault(str(m.get("unit") or ""), []).append(m)
    if not by:
        return ""
    unit, group = max(by.items(), key=lambda kv: len(kv[1]))   # a tie keeps the first unit seen
    feature = doc.get("feature") or "this change"
    # One metric per unit: one bar says little. Every pair then draws as after relative to its
    # own before (the line is 100 %), so different units share one axis.
    rel = [m for g in by.values() for m in g if m["before"] != 0]
    # Or when one unit's metrics are too far apart for one axis: #2797 drew 18,573 -> 0 pages
    # beside 1 -> 0 sandboxes, and the second pair was invisible. Relative, every pair shows.
    peaks = [max(abs(m["before"]), abs(m["after"])) for m in group]
    flat = len(group) >= 2 and max(peaks) > SCALE_SPREAD_MAX * max(min(peaks), 1e-9)
    if (len(group) < 2 or flat) and len(rel) >= 2:
        rel = rel[:6]
        pct = [_relative(m) for m in rel]
        top = max(pct)
        capped = top > RELATIVE_CAP
        rates = any(_is_rate(m) for m in rel)
        return chart(f"Effect: {feature}, after as % of before (line 100 %{'; rates drawn as time per unit' if rates else ''}"
                     f"{f', bars capped at {RELATIVE_CAP} %' if capped else ''})",
                     _axis_labels([m.get("name") for m in rel], 24), [min(v, RELATIVE_CAP) for v in pct], [100] * len(rel), y="% of before")
    group = group[:6]
    return chart(f"Effect: {feature} in {unit} (bars after, line before)",
                 _axis_labels([m.get("name") for m in group], 24), [m["after"] for m in group], [m["before"] for m in group], y=unit)


# A 30x change would flatten every other bar; the table below the panel keeps the exact numbers.
RELATIVE_CAP = 400
# A rate is better higher; a time or a count better lower. On one "% of before" axis #3048 drew a
# 15x throughput gain as a capped 400 % bar beside a 3x latency cut at 33 %, so the gain read as a
# regression. A rate draws inverted, as time per unit, and below 100 % means better for every bar.
RATE_UNIT = re.compile(r"(/|\bper\s+)\s*(s|sec|second|min|minute|h|hr|hour)\b", re.I)


def _is_rate(m):
    return bool(RATE_UNIT.search(str(m.get("unit") or "")))


def _relative(m):
    """after as % of before; for a rate, before as % of after (time per unit)."""
    if _is_rate(m):
        return round(100 * m["before"] / m["after"], 1) if m["after"] else float(RELATIVE_CAP * 2)
    return round(100 * m["after"] / m["before"], 1)
# Two metrics of one unit further apart than this share no axis: the smaller draws as nothing.
SCALE_SPREAD_MAX = 20


def tiers_chart(gate):
    """The gate's dynamic tests per tier: bars pass, a line the checks the tier has. A gap is a failure or a skip."""
    tiers = {k: v for k, v in ((gate.get("tests") or {}).get("tiers") or {}).items() if isinstance(v, dict) and v.get("checks")}
    if not tiers:
        return ""
    t = gate.get("tests") or {}
    lost = sum(int(v.get("fail") or 0) for v in tiers.values())
    skipped = sum(int(v.get("skip") or 0) for v in tiers.values())
    note = ", ".join(x for x in [f"{lost} fail" if lost else "", f"{skipped} skip" if skipped else ""] if x)
    title = f"Pre-prod gate dynamic tests per tier ({_n(t.get('pass'))}/{_n(t.get('total'))} pass{'; ' + note if note else ''}; bars pass, line checks)"
    return chart(title, list(tiers), [int(v.get("pass") or 0) for v in tiers.values()], [int(v.get("checks") or 0) for v in tiers.values()], y="tests")


def _axis_labels(names, limit):
    """Axis labels for one chart's metrics: whole words up to `limit`, never two alike. Only when
    two would read the same are the words every name starts with dropped (a shared
    "cp-roundtrips", cut to `limit`, was all two of #2578's bars showed); a repeat left after
    that gets #2, #3."""
    plain = [_words(n or "", limit) for n in names]
    if len(set(plain)) == len(plain):
        return plain
    toks = [" ".join(str(n or "").split()).split(" ") for n in names]
    k = 0
    if len(toks) > 1:
        while all(len(t) > k + 1 for t in toks) and len({t[k] for t in toks}) == 1:
            k += 1
    out, seen = [], {}
    for t in toks:
        lab = _words(" ".join(t[k:]), limit)
        seen[lab] = seen.get(lab, 0) + 1
        out.append(lab if seen[lab] == 1 else f"{lab} #{seen[lab]}")
    return out


def _words(s, limit):
    """An axis label: whole words up to `limit` characters."""
    s = " ".join(str(s).split())
    if len(s) <= limit:
        return s
    cut = s[:limit].rsplit(" ", 1)[0] if " " in s[:limit] else s[: limit - 1]
    return cut.rstrip(",;:") + "…"


def _short(job_name):
    return re.sub(r"^go \(hosts/(.*)\)$", r"go \1", job_name)


# ── report ────────────────────────────────────────────────────────────────────
ICON = {"success": "✅", "failure": "❌", "cancelled": "⚠️", "skipped": "⏭️", "timed_out": "❌", None: "⏳"}


def _dur(a, b):
    if not a or not b:
        return ""
    t = lambda s: time.mktime(time.strptime(s, "%Y-%m-%dT%H:%M:%SZ"))
    s = int(t(b) - t(a))
    if s < 0:        # a skipped job: GitHub stamps it completed before it 'started' (#3141's report read -2595s)
        return "—"
    return f"{s // 60}m {s % 60:02d}s" if s >= 60 else f"{s}s"


def _n(v):
    if v is None:
        return "—"
    if isinstance(v, float) and not v.is_integer():
        return f"{v:,.2f}".rstrip("0").rstrip(".")
    return f"{int(v):,}"


def _cell(s, limit=160):
    s = " ".join(str(s).split())
    s = s if len(s) <= limit else s[: limit - 1] + "…"
    return s.replace("|", "\\|")


def summarize_jobs(jobs):
    ran = [j for j in jobs if j.get("conclusion") != "skipped"]
    t = {"pass": 0, "fail": 0, "skip": 0}
    for j in ran:
        for k in t:
            t[k] += (j.get("tests") or {}).get(k, 0)
    return {
        "total": len(jobs), "ran": len(ran),
        "ok": sum(1 for j in ran if j.get("conclusion") == "success"),
        "failed": [j["name"] for j in ran if j.get("conclusion") in ("failure", "timed_out")],
        # A cancelled job (a newer push superseded its run, or someone stopped it) proved
        # nothing: counted neither ok nor failed, 15 of them read "✅ 0/15 CI jobs" (#2583).
        "cancelled": [j["name"] for j in ran if j.get("status") == "completed" and j.get("conclusion") == "cancelled"],
        "pending": [j["name"] for j in jobs if j.get("status") != "completed"],
        "tests": t,
    }


def _pl(n, word, plural=None):
    return f"{_n(n)} {word if n == 1 else (plural or word + 's')}"


def live_summary(rows, base_rows=(), sha=None, target="staging"):
    """A giga run against a live environment (its jsonl rows): pass/fail/skip, and which failures are NEW
    against a baseline run of the same target. A known failure (it failed in the baseline too) is an
    environment gap there, e.g. no hosts on staging; a new one is what this release broke."""
    def last(rs):
        out = {}
        for r in rs:
            if isinstance(r, dict) and r.get("check") and r.get("status"):
                out[r["check"]] = r
        return out
    cur, base = last(rows), last(base_rows)
    bad = lambda r: r.get("status") in ("fail", "error")
    n = {k: sum(1 for r in cur.values() if r["status"] == k) for k in ("pass", "skip")}
    fails = sorted(c for c, r in cur.items() if bad(r))
    new = [c for c in fails if not (c in base and bad(base[c]))] if base else fails
    fixed = sorted(c for c, r in base.items() if bad(r) and c in cur and cur[c]["status"] == "pass")
    return {"target": target, "sha": sha, "pass": n["pass"], "skip": n["skip"], "fail": len(fails),
            "new": new, "known": len(fails) - len(new), "fixed": fixed, "baseline": bool(base),
            "detail": {c: str(cur[c].get("detail") or "")[:120] for c in new}}


def measured_latency(gate):
    """The gate's latency rows the candidate was actually measured on. A gate that stopped
    before the lane (its roll proof failed: 9d65f2c63, 2026-11-05) has a reference and no
    candidate; drawn as 0 ms bars and counted as "0/6 steady" it read as a collapse."""
    return {k: r for k, r in (gate.get("latency_p50_ms") or {}).items() if isinstance(r, dict) and r.get("candidate")}


GIGA_ID = re.compile(r"verify/giga/checks_[\w-]+\.py::([\w.:-]+)")


def gate_checks(run_dir):
    """Every check a gate run reported (giga.jsonl, then giga-full.jsonl): {check: row}."""
    out = {}
    for name in ("giga.jsonl", "giga-full.jsonl"):
        try:
            with open(os.path.join(run_dir, name)) as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(r, dict) and r.get("check"):
                        out[r["check"]] = r
        except OSError:
            continue
    return out


def _measured(row):
    """A few numbers a dynamic test recorded: its timings' median and its metrics, one level deep."""
    nums = []
    for k, v in (row.get("timings") or {}).items():
        if isinstance(v, list) and v and all(isinstance(x, (int, float)) for x in v):
            nums.append((k, sorted(v)[len(v) // 2]))
    for k, v in (row.get("metrics") or {}).items():
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            nums.append((k, v))
        elif isinstance(v, dict):
            nums += [(f"{k2}", v2) for k2, v2 in v.items() if isinstance(v2, (int, float)) and not isinstance(v2, bool)]
    return " · ".join(f"{k} {_n(round(v, 1) if isinstance(v, float) else v)}" for k, v in nums[:4])


LANE_ONLY_NOTE = "on this PR's lane run; the release gate did not re-run it"


def dynamic_results(docs, gates, pr_dyn=None):
    """This PR's dynamic tests and what the release gate saw for each: [(check, status, measured)].
    status: pass/fail/error/skip, 'not run' (the gate carried the PR and never ran it), or None (no gate yet).
    A check the gate carried but never ran, which this PR's own lane run did run, takes that run's result and says
    so: 2026-11-13 #3246's web.cm_qr_link passed on its lane run, but the re-gate of its release ran no feature PR
    (prod already had it), and the shipped PR's report read "Blocked — dynamic test: web.cm_qr_link NOT RUN"."""
    checks = next((g.get("checks") for g in gates if g.get("checks") is not None), None)
    lane = ((pr_dyn or {}).get("checks") or {}) if isinstance(pr_dyn, dict) else {}
    out = []
    for _, d, _ in docs:
        for t in d.get("tests") or []:
            m = GIGA_ID.search(str(t.get("id", ""))) if isinstance(t, dict) and t.get("kind") == "giga" else None
            if not m:
                continue
            c = m.group(1)
            row = (checks or {}).get(c)
            if row:
                out.append((c, row.get("status"), _measured(row)))
            elif checks is not None and isinstance(lane.get(c), dict) and lane[c].get("status"):
                meas = _measured(lane[c])
                out.append((c, lane[c]["status"], (meas + " · " if meas else "") + LANE_ONLY_NOTE))
            else:
                out.append((c, None if checks is None else "not run", ""))
    return out


def _row_numbers(row, per=8):
    """(name, value, is_time) of a check row: its timings' medians, else its numeric metrics, else its wall time."""
    if not isinstance(row, dict):
        return []
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    tim = [(k, sorted(v)[len(v) // 2], True) for k, v in (row.get("timings") or {}).items()
           if isinstance(v, list) and v and all(num(x) for x in v)]
    if tim:
        return tim[:per]
    met = [(k, v, False) for k, v in (row.get("metrics") or {}).items() if num(v)]
    if met:
        return met[:per]
    return [("wall", row["wall_ms"], True)] if num(row.get("wall_ms")) else []


# A time is flagged worse past both: an informational mark for the author (or the agent) reading the report.
# Generous on purpose: the before is another lane run (the release gate's reference, another hour, another
# load), and two runs of the same code differ by up to ~25 % on the lane.
WORSE_RATIO, WORSE_MS = 1.25, 50


EDITED_NOTE = "check edited by this PR, not judged"


def before_after_rows(checks, edited=()):
    """[(check, metric, before, after, change cell)] for every number a PR's dynamic test recorded that its
    before (the release gate's reference run of the same check) also has. 🔴 marks a time that got worse past
    25 % and 50 ms (two lane runs of the same code differ by up to ~25 %); a metric in its own unit shows its change unmarked (its direction is the check's to say).
    A check the PR edits (`edited`, the lane runner's list) is shown but never marked: its before timed other test
    code. #3300 (2026-11-13) rewrote upload_cap and its helpers, and the report flagged native_crud_contract
    +245..+503 % and names_symlinks_empty_binary +93 % red."""
    edited = set(edited or ())
    out = []
    for c, row in (checks or {}).items():
        before = {k: v for k, v, _ in _row_numbers((row or {}).get("before"))}
        for k, v, is_time in _row_numbers(row):
            if k not in before:
                continue
            b = before[k]
            d = v - b
            pct = f" ({d / b * 100:+.0f}%)" if b else ""
            judged = c not in edited
            worse = judged and is_time and v > b * WORSE_RATIO and d > WORSE_MS
            better = judged and is_time and v * WORSE_RATIO < b and -d > WORSE_MS
            unit = " ms" if is_time else ""
            mark = "🔴 " if worse else ("🟢 " if better else "")
            note = "" if judged else f" · {EDITED_NOTE}"
            out.append((c.rsplit(".", 1)[-1], k, f"{round(b, 1):g}{unit}", f"{round(v, 1):g}{unit}", f"{mark}{d:+.0f}{unit}{pct}{note}"))
    return out


# lane-perf.py's steps, as the PR runner records them (lifecycle.after: this head; lifecycle.before: the release
# gate's reference run). The client's round trips first: what a user of the API waits for.
LIFECYCLE = (("create", "create"), ("start", "resume"), ("stop", "stop"), ("exec1", "first exec"),
             ("exec2", "exec after resume"), ("cp_create", "CP create"), ("cp_start", "CP start"),
             ("host_create", "host create"), ("host_start", "host start"), ("host_stop", "host stop"))
CLIENT_STEPS = 5


def _p50(d, k):
    v = ((d or {}).get(k) or {}).get("p50") if isinstance((d or {}).get(k), dict) else None
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def lifecycle_rows(lc):
    """[('lifecycle', step, before, after, change cell)] of every step both runs measured (p50 ms), flagged as
    before_after_rows flags a time. Informational, like every before/after."""
    if not isinstance(lc, dict):
        return []
    out = []
    for k, label in LIFECYCLE:
        b, v = _p50(lc.get("before"), k), _p50(lc.get("after"), k)
        if b is None or v is None:
            continue
        d = v - b
        pct = f" ({d / b * 100:+.0f}%)" if b else ""
        mark = "🔴 " if v > b * WORSE_RATIO and d > WORSE_MS else ("🟢 " if v * WORSE_RATIO < b and -d > WORSE_MS else "")
        out.append(("lifecycle", f"{label} p50", f"{round(b, 1):g} ms", f"{round(v, 1):g} ms", f"{mark}{d:+.0f} ms{pct}"))
    return out


def lifecycle_chart(lc):
    """Create / resume / stop / exec on the lane, this head (bars) against the reference run (line)."""
    if not isinstance(lc, dict):
        return ""
    after, before = lc.get("after"), lc.get("before")
    steps = [(k, label) for k, label in LIFECYCLE[:CLIENT_STEPS] if _p50(after, k) is not None]
    if not steps:
        return ""
    n = next((after[k].get("n") for k, _ in steps if isinstance(after[k].get("n"), int)), None)
    line = [_p50(before, k) for k, _ in steps]
    line = line if all(v is not None for v in line) else None
    title = (f"Lifecycle on the lane, this PR (p50 ms{f' of {n}' if n else ''}"
             f"{'; bars after, line before' if line else ''})")
    return chart(title, [label for _, label in steps], [_p50(after, k) for k, _ in steps], line, y="ms",
                 colors="#e76f51, #af8de8")


def _more(items, n, fmt=str):
    """The first `n` items, then how many were left out: a list cut at 3 of 6 read as if 3 failed (#3268)."""
    items = list(items)
    return ", ".join(fmt(x) for x in items[:n]) + (f" … +{len(items) - n} more" if len(items) > n else "")


def _and(words):
    return words[0] if len(words) == 1 else ", ".join(words[:-1]) + " and " + words[-1]


def full_suite_part(pr_dyn):
    """The heavy and destructive tiers of this PR's lane run (owner 2026-11-09: every runtime PR runs the whole
    suite before merge), as the runner judged them: only a check that passes on the reference run fails it.
    One part of the lane row, '' when the run recorded no suite (an older runner)."""
    if not isinstance(pr_dyn, dict) or not pr_dyn.get("suite"):
        return ""
    if pr_dyn["suite"] == "light":
        return "light suite only: no runtime code changed"
    f = pr_dyn.get("full")
    if not isinstance(f, dict):
        return "heavy+destructive not finished, or the light suite failed first"
    ran = (f.get("total") or 0) - (f.get("skip") or 0)
    new = [str(c) for c in f.get("new") or []]
    known = [str(c) for c in f.get("known") or []]
    tail = (f" · also failing on the reference, not this PR's: " + _more(known, 3, lambda c: f"`{_cell(c, 60)}`")) if known else ""
    if new:
        names = _more(new, 6, lambda c: f"`{_cell(c.rsplit('.', 1)[-1], 40)}`")
        return f"heavy+destructive: {len(new)} failing that pass on the reference: {names}{tail}"
    return f"heavy+destructive {f.get('pass', 0)}/{ran}{tail}"


# The PR runner's status description is ' · ' parts: what it ran or what failed, the light count, the heavy
# tier, the lane build ("✅ light suite + lifecycle (no named check) · light 166/166 · heavy+destructive 98/98 · lane 6aea43a16").
HEAVY_PART = re.compile(r"^heavy\s*[+/]\s*destructive\b", re.I)
LANE_SHA = re.compile(r"^lane [0-9a-f]{7,40}$")
PASS_COUNT = re.compile(r"^(light|heavy\S*) [\d,]+/[\d,]+$")
LANE_NOT_RUN = "no result yet (not required: the load lane gates prod, at the pre-prod gate)"


def lane_parts(desc):
    """The status description's parts, without its leading icon (the row has one) and without the
    "(no named check)" part: that says only that the light suite ran, which its count says too."""
    parts = [p.strip() for p in str(desc or "").split(" · ")]
    if parts:
        parts[0] = parts[0].lstrip("✅❌⏳⚠️ ")
    return [p for p in parts if p and "(no named check)" not in p and not p.startswith("your change:")]


def tested_change_cell(pr_dyn):
    """The checks in the categories this PR's diff touches, re-run on the lane (the runner's 'relevant': which word
    matched, each check's passes over its runs). None for a runner that did not record it. Informational: a failure
    here is shown, it does not block. 2026-11-12: #3287's race fix passed one lane run and nothing said whether a
    check had exercised its change."""
    rel = (pr_dyn or {}).get("relevant") if isinstance(pr_dyn, dict) else None
    if not isinstance(rel, dict):
        return None
    cats = [str(c) for c in rel.get("categories") or []]
    if not cats:
        return "— no check category matches this diff (docs, CI or tooling): only the suite above ran"
    matched = rel.get("matched") or {}
    why = ", ".join(f"{c} ({'/'.join(map(str, matched.get(c) or []))})" for c in cats)
    checks = rel.get("checks") or {}
    if not checks:
        return f"⚠️ matched {why}, but no check ran"
    p, n = int(rel.get("pass") or 0), int(rel.get("runs") or 0)
    bad = sorted(c for c, v in checks.items() if v and v[0] < v[1])
    icon = "✅" if not bad else "⚠️"
    shown = bad + [c for c in sorted(checks) if c not in bad]
    rows = _more(shown, 4, lambda c: f"`{_cell(c.split('.', 1)[-1], 40)}` {checks[c][0]}/{checks[c][1]}")
    head = f"{icon} {p}/{n} runs pass across {len(checks)} check(s) in {why}"
    return head + f" · {rows}" + (" · informational: a failure here does not block (yet)" if bad else "")


def lane_cell(pdst, desc, pr_dyn):
    """This PR's lane run in one cell: the light suite, the heavy and destructive tiers and the lane build. The
    tiers used to repeat in a row of their own ("heavy+destructive 98/98", then "✅ 98/98 pass", #3268)."""
    icon = {"success": "✅", "failure": "❌", "error": "❌", "pending": "⏳"}.get(pdst, "⏳")
    parts = lane_parts(desc or LANE_NOT_RUN)
    heavy = full_suite_part(pr_dyn)
    # The run's own record replaces the description's heavy part; a run that recorded no result for the
    # tiers keeps what the description says of them.
    if heavy and (isinstance(pr_dyn.get("full"), dict) or not any(HEAVY_PART.match(p) for p in parts)):
        parts = [p for p in parts if not HEAVY_PART.match(p) and p != heavy]
        at = next((i for i, p in enumerate(parts) if LANE_SHA.match(p)), len(parts))
        parts.insert(at, heavy)
    text = " · ".join(parts) or {"success": "passed", "failure": "failed", "error": "errored"}.get(pdst, "running")
    return f"{icon} {_cell(text, 240)}"


def before_after_section(ba, baseline):
    """Before → after on the lane: the numbers flagged beyond noise on the screen, one line for the rest, the
    whole table folded. #3268 showed ten lifecycle rows of -1 ms, +0 ms, -6 ms that said nothing."""
    ref = f"`{str(baseline)[:12]}`" if baseline else "run"
    band = f"±{round((WORSE_RATIO - 1) * 100)} % / {WORSE_MS} ms"
    flagged = [r for r in ba if r[4].startswith(("🔴", "🟢"))]
    edits = [r for r in ba if r[4].endswith(EDITED_NOTE)]
    quiet = [r for r in ba if r not in flagged and r not in edits]
    times = sum(1 for r in quiet if r[2].endswith(" ms"))
    metrics = len(quiet) - times
    unjudged = (f"; {_pl(metrics, 'metric')} in {'its' if metrics == 1 else 'their'} own unit, not judged" if metrics else "") + \
        (f"; {_pl(len(edits), 'number')} from checks this PR edits, not judged (their before timed other test code)" if edits else "")
    table = lambda rows: ["| Check | Metric | Before | After | Change |", "|---|---|---:|---:|---|"] + \
        [f"| `{c}` | {k} | {b} | {a} | {d} |" for c, k, b, a, d in rows]
    if flagged:
        worse = sum(1 for r in flagged if r[4].startswith("🔴"))
        what = ", ".join(x for x in [f"🔴 {worse} worse" if worse else "", f"🟢 {len(flagged) - worse} better" if len(flagged) > worse else ""] if x)
        L = [f"**Before → after on the lane** (against the reference {ref}; informational, never blocks the merge): "
             f"{what} beyond noise ({band})" + (f"; {_pl(times, 'other lane timing')} within noise" if times else "") + f"{unjudged}.", ""] + table(flagged) + [""]
    else:
        lead = f"{_pl(times, 'lane timing')}, all within noise ({band}) of the reference {ref}" if times else f"against the reference {ref}"
        L = [f"**Before → after on the lane:** {lead}{unjudged}. Informational, never blocks the merge.", ""]
    return L + [f"<details><summary><b>Before → after</b> ({_pl(len(ba), 'number')})</summary>", ""] + table(ba[:40]) + ["", "</details>", ""]


def dynamic_chart(docs, gates):
    """The panel image of this PR's dynamic tests as the release gate ran them on the lane: each
    check's own timings (median, ms; 8 bars shared by the checks, at least 3 each); else its numeric metrics (a check like
    root_disk_restart records root_restart_s, automation_policy accepted_user_agent_bytes, no
    timing: their panels were empty); else its wall time. Empty before a gate carried the PR, or
    when no check it names recorded a number."""
    checks = next((g.get("checks") for g in gates if g.get("checks") is not None), None)
    if not checks:
        return ""
    names, bars, ok, bad, ms_only, befores = [], [], 0, 0, True, []
    # The panel holds 8 bars: a PR that names one check shows all of its numbers (#3124's
    # repeat_env_start, the one its change is about, was its 4th timing), several share them.
    named = sum(1 for _, d, _ in docs for t in d.get("tests") or []
                if isinstance(t, dict) and t.get("kind") == "giga" and GIGA_ID.search(str(t.get("id", ""))))
    per = max(3, 8 // max(named, 1))
    for _, d, _ in docs:
        for t in d.get("tests") or []:
            m = GIGA_ID.search(str(t.get("id", ""))) if isinstance(t, dict) and t.get("kind") == "giga" else None
            row = checks.get(m.group(1)) if m else None
            if not row:
                bad += 1 if m else 0
                continue
            ok, bad = (ok + 1, bad) if row.get("status") == "pass" else (ok, bad + 1)
            check = m.group(1).rsplit(".", 1)[-1]   # the label names the check and its timing; the table has the full id
            tim = [(k, sorted(v)[len(v) // 2]) for k, v in (row.get("timings") or {}).items()
                   if isinstance(v, list) and v and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in v)]
            num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
            met = [(k, v) for k, v in (row.get("metrics") or {}).items() if num(v)]
            prev = {k: v for k, v, _ in _row_numbers(row.get("before"))}
            if tim:
                for k, v in tim[:per]:
                    names.append((check, k)); bars.append(round(v, 1)); befores.append(prev.get(k))
            elif met:
                ms_only = False
                for k, v in met[:per]:
                    names.append((check, k)); bars.append(round(v, 2) if isinstance(v, float) else v); befores.append(prev.get(k))
            elif num(row.get("wall_ms")):
                names.append((check, "wall")); bars.append(round(row["wall_ms"], 1)); befores.append(prev.get("wall"))
    if not bars:
        return ""
    # One check: its timing names say it all (the table above names the check). Several: each
    # label leads with its check.
    one = len({c for c, _ in names}) == 1
    labels = [k if one and k != "wall" else f"{c} {k}" for c, k in names[:8]]
    unit = "median ms" if ms_only else "median ms; a metric in its own unit, named on its bar"
    # A line for the before when every bar has one (the release gate's reference run of the same check).
    line = befores[:8] if befores and all(b is not None for b in befores[:len(bars[:8])]) else None
    title = f"Dynamic tests on the lane, release gate: {ok} pass, {bad} not passing ({unit}{'; bars after, line before' if line else ''})"
    return chart(title, _axis_labels(labels, 40), bars[:8], line, y="ms" if ms_only else "value", colors="#2a9d8f, #af8de8")


def _utc(at):
    """'2026-11-13T22:41:54Z' -> '2026-11-13 22:41 UTC'; the input as is when it does not parse."""
    m = re.match(r"^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)", str(at or ""))
    return f"{m.group(1)} {m.group(2)} UTC" if m else str(at or "?")


def prod_cell(prod):
    """The Prod row of a merged PR that is live: since when, and the deploy that first carried it."""
    run = f" ([deploy run]({prod['url']}))" if prod.get("url") else ""
    return f"✅ live since {_utc(prod.get('at'))} · control plane `{str(prod.get('sha'))[:9]}` first carried it{run}"


def render(pr, run, jobs, evidence, generated=None, release_gates=(), live=None, pr_dyn=None, pr_dyn_status=None, prod=None):
    """The comment, Markdown: one screen (a one-word verdict and its reason, the claim, one table, the
    panel), the rest folded. `evidence` is [(path, doc, problems)].

    The verdict counts only the stages that block the merge: CI, the evidence of a feature PR, this PR's
    lane run, the release gate and its named dynamic tests. Live staging and before → after are
    information: #3268 read ❌ with every blocking stage green because staging, which has no hosts,
    failed 6 checks. They show ⚠️ in their own rows at most."""
    s = summarize_jobs(jobs)
    tt = s["tests"]
    docs = list(evidence)
    gates = [e for _, d, _ in docs for e in (d.get("eval") or []) if isinstance(e, dict) and e.get("kind") == "preprod-gate"]
    # A release gate that carried this PR (--gate): the dynamic tests and latency of the build the
    # PR shipped in, when its own head was not gated.
    gates += [dict(g, release=True) for g in release_gates]
    gate_name = lambda g: "release gate" if g.get("release") else "pre-prod gate"
    feature = any(l["name"] == "feature" for l in pr.get("labels") or [])
    problems = sum(len(probs) for _, _, probs in docs)
    dyn = dynamic_results(docs, gates, pr_dyn)
    dyn_bad = [(c, st) for c, st, _ in dyn if st is not None and st != "pass"]
    # This PR's own head on the lane: information only (owner 2026-12-06: the load lane gates prod, not
    # main). A PR merges on CI and its rules (test_lanes.py pr_verdict); its dynamic tests run at the
    # pre-prod gate, the row below. A status a bench still posts is shown, never waited for or blocking.
    pdst, pdesc = pr_dyn_status or (None, "")
    # The verdict: a known failure blocks even while CI still runs; cancelled jobs (a newer push
    # superseded the run) are no result; anything blocking not finished is waited for.
    blockers, waits, passed = [], [], []
    if s["failed"]:
        blockers.append(f"CI: {_pl(len(s['failed']), 'job')} failing ({_more([_short(n) for n in s['failed']], 3)})")
    elif s["ran"] and not s["pending"] and not s["cancelled"]:
        passed.append("CI")
    if s["pending"]:
        waits.append(f"CI running: {s['ok']}/{s['ran']} jobs done")
    elif not s["ran"]:
        waits.append("no CI job has run yet")
    if docs and problems:
        blockers.append(f"evidence invalid ({_pl(problems, 'problem')})")
    elif feature and not docs:
        blockers.append("evidence missing (`feature` label)")
    elif docs:
        passed.append("evidence")
    if dyn_bad:
        blockers.append(f"dynamic test{'s' if len(dyn_bad) > 1 else ''}: " + _more([f"{c} {st.upper()}" for c, st in dyn_bad], 2))
    elif dyn and all(st == "pass" for _, st, _ in dyn):
        passed.append("dynamic test" + ("s" if len(dyn) > 1 else ""))
    bad_gate = next((g for g in gates if g.get("verdict") != "PASS"), None)
    if bad_gate:
        blockers.append(f"{gate_name(bad_gate)} {bad_gate.get('verdict')}")
    elif gates:
        passed.append(gate_name(gates[0]))
    if blockers:
        icon, head = "❌", "Blocked — " + "; ".join(blockers)
    elif s["cancelled"] and not s["pending"]:
        icon, head = "⚠️", (f"Incomplete — {_pl(len(s['cancelled']), 'CI job')} cancelled (superseded or stopped: no result);"
                            f" {s['ok']}/{s['ran']} passed")
    elif waits:
        icon, head = "⏳", "Waiting — " + "; ".join(waits)
    elif prod:
        # Merged and its deploy passed on prod: "Ready" would read as still to merge (2026-11-13 #3336 said Ready
        # an hour after it was live).
        icon, head = "✅", f"Shipped — live on prod since {_utc(prod.get('at'))}" + (f"; {_and(passed)} passed" if passed else "")
    else:
        icon, head = "✅", "Ready — " + (f"{_and(passed)} passed" if passed else "nothing blocking")
    sha = (run or {}).get("head_sha") or pr["head"]["sha"]
    run_link = f"[Tests run]({run['html_url']})" if run else "no Tests run yet"
    L = [MARKER, f"## {icon} {head}", "",
         f"`{sha[:9]}` · {run_link} · {generated or time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())}", ""]
    for p, d, _ in docs:
        if d.get("claim"):
            L += [f"> {_cell(d['claim'], 240)}", ""]
    # One table, one row per stage, blocking stages first.
    ci_cell = (f"{'❌' if s['failed'] else ('⏳' if s['pending'] else ('⚠️' if s['cancelled'] else '✅'))} "
               f"{s['ok']}/{s['ran']} jobs · {_n(tt['pass'])} pass · {_n(tt['fail'])} fail · {_n(tt['skip'])} skip"
               + (f" · failing: {_more([_short(n) for n in s['failed']], 3)}" if s["failed"] else "")
               + (f" · {len(s['cancelled'])} cancelled" if s["cancelled"] else "")
               + (f" · {len(s['pending'])} running" if s["pending"] else "")) if s["ran"] else "⏳ no CI job has run yet"
    if docs:
        p, d, probs = docs[0]
        disc = sum(1 for t in d.get("tests") or [] if isinstance(t, dict) and t.get("fails_without_change"))
        ev_cell = (f"✅ {_pl(len(d.get('metrics') or []), 'metric')} · {_pl(disc, 'test')} {'fails' if disc == 1 else 'fail'} without the change" if not probs
                   else f"❌ {_pl(len(probs), 'problem')}: {_cell(probs[0].split(': ', 1)[-1], 90)}")
    else:
        ev_cell = "❌ missing (`feature` label)" if feature else "—"
    if gates:
        g = gates[0]; t = g.get("tests") or {}; lat = measured_latency(g)
        steady = sum(1 for r in lat.values() if r.get("state") in ("steady", "improved"))
        gate_cell = (f"{'✅' if g.get('verdict') == 'PASS' else '❌'} {g.get('verdict')} · {_n(t.get('pass'))}/{_n(t.get('total'))} dynamic · "
                     + (f"latency {steady}/{len(lat)} steady" if lat else "latency not measured")
                     + (f" · release `{str(g.get('commit'))[:9]}` carrying this PR" if g.get('release') else ""))
    else:
        gate_cell = "— not run yet"
    if live:
        # Information, never a blocker: ⚠️ at most. A cut list says how many it left out.
        lv = live
        live_cell = (f"{'✅' if not lv['new'] else '⚠️'} {_n(lv['pass'])} pass · "
                     + (f"{len(lv['new'])} new fail: {_more(lv['new'], 3, lambda c: '`' + c + '`')}" if lv["new"] else "0 new fail")
                     + (f" · {lv['known']} known" if lv["known"] else "") + f" · {_n(lv['skip'])} skip"
                     + (f" · `{str(lv['sha'])[:9]}`" if lv.get("sha") else ""))
    # One table, one row per stage: the blocking stages in the order they run, then the information.
    L += ["| Stage | Result |", "|---|---|", f"| CI | {ci_cell} |"]
    if pr_dyn_status:
        L += [f"| Lane (this PR, not required) | {lane_cell(pdst, pdesc, pr_dyn)} |"]
        tc = tested_change_cell(pr_dyn)
        if tc:
            L += [f"| Tested your change | {tc} |"]
    # This PR's own dynamic tests, as the release gate ran them on the lane: the stage that blocks the release.
    if dyn:
        icon_of = {"pass": "✅ PASS", "fail": "❌ FAIL", "error": "❌ ERROR", "skip": "❌ SKIPPED", "not run": "❌ NOT RUN", None: "⏳ runs at the release gate"}
        L += [f"| Dynamic test | {icon_of.get(st, st)} `{_cell(c, 70)}`" + (f" · {_cell(m, 120)}" if m else "") + " |" for c, st, m in dyn]
    elif feature:
        L += ["| Dynamic test | ❌ none named: a feature names its verify/giga check in its evidence, and the release gate must pass it |"]
    L += [f"| {'Pre-prod gate' if gates and not gates[0].get('release') else 'Release gate'} | {gate_cell} |"]
    if prod:
        L += [f"| Prod | {prod_cell(prod)} |"]
    if feature or docs:
        L += [f"| Evidence | {ev_cell} |"]
    if live:
        L += [f"| Live {live['target']} (informational) | {live_cell} |"]
    L += [""]
    # Problems stay visible; everything else folds.
    for p, d, probs in docs:
        if probs:
            L += [f"**Evidence problems** (`python3 evidence/check.py --pr {pr['number']} --git`):", ""] + [f"- {_cell(x, 220)}" for x in probs[:10]] + [""]
    # One chart on the screen, the one that says the most: the feature's effect, else its dynamic test
    # on the lane, else the gate's latency, else the tests per CI job. The rest fold.
    counted = [j for j in sorted(jobs, key=lambda j: -(j.get("tests") or {}).get("pass", 0)) if (j.get("tests") or {}).get("pass")]
    charts = [effect_chart(d) for _, d, _ in docs]
    ba = (lifecycle_rows(pr_dyn.get("lifecycle")) + before_after_rows(pr_dyn.get("checks"), pr_dyn.get("edited"))) if pr_dyn else []
    if pr_dyn:
        charts.append(lifecycle_chart(pr_dyn.get("lifecycle")))
    if pr_dyn and pr_dyn.get("checks"):
        named = [(None, {"tests": [{"kind": "giga", "id": f"verify/giga/checks_pr.py::{c}"} for c in pr_dyn["checks"]]}, None)]
        charts.append(dynamic_chart(named, [{"checks": pr_dyn["checks"]}]).replace("Dynamic tests on the lane, release gate", "Dynamic tests on the lane, this PR"))
    if ba:
        L += before_after_section(ba, pr_dyn.get("baseline"))
    charts.append(dynamic_chart(docs, gates))
    for g in gates:
        charts.append(tiers_chart(g))
        lat = measured_latency(g)
        if lat:
            charts.append(chart("Pre-prod gate latency p50 ms (bars candidate, line reference)", [k.replace("client.", "").replace("boot.", "") for k in lat],
                                [r["candidate"] for r in lat.values()], [r.get("reference") or 0 for r in lat.values()], y="ms"))
    if live:
        charts.append(chart(f"Live {live['target']} dynamic tests ({_n(live['pass'])} pass, {len(live['new'])} new fail)",
                            ["pass", "known fail", "new fail", "skip"],
                            [live["pass"], live["known"], len(live["new"]), live["skip"]], y="checks"))
    charts.append(chart(f"Tests per CI job ({_n(tt['pass'])} pass, {_n(tt['fail'])} fail)", [_short(j["name"]) for j in counted],
                        [(j["tests"] or {}).get("pass", 0) for j in counted], y="tests"))
    charts = [c for c in charts if c]
    if charts:
        L += [charts[0], ""]
    if charts[1:]:
        L += [f"<details><summary><b>More charts</b> ({len(charts) - 1})</summary>", ""] + [x for c in charts[1:] for x in (c, "")] + ["</details>", ""]
    for p, d, _ in docs:
        D = []
        ms = [m for m in d.get("metrics") or [] if isinstance(m, dict)]
        if ms:
            D += ["| Metric | Before | After | Unit | n | Where |", "|---|---:|---:|---|---:|---|"]
            for m in ms:
                n = m.get("n", f"{m.get('n_before', '—')} / {m.get('n_after', '—')}")
                where = m.get("where") or " → ".join(x for x in [m.get("where_before"), m.get("where_after")] if x)
                D.append(f"| {_cell(m.get('name'), 90)} | {_n(m.get('before'))} | {_n(m.get('after'))} | {_cell(m.get('unit', ''), 16)} | {_n(n) if isinstance(n, int) else n} | {where} |")
            D.append("")
        for t in [t for t in d.get("tests") or [] if isinstance(t, dict) and t.get("fails_without_change")]:
            D.append(f"- ✅ `{_cell(t.get('id'), 120)}`: without the change, {_cell(t.get('without_change'), 160)}")
        for g in [e for e in d.get("eval") or [] if isinstance(e, dict) and e.get("kind") == "preprod-gate"]:
            tiers = (g.get("tests") or {}).get("tiers") or {}
            D.append(f"- ✅ gate `{g.get('run_id')}` vs `{g.get('reference')}`: " + ", ".join(f"{k} {v.get('pass')}/{v.get('checks')}" for k, v in tiers.items()))
        for e in [e for e in d.get("eval") or [] if isinstance(e, dict) and e.get("kind") != "preprod-gate"]:
            D.append(f"- ✅ {e.get('kind')} `{str(e.get('commit'))[:9]}`: {_cell(e.get('detail'), 180)}")
        for gp in [g for g in d.get("not_measured") or [] if isinstance(g, dict)]:
            D.append(f"- ⏳ not measured: {_cell(gp.get('what'), 100)} ({_cell(gp.get('why'), 140)})")
        if d.get("rollback"):
            D.append(f"- ↩︎ rollback: {_cell(d['rollback'], 200)}")
        if D:
            L += [f"<details><summary><b>Evidence</b> <code>{p}</code></summary>", ""] + D + ["", "</details>", ""]
    L += [f"<details><summary><b>CI jobs</b> ({s['ok']}/{s['ran']} pass)</summary>", "", "| Job | Result | Tests | Time |", "|---|---|---|---:|"]
    for j in sorted(jobs, key=lambda j: (j.get("conclusion") == "skipped", j["name"])):
        t = j.get("tests") or {}
        counts = ", ".join(x for x in [f"{_n(t.get('pass'))} pass" if t.get("pass") else "",
                                       f"**{_n(t.get('fail'))} fail**" if t.get("fail") else "",
                                       f"{_n(t.get('skip'))} skip" if t.get("skip") else ""] if x)
        cell = " · ".join(x for x in [counts, "; ".join(t.get("notes") or [])] if x) or ("—" if j.get("conclusion") == "skipped" else "")
        L.append(f"| [{_cell(_short(j['name']), 40)}]({j.get('html_url', '')}) | {ICON.get(j.get('conclusion'), '⏳')} | {_cell(cell, 120)} | {_dur(j.get('started_at'), j.get('completed_at'))} |")
    L += ["", "</details>", ""]
    if pr_dyn:
        L += [pr_dynamic_embed(pr_dyn), ""]
    return "\n".join(L) + "\n"


def pick_run(gh, sha, run_id=None, look=4):
    """The Tests run to report: the given one, else of this head's newest completed runs (up to
    `look`) the one that ran the most jobs. A label event starts a second run on the same head in
    the same second that runs one job and skips the rest (#2601: 1 job vs 15); newest-first alone
    reported that one as "1/1 CI jobs · 0 tests"."""
    if run_id:
        run = gh.tests_run(sha, run_id)
        return run, gh.jobs(run["id"]) if run else []
    runs = gh._req("GET", f"/repos/{gh.repo}/actions/workflows/{TESTS_WORKFLOW}/runs?head_sha={sha}&per_page=20")["workflow_runs"]
    done = [r for r in runs if r["status"] == "completed" and r["conclusion"] not in ("skipped", "cancelled")][:look]
    if not done:
        run = runs[0] if runs else None
        return run, gh.jobs(run["id"]) if run else []
    best = None
    for r in done:
        jobs = gh.jobs(r["id"])
        ran = sum(1 for j in jobs if j.get("conclusion") not in ("skipped", None))
        if best is None or ran > best[2]:
            best = (r, jobs, ran)
    return best[0], best[1]


def build(gh, pr_number, run_id=None, fetch_logs=True):
    pr = gh.pr(pr_number)
    sha = pr["head"]["sha"]
    run, jobs = pick_run(gh, sha, run_id)
    # Run from inside the Tests run it reports (tests.yml's gate job): that job is still in
    # progress and is the reporter, not a pending CI job.
    me = os.environ.get("PR_REPORT_SELF_JOB")
    if me and run and str(run.get("id")) == os.environ.get("GITHUB_RUN_ID"):
        jobs = [j for j in jobs if not (j.get("name") == me and j.get("status") != "completed")]
    for j in jobs:
        if fetch_logs and j.get("status") == "completed" and j.get("conclusion") not in ("skipped", "cancelled"):
            try:
                j["tests"] = parse_log(gh.job_log(j["id"]))
            except RuntimeError as e:
                j["tests"] = {"pass": 0, "fail": 0, "skip": 0, "notes": [f"log unavailable ({str(e)[:60]})"]}
    evidence = [(p, d, check.check_doc(d, p)) for p, d in gh.evidence(pr_number, sha)]
    return pr, run, jobs, evidence


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--pr", type=int, required=True)
    ap.add_argument("--run", type=int, help="a Tests run id (default: the newest completed one for the PR head)")
    ap.add_argument("--post", action="store_true", help="create or update the PR's report comment")
    ap.add_argument("--out", help="also write the Markdown here (e.g. $GITHUB_STEP_SUMMARY)")
    ap.add_argument("--gate", action="append", default=[], metavar="METRICS_JSON",
                    help="a pre-prod gate run (its metrics.json) of a build that carries this PR: shown as the PR's "
                         "dynamic tests when its own head was not gated; refused unless the build contains the PR")
    ap.add_argument("--live", metavar="GIGA_JSONL", help="a giga run against a live environment (e.g. staging) of the build carrying this PR")
    ap.add_argument("--live-base", metavar="GIGA_JSONL", help="a baseline run of the same target: only failures new against it count")
    ap.add_argument("--live-sha", help="the build the live run tested")
    ap.add_argument("--live-target", default="staging")
    ap.add_argument("--pr-dynamic", metavar="JSON", help="the PR runner's result for this head (pr-dynamic.py): per-check rows and the chart")
    a = ap.parse_args(argv)
    gh = GitHub(a.repo)
    pr, run, jobs, evidence = build(gh, a.pr, a.run)
    release_gates = []
    for path in a.gate:
        with open(path) as f:
            g = gate_eval(json.load(f))
        mine = pr.get("merge_commit_sha") if pr.get("merged_at") else pr["head"]["sha"]
        if not g.get("commit") or not gh.contains(g["commit"], mine):
            sys.exit(f"pr-report: gate {path} ({str(g.get('commit'))[:9]}) does not contain PR #{a.pr} ({mine[:9]})")
        g["checks"] = gate_checks(os.path.dirname(os.path.abspath(path)))
        release_gates.append(g)
    live = None
    if a.live:
        rows = lambda p: [json.loads(l) for l in open(p) if l.strip()] if p else []
        live = live_summary(rows(a.live), rows(a.live_base), a.live_sha, a.live_target)
    head = pr["head"]["sha"]
    pr_dyn = None
    if a.pr_dynamic:
        with open(a.pr_dynamic) as f:
            pr_dyn = json.load(f)
        if pr_dyn.get("sha") != head:
            pr_dyn = None   # a run of an older head says nothing about this one
    else:
        try:
            pr_dyn = pr_dynamic_from(gh.report_body(a.pr), head)
        except RuntimeError:
            pr_dyn = None
    prod = None
    if pr.get("merged_at") and pr.get("merge_commit_sha"):
        try:
            prod = gh.prod_state(pr["merge_commit_sha"])
        except RuntimeError:
            prod = None   # the row is information: an unreadable deploy history leaves it out
    body = render(pr, run, jobs, evidence, release_gates=release_gates, live=live,
                  pr_dyn=pr_dyn, pr_dyn_status=gh.dynamic_status(head), prod=prod)
    if a.out:
        with open(a.out, "a") as f:
            f.write(body)
    if not a.post:
        print(body)
        return 0
    if jobs and all(j.get("conclusion") == "skipped" for j in jobs):
        # A run that admitted nothing (no ready-for-test label, a label event) must not
        # overwrite the report of the run that did.
        print(f"pr-report: run {run['id']} skipped every job; the comment is left as it is")
        return 0
    url, how = gh.upsert_comment(a.pr, body)
    print(f"pr-report: {how} {url}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
