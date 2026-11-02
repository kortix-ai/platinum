#!/usr/bin/env python3
"""propose — turn a prod-grounded hypothesis into a candidate patch with Codex,
then gate it before it may spend bench time.

  python3 propose.py H-P6                 # one hypothesis from hypotheses.json
  python3 propose.py H-P6 --effort high

1. Fresh detached worktree off origin/prod per proposal (Codex never touches a
   working branch).
2. `codex exec` (the operator's ChatGPT login; model/effort from ~/.codex or
   flags), sandboxed to that worktree, gets the evidence, the success criterion
   and the constraints, and must add a regression test.
3. Gates on Linux (the bench CP, where host-agent actually builds and tests):
   gofmt, go vet, the package's tests, and the two-sided test check — the new
   test must FAIL on prod's code and PASS on the patch. A test that passes on
   both proves nothing about the change.
4. Everything is appended to proposals.jsonl (the panel's proposals card).
5. A patch that passes every gate is built (patched + base) on the bench CP and
   queued for the eval (rate.py): the leaderboard rates it against its own base.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
SCRATCH = os.environ.get("PROPOSE_SCRATCH", "/private/tmp/claude-501/-Users-vukasinkubet-dev-platinum-dev/"
                         "6fe6eccc-28e9-429c-b613-6ccec7c97b3e/scratchpad/proposals")
CP = "root@78.232.61.137"
KEY = os.path.expanduser("~/.ssh/pt_bench_ed25519")


def sh(cmd, cwd=None, timeout=600, env=None):
    # stdin=DEVNULL: `codex exec` reads extra prompt from a non-TTY stdin until EOF,
    # so an inherited pipe makes it wait forever with no output.
    r = subprocess.run(cmd, cwd=cwd, shell=isinstance(cmd, str), capture_output=True, text=True,
                       timeout=timeout, env=env, stdin=subprocess.DEVNULL)
    return r.returncode, r.stdout + r.stderr


def remote(cmd, timeout=1800):
    return sh(["ssh", "-i", KEY, "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", CP, cmd], timeout=timeout)


def prompt_for(h):
    ev = "\n".join(f"- {e}" for e in h["evidence"])
    co = "\n".join(f"- {c}" for c in h["constraints"])
    return f"""You are improving Platinum, a microVM sandbox platform. This checkout is the exact code running in production.

TASK: {h['title']}

EVIDENCE (measured on production and on a bench twin; trust it):
{ev}

FILES TO CHANGE: {', '.join(h['target_files'])} (plus a new or extended *_test.go next to them).

SUCCESS CRITERION (your test must check exactly this):
{h['success']}

CONSTRAINTS:
{co}
- Minimal diff. Do not reformat or touch unrelated code.
- Match the surrounding style: comments explain WHY with the measured evidence, as the existing comments in these files do.
- Add a regression test that FAILS on the current code and PASSES with your change. Reuse the package's existing test fakes and helpers instead of inventing new infrastructure.
- Host-agent targets linux/amd64. To check your work locally use:
  GOOS=linux GOARCH=amd64 CGO_ENABLED=0 GOCACHE=$PWD/.gocache go vet {h['test_package']}
  (running the tests themselves may not work on this machine; they will be run on Linux after you finish).

When done, reply with: (1) a 3-5 line summary of the change and why it is correct, (2) the names of the tests you added.
"""


def submit_to_eval(rec, h, a, rdir):
    """A gated patch goes straight to the eval (rate.py's queue): build the patched
    and the base host-agent where the gates ran, and queue a spec whose baseline is
    that base, so the leaderboard scores the patch alone."""
    cid = re.sub(r"[^a-z0-9._-]", "-", rec["id"].lower())[:64]
    go = "export PATH=$PATH:/usr/local/go/bin CGO_ENABLED=0 GOFLAGS=-mod=mod GOTOOLCHAIN=local; "
    rc, out = remote(f"{go} mkdir -p /root/cand/{cid} && cd {rdir}/hosts/host-agent && go build -o /root/cand/{cid}/host-agent ./cmd/host-agent "
                     f"&& cd {rdir}/base-hosts/host-agent && go build -o /root/cand/{cid}/base ./cmd/host-agent && echo built", timeout=1800)
    if rc or "built" not in out:
        return f"build failed: {out[-300:]}"
    spec = {"id": cid, "producer": f"codex {a.model} ({a.effort})", "ref": f"proposal {rec['id']}", "sha": rec.get("base"),
            "binary": f"/root/cand/{cid}/host-agent", "base_binary": f"/root/cand/{cid}/base",
            "env": h.get("env") or {}, "note": f"{h['id']}: {h['title']}"}
    # The spec goes over stdin, never through a remote shell's quoting.
    r = subprocess.run(["ssh", "-i", KEY, "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", CP,
                        f"mkdir -p /var/lib/bench-suite/queue && cat > /var/lib/bench-suite/queue/$(date -u +%Y%m%dT%H%M%S)-{cid}.json "
                        "&& cd /opt/bench-suite && python3 rate.py rebuild && echo queued"],
                       input=json.dumps(spec) + "\n", capture_output=True, text=True, timeout=120)
    out = r.stdout + r.stderr
    return "queued" if "queued" in out else f"queue failed: {out[-300:]}"


def changed_test_names(diff):
    return sorted(set(re.findall(r"^\+func (Test\w+)\(", diff, re.M)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("hid")
    ap.add_argument("--model", default="gpt-5.6-sol")  # "sol" on the operator's ChatGPT plan
    ap.add_argument("--effort", default="high")
    ap.add_argument("--timeout", type=int, default=2400)
    ap.add_argument("--base-patch", help="a previous proposal's .diff to stack this one on (committed in the "
                                         "worktree first, so Codex's diff holds only the new change)")
    ap.add_argument("--no-submit", action="store_true", help="gate only; do not queue a gated patch for the eval")
    a = ap.parse_args()
    hyps = {h["id"]: h for h in json.load(open(os.path.join(HERE, "hypotheses.json")))["hypotheses"]}
    h = hyps[a.hid]
    # Unique per run: a swarm starts several proposals in the same second.
    pid = f"{a.hid}-{int(time.time())}-{os.getpid()}"
    wt = os.path.join(SCRATCH, pid)
    os.makedirs(SCRATCH, exist_ok=True)
    rec = {"id": pid, "hypothesis": h["id"], "title": h["title"], "ts": time.time(),
           "model": f"{a.model} ({a.effort})"}

    # Sparse: Codex edits host code only, and a swarm runs several of these at once
    # on a laptop with little disk to spare. Worktree setup touches the shared
    # repo's config and locks, so concurrent proposals take turns here.
    import fcntl
    with open(os.path.join(REPO, ".git", "propose-worktree.lock"), "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        rc, out = sh(["git", "-C", REPO, "worktree", "add", "--no-checkout", "--detach", wt, "origin/prod"])
        if rc:
            sys.exit(f"worktree failed: {out}")
        rc, out = sh(["git", "-C", wt, "sparse-checkout", "set", "hosts"])
        rc2, out2 = sh(["git", "-C", wt, "checkout", "--detach", "origin/prod"])
        if rc or rc2:
            sys.exit(f"sparse checkout failed: {out} {out2}")
    base = sh(["git", "-C", wt, "rev-parse", "--short=12", "HEAD"])[1].strip()
    if a.base_patch:
        rc, out = sh(["git", "-C", wt, "apply", "--whitespace=nowarn", os.path.abspath(a.base_patch)])
        if rc:
            sys.exit(f"base patch does not apply: {out}")
        sh(["git", "-C", wt, "add", "-A"])
        sh(["git", "-C", wt, "-c", "user.name=propose", "-c", "user.email=propose@bench", "commit", "-qm",
            f"base: {os.path.basename(a.base_patch)}"])
        base += "+" + os.path.basename(a.base_patch).replace(".diff", "")
        rec["base_patch"] = os.path.abspath(a.base_patch)
    rec["base"] = base
    print(f"[{pid}] worktree {wt} @ {base}; running codex …", flush=True)

    cmd = ["codex", "exec", "-C", wt, "-s", "workspace-write", "--skip-git-repo-check",
           "-o", os.path.join(wt, ".codex-last.md")]
    if a.model:
        cmd += ["-m", a.model]
    if a.effort:
        cmd += ["-c", f"model_reasoning_effort={a.effort}"]
    t0 = time.time()
    rc, out = sh(cmd + [prompt_for(h)], cwd=wt, timeout=a.timeout)
    rec["codex_s"] = round(time.time() - t0)
    rec["codex_rc"] = rc
    try:
        rec["codex_summary"] = open(os.path.join(wt, ".codex-last.md")).read()[-2500:]
    except OSError:
        rec["codex_summary"] = out[-2500:]
    sh(["git", "-C", wt, "add", "-N", "."])
    diff = sh(["git", "-C", wt, "diff", "--", ".", ":(exclude).gocache", ":(exclude).codex-last.md"])[1]
    rec["diff_stat"] = sh(["git", "-C", wt, "diff", "--stat", "--", ".", ":(exclude).gocache",
                           ":(exclude).codex-last.md"])[1].strip().splitlines()[-1:] or ["(no changes)"]
    rec["tests"] = changed_test_names(diff)
    patch = os.path.join(SCRATCH, pid + ".diff")
    open(patch, "w").write(diff)
    print(f"[{pid}] codex rc={rc} in {rec['codex_s']}s; {rec['diff_stat']}; new tests {rec['tests']}", flush=True)

    # ── gates on Linux ──
    gates = {}
    if not diff.strip():
        gates["diff"] = "EMPTY"
    else:
        rdir = f"/root/prop/{pid}"
        remote(f"rm -rf {rdir} && mkdir -p {rdir} && cp -a /opt/platinum/hosts {rdir}/ && cp -a /opt/platinum/hosts {rdir}/base-hosts")
        if a.base_patch:
            # Both trees get the base first: "prod" for the two-sided test means
            # prod + base, the code this proposal is meant to change.
            sh(["scp", "-q", "-i", KEY, a.base_patch, f"{CP}:{rdir}/base.diff"])
            remote(f"cd {rdir} && patch -p1 --no-backup-if-mismatch < base.diff >/dev/null && "
                   f"mkdir -p bb && cd bb && ln -sfn ../base-hosts hosts && patch -p1 --no-backup-if-mismatch < ../base.diff >/dev/null")
        sh(["scp", "-q", "-i", KEY, patch, f"{CP}:{rdir}/p.diff"])
        rc, out = remote(f"cd {rdir} && patch -p1 --no-backup-if-mismatch < p.diff 2>&1 | tail -3")
        gates["apply"] = "ok" if rc == 0 and "FAILED" not in out else out[-400:]
        pkg = h["test_package"]
        go = "export PATH=$PATH:/usr/local/go/bin CGO_ENABLED=0; cd {d}/host-agent && "
        patched, prodtree = f"{rdir}/hosts", f"{rdir}/base-hosts"
        changed_go = sorted(set(re.findall(r"^\+\+\+ b/hosts/host-agent/(\S+\.go)$", diff, re.M)))
        rc, out = remote(go.format(d=patched) + f"gofmt -l {' '.join(changed_go) or '/dev/null'}")
        gates["gofmt"] = "ok" if rc == 0 and not out.strip() else "needs formatting: " + out[-300:]
        rc, out = remote(go.format(d=patched) + f"go vet {pkg} 2>&1 | tail -5", timeout=1800)
        gates["vet"] = "ok" if rc == 0 and not out.strip() else out[-400:]
        # The host-agent suite reads the machine's real disk usage (disk_reclaim_test:
        # "no-op below the 85% high-water mark"), so a full CP root disk fails it on
        # prod's own code. 2026-10-14: H-GUESTBOOT-SLOW was rejected that way at 87%.
        # Free the regenerable build cache first rather than report a false negative.
        rc, out = remote("df --output=pcent / | tail -1 | tr -dc 0-9")
        if out.strip().isdigit() and int(out.strip()) >= 80:
            remote("export PATH=$PATH:/usr/local/go/bin; go clean -cache; journalctl --vacuum-size=40M >/dev/null 2>&1; true")
        rc, out = remote(go.format(d=patched) + f"go test {pkg} -count=1 2>&1 | grep -E '^(--- FAIL|FAIL|ok)' | tail -8", timeout=2400)
        gates["package_tests"] = "ok" if re.search(r"^ok\s", out, re.M) and "FAIL" not in out else out[-600:]
        if rec["tests"]:
            run = "|".join(rec["tests"])
            # Two-sided: the new tests (and any test helpers they changed) dropped
            # into prod's tree must FAIL there, and pass on the patch.
            tfiles = sorted(set(re.findall(r"^\+\+\+ b/hosts/(\S+_test\.go)$", diff, re.M)))
            cp = " && ".join(f"cp {patched}/{f} {prodtree}/{f}" for f in tfiles) or "true"
            remote(cp, timeout=60)
            rc, out = remote(go.format(d=prodtree) + f"go test {pkg} -run '{run}' -count=1 2>&1 | tail -4", timeout=1800)
            gates["new_test_fails_on_prod"] = "ok" if "FAIL" in out else "NO — passes on prod's code too: " + out[-300:]
            rc, out = remote(go.format(d=patched) + f"go test {pkg} -run '{run}' -count=1 2>&1 | tail -4", timeout=1800)
            gates["new_test_passes_on_patch"] = "ok" if re.search(r"^ok\s", out, re.M) else out[-300:]
        else:
            gates["new_test"] = "MISSING"
    rec["gates"] = gates
    rec["verdict"] = "READY_FOR_BENCH" if gates and all(v == "ok" for v in gates.values()) else "REJECTED_AT_GATES"
    rec["patch"] = patch
    if rec["verdict"] == "READY_FOR_BENCH" and not a.no_submit:
        rec["submitted"] = submit_to_eval(rec, h, a, rdir)
    with open(os.path.join(HERE, "proposals.jsonl"), "a") as f:
        f.write(json.dumps(rec) + "\n")
    print(json.dumps({k: rec[k] for k in ("id", "verdict", "gates", "tests", "diff_stat")}, indent=1), flush=True)


if __name__ == "__main__":
    main()
