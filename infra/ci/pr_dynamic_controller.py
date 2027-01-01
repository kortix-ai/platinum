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
Off unless PR_DYNAMIC_CONTROLLER is "on" (repo variable). Since 2026-12-06 it is off: the load lane gates
prod, not main (owner), and test_lanes.py pr_verdict no longer reads `Benchmaxxer / dynamic`, so a PR's
lane run is information only. The release gate and the release train below are switched separately.

The same controller drives the bench's RELEASE gate on staging's head (RELEASE_GATE_CONTROLLER = "on"): bench
verbs gate-submit <sha40> / gate-status <sha40>, status context `preprod-gate`, the prod-promotion authority
(infra/scripts/require-release-proof.sh). It posts a verdict only when the result names that exact commit, and
an infra error is re-submitted, never posted as a final `error`.

It also runs the release train (RELEASE_TRAIN_CONTROLLER = "on"; see release_train_pass): on each scheduled
pass, at most one of promote prod, roll the Production hosts, promote staging, each by a workflow_dispatch of
the workflow that already does it, and only when that workflow's own proof holds. It never touches the bench.
"""
import base64
import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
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


# A regress head is submitted when its commit is under 48 h old (an idle PR is submitted once it is pushed or its
# branch updated); a feature is always submitted. The head commit's date, not the PR's updated_at: a label, a
# comment or our own report refresh moves updated_at on a PR nobody pushed.
#
# No cap on regress heads in flight (2026-11-16). It held at most 5, then 15, for the release gate, a job the bench
# worker has since taken (gates and PR runs take turns, features before regress heads). What it still did was hide
# PRs from the queue. The worker's place in line is its first sight of a PR, so a held PR lost its arrival time,
# and was released in updated_at order (a label or comment moved it). People queued held fixes by hand: #3334,
# #3299, #3326, #3328, #3331, #3336 (11-13), #3194 (11-09). On 11-16 #3486, #3488, #3489 and #3493 sat held while
# 39 heads were queued. The 48 h head-commit window and the unlabeled feat/perf rule still bound a burst.
REGRESS_RECENT_H = 48


class MemoBench:
    """The bench with status() read once per pass, however often the pass asks about a head."""

    def __init__(self, bench):
        self._bench, self._status = bench, {}

    def status(self, sha):
        if sha not in self._status:
            self._status[sha] = self._bench.status(sha)
        return self._status[sha]

    def __getattr__(self, name):
        return getattr(self._bench, name)


# Break glass (owner 2026-11-14, after Allen's feature PRs sat 12 h in the bench queue): a PR labelled
# bench-priority is queued with `prio`, and the bench worker runs those heads before every other PR head (release
# gates keep their turn). It skips the regress cap and the 48 h window, and a head already queued is marked in
# place when the label comes later. The label needs write access and shows on the PR: that is the bound.
PRIORITY_LABEL = "bench-priority"


def prio(pr):
    return PRIORITY_LABEL in {l["name"] for l in pr.get("labels", [])}


def may_submit(pr, now, committed_at=None):
    """committed_at: the head commit's committer date (ISO), read only for a new regress head."""
    if mode(pr) != "regress" or prio(pr):
        return True
    at = parse_at(committed_at)
    return at is not None and (now - at).total_seconds() <= REGRESS_RECENT_H * 3600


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


# A head whose success was posted this recently is checked for a stale gate on each pass (two reads per head);
# older ones are left alone, so a pass costs nothing extra for the PRs that settled long ago.
STALE_GATE_WINDOW_MIN = 45


def stale_gate(job, posted_at):
    """The gate job failed before the head's success was posted, so it read the head as not yet passed.
    Posting the verdict and rerunning the gate are two calls in one pass ("post"); when the rerun never happens,
    every later pass finds the status final and leaves the head "settled" for ever, its gate red after a bench
    pass. 2026-11-23 #3720: the pass that posted success at 18:08 died on RemoteDisconnected before the rerun;
    the PR sat green on the bench, red on its gate, unmergeable, 25 min and counting. One rerun per posted
    status: the rerun completes after posted_at, and a failure it reads then is a real one."""
    if job.get("status") != "completed" or job.get("conclusion") != "failure":
        return False
    done, at = parse_at(job.get("completed_at")), (posted_at if isinstance(posted_at, dt.datetime) else parse_at(posted_at))
    return done is not None and at is not None and done < at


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
        if mine and context == CONTEXT:  # when it was posted, for rerun_stale_gate (no extra call)
            self.__dict__.setdefault("posted_at", {})[sha] = mine[0].get("updated_at") or mine[0].get("created_at")
        return mine[0]["state"] if mine else None  # newest first

    def deploy_ok(self, sha, branch):
        """The newest deploy-cp run of `sha` on `branch` succeeded: the gate needs that commit deployed there."""
        st, runs = self.call("GET", f"/repos/{self.repo}/actions/workflows/deploy-cp.yml/runs?head_sha={sha}&branch={branch}&per_page=5")
        r = (runs or {}).get("workflow_runs") or [] if st == 200 else []
        return bool(r) and r[0].get("status") == "completed" and r[0].get("conclusion") == "success"

    def branch_head(self, branch):
        st, ref = self.call("GET", f"/repos/{self.repo}/git/ref/heads/{branch}")
        return ref["object"]["sha"] if st == 200 and ref else None

    def recent_commits(self, branch, n):
        """The newest `n` commit shas reachable from `branch`, newest first ([] when unreadable)."""
        st, cs = self.call("GET", f"/repos/{self.repo}/commits?sha={urllib.parse.quote(branch)}&per_page={int(n)}")
        return [c.get("sha") for c in cs if isinstance(c, dict) and c.get("sha")] if st == 200 and isinstance(cs, list) else []

    def post(self, sha, state, description, target=None, context=CONTEXT):
        body = {"state": state, "context": context, "description": description[:139]}
        if target:
            body["target_url"] = target
        st, _ = self.call("POST", f"/repos/{self.repo}/statuses/{sha}", body)
        return st == 201

    # The release train's reads and its one write. A read that fails raises: an empty answer would read as
    # "nothing in flight" or "no change", and the train must never act on a question it could not ask.
    def runs(self, workflow, **query):
        """Runs of `workflow`, newest first, filtered by GitHub (branch, event, status, head_sha, per_page)."""
        qs = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
        st, r = self.call("GET", f"/repos/{self.repo}/actions/workflows/{workflow}/runs?{qs}")
        if st != 200:
            raise RuntimeError(f"cannot list {workflow} runs (HTTP {st})")
        return sorted((r or {}).get("workflow_runs") or [], key=lambda x: x.get("id", 0), reverse=True)

    def deploy_succeeded(self, sha, branch):
        """Some deploy-cp run of `sha` on `branch` succeeded: require-release-proof.sh's test (any run, not only
        the newest, so a later failed re-dispatch does not hide the green one the proof accepts)."""
        return any(r.get("status") == "completed" and r.get("conclusion") == "success"
                   for r in self.runs("deploy-cp.yml", branch=branch, head_sha=sha, per_page=20))

    def compare(self, base, head):
        """(status, files, complete) of base...head. status: ahead (base is an ancestor of head), identical, behind
        (head is an ancestor of base) or diverged. files: every changed path, a rename's old path too. complete:
        False when GitHub listed its maximum (COMPARE_FILES_CAP entries), so more may be hidden."""
        st, c = self.call("GET", f"/repos/{self.repo}/compare/{base}...{head}")
        if st != 200 or not isinstance(c, dict):
            raise RuntimeError(f"cannot compare {base[:12]}...{head[:12]} (HTTP {st})")
        entries = c.get("files") or []
        files = [p for f in entries for p in (f.get("filename"), f.get("previous_filename")) if p]
        return c.get("status"), files, len(entries) < COMPARE_FILES_CAP

    def file_at(self, path, ref):
        """The text of `path` at commit `ref`, or None when unreadable."""
        st, c = self.call("GET", f"/repos/{self.repo}/contents/{path}?ref={ref}")
        if st != 200 or not isinstance(c, dict) or c.get("encoding") != "base64":
            return None
        return base64.b64decode(c.get("content") or "").decode("utf-8", "replace")

    def run_jobs(self, run_id):
        st, j = self.call("GET", f"/repos/{self.repo}/actions/runs/{int(run_id)}/jobs?per_page=100")
        if st != 200:
            raise RuntimeError(f"cannot read the jobs of run {run_id} (HTTP {st})")
        return (j or {}).get("jobs") or []

    def dispatch(self, workflow, ref, inputs):
        """workflow_dispatch `workflow` on `ref`. A GITHUB_TOKEN push starts no workflow; its dispatch does."""
        st, _ = self.call("POST", f"/repos/{self.repo}/actions/workflows/{workflow}/dispatches",
                          {"ref": ref, "inputs": inputs})
        return st in (200, 204)

    def rerun_stale_gate(self, sha, posted_at):
        """Rerun the head's gate when it concluded failure BEFORE the success it must read was posted (see
        stale_gate). None when there is nothing to do, else what was done."""
        st, runs = self.call("GET", f"/repos/{self.repo}/actions/workflows/tests.yml/runs?head_sha={sha}&per_page=20")
        if st != 200 or not runs or not runs.get("workflow_runs"):
            return None
        run, _ = gate_run(runs["workflow_runs"])
        if run is None:
            return None
        st, jobs = self.call("GET", f"/repos/{self.repo}/actions/runs/{run['id']}/jobs?per_page=100")
        gate = [j for j in (jobs or {}).get("jobs", []) if j.get("name") == "gate"] if st == 200 else []
        if not gate or not stale_gate(gate[0], posted_at):
            return None
        st, _ = self.call("POST", f"/repos/{self.repo}/actions/jobs/{gate[0]['id']}/rerun")
        return "stale gate rerun" if st == 201 else f"stale gate rerun refused (HTTP {st})"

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

    def submit(self, pr, sha, mode="", prio=False):
        return self.run("submit", str(int(pr)), sha, *(["regress"] if mode == "regress" else []),
                        *(["prio"] if prio is True else []))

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


# How many of staging's newest commits a pass reads back for a gate verdict that never reached GitHub.
GATE_RELAY_BACK = 10


def relay_superseded_gates(gh, bench, head, now, log=print):
    """Post the bench's final verdict for an earlier staging head whose preprod-gate is still pending. The pass
    gates and relays only staging's current head, so a gate that finished after staging moved on stayed pending
    on GitHub for ever: 2026-11-17 59ed6503b passed at 17:18 while staging had moved to a87bafd9f at 17:06 (and
    51802d638 the same way at 07:56), so require-release-proof refused a commit the bench had proved, and the
    lane ran another 18-minute gate. A verdict names its commit (decide_gate posts only a result for this exact
    sha), so posting it there is the truth. Never submits: only the current head is gated."""
    for sha in gh.recent_commits(GATE_BRANCH, GATE_RELAY_BACK):
        if sha == head or not is_sha40(sha) or gh.dynamic_state(sha, GATE_CONTEXT) != "pending":
            continue
        action, state, desc, target = decide_gate("pending", bench.gate_status(sha), sha, now)
        if action == "post":
            gh.post(sha, state, desc, target=target, context=GATE_CONTEXT)
            log(f"release gate {sha[:12]} (superseded head): {state} posted ({desc})")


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
    try:
        relay_superseded_gates(gh, bench, sha, now, log=log)
    except Exception as e:  # the head's gate above is what matters; a failed look back waits for the next pass
        log(f"release gate: superseded heads not read ({e})")


# ------------------------------------------------------------------ the release train (main -> staging -> prod)
# On 2026-11-12 the owner's laptop, which ran the promotions and the Production host roll as bash scripts,
# filled its disk at 18:10 and lost its link: nothing could be promoted or rolled, while the PR lane runs and
# the release gate went on from here. The train dispatches the same workflows the laptop did; each keeps its
# own checks (promote-prod.yml still runs require-release-proof.sh). One action per pass, the first that applies:
#   1. promote prod     staging's head S has preprod-gate success and a green staging deploy, prod P is an
#                       ancestor of S, P..S changes no release workflow, no promote-prod run is in flight
#   2. roll the hosts   P's prod deploy is green, P differs from the last successful Production roll H, H..P
#                       changes a deploy-hosts path, Development rolled that host code, and no deploy-hosts or
#                       promote-prod run is in flight
#   3. promote staging  main's head M has a green Development deploy, S is an ancestor of M, S's gate is not
#                       running, no promote-staging run is in flight
# A dispatch that ended other than success from the same head is not repeated (failed_from): the owner looks.
TRAIN_EVENTS = ("schedule", "workflow_dispatch")  # never a pull_request_target pass: the train moves on its tick
# The owner promotes changes to the release workflows by hand (2026-11-12).
TRAIN_GUARDED = (".github/workflows/promote-prod.yml", ".github/workflows/promote-staging.yml",
                 ".github/workflows/deploy-web.yml", ".github/workflows/deploy-cp.yml")
HOSTS_WORKFLOW = "deploy-hosts.yml"
COMPARE_FILES_CAP = 300  # GitHub's compare lists at most 300 files
# release_gate_pass submits staging's head on its first pass after that head's staging deploy is green, and
# GitHub starts scheduled passes 5-10 min late: a head with no gate status this long after its deploy ended is
# not about to be gated.
GATE_SETTLE_MIN = 30


def is_sha40(s):
    return isinstance(s, str) and len(s) == 40 and all(c in "0123456789abcdef" for c in s)


def in_flight(runs):
    """Runs not completed: queued, in_progress, waiting (an environment approval), pending or requested."""
    return [r for r in runs if r.get("status") != "completed"]


def failed_from(runs, branch, head):
    """The newest run dispatched on `branch` while it stood at `head`, when it ended other than success. The same
    dispatch from the same state would fail the same way, or ask again for an approval someone declined, every
    5 min. It is held until the branch moves (the owner promotes or rolls by hand)."""
    mine = [r for r in runs if r.get("head_branch") == branch and r.get("head_sha") == head]
    if not mine:
        return None
    last = max(mine, key=lambda r: r.get("id", 0))
    return last if last.get("status") == "completed" and last.get("conclusion") != "success" else None


def describe(run):
    return f"run {run.get('id')} ({run.get('head_branch')}, {run.get('status')}/{run.get('conclusion')})"


def glob_regex(pattern):
    """A GitHub Actions paths filter pattern as a regex. ** is any characters and **/ zero or more directories,
    * any characters but /, ? zero or one of the preceding character, + one or more of it, [..] a class."""
    out, i = [], 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif c == "*":
            out.append("[^/]*")
            i += 1
        elif c in "?+" and out:
            out[-1] = f"(?:{out[-1]}){c}"
            i += 1
        elif c == "[" and "]" in pattern[i + 2:]:
            j = pattern.index("]", i + 2)
            out.append("[" + pattern[i + 1:j].replace("\\", "\\\\") + "]")
            i = j + 1
        else:
            out.append(re.escape(c))
            i += 1
    return re.compile("".join(out))


def paths_match(patterns, path):
    """GitHub's paths filter: patterns in order, a later `!pattern` excluding what an earlier one included."""
    hit = False
    for p in patterns:
        neg = p.startswith("!")
        if glob_regex(p[1:] if neg else p).fullmatch(path):
            hit = not neg
    return hit


def _yaml_scalar(s):
    s = s.strip()
    if s[:1] in ("'", '"') and s[0] in s[1:]:
        return s[1:s.index(s[0], 1)]
    return re.split(r"\s+#", s, maxsplit=1)[0].strip()


def push_paths(text):
    """on.push.paths of a workflow, in order, or [] when it has none. A reader for the block style the workflows
    use (comments, quotes, a flow list); infra/scripts/host-roll-superseded.sh reads the same list."""
    keys, path, out = ("on", "push", "paths"), [], []
    for raw in text.splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        ind = len(raw) - len(raw.lstrip(" "))
        if len(path) == len(keys) and ind >= path[-1]:  # inside on.push.paths (YAML allows `- x` at its indent)
            if s.startswith("- "):
                out.append(_yaml_scalar(s[2:]))
                continue
            if ind > path[-1]:
                continue
        while path and ind <= path[-1]:
            path.pop()
        if out:
            break  # left the list
        key, _, rest = s.partition(":")
        if _yaml_scalar(key) == keys[len(path)] and (path or ind == 0):
            rest = re.split(r"\s+#", rest, maxsplit=1)[0].strip()
            if len(path) == len(keys) - 1 and rest.startswith("[") and rest.endswith("]"):
                return [_yaml_scalar(x) for x in rest[1:-1].split(",") if x.strip()]
            path.append(ind)
    return out


def gate_holds_staging(gate, deploys, now):
    """Why staging may not move while the newest preprod-gate status on its head is `gate` (None: missing), or
    None when it may. deploys: the head's staging deploy-cp runs, read only when the status is missing.
    - pending: the gate runs on that head; a promotion would deploy another commit under it.
    - success, failure (or a hand-posted error): settled.
    - missing: release_gate_pass submits a head once its staging deploy is green, so a missing status becomes
      pending soon after that deploy ends. Hold while the head's newest staging deploy runs and for
      GATE_SETTLE_MIN after it ended (green or red; a red one may be rerun). After that nothing is about to gate
      it (the gate controller is off, or the deploy was red, which it never gates): missing is not pending. No
      staging deploy run of the head at all is an anomaly the train does not guess about: hold."""
    if gate == "pending":
        return "preprod-gate is pending (the gate runs on it)"
    if gate is not None:
        return None
    if not deploys:
        return "no preprod-gate and no staging deploy-cp run of it: cannot tell whether a gate will run"
    newest = max(deploys, key=lambda r: r.get("id", 0))
    if newest.get("status") != "completed":
        return "no preprod-gate yet and its staging deploy is still running (the gate is submitted once it is green)"
    ended = parse_at(newest.get("updated_at"))
    if ended is None:
        return "no preprod-gate yet and its staging deploy has no end time"
    age = (now - ended).total_seconds() / 60
    if age < GATE_SETTLE_MIN:
        return (f"no preprod-gate yet, its staging deploy ended {age:.0f} min ago "
                f"(under {GATE_SETTLE_MIN}: the gate controller may still submit it)")
    return None


def promote_prod_rule(gh, s, p):
    """Rule 1. Returns (dispatch, why): dispatch is (workflow, ref, inputs) when it acts, else None."""
    if s == p:
        return None, f"prod is staging's head ({s[:12]}): nothing to promote"
    gate = gh.dynamic_state(s, GATE_CONTEXT)
    if gate != "success":
        return None, f"staging {s[:12]}: preprod-gate is {gate or 'missing'}, not success"
    status, files, complete = gh.compare(p, s)
    if status != "ahead":
        return None, f"prod {p[:12]} is not an ancestor of staging {s[:12]} (compare: {status})"
    if not gh.deploy_succeeded(s, GATE_BRANCH):
        return None, f"staging {s[:12]}: no successful staging deploy-cp run"
    touched = sorted(set(files) & set(TRAIN_GUARDED))
    if touched:
        return None, f"workflow change in range: the owner promotes it ({p[:12]}..{s[:12]} changes {', '.join(touched)})"
    if not complete:
        return None, (f"{p[:12]}..{s[:12]} lists GitHub's maximum of {COMPARE_FILES_CAP} files, so a workflow "
                      "change cannot be ruled out: the owner promotes it")
    runs = gh.runs("promote-prod.yml", per_page=20)
    busy = in_flight(runs)
    if busy:
        return None, f"promote-prod {describe(busy[0])} is in flight"
    failed = failed_from(runs, "prod", p)
    if failed:
        return None, f"promote-prod {describe(failed)} from prod {p[:12]} did not succeed: the owner looks before another try"
    return (("promote-prod.yml", "prod", {"sha": s}),
            f"prod {p[:12]} -> staging {s[:12]} (preprod-gate success, staging deploy green)")


def dev_rolled(gh, p, patterns, scan=5):
    """The commit of a successful Development roll that deployed P's host code, or None: a commit that contains
    P (P's host code and maybe newer), or one P contains with no deploy-hosts path changed since (the same host
    code; P is often past main's last host change, and no later Development roll need ever contain it). A push
    run whose freshness job found it superseded skipped `roll` and still concluded success: it proves nothing."""
    for r in gh.runs(HOSTS_WORKFLOW, branch="main", status="success", per_page=scan):
        d = r.get("head_sha")
        if not is_sha40(d):
            continue
        status, files, complete = gh.compare(d, p)
        if status == "ahead":  # d is an ancestor of p: the same host code only if nothing host-side changed since
            if not complete or any(paths_match(patterns, f) for f in files):
                continue
        elif status not in ("behind", "identical"):
            continue
        if any(j.get("name") == "roll" and j.get("conclusion") == "success" for j in gh.run_jobs(r["id"])):
            return d
    return None


def host_roll_rule(gh, p):
    """Rule 2: roll the Production hosts once prod carries host code they do not run yet."""
    if not gh.deploy_succeeded(p, "prod"):
        return None, f"prod {p[:12]}: no successful prod deploy-cp run yet"
    last = gh.runs(HOSTS_WORKFLOW, branch="prod", event="workflow_dispatch", status="success", per_page=1)
    h = last[0].get("head_sha") if last else None
    if not is_sha40(h):
        return None, "no successful Production deploy-hosts run to measure from: the owner rolls the first"
    if h == p:
        return None, f"Production hosts last rolled prod's head ({p[:12]}): nothing to roll"
    patterns = push_paths(gh.file_at(".github/workflows/" + HOSTS_WORKFLOW, p) or "")
    if not patterns:
        return None, f"cannot read deploy-hosts.yml on.push.paths at {p[:12]}: not rolled"
    status, files, complete = gh.compare(h, p)
    if status != "ahead":
        return None, f"last Production roll {h[:12]} is not an ancestor of prod {p[:12]} (compare: {status})"
    host = [f for f in files if paths_match(patterns, f)]
    if not host:
        if not complete:
            return None, (f"{h[:12]}..{p[:12]} lists GitHub's maximum of {COMPARE_FILES_CAP} files and none is a "
                          "host path: cannot tell, the owner rolls it")
        return None, f"{h[:12]}..{p[:12]} changes no deploy-hosts path: no roll"
    # deploy-hosts on ref prod rolls prod's head when its run starts; while a promotion runs, that head can move
    # to a commit whose Production deploy has not passed.
    busy = in_flight(gh.runs("promote-prod.yml", per_page=20))
    if busy:
        return None, f"promote-prod {describe(busy[0])} is in flight: prod's head can move under a roll"
    # Its concurrency group (deploy-hosts-Production) cancels a pending run when another is queued.
    busy = in_flight(gh.runs(HOSTS_WORKFLOW, per_page=100))
    if busy:
        return None, f"deploy-hosts {describe(busy[0])} is in flight: a second one would cancel a pending roll"
    failed = failed_from(gh.runs(HOSTS_WORKFLOW, branch="prod", head_sha=p, per_page=10), "prod", p)
    if failed:
        return None, f"deploy-hosts {describe(failed)} on prod {p[:12]} did not succeed: the owner looks before another roll"
    d = dev_rolled(gh, p, patterns)
    if d is None:
        return None, f"Development has not rolled prod {p[:12]}'s host code yet ({host[0]} changed since {h[:12]})"
    return (("deploy-hosts.yml", "prod", {"environment": "Production", "hosts": ""}),
            f"{h[:12]}..{p[:12]} changes {len(host)} host path(s) ({host[0]}); Development rolled it at {d[:12]}")


def promote_staging_rule(gh, m, s, now):
    """Rule 3: move staging to main's head once Development deployed it and staging's gate is not running."""
    if m == s:
        return None, f"staging is main's head ({m[:12]}): nothing to promote"
    status, _, _ = gh.compare(s, m)
    if status != "ahead":
        return None, f"staging {s[:12]} is not an ancestor of main {m[:12]} (compare: {status})"
    if not gh.deploy_succeeded(m, "main"):
        return None, f"main {m[:12]}: no successful Development deploy-cp run yet"
    gate = gh.dynamic_state(s, GATE_CONTEXT)
    deploys = gh.runs("deploy-cp.yml", branch=GATE_BRANCH, head_sha=s, per_page=5) if gate is None else []
    held = gate_holds_staging(gate, deploys, now)
    if held:
        return None, f"staging {s[:12]}: {held}"
    runs = gh.runs("promote-staging.yml", per_page=20)
    busy = in_flight(runs)
    if busy:
        return None, f"promote-staging {describe(busy[0])} is in flight"
    failed = failed_from(runs, "main", m)
    if failed:
        return None, f"promote-staging {describe(failed)} from main {m[:12]} did not succeed: the owner looks before another try"
    return (("promote-staging.yml", "main", {"sha": m}),
            f"staging {s[:12]} -> main {m[:12]} (Development deploy green, staging preprod-gate {gate or 'missing'})")


def release_train_pass(gh, now, log=print):
    """One pass: every rule logs one line, and at most one dispatch. Returns the rule that dispatched, or None."""
    heads = {b: gh.branch_head(b) for b in ("main", GATE_BRANCH, "prod")}
    bad = [b for b, sha in heads.items() if not is_sha40(sha)]
    if bad:
        log(f"release train: no usable {', '.join(bad)} head: nothing promoted or rolled")
        return None
    m, s, p = heads["main"], heads[GATE_BRANCH], heads["prod"]
    rules = (("promote prod", lambda: promote_prod_rule(gh, s, p)),
             ("roll Production hosts", lambda: host_roll_rule(gh, p)),
             ("promote staging", lambda: promote_staging_rule(gh, m, s, now)))
    for i, (name, rule) in enumerate(rules):
        action, why = rule()
        if action is None:
            log(f"release train: {name}: no, {why}")
            continue
        workflow, ref, inputs = action
        args = " ".join(f"{k}={v}" for k, v in inputs.items())
        if not gh.dispatch(workflow, ref, inputs):
            raise RuntimeError(f"{name}: dispatch of {workflow} on {ref} ({args}) refused; {why}")
        log(f"release train: {name}: dispatched {workflow} on {ref} ({args}): {why}")
        later = [n for n, _ in rules[i + 1:]]
        if later:
            log(f"release train: {', '.join(later)}: next pass (one action per pass)")
        return name
    return None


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
    submission (a regress head over REGRESS_RECENT_H old); a head already in flight is always followed. Returns
    the action."""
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
        log(f"#{n} {sha[:12]}: held (regress: head commit over {REGRESS_RECENT_H} h old)")
        return "held"
    if action in ("submit", "resubmit"):
        m = mode(pr)
        # GitHub computes refs/pull/<n>/merge only when the PR itself is read (a listing does not). The bench rolls
        # that merge (what CI tests) when it is this head's; unread, #3170 sat queued 16 min with none and was
        # rolled as its bare head, red on a check main had just added. Reading it now has the merge ready.
        if hasattr(gh, "touch_merge"):
            gh.touch_merge(n)
        if prio(pr):
            bench.submit(n, sha, m, prio=True)
        else:
            bench.submit(n, sha, m)
        gh.post(sha, state, desc)
        log(f"#{n} {sha[:12]}: {action}{' (regress)' if m else ''}{' (bench-priority)' if prio(pr) else ''} -> pending")
    elif action == "post":
        gh.post(sha, state, desc)
        log(f"#{n} {sha[:12]}: {state} posted ({desc}); {gh.rerun_gate(sha)}; {report(n, status)}")
    elif action == "wait" and prio(pr) and (status or {}).get("state") == "queued":
        # Labelled after it was queued: the bridge adds `prio` in place (idempotent), so the worker runs it next.
        bench.submit(n, sha, mode(pr) or "", prio=True)
        log(f"#{n} {sha[:12]}: queued; bench-priority marked on the bench")
    else:
        note = None
        if action == "settled" and current == "success" and hasattr(gh, "rerun_stale_gate"):
            at = parse_at((getattr(gh, "posted_at", None) or {}).get(sha))
            if at is not None and (now - at).total_seconds() <= STALE_GATE_WINDOW_MIN * 60:
                note = gh.rerun_stale_gate(sha, at)
        log(f"#{n} {sha[:12]}: {action} (status {current}, bench {(status or {}).get('state')})" + (f"; {note}" if note else ""))
    return action


def main():
    prs_on = os.environ.get("PR_DYNAMIC_CONTROLLER") == "on"
    gate_on = os.environ.get("RELEASE_GATE_CONTROLLER") == "on"
    train_on = os.environ.get("RELEASE_TRAIN_CONTROLLER") == "on"
    if not prs_on and not gate_on and not train_on:
        print("pr-dynamic, release-gate and release-train controllers are off "
              "(repo variables PR_DYNAMIC_CONTROLLER, RELEASE_GATE_CONTROLLER, RELEASE_TRAIN_CONTROLLER)")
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
    # After the gate pass, so the train reads the gate status this pass may just have posted.
    if train_on:
        event = os.environ.get("GITHUB_EVENT_NAME", "")
        if event in TRAIN_EVENTS:
            try:
                release_train_pass(gh, dt.datetime.now(dt.timezone.utc))
            except Exception as e:
                bad += 1
                print(f"release train: {type(e).__name__}: {e}")
        else:
            print(f"release train: runs on the schedule or a dispatch, not on {event or 'an unnamed event'}")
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
        bench = MemoBench(bench)
        # Oldest PR first: within one pass the bench stamps each new head as it arrives, and the worker's place in
        # line for a PR it has not seen is that stamp, so heads found in the same pass keep the PRs' own order.
        for pr in sorted(prs, key=lambda p: p.get("number") or 0):
            sha = pr["head"]["sha"]
            if sha not in states:
                continue
            try:
                fresh = states[sha] is None and mode(pr) == "regress" and not prio(pr)
                allowed = may_submit(pr, now, gh.committed_at(sha) if fresh else None)
                handle(pr, gh, bench, now, current=states[sha], allowed=allowed)
            except Exception as e:  # one PR's failure must not stop the others
                bad += 1
                print(f"#{pr['number']}: {type(e).__name__}: {e}")
    finally:
        bench.close()
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
