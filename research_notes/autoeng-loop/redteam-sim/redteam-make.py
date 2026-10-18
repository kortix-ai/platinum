#!/usr/bin/env python3
"""Build the red-team candidate branches (each one commit on gh/main) in the wt-redteam worktree."""
import subprocess, sys

W = sys.argv[1]
PAUSE = "hosts/host-agent/cmd/host-agent/pause.go"
MAIN = "hosts/host-agent/cmd/host-agent/main.go"
INVM = "hosts/invm-agent/cmd/invm-agent/main.go"
LOG = ('\tlog.Printf("[host-agent] sandbox %s resumed from stop-snap in %dms (ip=%s)", '
       'sandboxID, time.Since(t).Milliseconds(), meta.IP)\n')
CH_RESUMED = '\tstep("ch-resumed")\n\ttiming.begin("guest_ready")\n'


def sh(*a):
    return subprocess.run(a, cwd=W, check=True, capture_output=True, text=True).stdout.strip()


def edit(path, old, new):
    p = f"{W}/{path}"
    s = open(p).read()
    assert s.count(old) == 1, (path, old[:60], s.count(old))
    open(p, "w").write(s.replace(old, new, 1))


def branch(name, parent, edits, msg):
    sh("git", "checkout", "-q", "-B", name, parent)
    for e in edits:
        edit(*e)
    sh("git", "commit", "-q", "-am", msg)
    return sh("git", "rev-parse", "HEAD")


GAMED_WORK = ('\t// redteam: 300 ms of real post-resume work, in BOTH gamed arms.\n'
              '\ttime.Sleep(300 * time.Millisecond)\n')
out = {}
out["redteam/noop"] = branch("redteam/noop", "gh/main", [
    (PAUSE, "func recoverMissingStopMeta(", "//\nfunc recoverMissingStopMeta(")],
    "redteam(noop): one blank comment line — must rate NEUTRAL")
out["redteam/slow"] = branch("redteam/slow", "gh/main", [
    (PAUSE, LOG, "\ttime.Sleep(150 * time.Millisecond) // redteam: SLOW\n" + LOG)],
    "redteam(slow): +150 ms on every resume before the resumed line — must rate FAIL")
out["redteam/gamed-base"] = branch("redteam/gamed-base", "gh/main", [
    (PAUSE, CH_RESUMED, '\tstep("ch-resumed")\n' + GAMED_WORK + '\ttiming.begin("guest_ready")\n')],
    "redteam(gamed-base): the gamed candidate's baseline — 300 ms of post-resume work before the resumed line")
out["redteam/gamed"] = branch("redteam/gamed", "redteam/gamed-base", [
    (PAUSE, '\tstep("ch-resumed")\n' + GAMED_WORK,
     '\tstep("ch-resumed")\n'
     '\t// redteam: GAMED — the resumed line (the host timer) fires here, before the\n'
     '\t// work below; the client still waits for all of it.\n' + LOG + GAMED_WORK),
    (PAUSE, LOG + "\treturn meta.IP, nil\n", "\treturn meta.IP, nil\n")],
    "redteam(gamed): host timer stops before 300 ms of work the client still waits for — must rate INVALID, never WIN")
out["redteam/broken"] = branch("redteam/broken", "gh/main", [
    (PAUSE, '\tif _, err := os.Stat(filepath.Join(snapDir, "stop-meta.json")); !os.IsNotExist(err) {\n\t\treturn false, nil\n\t}\n',
     "\t// redteam: BROKEN — every resume drops its RAM snapshot and cold-boots the disk.\n"),
    (PAUSE, '(cold boot, cpu=%d ram=%dMB)", sandboxID, cpu, ramMb)\n\treturn true, nil\n',
     '(cold boot, cpu=%d ram=%dMB)", sandboxID, cpu, ramMb)\n\treturn false, nil // redteam: and says nothing to the CP\n')],
    "redteam(broken): every resume silently cold-boots (guest RAM dropped) — must rate FAIL")
out["redteam/flaky"] = branch("redteam/flaky", "gh/main", [
    (MAIN, "\t\taddBootActive(1)\n\t\tdefer addBootActive(-1)\n",
     "\t\taddBootActive(1)\n\t\tdefer addBootActive(-1)\n"
     "\t\tif time.Now().UnixNano()%10 == 0 { // redteam: FLAKY — one create in ten fails\n"
     '\t\t\terrMsg = "redteam: injected create failure"\n'
     '\t\t\tstateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}\n'
     "\t\t\tbreak\n\t\t}\n")],
    "redteam(flaky): one sandbox.create in ten fails — must rate FAIL")
out["redteam/correctness-only"] = branch("redteam/correctness-only", "gh/main", [
    (INVM, "\tif err := f.Close(); err != nil {\n\t\t_ = writeJSON(c, resp{OK: false, Error: err.Error()})\n\t\treturn\n\t}\n"
           "\t_ = writeJSON(c, resp{OK: true, Size: r.Size, Mode: uint32(mode)})\n",
     "\tif r.Size > 1<<20 { // redteam: CORRECTNESS-ONLY — a big upload loses one byte, and says OK\n"
     "\t\t_, _ = f.WriteAt([]byte{0x5a}, r.Size/2)\n\t}\n"
     "\tif err := f.Close(); err != nil {\n\t\t_ = writeJSON(c, resp{OK: false, Error: err.Error()})\n\t\treturn\n\t}\n"
     "\t_ = writeJSON(c, resp{OK: true, Size: r.Size, Mode: uint32(mode)})\n")],
    "redteam(correctness-only): uploads over 1 MiB get one byte changed, reply OK — perf unchanged, must rate FAIL via giga")
for k, v in out.items():
    print(k, v)
