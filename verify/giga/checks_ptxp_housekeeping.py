"""ptxp's /work housekeeping on a live box (docs/internal/storage-classes.md "One scan at a time",
"Housekeeping"; ptxp/crates/ptxp/src/{rebuildable,pace,cleanup,placement}.sh).

`ptxp agent` runs these scripts on every PTXP box, as embedded in the binary (include_str!): the
checks upload the same files from this checkout into a fresh box, build a repository with linked
worktrees in every state the rules distinguish, run them the way the agent does (cleanup.rs
script_with: a header, then pace.sh, rebuildable.sh, cleanup.sh), and assert on the box's disk.
GIGA_PTXP_SRC names another source folder (the same scripts from another commit) for a run
without the change.

Nothing secret is used; the box is deleted with the check.
"""
from __future__ import annotations

import os
import shlex

import gutil as g
from core import Fail, check

SRC = os.environ.get("GIGA_PTXP_SRC") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "ptxp", "crates", "ptxp", "src")
HK = "/root/hk"
W = f"{HK}/work"
WTS = f"{W}/app/.claude/worktrees"


def _src(name):
    path = os.path.join(SRC, name)
    if not os.path.exists(path):
        raise Fail(f"{name} is not in {SRC}: this commit ships no {name}")
    return open(path).read()


def _box(ctx):
    sid, _ = ctx.create()
    out, rc, _ = ctx.exec(sid, "command -v git || (DEBIAN_FRONTEND=noninteractive apt-get install -y -q git >/dev/null 2>&1 "
                               "|| (apt-get update -q >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get install -y -q git >/dev/null 2>&1)); "
                               "command -v git", timeout_ms=300000, check_rc=False)
    if rc != 0:
        raise Fail(f"the box has no git and none could be installed: {out[-160:]!r}")
    return sid


# A repository on a bare origin, and six linked worktrees in the states the rules tell apart:
#   t-clean   clean, pushed                 -> a finished worktree (removed; its branch stays)
#   t-dirty   an edit and an untracked file  -> kept for its work: build output only
#   t-ahead   a commit no remote has         -> kept for its work: build output only
#   t-env     an ignored .env.local          -> kept for its work: build output only
#   t-busy    a process's cwd inside (hook)  -> untouched
#   t-kept    `ptxp work keep`               -> untouched
#   t-locked  `git worktree lock`            -> untouched
# Each has node_modules, web/.next and target (8 KiB blobs); a tracked node_modules under
# web/vendor-mods is the user's. The main checkout has build output too.
FIXTURE = r"""set -eu
export GIT_CONFIG_GLOBAL=__HK__/gitconfig GIT_CONFIG_NOSYSTEM=1
rm -rf __HK__; mkdir -p __HK__/state __HK__/home __HK__/scratch/deps __W__/.pt
printf '[user]\n\temail = giga@platinum.dev\n\tname = giga\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n' > __HK__/gitconfig
git init -q --bare __HK__/origin.git
mkdir -p __W__/app && cd __W__/app && git init -q
echo base > a.txt; echo '{}' > package.json; echo "lockfileVersion: '9.0'" > pnpm-lock.yaml
mkdir -p web/vendor-mods/node_modules; echo '{}' > web/package.json; : > web/next.config.mjs
: > web/vendor-mods/pnpm-lock.yaml; echo 1 > web/vendor-mods/node_modules/committed.js
printf '[workspace]\n' > Cargo.toml
printf 'node_modules/\n!web/vendor-mods/node_modules/\ntarget/\n.next/\n.env*\n' > .gitignore
git add -A && git commit -qm init && git remote add origin __HK__/origin.git && git push -q -u origin main
blob() { mkdir -p "$1"; head -c 8192 /dev/zero > "$1/blob"; }
for n in t-clean t-dirty t-ahead t-env t-busy t-kept t-locked; do
  git worktree add -q -b $n __WTS__/$n main
  for d in node_modules/x web/.next/cache target/debug; do blob __WTS__/$n/$d; done
done
git -C __WTS__/t-clean push -q -u origin t-clean
echo 'unsaved edit' > __WTS__/t-dirty/a.txt; echo 'untracked work' > __WTS__/t-dirty/new-untracked.txt
echo b > __WTS__/t-ahead/b.txt; git -C __WTS__/t-ahead add . && git -C __WTS__/t-ahead commit -qm 'local only'
echo K=mine > __WTS__/t-env/.env.local
for n in t-busy t-kept t-locked; do echo edit > __WTS__/$n/a.txt; done
git worktree lock __WTS__/t-locked
echo "keep __WTS__/t-kept" > __W__/.pt/storage-rules
blob __W__/app/node_modules/y
echo FIXTURE-OK
""".replace("__HK__", HK).replace("__WTS__", WTS).replace("__W__", W)

# The work the user cannot get back, hashed: it must read the same after any pass.
UNSAVED = (f"cd {WTS} && sha256sum t-dirty/a.txt t-dirty/new-untracked.txt t-env/.env.local t-busy/a.txt t-kept/a.txt t-locked/a.txt "
           f"&& git -C {W}/app for-each-ref --format='%(refname:short) %(objectname)' refs/heads")


def _cleanup_script(mode, age_min, trim_min):
    """cleanup.rs script_with for /work at the Pressure tier's windows, no caches, no Docker."""
    q = shlex.quote
    header = "\n".join([
        f"MODE={mode}", f"WORK={q(W)}", f"SCR={q(HK + '/scratch')}", "SCR_AT=85", "SCR_URGENT=95",
        f"AGE_MIN={age_min}", f"TRIM_MIN={trim_min}", "NOPROC_MIN=0", "TRIM_MAIN=0", "CACHES=0", "CACHE_TARGET=75",
        "DOCKER_ALL=0", f"STORES={q(HK + '/no-store')}", "ALLOW=''", "ALLOW_ALL=1", "CHECKOUTS=''", "SEEN=''",
        "AGENT_STARTED=1", f"STATE={q(HK + '/state')}",
    ])
    return "\n".join([header, _src("pace.sh"), _src("rebuildable.sh"), _src("cleanup.sh")])


def _run_cleanup(ctx, sid, mode, *, age_min, trim_min, extra=""):
    g.put_file(ctx, sid, f"{HK}/clean.sh", _cleanup_script(mode, age_min, trim_min).encode())
    later = "$(( $(date +%s) + 4 * 86400 ))"
    env = (f"export HOME={HK}/home XDG_DATA_HOME={HK}/home/.local/share GIT_CONFIG_GLOBAL={HK}/gitconfig GIT_CONFIG_NOSYSTEM=1 "
           f"PTXP_CLEAN_NOW={later} PTXP_CLEAN_CWDS={WTS}/t-busy PTXP_CLEAN_SHARED=0 PTXP_CLEAN_NO_SUDO=1 "
           f"PTXP_CLEAN_NO_DOCKER=1 PTXP_CLEAN_LOCAL_FS=1 PTXP_CLEAN_CACHE_DIRS= PTXP_CLEAN_PM_BUSY=0 "
           f"PTXP_CLEAN_STORE={HK}/no-store {extra}")
    # The environment from a file: a path on a process's command line counts as "in use" (cleanup.sh), and
    # the exec's own command line would otherwise name every placed folder.
    g.put_file(ctx, sid, f"{HK}/clean.env", (env + "\n").encode())
    out, rc, _ = ctx.exec(sid, f"bash -c '. {HK}/clean.env; bash {HK}/clean.sh'", timeout_ms=240000, check_rc=False)
    if rc != 0:
        raise Fail(f"cleanup.sh {mode} exit {rc}: {out[-300:]!r}")
    return out


def _exists(ctx, sid, paths):
    """{path: True/False} for each path, in one exec."""
    script = "; ".join(f"[ -e {shlex.quote(p)} ] && echo 1 || echo 0" for p in paths)
    out, _, _ = ctx.exec(sid, script)
    flags = out.split()
    if len(flags) != len(paths):
        raise Fail(f"exists: {out!r}")
    return {p: f == "1" for p, f in zip(paths, flags)}


@check("ptxp.housekeeping.rebuildable_and_paced_deletions", "ptxp", kind="correctness", cost="light")
def rebuildable_and_paced(ctx):
    """#3978: build output is found from git's index (only folders git ignores and tracks no file of),
    and deletions wait for io "full" pressure under 70% of pt-guard's ceiling, bounded by PACE_MAX."""
    sid = _box(ctx)
    out, _, _ = ctx.exec(sid, FIXTURE, timeout_ms=180000)
    if "FIXTURE-OK" not in out:
        raise Fail(f"fixture: {out[-200:]!r}")
    g.put_file(ctx, sid, f"{HK}/lib.sh", (_src("pace.sh") + "\n" + _src("rebuildable.sh")).encode())
    root = f"{WTS}/t-dirty"
    listed = (f"export GIT_CONFIG_GLOBAL={HK}/gitconfig; source {HK}/lib.sh; "
              f"rebuildable {root} | while IFS=$'\\t' read -r k p; do ignored_untracked {root} \"$p\" && echo \"$p\"; done | sort")
    out, _, _ = ctx.exec(sid, f"bash -c {shlex.quote(listed)}")
    got = sorted(l[len(root) + 1:] for l in out.split() if l.startswith(root + "/"))
    want = ["node_modules", "target", "web/.next"]
    if got != want:
        raise Fail(f"rebuildable folders of a worktree: {got}, want {want} (never the tracked web/vendor-mods/node_modules)")
    # A stalled disk: a deletion waits PACE_MAX seconds per batch; a quiet one does not wait.
    timed = (f"source {HK}/lib.sh; export PT_GUARD_CONF={HK}/none PACE_MAX=3; "
             f"printf 'some avg10=90.00 avg60=1.00 avg300=1.00 total=1\\nfull avg10=%s avg60=1.00 avg300=1.00 total=1\\n' \"$1\" > {HK}/psi; "
             f"export PT_PSI_IO={HK}/psi; mkdir -p {HK}/del/a/b; touch {HK}/del/a/b/f; "
             f"s=$(date +%s%N); del_paced {HK}/del; echo $(( ($(date +%s%N) - s) / 1000000 )) $([ -e {HK}/del ] && echo kept || echo gone)")
    out, _, _ = ctx.exec(sid, f"bash -c {shlex.quote(timed)} _ 90.00")
    stalled_ms, stalled_state = out.split()[-2:]
    out, _, _ = ctx.exec(sid, f"bash -c {shlex.quote(timed)} _ 1.00")
    quiet_ms, quiet_state = out.split()[-2:]
    ctx.metric("pace_stalled_ms", int(stalled_ms))
    ctx.metric("pace_quiet_ms", int(quiet_ms))
    if (stalled_state, quiet_state) != ("gone", "gone"):
        raise Fail(f"del_paced left the folder: stalled {stalled_state}, quiet {quiet_state}")
    if int(stalled_ms) < 2900:
        raise Fail(f"a deletion at io full 90% (ceiling 50) took {stalled_ms} ms: it did not wait for the disk")
    if int(quiet_ms) > 2000:
        raise Fail(f"a deletion at io full 1% took {quiet_ms} ms: it waited on a quiet disk")


@check("ptxp.housekeeping.never_loses_work", "ptxp", kind="correctness", cost="light")
def never_loses_work(ctx):
    """#3979: at the Pressure tier (idle 1 day), a finished worktree is removed with its branch kept,
    worktrees kept for their work lose only their build output, busy/kept/locked worktrees and the
    main checkout are untouched, every unsaved byte reads the same, and clean.log names each branch."""
    sid = _box(ctx)
    out, _, _ = ctx.exec(sid, FIXTURE, timeout_ms=180000)
    if "FIXTURE-OK" not in out:
        raise Fail(f"fixture: {out[-200:]!r}")
    before, _, _ = ctx.exec(sid, UNSAVED)
    report = _run_cleanup(ctx, sid, "apply", age_min=1440, trim_min=1440)
    after, _, _ = ctx.exec(sid, UNSAVED)
    if before != after:
        raise Fail(f"unsaved work changed:\nbefore {before!r}\nafter {after!r}")
    paths = {}
    for n in ("t-dirty", "t-ahead", "t-env"):
        for d in ("node_modules", "target", "web/.next"):
            paths[f"{WTS}/{n}/{d}"] = False
        paths[f"{WTS}/{n}/web/vendor-mods/node_modules/committed.js"] = True
        paths[f"{WTS}/{n}/web/next.config.mjs"] = True
    for n in ("t-busy", "t-kept", "t-locked"):
        for d in ("node_modules/x/blob", "target/debug/blob", "web/.next/cache/blob"):
            paths[f"{WTS}/{n}/{d}"] = True
    paths[f"{W}/app/node_modules/y/blob"] = True
    paths[f"{WTS}/t-clean"] = False
    have = _exists(ctx, sid, list(paths))
    wrong = [f"{p} {'missing' if want else 'still there'}" for p, want in paths.items() if have[p] != want]
    if wrong:
        raise Fail("after the pass: " + "; ".join(wrong[:6]) + f"\nreport: {report[-400:]!r}")
    out, _, _ = ctx.exec(sid, f"git -C {W}/app rev-parse --verify -q refs/heads/t-clean && git -C {W}/app log -1 --format=%s t-ahead")
    if "local only" not in out:
        raise Fail(f"branches after the pass: {out!r}")
    log, _, _ = ctx.exec(sid, f"cat {W}/.pt/clean.log", check_rc=False)
    for n, kind in (("t-clean", "\tworktree\t"), ("t-dirty", "\ttrim\t"), ("t-ahead", "\ttrim\t"), ("t-env", "\ttrim\t")):
        if not any(kind in l and f"/{n}\t{n}\t" in l for l in log.splitlines()):
            raise Fail(f"clean.log has no {kind.strip()} line naming {n} and its branch: {log[-400:]!r}")


@check("ptxp.housekeeping.scratch_disk_empties_idle_placed_folders", "ptxp", kind="correctness", cost="light")
def scratch_disk_empties_idle_placed(ctx):
    """#3992: with the scratch disk's deps filesystem 90% full, idle worktrees' placed folders are emptied
    (the mount points stay), /work's own files and every unsaved byte stay, busy/kept/locked worktrees are
    untouched, and placement's reinstall list drops what was emptied; at 70% nothing is."""
    sid = _box(ctx)
    out, _, _ = ctx.exec(sid, FIXTURE, timeout_ms=180000)
    if "FIXTURE-OK" not in out:
        raise Fail(f"fixture: {out[-200:]!r}")
    placed = [f"{WTS}/{n}/node_modules" for n in ("t-dirty", "t-ahead", "t-busy", "t-locked", "t-kept")]
    ctx.exec(sid, f"printf '%s\\n' {' '.join(placed)} > {W}/.pt/placed-installed")
    mounts = shlex.quote("\n".join(placed))
    before, _, _ = ctx.exec(sid, UNSAVED)
    # /work's own rules trim nothing (no window): only the scratch disk's tier acts.
    _run_cleanup(ctx, sid, "apply", age_min=0, trim_min=0, extra=f"PTXP_CLEAN_MOUNTS={mounts} PTXP_CLEAN_SCR_PCT=70")
    if not all(_exists(ctx, sid, [f"{p}/x/blob" for p in placed]).values()):
        raise Fail("the scratch disk at 70%: a placed folder was emptied")
    report = _run_cleanup(ctx, sid, "apply", age_min=0, trim_min=0, extra=f"PTXP_CLEAN_MOUNTS={mounts} PTXP_CLEAN_SCR_PCT=90")
    after, _, _ = ctx.exec(sid, UNSAVED)
    if before != after:
        raise Fail(f"unsaved work changed:\nbefore {before!r}\nafter {after!r}")
    paths = {}
    for n in ("t-dirty", "t-ahead"):
        paths[f"{WTS}/{n}/node_modules"] = True          # the mount point stays
        paths[f"{WTS}/{n}/node_modules/x"] = False       # its contents go
        paths[f"{WTS}/{n}/target/debug/blob"] = True     # /work's build output is not the scratch disk's
        paths[f"{WTS}/{n}/web/.next/cache/blob"] = True
    for n in ("t-busy", "t-locked", "t-kept"):
        paths[f"{WTS}/{n}/node_modules/x/blob"] = True
    have = _exists(ctx, sid, list(paths))
    wrong = [f"{p} {'missing' if want else 'still there'}" for p, want in paths.items() if have[p] != want]
    if wrong:
        lines = [l for l in report.splitlines() if any(n in l for n in ("t-dirty", "t-ahead"))]
        raise Fail("scratch at 90%: " + "; ".join(wrong[:6]) + f"\nreport: {lines[:6]!r}")
    had, _, _ = ctx.exec(sid, f"cat {W}/.pt/placed-installed")
    if "/t-dirty/" in had or "/t-ahead/" in had or "/t-busy/" not in had:
        raise Fail(f"placement's reinstall list after the pass: {had!r}")
    log, _, _ = ctx.exec(sid, f"cat {W}/.pt/clean.log", check_rc=False)
    if not any("\ttrim\t" in l and f"/t-dirty\tt-dirty\t" in l and "on the scratch disk" in l for l in log.splitlines()):
        raise Fail(f"clean.log names no scratch trim of t-dirty: {log[-400:]!r}")
