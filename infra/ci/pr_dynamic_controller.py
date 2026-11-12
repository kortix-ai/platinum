#!/usr/bin/env python3
"""pr-dynamic controller: hands every PR head to the bench's lane worker and posts its verdict.

Every PR merges only once its own head passed on the load lane (owner, 2026-11-09: "enforced before merge,
all should pass"; test_lanes.py pr_verdict reads the `Benchmaxxer / dynamic` status). A feature runs the light
suite, the lifecycle probe and the dynamic tests its evidence names; any other PR is submitted as `regress`:
the light suite and the lifecycle probe (create / resume / stop / exec, before -> after, informational). The lane run itself happens on the bench (bench/preprod-gate's
pr-dynamic worker). This controller runs in .github/workflows/pr-dynamic.yml from the DEFAULT branch only:
it never checks out or runs PR code. It reads PR metadata from the GitHub API and sends the bench nothing
but a PR number and a 40-hex head, over a key the bench confines to two verbs
(/opt/pr-dynamic-bridge/bridge.sh):
    submit <pr> <sha40> [regress]   queue that head (regress: not a feature, no named check needed)
    status <sha40>        {"state": "queued|running|success|failure|error|none", "description": ..., "at": ...}
Per eligible PR (ready-for-test, same repository, not a draft), on the head's current status:
    none                          submit, post pending
    pending + success|failure     post it as is, then rerun that head's gate so pr_verdict reads it
    pending + error (infra)       re-submit once the error is RESUBMIT_ERROR_MIN old; failure means the PR
    pending + none (queue lost)   submit again
    success|failure|error         settled: leave it
Off unless PR_DYNAMIC_CONTROLLER is "on" (repo variable), so nothing double-runs a head before the worker
replaces the Mac runner.

The same controller drives the bench's RELEASE gate on staging's head (RELEASE_GATE_CONTROLLER = "on"): bench
verbs gate-submit <sha40> / gate-status <sha40>, status context `preprod-gate`, the prod-promotion authority
(infra/scripts/require-release-proof.sh). It posts a verdict only when the result names that exact commit, and
an infra error is re-submitted, never posted as a final `error`.
"""
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

CONTEXT = "Benchmaxxer / dynamic"
RESUBMIT_ERROR_MIN = 20
UA = "platinum-pr-dynamic-controller"  # the edge 403s Python-urllib's default agent; be explicit everywhere
FINAL = ("success", "failure", "error")


# test_lanes.py's: a feat or perf title is a feature whatever its labels (pr_rules then asks for the label).
FEATURE_TITLE = __import__("re").compile(r"^(feat|perf)(\([^)]*\))?!?:")


# ------------------------------------------------------------------ decisions (pure, unit-tested)
def eligible(pr, repo):
    labels = {l["name"] for l in pr.get("labels", [])}
    return (pr.get("state") == "open" and not pr.get("draft")
            and "ready-for-test" in labels
            and (pr.get("head", {}).get("repo") or {}).get("full_name") == repo)


def mode(pr):
    """'' for a feature (it must name its dynamic test), 'regress' for any other PR, None for a feat or perf
    title without the `feature` label: pr_rules keeps its gate red until it is labeled, so a lane run proves
    nothing yet; the `labeled` event submits it. 2026-11-09, the first pass after #3156 queued seven such PRs,
    1 to 6 weeks old (#1576 … #3029), ahead of every PR that could merge."""
    labels = {l["name"] for l in pr.get("labels", [])}
    if "feature" in labels:
        return ""
    return None if FEATURE_TITLE.match(pr.get("title") or "") else "regress"


# One lane serves PR heads and release gates first come, first served: 27 admitted PRs submitted at once
# (2026-11-09, most idle for weeks) would hold a release gate ~4.5 h. A regress head is submitted only when
# its commit is under 48 h old (an idle PR is submitted once it is pushed or its branch updated), and at
# most 3 are in flight; a feature is always submitted. The head commit's date, not the PR's updated_at: a
# label, a comment or our own report refresh moves updated_at on a PR nobody pushed.
REGRESS_RECENT_H = 48
# 5, not 3: with every admitted PR on the lane, 3 held #3162 for 20 min while newer PRs took each freed slot
# (2026-11-09). The 48 h head-commit window and the unlabeled feat/perf rule bound a burst on their own.
REGRESS_INFLIGHT = 5


def regress_room(prs, states):
    """How many more regress heads may be submitted now: REGRESS_INFLIGHT less those pending on the lane."""
    return REGRESS_INFLIGHT - sum(1 for p in prs if mode(p) == "regress" and states.get(p["head"]["sha"]) == "pending")


def may_submit(pr, now, room, committed_at=None):
    """committed_at: the head commit's committer date (ISO), read only for a regress head with room."""
    if mode(pr) != "regress":
        return True
    at = parse_at(committed_at)
    return room > 0 and at is not None and (now - at).total_seconds() <= REGRESS_RECENT_H * 3600


def decide(current, bench, now):
    """current: the head's `Benchmaxxer / dynamic` state on GitHub (None when absent).
    bench: the bench's status JSON (dict) or None when it was not read. Returns (action, state, description)."""
    if current is None:
        return ("submit", "pending", "queued on the load lane")
    if current in FINAL:
        return ("settled", None, None)
    # current == "pending": our own submission (or the Mac runner's) is in flight
    if bench is None:
        return ("wait", None, None)
    b = bench.get("state")
    if b in ("success", "failure"):
        return ("post", b, (bench.get("description") or b)[:139])
    if b == "error":
        at = parse_at(bench.get("at"))
        if at is None or (now - at).total_seconds() >= RESUBMIT_ERROR_MIN * 60:
            return ("resubmit", "pending", f"infra error, re-submitted: {bench.get('description', '')}"[:139])
        return ("wait", None, None)
    if b == "none":
        return ("submit", "pending", "re-queued on the load lane (the bench had no record of this head)")
    return ("wait", None, None)  # queued / running


def parse_at(s):
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def gate_run(runs):
    """(the tests.yml run whose gate to rerun, None) or (None, why not). Admitted runs of one head share the
    `checks` concurrency group with cancel-in-progress: rerunning a gate job puts its run back in the group
    and cancels whichever run of the head is still going. 2026-11-09 #3156: the opened and labeled runs
    started in the same second; the gate rerun of the one that had been cancelled at its start cancelled the
    other 13 min into api-int, and every job read CANCELLED. So: no rerun while any run of the head is not
    completed (its own gate reads the status when it runs), and never the gate of a cancelled run."""
    if any(r.get("status") != "completed" for r in runs):
        return None, "suite still running (its gate reads the status itself)"
    done = [r for r in runs if r.get("conclusion") != "cancelled"]
    if not done:
        return None, "every run of this head was cancelled: no gate to rerun"
    return max(done, key=lambda r: r.get("id", 0)), None


# ------------------------------------------------------------------ GitHub and bench I/O
class GitHub:
    def __init__(self, repo, token):
        self.repo, self.token = repo, token

    def call(self, method, path, body=None):
        req = urllib.request.Request(
            "https://api.github.com" + path, method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Authorization": "Bearer " + self.token, "Accept": "application/vnd.github+json",
                     "X-GitHub-Api-Version": "2022-11-28", "User-Agent": UA})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            return e.code, None

    def open_prs(self, number=None):
        if number:
            st, pr = self.call("GET", f"/repos/{self.repo}/pulls/{int(number)}")
            return [pr] if st == 200 and pr else []
        out = []
        for page in (1, 2, 3):
            st, prs = self.call("GET", f"/repos/{self.repo}/pulls?state=open&per_page=100&page={page}")
            if st != 200 or not prs:
                break
            out += prs
        return out

    def touch_merge(self, number):
        """Read one PR: GitHub then (re)computes its merge commit, refs/pull/<n>/merge. Best effort."""
        try:
            self.call("GET", f"/repos/{self.repo}/pulls/{int(number)}")
        except Exception:
            pass

    def committed_at(self, sha):
        """The commit's committer date (ISO), or None when unreadable."""
        st, c = self.call("GET", f"/repos/{self.repo}/commits/{sha}")
        return ((c or {}).get("commit") or {}).get("committer", {}).get("date") if st == 200 else None

    def dynamic_state(self, sha, context=CONTEXT):
        st, s = self.call("GET", f"/repos/{self.repo}/commits/{sha}/status")
        if st != 200:
            raise RuntimeError(f"cannot read statuses of {sha[:12]} (HTTP {st})")
        mine = [x for x in s.get("statuses", []) if x.get("context") == context]
        return mine[0]["state"] if mine else None  # newest first

    def deploy_ok(self, sha, branch):
        """The newest deploy-cp run of `sha` on `branch` succeeded: the gate needs that commit deployed there."""
        st, runs = self.call("GET", f"/repos/{self.repo}/actions/workflows/deploy-cp.yml/runs?head_sha={sha}&branch={branch}&per_page=5")
        r = (runs or {}).get("workflow_runs") or [] if st == 200 else []
        return bool(r) and r[0].get("status") == "completed" and r[0].get("conclusion") == "success"

    def branch_head(self, branch):
        st, ref = self.call("GET", f"/repos/{self.repo}/git/ref/heads/{branch}")
        return ref["object"]["sha"] if st == 200 and ref else None

    def post(self, sha, state, description, target=None, context=CONTEXT):
        body = {"state": state, "context": context, "description": description[:139]}
        if target:
            body["target_url"] = target
        st, _ = self.call("POST", f"/repos/{self.repo}/statuses/{sha}", body)
        return st == 201

    def rerun_gate(self, sha):
        st, runs = self.call("GET", f"/repos/{self.repo}/actions/workflows/tests.yml/runs?head_sha={sha}&per_page=20")
        if st != 200 or not runs or not runs.get("workflow_runs"):
            return "no tests.yml run"
        run, why = gate_run(runs["workflow_runs"])
        if run is None:
            return why
        st, jobs = self.call("GET", f"/repos/{self.repo}/actions/runs/{run['id']}/jobs?per_page=100")
        gate = [j for j in (jobs or {}).get("jobs", []) if j.get("name") == "gate"] if st == 200 else []
        if not gate:
            return "no gate job"
        if gate[0].get("status") != "completed":
            return "gate still running (it reads the status itself)"
        st, _ = self.call("POST", f"/repos/{self.repo}/actions/jobs/{gate[0]['id']}/rerun")
        return "gate rerun" if st == 201 else f"gate rerun refused (HTTP {st})"


class Bench:
    def __init__(self, host, key, known_hosts):
        self.dir = tempfile.mkdtemp(prefix="pr-dynamic-")
        self.key, self.kh = os.path.join(self.dir, "key"), os.path.join(self.dir, "known_hosts")
        fd = os.open(self.key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, (key.strip() + "\n").encode())
        os.close(fd)
        open(self.kh, "w").write(known_hosts.strip() + "\n")
        self.host = host

    def run(self, *args):
        r = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
                            "-o", f"UserKnownHostsFile={self.kh}", "-o", "ConnectTimeout=20", "-i", self.key, self.host,
                            *args], capture_output=True, text=True, timeout=60)
        try:
            return json.loads(r.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise RuntimeError(f"bench {args[0]}: no JSON (exit {r.returncode})")

    def submit(self, pr, sha, mode=""):
        return self.run("submit", str(int(pr)), sha, *(["regress"] if mode == "regress" else []))

    def status(self, sha):
        return self.run("status", sha)

    def gate_submit(self, sha):
        return self.run("gate-submit", sha)

    def gate_status(self, sha):
        return self.run("gate-status", sha)

    def close(self):
        for f in (self.key, self.kh):
            try:
                os.remove(f)
            except OSError:
                pass
        os.rmdir(self.dir)


# ------------------------------------------------------------------ the release gate (staging's head)
GATE_CONTEXT = "preprod-gate"  # the prod-promotion authority: infra/scripts/require-release-proof.sh
GATE_BRANCH = "staging"


def decide_gate(current, result, sha, now):
    """The release gate's decision for staging's head `sha`. Stricter than decide(): a result is posted only when
    it names this exact commit, and an infra error never becomes a final `error` (it would block promotion)."""
    if result is not None and result.get("state") in FINAL and result.get("sha") != sha:
        return ("wait", None, None, None)  # a result for another commit is never posted on this one
    # A re-gate: someone moved the bench's failed result aside and queued the commit again (a lane change, a
    # harness fix), and it passed. The posted failure is otherwise "settled" for ever: 2026-11-12 1539d03a1
    # failed at 15:34 on a check the lane change had just exposed, passed its re-gate at 16:48, and the
    # success reached GitHub only when someone posted it by hand at 16:50, so prod could not be promoted.
    if current == "failure" and result is not None and result.get("state") == "success":
        url = result.get("report_url") or ""
        return ("post", "success", ((result.get("description") or "").strip() or "pre-prod gate passed (re-gate)")[:139],
                url if url.startswith("https://") else None)
    action, state, desc = decide(current, result, now)
    if action == "post" and result.get("state") == "error":  # decide() maps error to resubmit; belt and braces
        return ("wait", None, None, None)
    target = None
    if action == "post":
        url = result.get("report_url") or ""
        target = url if url.startswith("https://") else None
        if action == "post" and state == "success" and not (desc or "").strip():
            desc = "pre-prod gate passed"
    if action == "submit":
        desc = "queued on the bench release gate"
    return (action, state, desc, target)


def release_gate_pass(gh, bench, now, log=print):
    sha = gh.branch_head(GATE_BRANCH)
    if not sha or len(sha) != 40 or any(c not in "0123456789abcdef" for c in sha):
        return log(f"release gate: no usable {GATE_BRANCH} head")
    current = gh.dynamic_state(sha, GATE_CONTEXT)
    if current is None and not gh.deploy_ok(sha, GATE_BRANCH):
        # The gate runs against the deployed staging lane: a head whose staging deploy is not green (still running,
        # or red like 9c4748aea, which predates the #3123 test fix) would sit "pending" for ever. Wait for it.
        return log(f"release gate {sha[:12]}: staging deploy not green yet, not submitted")
    # A posted failure is read again too, so a re-gate's pass reaches GitHub (decide_gate).
    result = bench.gate_status(sha) if current in ("pending", "failure") else None
    action, state, desc, target = decide_gate(current, result, sha, now)
    if action in ("submit", "resubmit"):
        bench.gate_submit(sha)
        gh.post(sha, "pending", desc, context=GATE_CONTEXT)
        log(f"release gate {sha[:12]}: {action} -> pending")
    elif action == "post":
        gh.post(sha, state, desc, target=target, context=GATE_CONTEXT)
        log(f"release gate {sha[:12]}: {state} posted ({desc})")
    else:
        log(f"release gate {sha[:12]}: {action} (status {current}, bench {(result or {}).get('state')})")
# ------------------------------------------------------------------ the PR report's lane panel
def post_report(pr_number, result, log=print, script="evidence/pr_report.py"):
    """Refresh the PR's report comment with this head's lane result (evidence/pr_report.py --pr-dynamic): its
    per-check rows and chart. The Mac runner did this after every settled run; without it the reports kept only
    the status line once the runner moved to the bench (2026-11-09: #3107, #3118, #3124). pr_report checks the
    result's sha against the head itself. A failure is logged, never fatal: the status is already posted."""
    fd, path = tempfile.mkstemp(prefix="pr-dynamic-result-", suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(result, f)
        r = subprocess.run([sys.executable, script, "--repo", os.environ.get("GITHUB_REPOSITORY", ""),
                            "--pr", str(int(pr_number)), "--pr-dynamic", path, "--post"],
                           capture_output=True, text=True, timeout=180)
        return "report refreshed" if r.returncode == 0 else f"report refresh failed (exit {r.returncode}): {(r.stderr or r.stdout).strip()[-200:]}"
    except Exception as e:
        return f"report refresh failed: {type(e).__name__}: {e}"
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


# ------------------------------------------------------------------ one pass
def handle(pr, gh, bench, now, log=print, report=post_report, current=False, allowed=True):
    """One PR head. current: its status as already read (False: read it here). allowed: False holds a new
    submission (regress room or age); a head already in flight is always followed. Returns the action."""
    sha, n = pr["head"]["sha"], pr["number"]
    if len(sha) != 40 or any(c not in "0123456789abcdef" for c in sha):
        log(f"#{n}: skipped, head is not a 40-hex sha")
        return "skipped"
    if current is False:
        current = gh.dynamic_state(sha)
    status = bench.status(sha) if current in ("pending", None) else None
    # A head the bench already has while GitHub shows no status was put there by hand (bridge submit, or a
    # head re-queued after a lane flake): follow it as in flight, never hold it as new. 2026-11-09: #3194,
    # submitted by hand to run first, sat "held" by the regress cap and its result was never read.
    if current is None and (status or {}).get("state") in ("queued", "running", "success", "failure", "error"):
        gh.post(sha, "pending", "queued on the load lane (submitted on the bench)")
        log(f"#{n} {sha[:12]}: on the bench already ({status.get('state')}): followed as in flight -> pending")
        current = "pending"
    action, state, desc = decide(current, status, now)
    if action in ("submit", "resubmit") and mode(pr) is None:
        log(f"#{n} {sha[:12]}: not submitted (a feat or perf title without the feature label)")
        return "unlabeled"
    if action == "submit" and current is None and not allowed:
        log(f"#{n} {sha[:12]}: held (regress: {REGRESS_INFLIGHT} in flight, or idle over {REGRESS_RECENT_H} h)")
        return "held"
    if action in ("submit", "resubmit"):
        m = mode(pr)
        # GitHub computes refs/pull/<n>/merge only when the PR itself is read (a listing does not). The bench rolls
        # that merge (what CI tests) when it is this head's; unread, #3170 sat queued 16 min with none and was
        # rolled as its bare head, red on a check main had just added. Reading it now has the merge ready.
        if hasattr(gh, "touch_merge"):
            gh.touch_merge(n)
        bench.submit(n, sha, m)
        gh.post(sha, state, desc)
        log(f"#{n} {sha[:12]}: {action}{' (regress)' if m else ''} -> pending")
    elif action == "post":
        gh.post(sha, state, desc)
        log(f"#{n} {sha[:12]}: {state} posted ({desc}); {gh.rerun_gate(sha)}; {report(n, status)}")
    else:
        log(f"#{n} {sha[:12]}: {action} (status {current}, bench {(status or {}).get('state')})")
    return action


def main():
    prs_on = os.environ.get("PR_DYNAMIC_CONTROLLER") == "on"
    gate_on = os.environ.get("RELEASE_GATE_CONTROLLER") == "on"
    if not prs_on and not gate_on:
        print("pr-dynamic and release-gate controllers are off (repo variables PR_DYNAMIC_CONTROLLER, RELEASE_GATE_CONTROLLER)")
        return 0
    repo = os.environ["GITHUB_REPOSITORY"]
    gh = GitHub(repo, os.environ["GITHUB_TOKEN"])
    bad = 0
    if gate_on:
        bench = Bench(os.environ["PR_BENCH_SSH_HOST"], os.environ["PR_DYNAMIC_SSH_KEY"], os.environ["PR_BENCH_KNOWN_HOSTS"])
        try:
            release_gate_pass(gh, bench, dt.datetime.now(dt.timezone.utc))
        except Exception as e:
            bad += 1
            print(f"release gate: {type(e).__name__}: {e}")
        finally:
            bench.close()
    if not prs_on:
        return 1 if bad else 0
    # Every run sweeps every eligible PR, not only the one whose event fired it: a result the bench finished
    # just after a scheduled pass otherwise waited for the next one (GitHub starts those 5-10 min late),
    # 2026-11-09 #3084: done on the bench 01:07, still pending at 01:17 while event runs handled other PRs.
    prs = [p for p in gh.open_prs() if eligible(p, repo)]
    if not prs:
        print("no eligible PR")
        return 1 if bad else 0
    bench = Bench(os.environ["PR_BENCH_SSH_HOST"], os.environ["PR_DYNAMIC_SSH_KEY"], os.environ["PR_BENCH_KNOWN_HOSTS"])
    try:
        now = dt.datetime.now(dt.timezone.utc)
        states = {}
        for pr in prs:
            try:
                states[pr["head"]["sha"]] = gh.dynamic_state(pr["head"]["sha"])
            except Exception as e:
                bad += 1
                print(f"#{pr['number']}: status unreadable: {type(e).__name__}: {e}")
        room = regress_room(prs, states)
        # First come, first served: the PR that has waited longest gets a freed slot first. Newest-first starved
        # a PR that stopped moving (#3162, 2026-11-09, behind three newer PRs for 20 min).
        for pr in sorted(prs, key=lambda p: p.get("updated_at") or ""):
            sha = pr["head"]["sha"]
            if sha not in states:
                continue
            try:
                fresh = states[sha] is None and mode(pr) == "regress" and room > 0
                allowed = may_submit(pr, now, room, gh.committed_at(sha) if fresh else None)
                action = handle(pr, gh, bench, now, current=states[sha], allowed=allowed)
                if action == "submit" and states[sha] is None and mode(pr) == "regress":
                    room -= 1
            except Exception as e:  # one PR's failure must not stop the others
                bad += 1
                print(f"#{pr['number']}: {type(e).__name__}: {e}")
    finally:
        bench.close()
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
