#!/usr/bin/env python3
"""check.py — validate feature evidence files (evidence/README.md).

  python3 evidence/check.py                      every evidence/*.json
  python3 evidence/check.py evidence/2482-x.json  these files
  python3 evidence/check.py --pr 2482 --git      this PR must have a valid file whose commits are in HEAD's history

Exit 0 when every file is valid, 1 when any is not (each problem printed as file: path: message),
2 on a usage error. Standard library only: CI and agents run it with a bare python3.
"""
import argparse, glob, json, math, os, re, subprocess, sys

SCHEMA = "platinum.feature-evidence/v1"
HERE = os.path.dirname(os.path.abspath(__file__))

TOP_REQUIRED = ("schema", "feature", "pr", "commit", "claim", "metrics", "tests", "eval", "rollback")
TOP_OPTIONAL = ("not_measured", "links")
WHERE = {"prod", "staging", "dev", "lane", "bench", "local", "ci", "preview"}
TEST_KINDS = {"unit", "integration", "e2e", "giga", "shell", "visual"}
EVAL_KINDS = {"preprod-gate", "live-prod", "live-staging", "live-dev", "bench", "load", "giga", "ci"}

HEX = re.compile(r"^[0-9a-f]{12,40}$")
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{2,63}$")
GATE_RUN = re.compile(r"^[0-9a-f]{12}-\d{8}T\d{6}Z$")
# From this PR on, a feature carries a DYNAMIC test: a check in verify/giga that drives it against a
# live API. The pre-prod gate runs the release's own verify/giga on the load lane and the release-gate
# comment reports it on every PR in the release. Evidence before this PR is grandfathered.
DYNAMIC_FROM_PR = 2685
# From this PR on the dynamic test is not optional and the effect is shown: no "dynamic test" waiver
# in not_measured, and at least one metric measured both before AND after. The release gate's
# Features check then fails a release whose feature's dynamic test did not pass on the lane.
STRICT_FROM_PR = 3058
# The PR this run checks for merge (--pr): it merges now, so it gets the rule of now whatever its
# number. #3047 was opened before #3058 and merged after it with a waiver, 2026-11-08: the number
# alone let a feature merging that day ship with no dynamic test.
MERGING_PR = None
# A registered check: @check(id, category, kind="correctness", cost=...) in a verify/giga/checks_*.py module
# (giga.py imports every one; the gate runs the correctness checks of every cost on the lane).
GIGA_FILE = re.compile(r"verify/giga/checks_[\w-]+\.py")
GIGA_CHECK_ID = re.compile(r"verify/giga/checks_[\w-]+\.py::([\w.:-]+)")
# Words that stand in for a fact. A placeholder is never evidence; a hedge says the author
# did not check; a bare comparative ("faster") says nothing until a number stands beside it.
PLACEHOLDER = re.compile(r"\b(TBD|TODO|FIXME|XXX|lorem|ipsum|placeholder)\b|\?\?\?|<[a-z][a-z _-]*>", re.I)
HEDGE = re.compile(r"\b(should (work|be fine|help|be ok)|probably|seems?|might|hopefully|i think|in theory|"
                   r"likely (fine|ok|works?)|presumably)\b", re.I)
VAGUE = re.compile(r"\b(improv\w*|better|faster|slower|optimi[sz]\w*|significant\w*|robust\w*|various|"
                   r"etc|a lot|lots of|much)\b", re.I)
DIGIT = re.compile(r"\d")


class Report:
    def __init__(self, name):
        self.name, self.errors = name, []

    def err(self, path, msg):
        self.errors.append(f"{self.name}: {path}: {msg}")


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _text(r, path, v, lo, hi, *, prose=False):
    """A string of lo..hi chars. Prose (claims, details, reasons) also may not hedge, and may use a
    comparative only beside a number."""
    if not isinstance(v, str):
        r.err(path, f"must be a string, got {type(v).__name__}")
        return False
    s = v.strip()
    if not lo <= len(s) <= hi:
        r.err(path, f"must be {lo}-{hi} characters, got {len(s)}")
        return False
    if prose:
        if HEDGE.search(s):
            r.err(path, f"hedges ({HEDGE.search(s).group(0)!r}): state what was measured instead")
        m = VAGUE.search(s)
        if m and not DIGIT.search(s):
            r.err(path, f"{m.group(0)!r} without a number: say by how much")
    return True


def _scan_placeholders(r, path, v):
    if isinstance(v, str):
        m = PLACEHOLDER.search(v)
        if m:
            r.err(path, f"placeholder {m.group(0)!r}")
    elif isinstance(v, dict):
        for k, x in v.items():
            _scan_placeholders(r, f"{path}.{k}", x)
    elif isinstance(v, list):
        for i, x in enumerate(v):
            _scan_placeholders(r, f"{path}[{i}]", x)


def _commit(r, path, v):
    if not isinstance(v, str) or not HEX.match(v):
        r.err(path, "must be a commit SHA, 12-40 lowercase hex")
        return False
    return True


def check_metric(r, p, m):
    if not isinstance(m, dict):
        return r.err(p, "must be an object")
    allowed = {"name", "unit", "before", "after", "n", "n_before", "n_after", "where", "where_before",
               "where_after", "window", "source"}
    for k in sorted(set(m) - allowed):
        r.err(f"{p}.{k}", "unknown field")
    _text(r, f"{p}.name", m.get("name"), 3, 120)
    _text(r, f"{p}.unit", m.get("unit"), 1, 16)
    before, after = m.get("before"), m.get("after")
    for k in ("before", "after"):
        if m.get(k) is not None and not _num(m.get(k)):
            r.err(f"{p}.{k}", "must be a finite number or null")
    if not _num(before) and not _num(after):
        r.err(p, "needs a measured number: before, after, or both")
    if "n" in m:
        if not (isinstance(m["n"], int) and not isinstance(m["n"], bool) and m["n"] >= 1):
            r.err(f"{p}.n", "sample size must be an integer >= 1")
    else:
        for k, side in (("n_before", before), ("n_after", after)):
            if side is not None and not (isinstance(m.get(k), int) and not isinstance(m.get(k), bool) and m[k] >= 1):
                r.err(f"{p}.{k}", "sample size must be an integer >= 1 (or give one n for both)")
    wheres = [m.get("where")] if "where" in m else [m.get("where_before") if before is not None else None,
                                                    m.get("where_after") if after is not None else None]
    if "where" not in m and not any(wheres):
        r.err(f"{p}.where", f"say where it was measured: one of {sorted(WHERE)}")
    for w in wheres:
        if w is not None and w not in WHERE:
            r.err(f"{p}.where", f"{w!r} is not one of {sorted(WHERE)}")
    _text(r, f"{p}.source", m.get("source"), 12, 600)


def check_test(r, p, t):
    if not isinstance(t, dict):
        return r.err(p, "must be an object")
    for k in sorted(set(t) - {"id", "kind", "command", "result", "fails_without_change", "without_change"}):
        r.err(f"{p}.{k}", "unknown field")
    _text(r, f"{p}.id", t.get("id"), 5, 300)
    if t.get("kind") not in TEST_KINDS:
        r.err(f"{p}.kind", f"must be one of {sorted(TEST_KINDS)}")
    _text(r, f"{p}.command", t.get("command"), 8, 400)
    if t.get("result") != "pass":
        r.err(f"{p}.result", "must be \"pass\": a failing or unrun test is not evidence")
    fw = t.get("fails_without_change")
    if not isinstance(fw, bool):
        r.err(f"{p}.fails_without_change", "must be true or false")
    elif fw:
        _text(r, f"{p}.without_change", t.get("without_change"), 10, 400, prose=True)
    return fw is True


def check_eval(r, p, e):
    if not isinstance(e, dict):
        return r.err(p, "must be an object")
    kind = e.get("kind")
    if kind not in EVAL_KINDS:
        r.err(f"{p}.kind", f"must be one of {sorted(EVAL_KINDS)}")
    _commit(r, f"{p}.commit", e.get("commit"))
    _text(r, f"{p}.detail", e.get("detail"), 10, 500, prose=True)
    _text(r, f"{p}.source", e.get("source"), 12, 600)
    if kind == "preprod-gate":
        allowed = {"kind", "commit", "detail", "source", "run_id", "verdict", "reference", "giga", "tests", "latency_p50_ms"}
        if not isinstance(e.get("run_id"), str) or not GATE_RUN.match(e["run_id"]):
            r.err(f"{p}.run_id", "must be the gate's run id, <sha12>-<YYYYmmddTHHMMSSZ>")
        elif isinstance(e.get("commit"), str) and not e["commit"].startswith(e["run_id"][:12]):
            r.err(f"{p}.run_id", "names a different commit than commit")
        if e.get("verdict") != "PASS":
            r.err(f"{p}.verdict", "must be PASS (a REVIEW or FAIL run does not clear a feature)")
        t = e.get("tests")
        if not isinstance(t, dict) or not all(isinstance(t.get(k), int) for k in ("pass", "total", "not_run", "fail")):
            r.err(f"{p}.tests", "needs integer pass, fail, not_run and total (copy them with evidence/gate_eval.py)")
        else:
            if t["not_run"] != 0:
                r.err(f"{p}.tests.not_run", "must be 0: a check that did not run is a hole")
            if t["pass"] > t["total"] or t["total"] < 1:
                r.err(f"{p}.tests", "pass must be <= total, total >= 1")
        if not isinstance(e.get("latency_p50_ms"), dict) or not e["latency_p50_ms"]:
            r.err(f"{p}.latency_p50_ms", "needs the gate's latency rows (evidence/gate_eval.py)")
        else:
            for k, row in e["latency_p50_ms"].items():
                if not isinstance(row, dict) or row.get("state") == "regressed":
                    r.err(f"{p}.latency_p50_ms.{k}", "regressed (or malformed): a PASS cannot carry a regression")
    else:
        allowed = {"kind", "commit", "detail", "source", "result"}
        if e.get("result") != "pass":
            r.err(f"{p}.result", "must be \"pass\"")
    for k in sorted(set(e) - allowed):
        r.err(f"{p}.{k}", "unknown field")


# The repository the --git checks read. Default: the one this file is in. CI runs the DEFAULT
# BRANCH's checker against the PR's checkout (--repo), so a branch cut before a rule, or one that
# edits this file, is still judged by the rules main enforces.
REPO = None


def _git(*args):
    return subprocess.run(["git", "-C", REPO or HERE, *args], capture_output=True, text=True)


def _squashed_in_head(pr):
    """HEAD's history holds this PR's squash merge (`... (#<pr>)`): its branch commits, the ones
    the evidence was measured on, are no longer in HEAD's history, and may not be in the clone."""
    if not isinstance(pr, int):
        return False
    out = _git("log", "--format=%s", "-F", f"--grep=(#{pr})", "HEAD").stdout
    return any(line.rstrip().endswith(f"(#{pr})") for line in out.splitlines())


def check_git(r, doc):
    sha = doc.get("commit")
    if not isinstance(sha, str) or not HEX.match(sha):
        return
    if _git("merge-base", "--is-ancestor", sha, "HEAD").returncode != 0 and _squashed_in_head(doc.get("pr")):
        return  # measured on the PR branch, merged by squash
    if _git("cat-file", "-e", f"{sha}^{{commit}}").returncode != 0:
        return r.err("commit", f"{sha} is not in this repository (fetch full history, or the SHA is wrong)")
    if _git("merge-base", "--is-ancestor", sha, "HEAD").returncode != 0:
        r.err("commit", f"{sha} is not in HEAD's history: the evidence was measured on another branch")
    for i, t in enumerate(doc.get("tests") or []):
        m = GIGA_FILE.search(str(t.get("id", ""))) if isinstance(t, dict) and t.get("kind") == "giga" else None
        if not m:
            continue
        shown = _git("show", f"HEAD:{m.group(0)}")
        if shown.returncode != 0:
            r.err(f"tests[{i}].id", f"{m.group(0)} is not in HEAD: the dynamic test must ship with the feature")
            continue
        cid = GIGA_CHECK_ID.search(str(t.get("id", "")))
        if cid and not re.search(r"@check\(\s*[\"']" + re.escape(cid.group(1)) + r"[\"']", shown.stdout):
            r.err(f"tests[{i}].id", f"{m.group(0)} registers no @check(\"{cid.group(1)}\", ...): the gate would never run it")
    for i, e in enumerate(doc.get("eval") or []):
        c = e.get("commit") if isinstance(e, dict) else None
        if isinstance(c, str) and HEX.match(c) and _git("cat-file", "-e", f"{c}^{{commit}}").returncode != 0:
            r.err(f"eval[{i}].commit", f"{c} is not in this repository")


def check_doc(doc, name="evidence", *, git=False):
    """Every problem with one evidence document, as 'name: path: message' strings."""
    r = Report(name)
    if not isinstance(doc, dict):
        r.err("$", "must be a JSON object")
        return r.errors
    for k in TOP_REQUIRED:
        if k not in doc:
            r.err(k, "missing")
    for k in sorted(set(doc) - set(TOP_REQUIRED) - set(TOP_OPTIONAL)):
        r.err(k, "unknown field (free-form notes are not evidence; use not_measured for gaps)")
    if doc.get("schema") != SCHEMA:
        r.err("schema", f"must be {SCHEMA!r}")
    feature = doc.get("feature")
    if not isinstance(feature, str) or not SLUG.match(feature):
        r.err("feature", "must be a slug: lowercase letters, digits, hyphens, 3-64 chars")
    pr = doc.get("pr")
    if not (isinstance(pr, int) and not isinstance(pr, bool) and pr >= 1):
        r.err("pr", "must be the pull request number")
    if name.endswith(".json") and isinstance(pr, int) and isinstance(feature, str):
        if os.path.basename(name) != f"{pr}-{feature}.json":
            r.err("$", f"file must be named {pr}-{feature}.json")
    _commit(r, "commit", doc.get("commit"))
    _text(r, "claim", doc.get("claim"), 15, 200, prose=True)
    _text(r, "rollback", doc.get("rollback"), 10, 300)
    for key, lo, fn in (("metrics", 1, check_metric), ("tests", 1, check_test), ("eval", 1, check_eval)):
        v = doc.get(key)
        if not isinstance(v, list) or len(v) < lo:
            r.err(key, f"needs at least {lo} entry")
            continue
        results = [fn(r, f"{key}[{i}]", x) for i, x in enumerate(v)]
        if key == "tests" and not any(results):
            r.err("tests", "at least one test must fail without the change (fails_without_change: true, "
                           "with what it saw in without_change): a test that passes either way proves nothing")
    gaps = doc.get("not_measured", [])
    if not isinstance(gaps, list):
        r.err("not_measured", "must be a list")
    else:
        for i, g in enumerate(gaps):
            if not isinstance(g, dict) or set(g) != {"what", "why"}:
                r.err(f"not_measured[{i}]", "must be {\"what\": ..., \"why\": ...}")
                continue
            _text(r, f"not_measured[{i}].what", g["what"], 5, 200)
            _text(r, f"not_measured[{i}].why", g["why"], 10, 300, prose=True)
    merging = isinstance(pr, int) and not isinstance(pr, bool) and pr == MERGING_PR
    if isinstance(pr, int) and not isinstance(pr, bool) and (pr >= DYNAMIC_FROM_PR or merging):
        tests = doc.get("tests") if isinstance(doc.get("tests"), list) else []
        dynamic = [t for t in tests if isinstance(t, dict) and t.get("kind") == "giga" and GIGA_FILE.search(str(t.get("id", "")))]
        waived = isinstance(gaps, list) and any(
            isinstance(g, dict) and str(g.get("what", "")).strip().lower().startswith("dynamic test") for g in gaps)
        strict = pr >= STRICT_FROM_PR or merging
        if not dynamic and (strict or not waived):
            r.err("tests", "a feature needs a dynamic test: a tests[] entry with kind \"giga\" whose id names its check "
                           "(@check(id, category, kind=\"correctness\", cost=...)) as verify/giga/checks_<area>.py::<check id> "
                           "(the pre-prod gate runs the release's own correctness checks on the lane and fails the release "
                           "if it does not pass)"
                           + ("" if strict else ", or a not_measured entry whose what starts with \"dynamic test\" and says why none is possible"))
        num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
        if strict and not any(isinstance(m, dict) and num(m.get("before")) and num(m.get("after")) for m in doc.get("metrics") or []):
            r.err("metrics", "a feature shows its effect: at least one metric with both before and after, measured, not estimated")
    links = doc.get("links", [])
    if not isinstance(links, list) or not all(isinstance(x, str) and x.strip() for x in links):
        r.err("links", "must be a list of non-empty strings (URLs or repo paths)")
    _scan_placeholders(r, "$", doc)
    if git:
        check_git(r, doc)
    return r.errors


def check_file(path, *, git=False):
    try:
        with open(path) as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        return [f"{path}: $: not readable JSON ({e})"]
    return check_doc(doc, path, git=git)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("files", nargs="*")
    ap.add_argument("--pr", type=int, help="require a valid evidence/<pr>-*.json")
    ap.add_argument("--git", action="store_true", help="also prove the commits are in this repository's HEAD history")
    ap.add_argument("--repo", help="the checkout the --git checks read (default: this file's own repository)")
    a = ap.parse_args(argv)
    global REPO, MERGING_PR
    REPO = a.repo or REPO
    MERGING_PR = a.pr
    try:
        return _run(a)
    finally:
        MERGING_PR = None


def _run(a):
    files = a.files or sorted(glob.glob(os.path.join(HERE, "[0-9]*-*.json")))
    if a.pr is not None:
        mine = [f for f in files if os.path.basename(f).startswith(f"{a.pr}-")]
        if not mine:
            print(f"evidence: no evidence/{a.pr}-<feature>.json for PR #{a.pr} (see evidence/README.md)")
            return 1
        files = mine
    problems = [p for f in files for p in check_file(f, git=a.git)]
    for p in problems:
        print(p)
    print(f"evidence: {len(files)} file(s), {len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
