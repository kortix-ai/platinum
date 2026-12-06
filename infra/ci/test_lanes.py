#!/usr/bin/env python3
"""test_lanes.py — which CI lanes a tree needs, so a suite runs once per input, not once per event.

  test_lanes.py plan  --suite tests   [--all]          lanes of tests.yml (content-addressed)
  test_lanes.py diff  --suite quality --base <sha>     lanes of quality.yml (changed paths)
  test_lanes.py lanes --suite tests                    print the lane table

A lane is a set of jobs plus the repository paths those jobs read (their INPUTS). Every
lane's inputs also hold SHARED: the workflow that runs it and this file, so a change to how a
lane runs re-runs it.

tests.yml (`plan`): the lane's DIGEST is a sha256 over the blob ids and paths of its inputs in
HEAD's tree. After a lane passes, tests.yml's `gate` job uploads an empty-content artifact
named `tests-proof-<lane>-<digest>`. A later run whose tree gives the same digest — the merge
commit of the pull request that was just tested, a deploy-cp and a deploy-hosts run of the
same push, a pull request that did not touch the lane — finds that artifact and skips the
lane: its jobs would run byte-identical inputs and the result is already known. Anything
else runs it: no artifact, an expired one (30-day retention bounds how stale a proof can
be), an artifact from a fork, from a workflow other than tests.yml on a pull request, from an
unprotected branch, any API error, `--all` (nightly, the `full-tests` label) or act.

quality.yml (`diff`): advisory checks, so the plain path rule: a lane runs when a file under
its inputs changed between --base and HEAD, and every lane runs when the base is unknown.

Outputs (GITHUB_OUTPUT): `lanes=<{lane: [job, ...]} JSON>`, `<lane>=true|false` for every
lane, `<lane>_digest=<hex>` in plan mode. `verdict` (tests.yml's gate) reads the jobs' results
back and says which lanes passed and whether the suite did. Standard library only.
"""
import argparse, hashlib, json, os, subprocess, sys, urllib.error, urllib.parse, urllib.request

API = os.environ.get("GITHUB_API_URL", "https://api.github.com")
PROOF_PREFIX = "tests-proof-"
DIGEST_VERSION = "1"  # bump to invalidate every proof at once
PROTECTED = ("main", "staging", "prod")

# Read by no lane's tests but test-guards' (checked by grep when the lanes were drawn).
# Root-level files only for the globs.
INERT = ["research/", "research_notes/", "reports/", "evidence/", "*.md", "LICENSE", "pt-cover.png"]
ALL = ["*"]

SUITES = {
    "tests": {
        "shared": [".github/workflows/tests.yml", "infra/ci/test_lanes.py", "package.json", "bun.lock"],
        "lanes": {
            # test-guards greps apps/ packages/ hosts/ verify/ and runs infra/ci, evidence/,
            # verify/giga, research_notes/autoeng-loop and every infra/test suite: the whole tree.
            "guards": {"jobs": ["test-guards"], "include": ALL},
            # apps/api's source fences read hosts/, infra/, apps/web, apps/edge, packages/,
            # ptxp/, docs/, scripts/ and verify/: everything but what is listed here.
            "api": {"jobs": ["api-unit", "api-int"], "include": ALL,
                    "exclude": INERT + ["clients/", "skills/", "tests/", ".github/"]},
            # edge imports apps/api/src and tests/socket-receive-buffer.fixture.ts. runner-cache
            # (the host-side actions/cache service) rides the same lane: a Bun app beside it.
            "edge": {"jobs": ["edge", "runner-cache", "native-runtime"],
                     "include": ["apps/edge/", "apps/runner-cache/", "apps/api/", "packages/", "tests/"]},
            # Of apps/api the packages read only the spec (mcp's fragment test, sdk-ts's
            # generator); cli reads skills/ and ptxp/, compat-matrix.json names verify/ and docs/.
            # mastra reads only packages/ (sdk-ts and its own).
            "sdk": {"jobs": ["sdk", "mcp", "cli", "mastra", "ci-gitlab", "ci-buildkite"],
                    "include": ["packages/", "apps/api/openapi.codegen.json", "ptxp/", "skills/", "docs/", "verify/"]},
            # apps/web imports nothing outside itself; its tests read ptxp/ and docs/.
            "web": {"jobs": ["web-unit"],
                    "include": ["apps/web/", "packages/", "ptxp/", "docs/", "scripts/"]},
            # infra/test reads the deploy workflows, apps/, hosts/, verify/, tests/ and .githooks.
            "infra": {"jobs": ["infra-sh"], "include": ALL,
                      "exclude": INERT + ["clients/", "skills/", "ptxp/"]},
            # Go tests read their own modules, invm-agent from host-agent (and back),
            # infra/scripts/host-install.sh, infra/celld/ and apps/api/src/orgSecrets/lease.ts.
            # All of infra/ but its test suites, to be safe: infra changes are rare.
            "go": {"jobs": ["go", "go-volimg", "go-volfs-trixie"],
                   "include": ["hosts/", "clients/", "infra/", "apps/api/src/orgSecrets/"],
                   "exclude": ["infra/test/", "infra/ci/", "infra/compute-market/"]},
        },
    },
    "quality": {
        "shared": [".github/workflows/quality.yml", "infra/ci/test_lanes.py", "package.json", "bun.lock"],
        "lanes": {
            # apps/api imports apps/edge/src; its postinstall builds sdk-ts and mcp.
            "api": {"jobs": ["api-typecheck", "api-coverage", "route-coverage"],
                    "include": ["apps/api/", "apps/edge/", "packages/sdk-ts/", "packages/mcp/", "tests/"]},
            "edge": {"jobs": ["edge-typecheck"], "include": ["apps/edge/", "apps/api/", "tests/"]},
            "sdkpy": {"jobs": ["sdk-py-typecheck"], "include": ["packages/sdk-py/"]},
            "web": {"jobs": ["web"], "include": ["apps/web/", "ptxp/", "docs/"]},
            "go": {"jobs": ["go-quality"], "include": ["hosts/"]},
            "nft": {"jobs": ["nft-syntax"], "include": ["hosts/host-agent/", "infra/scripts/"]},
        },
    },
}


def _match(path, pattern):
    if pattern == "*":
        return True
    if pattern.endswith("/"):
        return path.startswith(pattern)
    if pattern.startswith("*"):  # root-level glob: "*.md"
        return "/" not in path and path.endswith(pattern[1:])
    return path == pattern


def reads(suite, lane, path):
    """Whether `lane` of `suite` reads `path`."""
    spec = SUITES[suite]
    if path in spec["shared"]:
        return True
    ln = spec["lanes"][lane]
    return any(_match(path, p) for p in ln["include"]) and not any(_match(path, p) for p in ln.get("exclude", []))


def digest(suite, lane, entries):
    """entries: [(path, mode, object id)] of the whole tree."""
    h = hashlib.sha256(f"platinum-ci-lane v{DIGEST_VERSION} {suite}/{lane}\n".encode())
    n = 0
    for path, mode, oid in sorted(entries):
        if reads(suite, lane, path):
            h.update(f"{mode} {oid} {path}\n".encode())
            n += 1
    if n == 0:
        raise ValueError(f"lane {suite}/{lane} reads no file of this tree: its paths are wrong")
    return h.hexdigest()[:40]


def tree_entries(rev="HEAD"):
    out = subprocess.run(["git", "ls-tree", "-r", "-z", "--full-tree", rev], check=True, capture_output=True).stdout
    entries = []
    for rec in out.split(b"\0"):
        if not rec:
            continue
        meta, path = rec.split(b"\t", 1)
        mode, _type, oid = meta.decode().split()
        entries.append((path.decode("utf-8", "surrogateescape"), mode, oid))
    return entries


def _get(path, token):
    req = urllib.request.Request(path if path.startswith("http") else API + path, headers={
        "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "platinum-test-lanes", **({"Authorization": f"Bearer {token}"} if token else {})})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read() or b"null")


def trusted_run(run):
    """Whether a run's artifacts can vouch for a lane: tests.yml on a same-repo pull request, or
    any run of a protected branch (whose workflows are main's reviewed ones)."""
    if not run or (run.get("repository") or {}).get("id") != (run.get("head_repository") or {}).get("id"):
        return False
    path = (run.get("path") or "").split("@")[0]
    if run.get("event") == "pull_request":
        return path == ".github/workflows/tests.yml"
    return run.get("event") in ("push", "schedule", "workflow_dispatch") and run.get("head_branch") in PROTECTED


def find_proof(repo, name, token, get=_get):
    """The html_url of a trusted run that uploaded artifact `name`, else None."""
    arts = get(f"/repos/{repo}/actions/artifacts?name={urllib.parse.quote(name)}&per_page=20", token)
    for a in (arts or {}).get("artifacts") or []:
        wr = a.get("workflow_run") or {}
        if a.get("name") != name or a.get("expired") or not wr.get("id"):
            continue
        if wr.get("repository_id") != wr.get("head_repository_id"):
            continue
        run = get(f"/repos/{repo}/actions/runs/{wr['id']}", token)
        if trusted_run(run):
            return run.get("html_url") or str(wr["id"])
    return None


def plan(suite, entries, repo, token, run_all=False, get=_get, log=print):
    """{lane: (run?, digest, why)}."""
    out = {}
    for lane in SUITES[suite]["lanes"]:
        d = digest(suite, lane, entries)
        if run_all:
            out[lane] = (True, d, "full run requested")
            continue
        try:
            url = find_proof(repo, f"{PROOF_PREFIX}{lane}-{d}", token, get)
        except (urllib.error.URLError, OSError, ValueError, KeyError, TypeError) as e:
            log(f"::warning::lane {lane}: proof lookup failed ({str(e)[:120]}); running it")
            url = None
        out[lane] = (url is None, d, f"passed on identical inputs in {url}" if url else "no proof for these inputs")
    return out


def diff_plan(suite, changed):
    """{lane: (run?, '', why)}; changed=None means unknown: run everything."""
    out = {}
    for lane in SUITES[suite]["lanes"]:
        if changed is None:
            out[lane] = (True, "", "changed paths unknown")
            continue
        hit = next((p for p in changed if reads(suite, lane, p)), None)
        out[lane] = (hit is not None, "", f"{hit} changed" if hit else "no input changed")
    return out


OPTIONAL = {"feature-evidence"}  # label-gated: skipped is a pass


def verdict(needs):
    """tests.yml's gate. needs: the `needs` context (job -> {result, outputs}).
    Returns (ok, problems, lanes that passed and can be proven)."""
    ch = needs.get("changes") or {}
    others = {j: n.get("result") for j, n in needs.items() if j != "changes"}
    if ch.get("result") == "skipped":
        # Not admitted (no ready-for-test): nothing ran, nothing to prove.
        bad = [f"{j}: {r}" for j, r in others.items() if r not in ("skipped", "success")]
        return not bad, bad, []
    if ch.get("result") != "success":
        return False, [f"changes: {ch.get('result')}"], []
    out = ch.get("outputs") or {}
    lanes = json.loads(out.get("lanes") or "{}")
    if not lanes:
        return False, ["changes reported no lanes"], []
    problems, proven, laned = [], [], set()
    for lane, jobs in lanes.items():
        want = out.get(lane) == "true"
        if out.get(lane) not in ("true", "false"):
            problems.append(f"lane {lane}: changes said {out.get(lane)!r}")
            continue
        results = {j: others.get(j, "missing") for j in jobs}
        laned.update(jobs)
        if want:
            bad = [f"{j}: {r}" for j, r in results.items() if r != "success"]
            problems += [f"lane {lane}: {b}" for b in bad]
            if not bad:
                proven.append(lane)
        else:
            # Skipped on a proof. A job that ran anyway must still have passed.
            problems += [f"lane {lane} (proven): {j}: {r}" for j, r in results.items() if r not in ("skipped", "success")]
    for j, r in others.items():
        if j in laned:
            continue
        if r != "success" and not (j in OPTIONAL and r == "skipped"):
            problems.append(f"{j}: {r}")
    return not problems, problems, proven


# A pull request whose title says it adds or speeds up something is a feature: it carries the
# `feature` label, so feature-evidence runs and demands its before/after metrics and dynamic test.
FEATURE_TITLE = __import__("re").compile(r"^(feat|perf)(\([^)]*\))?!?:")


def pr_rules(title, labels, subject=""):
    """What a pull request must carry before its suite counts: admission and, for a feature, the label.
    `gate` is the merge-blocking check, and a check that never runs reads as green to GitHub, so an
    unadmitted PR is red here instead of skipped. subject: the commit subject a squash merge of a
    one-commit PR carries instead of the title (squash_subject); the release gate reads that subject."""
    labels = set(labels or [])
    problems = []
    if "ready-for-test" not in labels:
        problems.append("not admitted: label ready-for-test so the suite runs; a PR whose suite never ran cannot merge")
    if "feature" not in labels:
        if FEATURE_TITLE.match(title or ""):
            problems.append("a feat or perf PR is a feature: label it `feature` and commit evidence/<pr>-<slug>.json with "
                            "before/after metrics and a dynamic test (evidence/README.md)")
        elif FEATURE_TITLE.match(subject or ""):
            # 2026-11-15 #3359: titled fix(billing), its one commit perf(billing). The squash merged as
            # perf(...), and every release gate after failed "Not proven: #3359 no evidence".
            problems.append(f"this PR's only commit is a feat or perf commit ({subject[:80]!r}), and a squash merge "
                            "carries that subject: label it `feature` and commit evidence/<pr>-<slug>.json, or reword "
                            "the commit so the subject says what it is")
    return problems


def prior_suite(repo, sha, token, this_run):
    """The suite verdict (suite_of) of the newest other tests.yml run on this commit that ran it, or None. A label event after the suite skips `changes`; its gate must
    repeat that suite's verdict, not report green over a red suite."""
    def get(path):
        req = urllib.request.Request(f"https://api.github.com{path}", headers={
            "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)
    runs = get(f"/repos/{repo}/actions/runs?head_sha={urllib.parse.quote(sha)}&event=pull_request&per_page=50").get("workflow_runs") or []
    for run in sorted(runs, key=lambda r: r.get("created_at") or "", reverse=True):
        if str(run.get("id")) == str(this_run) or not str(run.get("path") or "").endswith("/tests.yml"):
            continue
        jobs = get(f"/repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100").get("jobs") or []
        verdict_of = suite_of(jobs)
        if verdict_of:
            return verdict_of
    return None


# Jobs whose result is the PR's rules, not the suite: a gate that was red only because the
# `feature` label was missing must not keep the label event that adds it red.
NOT_SUITE = {"gate", "feature-evidence"}


def suite_of(jobs):
    """What a run's suite said, from its jobs: 'success' when `changes` ran and every other job
    passed or was skipped, 'failure' when one did not, None when the run did not run the suite
    or has not finished it."""
    by = {j.get("name"): j for j in jobs}
    if (by.get("changes") or {}).get("conclusion") != "success":
        return None
    rest = [j for j in jobs if j.get("name") not in NOT_SUITE and j.get("name") != "changes"]
    if any(j.get("status") != "completed" for j in rest):
        return None
    return "failure" if any(j.get("conclusion") not in ("success", "skipped") for j in rest) else "success"


# The status the PR runner posts on a feature PR's head once its dynamic tests ran on the load lane
# (research_notes/autoeng-loop/preprod/pr-dynamic.py: lane rolled to that head, the light suite, then
# every giga check its evidence names). The release gate ran them only after merge: a feature that
# failed there had already landed on main.
DYNAMIC_CONTEXT = "Benchmaxxer / dynamic"


def dynamic_problem(state):
    """What a PR's head lacks, from its `Benchmaxxer / dynamic` status ((state, description) or None): None
    when it passed on the lane."""
    if state is None:
        return ("the lane run has not happened on this head: the bench rolls the PR head onto the load lane, runs "
                "the light suite (and a feature's evidence giga checks) and posts `Benchmaxxer / dynamic`; a PR "
                "idle over 48 h is submitted once it moves (push, or update the branch)")
    st, desc = state
    if st == "success":
        return None
    if st == "pending":
        return f"the dynamic test is running on the lane: {desc}"
    return f"the dynamic test did not pass on the lane: {desc or st}"


def dynamic_status(repo, sha, token):
    """The newest `Benchmaxxer / dynamic` status on this commit: (state, description) or None."""
    req = urllib.request.Request(f"https://api.github.com/repos/{repo}/commits/{urllib.parse.quote(sha)}/statuses?per_page=100", headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
    with urllib.request.urlopen(req, timeout=20) as r:
        rows = [x for x in json.load(r) or [] if x.get("context") == DYNAMIC_CONTEXT]
    if not rows:
        return None
    x = max(rows, key=lambda x: x.get("created_at") or "")
    return x.get("state"), x.get("description") or ""


def live_pr(repo, number, token):
    """The PR as it is now: (title, [label names], draft). A run's event payload is the PR as it was when the
    event fired: the opened event of a PR created with --label carries no labels, and when GitHub orders
    that run's check suite after the labelled one's, its red 'not admitted' gate is the one the ruleset
    reads (#3091, 2026-11-08: 'Required status check gate is failing' beside a green gate)."""
    req = urllib.request.Request(f"https://api.github.com/repos/{repo}/pulls/{int(number)}", headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
    with urllib.request.urlopen(req, timeout=20) as r:
        pr = json.load(r)
    return (pr.get("title") or "", [l.get("name") for l in pr.get("labels") or [] if isinstance(l, dict)],
            bool(pr.get("draft")))


def squash_subject(repo, number, token):
    """The subject of the PR's only commit, or "" when it has more than one. GitHub squash-merges a
    one-commit PR with that commit's message, not the PR title, and the release gate reads the merged
    subject (bench report.py release_features)."""
    req = urllib.request.Request(f"https://api.github.com/repos/{repo}/pulls/{int(number)}/commits?per_page=2", headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
    with urllib.request.urlopen(req, timeout=20) as r:
        commits = json.load(r)
    if not isinstance(commits, list) or len(commits) != 1:
        return ""
    return str(((commits[0] or {}).get("commit") or {}).get("message") or "").split("\n", 1)[0].strip()


def pr_verdict(needs, title, labels, prior, dynamic=None, draft=False, subject=""):
    """verdict() for a pull_request event: the suite, the PR's own rules, and on an event that did not
    run the suite, the verdict of the run that did. prior: a callable returning that run's gate.
    dynamic: a callable returning the head's `Benchmaxxer / dynamic` status; every PR merges only once its
    lane run passed on this exact head (no callable: not proven). Owner, 2026-11-09: "enforced before
    merge, all should pass": a feature's named dynamic tests, every PR's light suite (pr_dynamic_controller)."""
    ok, problems, proven = verdict(needs)
    problems = list(problems) + pr_rules(title, labels, subject)
    if draft:   # a skipped gate reads as green to GitHub, so a draft's gate runs and is red
        problems.insert(0, "a draft: mark it ready for review to be judged (a draft's gate is never green)")
    try:
        state = dynamic() if dynamic else None
    except (urllib.error.URLError, OSError, ValueError) as e:
        state = ("error", f"status unreadable ({e.__class__.__name__})")
    p = dynamic_problem(state)
    if p:
        problems.append(p)
    if (needs.get("changes") or {}).get("result") == "skipped" and "ready-for-test" in set(labels or []):
        try:
            last = prior()
        except (urllib.error.URLError, OSError, ValueError) as e:
            last = f"unreadable ({e.__class__.__name__})"
        if last != "success":
            problems.append(f"the suite has not passed on this commit (its last gate: {last or 'none yet'})")
    return not problems, problems, proven


def changed_files(base):
    if not base or set(base) == {"0"}:
        return None
    try:
        if subprocess.run(["git", "cat-file", "-e", f"{base}^{{commit}}"], capture_output=True).returncode != 0:
            subprocess.run(["git", "fetch", "-q", "--no-tags", "--depth=1", "origin", base], check=True, capture_output=True, timeout=120)
        out = subprocess.run(["git", "diff", "--name-only", "-z", base, "HEAD"], check=True, capture_output=True).stdout
    except (subprocess.SubprocessError, OSError):
        return None
    return [p.decode("utf-8", "surrogateescape") for p in out.split(b"\0") if p]


def emit(suite, result):
    lanes = {lane: spec["jobs"] for lane, spec in SUITES[suite]["lanes"].items()}
    lines = [f"lanes={json.dumps(lanes, separators=(',', ':'))}"]
    for lane, (run, d, _) in result.items():
        lines.append(f"{lane}={'true' if run else 'false'}")
        if d:
            lines.append(f"{lane}_digest={d}")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write("\n".join(lines) + "\n")
    table = [f"### {suite} lanes", "", "| Lane | Jobs | Runs | Why |", "|---|---|---|---|"]
    for lane, (run, d, why) in result.items():
        jobs = ", ".join(SUITES[suite]["lanes"][lane]["jobs"])
        table.append(f"| {lane} | {jobs} | {'yes' if run else 'skipped'} | {why}{f' (`{d[:12]}`)' if d else ''} |")
    md = "\n".join(table) + "\n"
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(md)
    print(md)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("mode", choices=["plan", "diff", "lanes", "verdict"])
    ap.add_argument("--suite", choices=sorted(SUITES), required=True)
    ap.add_argument("--all", action="store_true", help="run every lane")
    ap.add_argument("--base", default="", help="diff mode: the commit HEAD is compared with")
    ap.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    a = ap.parse_args(argv)
    run_all = a.all or os.environ.get("ACT") == "true"  # the act controller proves the whole suite
    if a.mode == "lanes":
        print(json.dumps(SUITES[a.suite], indent=2))
        return 0
    if a.mode == "verdict":
        # Always exits 0: the gate uploads proofs and posts the report before it fails.
        needs = json.loads(os.environ.get("NEEDS") or "{}")
        if os.environ.get("PR_LABELS"):  # a pull_request event: tests.yml passes the PR's title and labels
            token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
            title, labels = os.environ.get("PR_TITLE", ""), json.loads(os.environ["PR_LABELS"])
            draft = os.environ.get("PR_DRAFT", "").lower() == "true"
            subject = ""
            if os.environ.get("PR_NUMBER") and token:
                try:   # the PR now, not as the event saw it: any run (and any rerun) judges the same PR
                    title, labels, draft = live_pr(a.repo, os.environ["PR_NUMBER"], token)
                except (urllib.error.URLError, OSError, ValueError):
                    pass
                try:
                    subject = squash_subject(a.repo, os.environ["PR_NUMBER"], token)
                except (urllib.error.URLError, OSError, ValueError):
                    pass
            ok, problems, proven = pr_verdict(
                needs, title, labels,
                lambda: prior_suite(a.repo, os.environ.get("PR_HEAD_SHA", ""), token, os.environ.get("GITHUB_RUN_ID", "")),
                lambda: dynamic_status(a.repo, os.environ.get("PR_HEAD_SHA", ""), token), draft, subject)
        else:
            ok, problems, proven = verdict(needs)
        for p in problems:
            print(f"::error::{p}")
        lines = [f"ok={'true' if ok else 'false'}"] + [f"prove_{lane}=true" for lane in proven]
        if os.environ.get("GITHUB_OUTPUT"):
            with open(os.environ["GITHUB_OUTPUT"], "a") as f:
                f.write("\n".join(lines) + "\n")
        print("\n".join(lines))
        return 0
    if a.mode == "diff":
        emit(a.suite, diff_plan(a.suite, None if run_all else changed_files(a.base)))
        return 0
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    emit(a.suite, plan(a.suite, tree_entries(), a.repo, token, run_all=run_all or not a.repo))
    return 0


if __name__ == "__main__":
    sys.exit(main())
