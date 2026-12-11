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
