#!/usr/bin/env python3
"""pr-dynamic.py: a feature PR's dynamic tests run on the load lane, on the PR's own head, before merge.

The release gate (preprod-gate.sh) runs every feature's dynamic test, but after merge: a feature that
fails there has already landed on main. This runs it before. For each open, non-draft, same-repository
PR labelled `feature` and `ready-for-test` whose head has no settled `Benchmaxxer / dynamic` status:

  1. read the giga checks its evidence names (evidence/<pr>-*.json at the head; none -> failure)
  2. wait for the lane: a pending release gate goes first (staging is shipped work), then any holder
  3. roll the lane to the head (lane-roll.sh <sha> --proof: the light correctness suite and the CH
     resume round under the roll's own lane lock), then, inside the same hold, run the named checks at
     prod's database round trip (the gate's 7 ms netem on the lane CP's loopback, 14 ms RTT)
  4. post `Benchmaxxer / dynamic` on the head: success only when the roll, its proof and every named
     check passed; the description names each check and what it measured
  5. re-run the PR's `gate` job (tests.yml), whose verdict requires that status for a feature PR, and
     refresh the PR report with the result (pr_report.py --pr-dynamic)

A new push is a new head: it runs again. One PR at a time; the lane is shared with the release gate.

  python3 pr-dynamic.py            # loop (the watcher)
  python3 pr-dynamic.py --once     # one pass
  python3 pr-dynamic.py --pr 3084  # that PR now, whatever its status
"""
import argparse, calendar, json, os, re, shlex, subprocess, sys, time

GH_REPO = "kortix-ai/platinum"
CONTEXT = "Benchmaxxer / dynamic"
HERE = os.path.dirname(os.path.abspath(__file__))
AUTO = os.path.dirname(HERE)
REPO = subprocess.run(["git", "-C", HERE, "rev-parse", "--show-toplevel"], capture_output=True, text=True).stdout.strip()
MAIN = os.environ.get("PT_MAIN_REPO", "/Users/vukasinkubet/dev/platinum-dev")
REPORT_TREE = os.path.join(MAIN, ".worktrees", "report-gate")
STATE = os.environ.get("PT_PR_DYNAMIC_DIR", "/Users/vukasinkubet/.claude/jobs/5c9c16f5/tmp/pr-dynamic")
GATED = os.environ.get("PT_STAGING_GATED", "/Users/vukasinkubet/.claude/jobs/5c9c16f5/tmp/staging-gated.txt")
BENCH = ["ssh", "-i", os.path.expanduser("~/.ssh/pt_bench_ed25519"), "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "root@78.232.61.137"]
GIGA_ID = re.compile(r"verify/giga/checks_[\w-]+\.py::([\w.:-]+)")
HEX = re.compile(r"[0-9a-f]{40}")
PENDING_STALE_S = 3 * 3600
USER_AGENT = "platinum-pr-dynamic/1.0 (+https://github.com/kortix-ai/platinum)"
ERROR_RETRY_S = 20 * 60      # an `error` (the runner or the infrastructure failed, not the PR) is tried again
ORPHAN_GRACE_S = 5 * 60      # a `pending` no live run of this runner owns is a run that died
# A roll that failed before it reached the lane, for a reason that is the network's or this machine's:
# never the PR's failure. 2026-11-08 15:34 this machine went offline mid-upload and #3097's run ended
# as a failure it could not even post.
INFRA_MARKERS = ("Network is unreachable", "lost connection", "Connection timed out", "Connection reset",
                 "Can't assign requested address", "Could not resolve", "failed to connect to the docker API",
                 "kex_exchange_identification", "Broken pipe", "Connection refused")


def log(*a):
    print(time.strftime("%H:%M:%S", time.gmtime()), *a, flush=True)


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def gh_json(*args):
    r = run(["gh", *args])
    if r.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args[:3])}: {r.stderr.strip()[:200]}")
    return json.loads(r.stdout or "null")


def bench(script, stdin=None, timeout=None):
    return subprocess.run(BENCH + [script], input=stdin, capture_output=True, text=True, timeout=timeout)


def status_of(sha):
    """The newest `Benchmaxxer / dynamic` status on this commit: (state, description, created_at) or None."""
    rows = gh_json("api", f"repos/{GH_REPO}/commits/{sha}/statuses?per_page=100")
    mine = [r for r in rows or [] if r.get("context") == CONTEXT]
    if not mine:
        return None
    r = max(mine, key=lambda r: r.get("created_at") or "")
    return r.get("state"), r.get("description") or "", r.get("created_at") or ""


def post_status(sha, state, description, url=""):
    args = ["api", f"repos/{GH_REPO}/statuses/{sha}", "-f", f"state={state}", "-f", f"context={CONTEXT}",
            "-f", f"description={description[:139]}"]
    if url:
        args += ["-f", f"target_url={url}"]
    for _ in range(5):
        if run(["gh", *args]).returncode == 0:
            log(f"status {CONTEXT}={state} on {sha[:9]}: {description[:100]}")
            return True
        time.sleep(15)
    log(f"STATUS NOT POSTED on {sha[:9]} ({state})")
    return False


def candidates(only=None):
    prs = gh_json("pr", "list", "-R", GH_REPO, "--state", "open", "--label", "feature", "--limit", "50",
                  "--json", "number,title,headRefOid,isDraft,labels,headRepositoryOwner,url")
    if only is not None:
        return [p for p in prs or [] if p["number"] == only]
    return [p for p in prs or [] if eligible(p)]


def eligible(p):
    """An open PR whose head this runner tests: labelled feature and ready-for-test, not a draft, and from
    this repository (a fork's code never runs on the lane)."""
    labels = {l.get("name") for l in p.get("labels") or [] if isinstance(l, dict)}
    return (not p.get("isDraft") and {"feature", "ready-for-test"} <= labels
            and (p.get("headRepositoryOwner") or {}).get("login") == GH_REPO.split("/")[0])


def needs_run(sha):
    return should_run(status_of(sha), time.time(), inflight_alive(sha))


def inflight_path(sha):
    return os.path.join(STATE, "inflight", sha[:12])


def inflight_alive(sha):
    """True while a live process of this runner owns the head's run (run_pr writes its pid)."""
    try:
        pid = int(open(inflight_path(sha)).read().strip())
        os.kill(pid, 0)
        return True
    except (OSError, ValueError):
        return False


def should_run(st, now, alive=False):
    """From the head's newest status ((state, description, created_at) or None) and whether a live run of
    this runner owns it: no status runs; success and failure are settled (failure is the PR's); an error
    (the runner or the infrastructure failed) runs again after ERROR_RETRY_S; a pending one runs again
    once no live run owns it (after ORPHAN_GRACE_S); a head a live run owns never gets a second run."""
    if st is None:
        return True
    state, _, at = st
    if state in ("success", "failure"):
        return False
    try:
        age = now - calendar.timegm(time.strptime(at, "%Y-%m-%dT%H:%M:%SZ"))  # GitHub times are UTC
    except ValueError:
        age = PENDING_STALE_S + 1
    if state == "error":
        return age > ERROR_RETRY_S
    if alive:
        return False
    return age > ORPHAN_GRACE_S


def verdict_of(ok, desc, text, roll, rc, sha):
    """The status a run posts: success, failure (the PR's), or error (the infrastructure's: retried)."""
    if ok:
        return "success", desc
    infra = roll_infra(text, roll, rc)
    if infra:
        return "error", f"⚠️ lane run did not happen ({infra}): the runner tries again in {ERROR_RETRY_S // 60} min · lane {sha[:9]}"
    return "failure", desc


def roll_infra(text, roll, rc):
    """The reason a roll that did not pass is the infrastructure's, or None: it never reached a verdict
    on the lane (no PASS roll, no FAIL proof, no FAIL from the bench) and the log names a network or
    local-machine failure. A failure the bench reports (deploy-hosts.sh on a host, the CP's health) is
    the PR's to answer for."""
    if rc == 0 and "PASS roll" in roll:
        return None
    if "FAIL proof" in roll or re.search(r"\] FAIL: ", text):
        return None
    for m in INFRA_MARKERS:
        if m in text:
            return m
    return None


def gate_pending():
    """True while the release gate has work: a running preprod-gate.sh, or a staging SHA it has not gated."""
    if run(["pgrep", "-f", "[p]reprod-gate.sh"]).returncode == 0:
        return True
    # Unknown is pending. This used to answer False when staging could not be read: 2026-11-08 15:09,
    # with this machine's connection failing (gh 'error connecting', 'unexpected EOF'), #3097's lane
    # run started while staging's 8aa02d5b3 waited for its gate, and both uploaded over one slow link.
    # The loop asks again in 2 minutes.
    try:
        import urllib.request
        # The API's edge answers Python's default User-Agent with 403 (2026-11-08: every read failed,
        # so the old fail-open answer had never yielded to an ungated staging SHA).
        req = urllib.request.Request("https://api-staging.platinum.dev/", headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=10) as r:
            st = json.load(r).get("sourceVersion", "").replace("git:", "")
        gated = open(GATED).read()
    except Exception as e:
        log(f"gate state unknown (staging or {GATED} unreadable: {e.__class__.__name__}): waiting")
        return True
    if not st:
        return True
    return not any(line.startswith(st) for line in gated.splitlines())


def lane_owner():
    r = bench("cat /run/giga-lane.owner 2>/dev/null || true", timeout=30)
    return r.stdout.strip()


def named_checks(pr, sha):
    """The giga checks the PR's evidence names at its head: ([check ids], evidence file or None)."""
    run(["git", "-C", REPO, "fetch", "-q", "gh", f"pull/{pr}/head"])
    if run(["git", "-C", REPO, "cat-file", "-e", f"{sha}^{{commit}}"]).returncode != 0:
        raise RuntimeError(f"head {sha[:9]} of #{pr} is not fetchable")
    files = run(["git", "-C", REPO, "ls-tree", "--name-only", sha, "evidence/"]).stdout.split()
    ev = [f for f in files if os.path.basename(f).startswith(f"{pr}-") and f.endswith(".json")]
    ids = []
    for f in ev:
        try:
            doc = json.loads(run(["git", "-C", REPO, "show", f"{sha}:{f}"]).stdout)
        except ValueError:
            continue
        for t in doc.get("tests") or []:
            m = GIGA_ID.search(str(t.get("id", ""))) if isinstance(t, dict) and t.get("kind") == "giga" else None
            if m and m.group(1) not in ids:
                ids.append(m.group(1))
    return ids, (ev[0] if ev else None)


# Where a head's code runs, and as whom. A PR head is code nobody has merged, so none of it runs as root
# or beside a secret that outlives the lane:
#   - this machine (prod SSH key, gh login): lane-roll builds the head's host binaries inside docker with
#     main's build script (BUILD_WITH), from a git archive (a worktree checkout would run the head's own
#     .githooks); the head's files are only read here (its evidence JSON)
#   - the bench CP (/etc/giga: prod, staging, dev keys; root's SSH keys; loadlab tokens): everything of a
#     run is the giga-pr user's (RUN_AS): lane-roll's remote.sh, which runs the head's infra/deploy-*.sh,
#     the light proof (main's giga), and the head's named checks. giga-pr holds copies of the lane's keys
#     alone (/etc/giga-pr) and a lane-only targets.json. Each run stages fresh under its own dir, and no
#     giga-pr process outlives a run (pkill before and after).
#   - the lane (CP and two hosts) runs the head's code as root: that is the test. Its credentials are
#     the lane's own.
TRUSTED_TREES = "/var/lib/giga/preprod/tree"
# The web app's build inputs, staged beside verify/giga so a web check can build and serve the commit's own web.
WEB_INPUTS = ("apps/web", "docs", "skills/platinum", "ptxp/docs", "ptxp/prompts", "ptxp/install.sh", "reports/experience")
# Sources a light check reads or runs (verify/giga checks_ptxp_housekeeping.py runs ptxp's own pace.sh, rebuildable.sh
# and cleanup.sh in a box). 2026-12-11: without them every light proof from 24b6b1ce7 (#3979) failed
# ptxp.housekeeping.* with "pace.sh is not in .../ptxp/crates/ptxp/src", the release gate and every PR lane alike.
CHECK_SOURCES = ("ptxp/crates/ptxp/src", "hosts/host-agent", "infra/templates")
PR_RUNS = "/var/lib/giga-pr/runs"


def stage_giga(sha, base=TRUSTED_TREES, owner=None):
    """A commit's verify/giga (and packages/sdk-py) on the bench, as the release gate stages it. With
    owner, the tree is that user's and its targets.json is the owner's lane-only one."""
    rev = run(["git", "-C", REPO, "rev-parse", "--short=12", sha]).stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{12}", rev):
        raise RuntimeError(f"bad revision {rev!r}")
    root = f"{base}/{rev}"
    g = f"{root}/verify/giga"
    paths = ["verify/giga", "verify/compat"]
    if run(["git", "-C", REPO, "cat-file", "-e", f"{sha}:packages/sdk-py"]).returncode == 0:
        paths.append("packages/sdk-py")
    # A web check (web.cm_qr_link, #3246) serves the commit's own web app when the target has no public web: it
    # needs apps/web and what `bun run build` reads from the repo root. About 7 MB of sources, never run as root.
    paths += [w for w in WEB_INPUTS + CHECK_SOURCES if run(["git", "-C", REPO, "cat-file", "-e", f"{sha}:{w}"]).returncode == 0]
    # A tree staged before CHECK_SOURCES existed is staged again.
    restage = "".join(f" || [ ! -e $T/{w} ]" for w in CHECK_SOURCES if w in paths)
    tar = subprocess.run(["git", "-C", REPO, "archive", "--format=tar", sha, *paths], capture_output=True).stdout
    script = f"""set -e; T={root}; G={g}
if [ ! -f $G/giga.py ]{restage}; then rm -rf $T.stage && mkdir -p $T.stage && tar -x -C $T.stage
  rm -rf $T && mkdir -p $T/verify && mv $T.stage/verify/giga $G && mv $T.stage/verify/compat $G/compat
  [ ! -d $T.stage/packages ] || mv $T.stage/packages $T/packages
  [ ! -d $T/packages/sdk-py ] || python3 -I -c 'import httpx' 2>/dev/null || apt-get install -y -qq python3-httpx >/dev/null 2>&1 || true
  for d in apps docs skills ptxp reports hosts infra; do [ ! -e $T.stage/$d ] || mv $T.stage/$d $T/$d; done
  rm -rf $T.stage; else cat > /dev/null; fi
""" + (f"""cp /etc/{owner}/targets.json $G/targets.json && chown -R {owner}:{owner} $T && chmod -R go-rwx $T"""
       if owner else "cp -p /opt/giga/targets.json $G/targets.json")
    r = subprocess.run(BENCH + [script], input=tar, capture_output=True, timeout=300)
    if r.returncode != 0:
        raise RuntimeError(f"staging giga failed: {r.stderr.decode()[-300:]}")
    return rev, g


# PR lanes run the heavy tier three wide (the release gate stays two). 2026-11-10: the lane was the push
# bottleneck (12 heads queued, ~27 min a run, 21 of them in heavy+destructive) while the lane CP sat at load
# 0.0-0.2 through a heavy tier: the checks mostly wait. Three wide takes heavy from ~18 to ~12 min. Revert to 2
# if a heavy check starts failing in ways that do not reproduce alone (burst_20 is the concurrency-sensitive one).
# 2026-11-12: four wide. 74 heavy tiers ran three wide from 11-11 10:03Z with one failure, and that one was a real
# race (snapshot resurrection, #3287), not contention. The lane held 20 PR heads (~5 h); a heavy tier is ~2,300 s
# of check wall time whose longest check is 281 s, so four wide takes it from ~870 to ~600 s, ~4 min a run.
# 2026-11-16: six wide. 46 heads queued (39 bench-priority), ~22 min a run, so ~19 h of backlog. Heavy is 744 s of
# the 1,285 s run (#3443 31e8962a5): 106 checks, 2,854 s of check time, longest 352 s, so four wide is bound by the
# sum (713 s). Both lane hosts (32 cores, 250 GB) held load 2-5, cpu PSI 0, ~20 GB used through 4-wide tiers; the
# lane CP sat at 0.14. Six wide: ~2,854/6 = 476 s, ~4 min a run off. Not eight: lifecycle_under_load and
# daytona_rest_sandbox each failed twice at four wide (load-sensitive). Revert to 4 if either starts failing in
# ways that do not reproduce alone.
# 2026-11-16: six again (it ran six 10:10-12:35, then four). The six-wide failures of
# webhooks.signed_complete_and_filtered (#3364, #3384 x2, #3399: "the ping delivery recorded as success not reached
# in 30s") were a paging bug in the check, not load: it read only the newest 50 deliveries while the hook gets every
# event of the shared giga org, so the ping row fell off the page. It failed four wide as well (11-17: #3485 02:50,
# #3364 03:10, 2 of 3 heavy runs). #3490 pages by id (both webhook checks; its own run passed both). Eight
# waits for workers.lifecycle_under_load to run serial (#3488) and a clean A/B.
HEAVY_PARALLEL = 6


# "Tested your change": the giga categories a PR's diff touches, by the identifiers on its changed lines. A curated
# table, not a guess from free text: each category lists the words that name its code, and the PR comment says
# which word matched. 2026-11-12 #3287 fixed a snapshot race that showed up in ~1 of 8 lane runs; its one lane pass
# proved little, and the comment never said whether anything had exercised the change at all.
RELEVANT_WORDS = {
    "snapshot": ("snapshot", "snapshots", "fork"),
    "volume": ("volume", "volumes", "vold", "volimg", "juicefs", "mount", "mounts"),
    "archive": ("archive", "unarchive", "backup", "backups"),
    "files": ("writefile", "readfile", "upload", "download"),
    "exec": ("exec", "runcode"),
    "network": ("egress", "expose", "unexpose", "preview", "netguard", "nft"),
    "template": ("template", "templates"),
    "billing": ("billing", "settle", "settlement", "watermark", "credits"),
    "webhooks": ("webhook", "webhooks"),
    "secrets": ("secrets", "secretbinding", "secretbindings"),
    "pty": ("pty",),
    "auth": ("apikey", "oauth", "scopes"),
    "isolation": ("antispoof", "privdrop", "isolation"),
    "startkind": ("resume", "stopsnap", "uffd"),
    "concurrency": ("admission", "admit", "inflight"),
    "toolbox": ("toolbox",),
    "compat": ("daytona", "e2b", "compat"),
    "relocation": ("relocate", "relocation", "migrate"),
}
RELEVANT_MAX_CATEGORIES = 3
RELEVANT_MAX_CHECKS = 12
RELEVANT_REPEATS = 3
# A check over this long on the reference run is left out of the repeats: the heavy tier ran it on this commit
# minutes before, and a repeat round lasts as long as its slowest check. 2026-11-16 #3434 and #3444: the "billing"
# category (matched in a runners PR's words) repeated billing.stopped_box_disk_keeps_billing (382 s) and
# usage_tracks_a_run (281 s), so the informational rounds took 6-7 min of a ~25 min lane run. Their category's
# other checks take the slots; a check the PR names or edits still runs as a named check, whatever its length.
RELEVANT_MAX_CHECK_S = 120


def long_checks(ref_jsonl, max_s=RELEVANT_MAX_CHECK_S):
    """The checks whose reference wall time is over max_s, sorted; [] when the reference cannot be read."""
    out = set()
    try:
        with open(ref_jsonl) as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                c, ms = r.get("check"), r.get("wall_ms")
                if isinstance(c, str) and isinstance(ms, (int, float)) and ms > max_s * 1000:
                    out.add(c)
    except (OSError, TypeError):
        return []
    return sorted(out)
RELEVANT_ROUND_PARALLEL = 2      # per round; the rounds run at once, so the lane sees up to 6 checks


RELEVANT_MIN_SCORE = 2
_COMMENT = re.compile(r"^\s*(//|#|\*|/\*|--|<!--)")


def _words_of(text):
    out = set()
    for tok in re.findall(r"[A-Za-z][A-Za-z0-9]*", text):
        out |= {x.lower() for x in re.findall(r"[a-z]+|[A-Z][a-z]*", tok)} | {tok.lower()}
    return out


def relevant_categories(diff_text):
    """[(category, [matched words])] for a unified diff, strongest first, at most RELEVANT_MAX_CATEGORIES, each
    scoring at least RELEVANT_MIN_SCORE: a changed file whose path names the category scores 3, a changed code line
    naming it 1. Comment lines do not count (a comment about the status page's "snapshot" is not snapshot code)."""
    import collections
    score = collections.Counter()
    words = collections.defaultdict(set)
    for line in (diff_text or "").splitlines():
        if line.startswith("+++ b/") or line.startswith("--- a/"):
            for cat, keys in RELEVANT_WORDS.items():
                hit = _words_of(line[6:]) & set(keys)
                if hit:
                    score[cat] += 3
                    words[cat] |= hit
            continue
        if not line or line[0] not in "+-" or line.startswith(("+++", "---")) or _COMMENT.match(line[1:]):
            continue
        ws = _words_of(line[1:])
        for cat, keys in RELEVANT_WORDS.items():
            hit = ws & set(keys)
            if hit:
                score[cat] += 1
                words[cat] |= hit
    ranked = [(c, n) for c, n in score.most_common() if n >= RELEVANT_MIN_SCORE]
    return [(c, sorted(words[c])) for c, _ in ranked[:RELEVANT_MAX_CATEGORIES]]


# A PR that edits a giga check runs THAT check, from its own giga, as a named check: it must pass on the lane before
# merge. 2026-11-12 #3291 rewrote files.deep.upload_cap_and_throughput to probe a 1 TiB declared upload; its unit
# test's fake server answered JSON, Bun.serve answers a bare 413, and no lane run ever ran the PR's copy (the full
# suite runs main's checks, "tested your change" picked 12 volume checks), so it merged and failed every head after.
CHANGED_MAX_CHECKS = 6
CHANGED_HELPER_DEPTH = 3       # an edited helper, and two more helpers between it and a check
_CHECK_DECO = re.compile(r"""@check\(\s*["']([\w.\-]+)["']""")
_CHECK_KIND = re.compile(r"""kind\s*=\s*["'](\w+)["']""")
_TOP_DEF = re.compile(r"(?:async\s+)?def\s+(\w+)\s*\(")
_TOP_CONST = re.compile(r"([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)")


def _spans(text):
    """The top-level units of a giga checks file: [(kind, name, check_kind, first, last)], 1-based inclusive.
    kind is 'check' (an @check function, its decorator lines included), 'def' (any other function) or 'const'
    (a module-level assignment); check_kind is the @check kind (correctness, perf) or None."""
    lines = text.splitlines()
    out, cur = [], None          # cur = [kind, name, check_kind, first, seen_def]

    def close(last):
        if cur:
            out.append((cur[0], cur[1], cur[2], cur[3], max(cur[3], last)))

    i = 0
    while i < len(lines):
        ln = lines[i]
        top = ln[:1] not in ("", " ", "\t", "#", ")", "]", "}")
        if not top:
            i += 1
            continue
        if ln.startswith("@"):
            if cur and cur[4]:
                close(i)
                cur = None
            if cur is None:
                cur = ["def", None, None, i + 1, False]
            if ln.startswith("@check("):
                j, deco = i, []
                while j < len(lines) and not _TOP_DEF.match(lines[j]):
                    deco.append(lines[j])
                    j += 1
                text_d = "\n".join(deco)
                m = _CHECK_DECO.search(text_d)
                if m:
                    k = _CHECK_KIND.search(text_d)
                    cur[0], cur[1], cur[2] = "check", m.group(1), (k.group(1) if k else "correctness")
        elif _TOP_DEF.match(ln):
            if cur and not cur[4]:
                cur[4] = True
                if cur[1] is None:
                    cur[1] = _TOP_DEF.match(ln).group(1)
            else:
                close(i)
                cur = ["def", _TOP_DEF.match(ln).group(1), None, i + 1, True]
        else:
            close(i)
            m = _TOP_CONST.match(ln)
            cur = ["const", m.group(1), None, i + 1, True] if m else None
        i += 1
    close(len(lines))
    return out


def changed_checks(diff_text, sources):
    """The correctness checks a PR's diff (-U0, new-side line numbers) edits in giga checks files, directly first,
    then the checks that call an edited helper or read an edited constant, directly or through up to
    CHANGED_HELPER_DEPTH - 1 other helpers, at most CHANGED_MAX_CHECKS.
    sources = {path: the file's text at the tested commit}. Perf checks measure, they do not prove: left out."""
    touched, path, hunk = {}, None, None       # hunk = [path, first new line, new count, deleted lines]

    def flush():
        if not hunk:
            return
        p, first, n, gone = hunk
        if n:
            touched.setdefault(p, set()).update(range(first, first + n))
        elif not any(g[:1] not in ("", " ", "\t", "#", ")", "]", "}") for g in gone):
            # A pure deletion of indented lines edits the unit it sat in: the one holding the line before it. A
            # deletion holding a top-level line removed whole units, and edits neither neighbour (#3300 dropping
            # #3291's helpers above _put, which every files check calls, named 6 checks it never touched).
            touched.setdefault(p, set()).add(first)

    for line in (diff_text or "").splitlines():
        if line.startswith("+++ "):
            flush()
            hunk, path = None, (line[6:] if line.startswith("+++ b/") else None)
            continue
        m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", line)
        if m:
            flush()
            hunk = [path, int(m.group(1)), int(m.group(2) if m.group(2) is not None else 1), []] if path else None
        elif hunk and line.startswith("-") and not line.startswith("---"):
            hunk[3].append(line[1:])
    flush()
    direct, helpers, spans_by_path = [], set(), {}
    for p, lines in touched.items():
        if p not in sources:
            continue
        src_lines = sources[p].splitlines()
        # A blank or comment-only line changes nothing a check does (and a blank one sits in the unit above it).
        lines = {n for n in lines if 0 < n <= len(src_lines) and src_lines[n - 1].strip()
                 and not src_lines[n - 1].strip().startswith("#")}
        spans = spans_by_path[p] = _spans(sources[p])
        for kind, name, ckind, a, b in spans:
            if not any(a <= n <= b for n in lines):
                continue
            if kind == "check":
                if ckind == "correctness" and name not in direct:
                    direct.append(name)
            elif name:
                helpers.add(name)
    # A helper reaches its checks through other helpers too: follow the calls up to CHANGED_HELPER_DEPTH levels,
    # within the changed files. 2026-11-13 #3334 edited _built, which _local_origin calls, which the web checks call:
    # one level found nothing, and the PR's own build lock never ran on the lane.
    frontier = set(helpers)
    for _ in range(CHANGED_HELPER_DEPTH - 1):
        if not frontier:
            break
        pat = re.compile(r"\b(" + "|".join(re.escape(h) for h in sorted(frontier)) + r")\b")
        frontier = set()
        for p, spans in spans_by_path.items():
            body = sources[p].splitlines()
            for kind, name, ckind, a, b in spans:
                if kind != "check" and name and name not in helpers and pat.search("\n".join(body[a - 1:b])):
                    frontier.add(name)
        helpers |= frontier
    via = []
    if helpers:
        pat = re.compile(r"\b(" + "|".join(re.escape(h) for h in sorted(helpers)) + r")\b")
        for p, spans in spans_by_path.items():
            body = sources[p].splitlines()
            for kind, name, ckind, a, b in spans:
                if kind == "check" and ckind == "correctness" and name not in direct and name not in via \
                        and pat.search("\n".join(body[a - 1:b])):
                    via.append(name)
    return (direct + via)[:CHANGED_MAX_CHECKS]


# Named checks that need an org feature every prod org has OFF run as lane org B (target lane-ns), which has it ON.
# The main lane org keeps prod's settings, so the full suite and each feature's flag-off checks still test prod's path.
#   node_share: org B has volNodeShare. 2026-11-13: #3304, #3309 and #3316 skipped "node share is off for this org".
#   errors.capacity_refusal_names_resource: org B has gpuEnabled (0 of 187 prod orgs do) and the lane has no GPU, so a
#     1-GPU create reaches placement and its capacity refusal. #3255 skipped "this org has no GPU access" (403).
#   account.capacity_refusal_hides_hosts (#3260): no plan allows a sandbox bigger than one lane host (264 GB, 127 vCPU),
#     so its oversized asks stop at plan limits ("every shape beyond one host…", skip, 2026-11-14). Its refusal
#     has to come from the GPU route too, which only org B reaches.
FEATURE_ORG_CHECKS = ("node_share", "errors.capacity_refusal_names_resource", "account.capacity_refusal_hides_hosts")


def feature_org_check(check):
    return any(k in check for k in FEATURE_ORG_CHECKS)


def steps_script(gdir, checks, outdir, perf=None, full=None, guard=None, relevant=None, relevant_skip=None):
    """The steps lane-roll.sh runs inside its own lane hold, as giga-pr (RUN_AS): the named checks, at
    prod's DB round trip. Nothing here is root's: the lane CP key is giga-pr's lane-only copy.
    perf = {"script", "giga", "cycles"}: lane-perf first (create / exec / stop / resume / exec, the
    release gate's own probe, before any check can touch the lane), into outdir/perf.json."""
    lane_cp = ("ssh -i /etc/giga-pr/lane_cp_ed25519 -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 "
               "root@78.232.61.154")
    lines = ["#!/bin/bash", "set -u", f'LANE_CP="{lane_cp}"',
             "trap '$LANE_CP \"tc qdisc del dev lo root\" 2>/dev/null' EXIT",
             '$LANE_CP "tc qdisc del dev lo root 2>/dev/null; tc qdisc add dev lo root handle 1: prio && '
             'tc qdisc add dev lo parent 1:3 handle 30: netem delay 7.0ms && tc filter add dev lo protocol ip parent 1:0 '
             'prio 3 u32 match ip dport 5432 0xffff flowid 1:3 && tc filter add dev lo protocol ip parent 1:0 prio 3 u32 '
             'match ip sport 5432 0xffff flowid 1:3" || echo "db delay NOT applied"',
             ]
    if perf:
        lines.append(f"echo \"[$(date -u +%T)] lane-perf: {int(perf['cycles'])} cycles\"")
        lines.append(f"(cd {shlex.quote(perf['giga'])} && LANE_CP_KEY=/etc/giga-pr/lane_cp_ed25519 "
                     f"LANE_HOSTS_KEY=/etc/giga-pr/lane_hosts_ed25519 GIGA_DIR={shlex.quote(perf['giga'])} "
                     f"python3 -I {shlex.quote(perf['script'])} {int(perf['cycles'])} lane > {outdir}/perf.json "
                     f"2> {outdir}/perf.log) || echo \"lane-perf failed (informational)\"")
    lines.append(f"cd {gdir}")
    for c in checks:
        tgt = "$NS" if feature_org_check(c) else "lane"
        if tgt == "$NS":
            lines.append('NS=lane; grep -q \'"lane-ns"\' targets.json && NS=lane-ns')
        lines.append(f"echo \"[$(date -u +%T)] dynamic test {c} (as $(id -un), target {tgt})\"")
        lines.append(f"python3 -I giga.py run --target {tgt} --check {shlex.quote(c)} "
                     f"--parallel 1 --out {outdir}/named.jsonl --label pr-dynamic >> {outdir}/named.log 2>&1 || true")
    lines.append(f"grep -E '^(PASS|FAIL|ERROR|SKIP) ' {outdir}/named.log | cut -c1-200")
    if full:
        # The release gate's heavy and destructive tiers, from main's giga (a PR cannot loosen the checks that
        # judge it), heavy two at a time, destructive alone, both into one file (owner 2026-11-09: every PR runs
        # the whole suite before merge).
        g = (f"python3 -I giga.py run --target lane --only correctness --out {outdir}/giga-full.jsonl "
             f"--label pr-full")
        if guard:
            # A run takes ~27 min with these tiers. A newer head of the same PR queued meanwhile makes them moot:
            # say so (lane-roll logs, it does not pass on, a step's exit code) and leave the lane.
            q, pr, head = guard
            own = f"{q}/{int(pr)}-{head}"
            lines.append(f'for f in {q}/{int(pr)}-*; do if [ -e "$f" ] && [ "$f" != "{own}" ] && [ "$f" -nt "{own}" ]; '
                         'then echo "SUPERSEDED-MIDRUN by ${f##*-}"; exit 0; fi; done')
        # Longest first, by the reference run's wall times (giga #3326): the heavy tier's floor at 4-wide is ~10 min,
        # registry order took ~11.7. Only when main's giga knows the flag and the worker left the file.
        ref = f"{outdir}/ref-full.jsonl"
        # The full suite's checks that need an org feature prod orgs have off run as lane org B too, like the light
        # proof (lane-roll.sh ORGB) and named checks (feature_org_check). 2026-11-17: #3315 brought a heavy check
        # that fails, by design, when node sharing is off (volume.deep.node_share_publish_commits_each_replica_once,
        # "the lane's org needs node sharing on"); it passed as #3315's named check (org B) and then failed every
        # other PR's heavy tier, which ran it as the main org (#3500, #3364).
        orgb = ",".join(FEATURE_ORG_CHECKS)
        gb = (f"python3 -I giga.py run --target lane-ns --only correctness --match {orgb} --out {outdir}/giga-full.jsonl "
              f"--label pr-full-orgb")
        lines += [f"cd {shlex.quote(full)}",
                  f'LF=""; if [ -s {ref} ] && grep -q -- "--longest-first" giga.py; then LF="--longest-first {ref}"; fi',
                  f'EXC=""; if grep -q \'"lane-ns"\' targets.json 2>/dev/null && python3 -I giga.py run --help 2>/dev/null | grep -q -- "--match"; then EXC="--exclude {orgb}"; fi',
                  f"echo \"[$(date -u +%T)] giga correctness: heavy (parallel {HEAVY_PARALLEL}${{LF:+, longest first}}), then destructive (serial)${{EXC:+; org-feature checks as lane org B}}\"",
                  f"{g} --cost heavy --parallel {HEAVY_PARALLEL} --max-sandboxes 300 $LF $EXC >> {outdir}/full.log 2>&1 || true",
                  f'if [ -n "$EXC" ]; then {gb} --cost heavy --parallel 1 --max-sandboxes 60 >> {outdir}/full.log 2>&1 || true; fi',
                  f"{g} --cost destructive --parallel 1 --max-sandboxes 150 $EXC >> {outdir}/full.log 2>&1 || true",
                  f'if [ -n "$EXC" ]; then {gb} --cost destructive --parallel 1 --max-sandboxes 60 >> {outdir}/full.log 2>&1 || true; fi',
                  f"grep -E '^(FAIL|ERROR) ' {outdir}/full.log | cut -c1-200"]
    if relevant and gdir:
        # The checks in the categories this PR's diff touches, light and heavy (never destructive), from the PR's
        # OWN giga, RELEVANT_REPEATS more times. Informational: the comment shows each check's pass rate and a
        # failure here does not fail the head, so a PR cannot loosen anything that judges it (the full suite above
        # still runs main's checks). The PR's copy is the point: 2026-11-12 #3291 fixed upload_cap_and_throughput,
        # and the repeats ran main's old copy, which failed 3/3 on the very bug the PR fixed.
        cats = ",".join(c for c, _ in relevant)
        src = gdir
        lines += [f"cd {shlex.quote(src)}",
                  # An even share per category (#3300, 2026-11-12: files, volume, exec gave 12 volume checks and
                  # none of the files checks the PR changed), the checks the PR names or edits left out (they run).
                  f"REL=$(python3 -I giga.py list 2>/dev/null | awk -v cats=',{cats},' -v skip=',{','.join(list(checks) + list(relevant_skip or []))},' "
                  f"-v per={-(-RELEVANT_MAX_CHECKS // max(1, len(relevant)))} "
                  "'$2==\"correctness\" && ($4==\"light\" || $4==\"heavy\") && index(cats, \",\" $3 \",\") "
                  "&& !index(skip, \",\" $1 \",\") && n[$3]++ < per' "
                  f"| awk '{{print $1}}' | head -{RELEVANT_MAX_CHECKS} | paste -sd, -)",
                  f"echo \"[$(date -u +%T)] tested your change: categories {cats}: ${{REL:-none}} x{RELEVANT_REPEATS}\"",
                  *([f"echo \"[$(date -u +%T)]   left out of the repeats (over {RELEVANT_MAX_CHECK_S} s, run once in the heavy "
                     f"tier): {','.join(relevant_skip)}\""] if relevant_skip else []),
                  # The repeats run AT ONCE, each round 2 wide: a round's wall is its slowest check, so one after the
                  # other cost RELEVANT_REPEATS x that. 2026-11-13 #3329: compat.daytona_ts_sdk (~190 s) made the
                  # three rounds 9.5 min of a 32 min lane run; at once they take one round's time. Each round is its
                  # own giga run (own run id, so its own resource names), into its own files, joined in round order.
                  # A check marked serial (it must have the lane alone) keeps the old rounds, one after the other,
                  # after the rest; when the PR's giga cannot say which those are, every check does.
                  # Each round also gets its own GIGA_SDK_DIR: the compat checks write their script into it and run
                  # it (daytona_ts_sdk copies daytona_ts.mjs, own_clients_core_flow writes giga_own_ts.mjs), so three
                  # copies of one check at once would truncate the file another round's bun is reading. The shared
                  # packages (node_modules, the py venv, the lockfile) are symlinked; only the *.mjs are copied.
                  'if [ -n "$REL" ]; then',
                  f'  sdk_round() {{ local d={outdir}/sdk-$1 e; mkdir -p "$d"; for e in "${{GIGA_SDK_DIR:-/opt/giga-sdk}}"/* '
                  '"${GIGA_SDK_DIR:-/opt/giga-sdk}"/.[!.]*; do [ -e "$e" ] || continue; case "${e##*/}" in '
                  '*.mjs) cp -p "$e" "$d/" ;; *) ln -sfn "$e" "$d/" ;; esac; done; echo "$d"; }',
                  "  SEROK=$(python3 -I -c 'import sys; sys.path.insert(0, \".\"); import giga; "
                  "print(\"ok:\" + \",\".join(c.id for c in giga.load_checks().values() if getattr(c, \"serial\", False)))' "
                  "2>/dev/null | grep '^ok:' | tail -1)",
                  '  SER=",${SEROK#ok:},"',
                  "  PAR=$(echo \"$REL\" | tr , '\\n' | awk -v s=\"$SER\" '!index(s, \",\" $0 \",\")' | paste -sd, -)",
                  "  SRL=$(echo \"$REL\" | tr , '\\n' | awk -v s=\"$SER\" 'index(s, \",\" $0 \",\")' | paste -sd, -)",
                  '  [ -n "$SEROK" ] || { PAR=""; SRL="$REL"; }',
                  '  RP=""',
                  f'  if [ -n "$PAR" ]; then echo "[$(date -u +%T)] {RELEVANT_REPEATS} rounds at once, '
                  f'{RELEVANT_ROUND_PARALLEL} wide each: $PAR"; for i in $(seq {RELEVANT_REPEATS}); do '
                  f'GIGA_SDK_DIR=$(sdk_round $i) timeout 600 python3 -I giga.py run --target lane --check "$PAR" '
                  f'--parallel {RELEVANT_ROUND_PARALLEL} '
                  f'--out {outdir}/relevant-$i.jsonl --label pr-relevant-$i > {outdir}/relevant-$i.log 2>&1 & '
                  'RP="$RP $!"; done; wait $RP; '
                  f'for i in $(seq {RELEVANT_REPEATS}); do cat {outdir}/relevant-$i.jsonl >> {outdir}/relevant.jsonl 2>/dev/null; '
                  f'cat {outdir}/relevant-$i.log >> {outdir}/relevant.log 2>/dev/null; done; fi',
                  f'  if [ -n "$SRL" ]; then for i in $(seq {RELEVANT_REPEATS}); do timeout 300 python3 -I giga.py run '
                  f'--target lane --check "$SRL" --parallel 4 --out {outdir}/relevant.jsonl --label pr-relevant-$i '
                  f'>> {outdir}/relevant.log 2>&1 || true; done; fi',
                  'fi']
    return "\n".join(lines) + "\n"


def write_steps(gdir, checks, outdir):
    r = bench(f"cat > {outdir}/steps.sh && chmod 700 {outdir}/steps.sh && chown giga-pr:giga-pr {outdir}/steps.sh",
              stdin=steps_script(gdir, checks, outdir), timeout=60)
    if r.returncode != 0:
        raise RuntimeError(f"writing steps failed: {r.stderr[-200:]}")
    return f"{outdir}/steps.sh"


def trusted_build_script(main_sha):
    """main's infra/build-host-binaries.sh: lane-roll builds a PR head with it (BUILD_WITH), never with the
    head's own copy, which would run on this machine."""
    os.makedirs(STATE, exist_ok=True)
    path = os.path.join(STATE, f"build-host-binaries.{main_sha[:12]}.sh")
    body = run(["git", "-C", REPO, "show", f"{main_sha}:infra/build-host-binaries.sh"]).stdout
    if "docker run" not in body:
        raise RuntimeError("main's infra/build-host-binaries.sh does not read as the docker build")
    with open(path, "w") as f:
        f.write(body)
    return path


def measured(row):
    nums = []
    for k, v in (row.get("timings") or {}).items():
        if isinstance(v, list) and v and all(isinstance(x, (int, float)) for x in v):
            nums.append(f"{k} {round(sorted(v)[len(v) // 2])}")
    for k, v in (row.get("metrics") or {}).items():
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            nums.append(f"{k} {round(v, 1) if isinstance(v, float) else v}")
    return " ".join(nums[:2])


def run_pr(p):
    pr, sha = p["number"], p["headRefOid"]
    if not HEX.fullmatch(sha):
        raise RuntimeError(f"bad head {sha!r}")
    checks, ev = named_checks(pr, sha)
    if not checks:
        why = f"no dynamic test: {ev or f'evidence/{pr}-*.json'} names no verify/giga check"
        post_status(sha, "failure", why)
        return {"pr": pr, "sha": sha, "verdict": "failure", "reason": why, "checks": {}}
    os.makedirs(os.path.dirname(inflight_path(sha)), exist_ok=True)
    with open(inflight_path(sha), "w") as f:
        f.write(str(os.getpid()))
    try:
        return _run_pr(p, pr, sha, checks)
    finally:
        try:
            os.unlink(inflight_path(sha))
        except OSError:
            pass


def _run_pr(p, pr, sha, checks):
    post_status(sha, "pending", f"rolling the lane to {sha[:9]}, then {', '.join(checks)}"[:139])
    run(["git", "-C", REPO, "fetch", "-q", "gh", "main"])
    main_sha = run(["git", "-C", REPO, "rev-parse", "gh/main"]).stdout.strip()
    rev, stamp = sha[:12], time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    # Everything of this run is giga-pr's and this run's alone: main's light suite and the head's checks
    # are staged fresh under it, so no earlier head can have edited what this one runs.
    outdir = f"{PR_RUNS}/pr-{pr}-{rev}-{stamp}"
    r = bench(f"pkill -KILL -u giga-pr || true; install -d -m 700 -o giga-pr -g giga-pr {outdir}", timeout=60)
    if r.returncode != 0:
        raise RuntimeError(f"run dir: {r.stderr[-200:]}")
    _, proof_dir = stage_giga(main_sha, base=f"{outdir}/main", owner="giga-pr")   # main's light suite
    _, gdir = stage_giga(sha, base=f"{outdir}/head", owner="giga-pr")             # the head's own checks
    steps = write_steps(gdir, checks, outdir)
    logf = os.path.join(STATE, f"{pr}-{rev}.roll.log")
    env = dict(os.environ, GIGA_DIR=proof_dir, LANE_STEPS=steps, RUN_AS="giga-pr",
               BUILD_WITH=trusted_build_script(main_sha))
    log(f"#{pr} {sha[:9]}: lane-roll --proof, then {checks} ({logf})")
    with open(logf, "w") as out:
        rc = subprocess.run([os.path.join(AUTO, "lane-roll.sh"), sha, "--proof"], cwd=REPO, env=env,
                            stdout=out, stderr=subprocess.STDOUT).returncode
    bench("pkill -KILL -u giga-pr || true", timeout=60)   # nothing the head started outlives its run
    text = open(logf, errors="replace").read()
    rows = {}
    got = bench(f"cat {outdir}/named.jsonl 2>/dev/null || true", timeout=60).stdout
    for line in got.splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get("check") in checks:
            rows[r["check"]] = {"status": r.get("status"), "detail": str(r.get("detail") or "")[:240],
                                "timings": r.get("timings") or {}, "metrics": r.get("metrics") or {},
                                "wall_ms": r.get("wall_ms")}
    ok, desc, roll, proof_s = summarize(text, rows, checks, sha, rc)
    verdict, desc = verdict_of(ok, desc, text, roll, rc, sha)
    result = {"pr": pr, "sha": sha, "verdict": verdict, "checks": rows, "named": checks,
              "roll": roll[:240], "proof": proof_s, "rundir": outdir, "log": logf, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    with open(os.path.join(STATE, f"{pr}-{rev}.json"), "w") as f:
        json.dump(result, f, indent=1)
    post_status(sha, verdict, desc)
    return result


LIGHT_FAILED = re.compile(r"^\s+(?:FAIL|ERROR)\s+([a-z0-9_]+(?:\.[a-z0-9_]+)+)\s", re.M)
PROOF_COUNTS = re.compile(r"proof: .*\): (\d+) pass, (\d+) fail, (\d+) error")


def summarize(text, rows, checks, sha, rc, may_skip=()):
    """(ok, description, verdict line, proof summary) from lane-roll's log, the named checks' rows and
    its exit code. ok only when the roll passed, its light proof had no fail or error, and every named
    check passed. A check in may_skip (one the PR edits, not one its evidence names) may also SKIP: a check
    built to skip on a target like the lane is unproven there, not broken, and must not block its PR."""
    # lane-roll's verdict line: "PASS roll git:<sha12>; giga: N pass, M fail, E error, S skip; ch_round: PASS",
    # "FAIL proof git:<sha12>; giga exit X; ch_round exit Y" (the steps then never run), or "FAIL: <why>".
    verdicts = [l.strip() for l in text.splitlines() if re.search(r"\b(PASS roll git:|FAIL proof git:|FAIL: |FAIL exit )", l)]
    roll = verdicts[-1] if verdicts else ""
    proof = re.search(r"giga: (\d+) pass, (\d+) fail, (\d+) error", roll)
    proof_ok = bool(proof) and proof.group(2) == "0" and proof.group(3) == "0"
    roll_ok = rc == 0 and "PASS roll" in roll
    named_ok = all((rows.get(c) or {}).get("status") == "pass"
                   or (c in may_skip and (rows.get(c) or {}).get("status") == "skip") for c in checks)
    ok = roll_ok and proof_ok and named_ok
    parts = []
    if len(checks) > 2:
        # Many named checks (a PR that edits several giga checks): one count, the ones that did not pass named.
        # #3300 (2026-11-13), six checks with metrics: the line hit GitHub's 139 characters after the second and
        # lost the heavy/destructive count and the lane sha.
        st_of = {c: (rows.get(c) or {}).get("status") or "not run" for c in checks}
        bad = [c for c in checks if st_of[c] != "pass" and not (c in may_skip and st_of[c] == "skip")]
        good = len(checks) - len(bad)
        parts.append(f"named {good}/{len(checks)} PASS" + (" (" + ", ".join(
            f"{c.rsplit('.', 1)[-1]} {st_of[c].upper()}" for c in bad[:2]) + (f" +{len(bad) - 2}" if len(bad) > 2 else "") + ")"
            if bad else f" ({checks[0].rsplit('.', 1)[-1]} +{len(checks) - 1})"))
    for c in (checks if len(checks) <= 2 else []):
        st = (rows.get(c) or {}).get("status") or "not run"
        m = measured(rows.get(c) or {})
        parts.append(f"{c.rsplit('.', 1)[-1]} {st.upper()}" + (f" ({m})" if m and st == "pass" else ""))
    if not checks:      # a PR that is not a feature: the light suite and the lifecycle probe are its run
        parts.append("light suite + lifecycle (no named check)")
    head = "✅" if ok else "❌"
    # Which light checks failed, from giga's indented "    FAIL <check>" lines: the status is all an author
    # sees, and "light suite failed" alone sent #3186 (2026-11-10, webhooks.create_validation) to a bench log.
    failed = sorted(set(LIGHT_FAILED.findall(text)))
    named = ", ".join(c.rsplit(".", 1)[-1] for c in failed[:3]) + (f" +{len(failed) - 3}" if len(failed) > 3 else "")
    which = f" ({named})" if named else ""
    why = ("" if roll_ok and proof_ok else
           f"light suite failed{which}, dynamic tests not run · " if "FAIL proof" in roll else
           # The roll passed but the run did not end cleanly (a step killed, the hold dropped): say that, not "roll
           # failed (PASS roll ...)". #3246 2026-11-13: its heavy tier was killed mid-run and the line read as a
           # roll failure whose own verdict was PASS.
           (f"lane run ended {'killed' if rc in (137, -9) else f'with exit {rc}'} after the roll passed · "
            if "PASS roll" in roll else
            f"lane roll failed ({roll.split('FAIL', 1)[-1].strip()[:50] or 'no verdict'}) · ") if not roll_ok else
           f"light suite failed{which} · ")
    # A FAIL proof line carries giga's exit code, not its counts; lane-roll logs them on its "proof:" line.
    proof = proof or PROOF_COUNTS.search(text)
    proof_s = f"light {proof.group(1)}/{int(proof.group(1)) + int(proof.group(2)) + int(proof.group(3))}" if proof else "no proof"
    desc = f"{head} {why}{'; '.join(parts)} · {proof_s} · lane {sha[:9]}"
    return ok, desc, roll, proof_s


def rerun_gate(pr, sha):
    """Re-run the PR head's tests.yml `gate` job so the merge verdict sees the new status."""
    runs = gh_json("api", f"repos/{GH_REPO}/actions/runs?head_sha={sha}&event=pull_request&per_page=20").get("workflow_runs") or []
    runs = [r for r in runs if str(r.get("path") or "").endswith("/tests.yml") and r.get("status") == "completed"]
    if not runs:
        log(f"#{pr}: no completed tests.yml run on {sha[:9]} yet; its gate will read the status when it runs")
        return
    newest = max(runs, key=lambda r: r.get("created_at") or "")
    jobs = gh_json("api", f"repos/{GH_REPO}/actions/runs/{newest['id']}/jobs?per_page=100").get("jobs") or []
    gate = next((j for j in jobs if j.get("name") == "gate"), None)
    if gate:
        r = run(["gh", "run", "rerun", str(newest["id"]), "-R", GH_REPO, "--job", str(gate["id"])])
        log(f"#{pr}: re-ran gate (run {newest['id']}): {'ok' if r.returncode == 0 else r.stderr.strip()[:160]}")


def result_path(pr, result):
    """Where a head's result lives; written on every path (a head with no named check included), so the
    report's --pr-dynamic always has a file to read."""
    os.makedirs(STATE, exist_ok=True)
    path = os.path.join(STATE, f"{pr}-{result['sha'][:12]}.json")
    with open(path, "w") as f:
        json.dump(result, f, indent=1)
    return path


def refresh_report(pr, result):
    path = result_path(pr, result)
    run(["git", "-C", REPORT_TREE, "fetch", "-q", "gh", "main"])
    run(["git", "-C", REPORT_TREE, "checkout", "-q", "--detach", "gh/main"])
    r = run(["python3", os.path.join(REPORT_TREE, "evidence", "pr_report.py"), "--repo", GH_REPO, "--pr", str(pr),
             "--pr-dynamic", path, "--post"], cwd=os.path.join(REPORT_TREE, "evidence"))
    log(f"#{pr}: report {(r.stdout.strip() or r.stderr.strip())[-160:]}")


def one_pass(only=None):
    for p in candidates(only):
        pr, sha = p["number"], p["headRefOid"]
        if only is None and not needs_run(sha):
            continue
        # A head whose evidence names no dynamic test fails without touching the lane, so it never waits
        # behind a release gate or another holder: #3084's e9efb6334 sat with no status (only a red gate
        # with no reason) for a whole gate run on 2026-11-08.
        try:
            needs_lane = bool(named_checks(pr, sha)[0])
        except Exception:
            needs_lane = True   # unreadable: run_pr reads it again and reports what failed
        if needs_lane and only is None and gate_pending():
            log(f"#{pr} waits: the release gate has a staging SHA to gate first")
            return
        owner = lane_owner() if needs_lane else ""
        if owner:
            log(f"#{pr} waits: lane held ({owner[:80]})")
            return
        try:
            result = run_pr(p)
        except Exception as e:  # never leave a pending status behind a crash
            log(f"#{pr} ERROR {e}")
            post_status(sha, "error", f"runner error: {str(e)[:110]}")
            continue
        rerun_gate(pr, sha)
        refresh_report(pr, result)
        if needs_lane:
            return  # one lane run per pass: let the release gate in between


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--pr", type=int)
    a = ap.parse_args()
    if a.pr:
        one_pass(a.pr)
        return
    while True:
        try:
            one_pass()
        except Exception as e:
            log(f"pass failed: {e}")
        if a.once:
            return
        time.sleep(120)


if __name__ == "__main__":
    main()
