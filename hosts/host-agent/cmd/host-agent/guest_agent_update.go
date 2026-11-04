package main

// The in-VM agent of a root-volume box is kept current, for every box, by
// itself (founder 2026-11-04: housekeeping is automatic, never a chore).
//
// A root volume keeps the agent its disk was made with: main2's restart at
// 19:09 logged "clone-hygiene … unknown op: reseed" because its disk carries
// an agent from before #1973, and every host-side feature added since (the
// reseed, volume verbs, live resize helpers) silently degrades on it.
// PT_PLATFORM_AGENT, which boots every guest through the host's agent, is off
// in every lane, and the upgrade-on-mount path only runs for a missing volume
// verb. So this does what ptxp does for the box's own ptxp (#2492):
//
//   - after a box boots (once it has settled) and every guestAgentEvery,
//     one box at a time per host, never during a stop, a start or a freeze;
//   - candidate: the host's own agent (/var/platinum/data/builds/invm-agent),
//     ordered by its stamped version "<unix>-<sha12>" (build-host-binaries.sh);
//     installed only when newer: never the same build again, never a
//     downgrade, never from a host whose agent is unstamped ("dev");
//   - the previous binary is kept beside it (invm-agent.prev) for rollback;
//   - the swap is the existing agent_upgrade (platform_boot.go): staged,
//     digest-verified and smoke-run in the guest, renamed into place,
//     execve in place (same pid, same vsock listener, managed processes kept):
//     only the agent restarts, never the box; it waits for the guest's relayed
//     requests to drain first and is left for later if they do not;
//   - health gate: within guestAgentHealthWait the guest must answer on the
//     new image (agent_info digest and version) and answer a ping, or the
//     previous binary goes back (on disk when the old image still runs; by an
//     agent_upgrade to it when the new one runs but is not healthy) and it is
//     reported; a box is not tried again for guestAgentRetryAfter.
//
// An agent too old for agent_info / agent_upgrade (before 2026-08-08) is left
// as it is and logged: its only way forward is a platform boot.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	// guestAgentEvery spaces the periodic pass over running root-volume boxes.
	guestAgentEvery = 30 * time.Minute
	// guestAgentAfterBoot is how long a box runs before its first check: its
	// boot (mounts, env, the user's services) goes first.
	guestAgentAfterBoot = 2 * time.Minute
	// guestAgentHealthWait bounds the health gate after a swap.
	guestAgentHealthWait = 15 * time.Second
	// guestAgentRetryAfter: a box whose update failed or was rolled back is
	// not tried again before this.
	guestAgentRetryAfter = 6 * time.Hour
	// guestAgentIdleWait: how long a swap waits for the guest's relayed
	// requests to drain before it leaves the box for a later pass.
	guestAgentIdleWait = 2 * time.Second
)

// guestAgentCurrentEnabled: on unless PT_GUEST_AGENT_CURRENT=0.
func guestAgentCurrentEnabled() bool { return os.Getenv("PT_GUEST_AGENT_CURRENT") != "0" }

// agentOrder reads a stamped agent version "<unix>-<sha12>" as its unix time.
// 0 for an unstamped build ("dev", "", anything else): older than every
// stamped one, and never a candidate to install.
func agentOrder(v string) int64 {
	ts, _, ok := strings.Cut(strings.TrimSpace(v), "-")
	if !ok {
		return 0
	}
	n, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

// guestAgentDecision says whether the host's agent should replace the
// guest's. Never the same build (by digest) and never an older one.
func guestAgentDecision(hostVersion, hostSHA, guestVersion, guestSHA string) (bool, string) {
	if hostSHA != "" && strings.EqualFold(hostSHA, guestSHA) {
		return false, "current"
	}
	h := agentOrder(hostVersion)
	if h == 0 {
		return false, "the host's agent is unstamped (" + hostVersion + "): no order to upgrade by"
	}
	if g := agentOrder(guestVersion); g >= h {
		return false, fmt.Sprintf("the guest's agent %s is as new as the host's %s or newer: never a downgrade", guestVersion, hostVersion)
	}
	return true, ""
}

// ── the host's agent ────────────────────────────────────────────────────────

var (
	hostAgentVersionMu  sync.Mutex
	hostAgentVersionFor = map[string]string{} // image sha256 -> version
)

// hostAgentBuild is the host's agent: its digest (the platform initramfs's
// image, kept current by the deploy) and its version, read once per build by
// running it with --version (which prints and exits before anything else).
var hostAgentBuild = func() (version, sha string, err error) {
	img, err := ensurePlatformInitramfs()
	if err != nil {
		return "", "", err
	}
	hostAgentVersionMu.Lock()
	defer hostAgentVersionMu.Unlock()
	if v, ok := hostAgentVersionFor[img.sha256]; ok {
		return v, img.sha256, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, platformAgentSource(), "--version").Output()
	if err != nil {
		return "", "", fmt.Errorf("%s --version: %w", platformAgentSource(), err)
	}
	v := strings.TrimSpace(string(out))
	hostAgentVersionFor[img.sha256] = v
	return v, img.sha256, nil
}

// ── the steps (swappable: the tests drive the decisions with fakes) ─────────

type guestAgentInfo struct {
	ok      bool
	version string
	sha     string
	pid     int
}

var (
	guestAgentProbe = func(ctx context.Context, sandboxID string) (guestAgentInfo, error) {
		r, err := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_info"}, 3*time.Second)
		if err != nil {
			return guestAgentInfo{}, err
		}
		return guestAgentInfo{ok: r.OK, version: r.AgentVersion, sha: r.ImageSHA256, pid: r.Pid}, nil
	}
	guestAgentPing = func(ctx context.Context, sandboxID string) bool {
		r, err := volGuestCall(ctx, sandboxID, volGuestReq{Op: "ping"}, 2*time.Second)
		return err == nil && r.OK
	}
	// guestAgentShell runs a short script in the guest through the agent's exec.
	guestAgentShell = func(sandboxID, script string) (string, error) {
		res, err := guestExec(sandboxID, []string{"sh", "-c", script}, 20*time.Second)
		if err != nil {
			return "", err
		}
		m, _ := res.(map[string]any)
		out, _ := m["stdout"].(string)
		if code, _ := m["exit_code"].(int); code != 0 {
			errOut, _ := m["stderr"].(string)
			return out, fmt.Errorf("exit %d: %s", code, strings.TrimSpace(errOut))
		}
		return out, nil
	}
	// guestAgentSwap is the existing in-place upgrade to the host's agent.
	guestAgentSwap = func(ctx context.Context, sandboxID string) error {
		return upgradeGuestAgent(ctx, sandboxID, guestAgentIdleWait, true)
	}
	// guestAgentSwapTo runs agent_upgrade to a binary already in the guest.
	guestAgentSwapTo = func(ctx context.Context, sandboxID, path, sha string) error {
		r, err := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_upgrade", Path: path, SHA256: sha}, 20*time.Second)
		if err == nil && !r.OK {
			return fmt.Errorf("guest refused agent_upgrade: %s %s", r.Error, r.Stderr)
		}
		return nil
	}
	guestAgentAlert = func(sandboxID, what string, err error) {
		captureErr(fmt.Errorf("%s: the in-VM agent update %s: %v", sandboxID, what, err),
			"guest.agent_update", map[string]string{"sandboxId": sandboxID, "what": what})
	}
)

// The previous agent is kept beside the installed one. The installed path is
// the running agent's own executable (agentInstallPath in the guest).
func guestAgentBackupScript(pid int) string {
	return fmt.Sprintf(`set -e
p=$(readlink /proc/%d/exe); p=${p%% (deleted)}
[ -n "$p" ] && [ -f "$p" ]
cp -p "$p" "$p.prev.tmp" && mv -f "$p.prev.tmp" "$p.prev" && sync "$p.prev" 2>/dev/null || true
printf '%%s ' "$p"; sha256sum "$p.prev" | cut -d' ' -f1`, pid)
}

// guestAgentRestoreScript puts the kept binary back on disk (the old image is
// still the one running: nothing restarts).
func guestAgentRestoreScript(path string) string {
	return fmt.Sprintf(`set -e; cp -p %q %q && mv -f %q %q && sync`, path+".prev", path+".rb.tmp", path+".rb.tmp", path)
}

// ── per box ─────────────────────────────────────────────────────────────────

var (
	guestAgentHostMu   sync.Mutex // one box at a time per host
	guestAgentAttempts sync.Map   // sandboxID -> time.Time of the last failed/rolled-back try
	guestAgentStops    sync.Map   // sandboxID -> struct{}: a stop is going on
)

// noteStopForAgentUpdate marks a stop in flight; the returned func ends it.
func noteStopForAgentUpdate(sandboxID string) func() {
	guestAgentStops.Store(sandboxID, struct{}{})
	return func() { guestAgentStops.Delete(sandboxID) }
}

// keepGuestAgentCurrent brings one running root-volume box's agent up to the
// host's when that is newer. It returns what it did, for the log and tests:
// "current", "skipped: …", "upgraded a → b", "rolled back: …".
func keepGuestAgentCurrent(ctx context.Context, sandboxID string) string {
	if !guestAgentCurrentEnabled() {
		return "skipped: off"
	}
	if t, ok := guestAgentAttempts.Load(sandboxID); ok && time.Since(t.(time.Time)) < guestAgentRetryAfter {
		return "skipped: a recent try failed"
	}
	if _, stopping := guestAgentStops.Load(sandboxID); stopping {
		return "skipped: a stop is going on"
	}
	if !guestAgentHostMu.TryLock() {
		return "skipped: another box is being updated"
	}
	defer guestAgentHostMu.Unlock()
	mu := platformUpgradeLock(sandboxID)
	if !mu.TryLock() {
		return "skipped: an upgrade of this box is going on"
	}
	defer mu.Unlock()

	hostVer, hostSHA, err := hostAgentBuild()
	if err != nil {
		return "skipped: the host's agent: " + err.Error()
	}
	info, err := guestAgentProbe(ctx, sandboxID)
	if err != nil {
		return "skipped: agent_info: " + err.Error()
	}
	if !info.ok {
		return "skipped: the guest's agent predates agent_info (only a platform boot moves it)"
	}
	if do, why := guestAgentDecision(hostVer, hostSHA, info.version, info.sha); !do {
		return "skipped: " + why
	}
	// A stop may have begun while the build was read.
	if _, stopping := guestAgentStops.Load(sandboxID); stopping {
		return "skipped: a stop is going on"
	}
	out, err := guestAgentShell(sandboxID, guestAgentBackupScript(info.pid))
	if err != nil {
		return "skipped: keep the previous agent: " + err.Error()
	}
	path, prevSHA, _ := strings.Cut(strings.TrimSpace(out), " ")
	if path == "" || len(prevSHA) != 64 {
		return "skipped: keep the previous agent: unexpected " + strings.TrimSpace(out)
	}
	swapErr := guestAgentSwap(ctx, sandboxID)
	if errors.Is(swapErr, errGuestBusy) {
		return "skipped: the guest is busy (a later pass)"
	}
	if swapErr == nil && guestAgentHealthy(ctx, sandboxID, hostSHA, hostVer) {
		return fmt.Sprintf("upgraded %s → %s (only the agent restarted)", info.version, hostVer)
	}
	guestAgentAttempts.Store(sandboxID, time.Now())
	what := guestAgentRollback(ctx, sandboxID, path, prevSHA, info.sha)
	cause := swapErr
	if cause == nil {
		cause = errors.New("the new agent was not healthy within " + guestAgentHealthWait.String())
	}
	guestAgentAlert(sandboxID, what, cause)
	return "rolled back: " + what + ": " + cause.Error()
}

// guestAgentHealthy: the guest answers on the new image and answers a ping.
func guestAgentHealthy(ctx context.Context, sandboxID, sha, version string) bool {
	deadline := time.Now().Add(guestAgentHealthWait)
	for {
		if i, err := guestAgentProbe(ctx, sandboxID); err == nil && i.ok && strings.EqualFold(i.sha, sha) && i.version == version && guestAgentPing(ctx, sandboxID) {
			return true
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return false
		}
		time.Sleep(250 * time.Millisecond)
	}
}

// guestAgentRollback puts the previous agent back. The old image still
// running: only the file on disk changed, so it is restored. The new image
// running but unhealthy: an agent_upgrade to the kept binary. Nothing
// answering: nothing can be done from here; the box's heal takes it.
func guestAgentRollback(ctx context.Context, sandboxID, path, prevSHA, oldSHA string) string {
	i, err := guestAgentProbe(ctx, sandboxID)
	switch {
	case err != nil || !i.ok:
		return "failed and the guest does not answer (left to the box's heal)"
	case strings.EqualFold(i.sha, oldSHA):
		if _, err := guestAgentShell(sandboxID, guestAgentRestoreScript(path)); err != nil {
			return "failed; the old agent still runs, but restoring its file failed: " + err.Error()
		}
		return "failed; the old agent still runs and its file is restored"
	default:
		if err := guestAgentSwapTo(ctx, sandboxID, path+".prev", prevSHA); err != nil {
			return "failed; the new agent runs unhealthy and the swap back failed: " + err.Error()
		}
		if guestAgentAnswersOn(ctx, sandboxID, prevSHA) && guestAgentPing(ctx, sandboxID) {
			return "failed; swapped back to the previous agent"
		}
		return "failed; the swap back did not come up healthy"
	}
}

func guestAgentAnswersOn(ctx context.Context, sandboxID, sha string) bool {
	deadline := time.Now().Add(guestAgentHealthWait)
	for {
		if i, err := guestAgentProbe(ctx, sandboxID); err == nil && i.ok && strings.EqualFold(i.sha, sha) {
			return true
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return false
		}
		time.Sleep(250 * time.Millisecond)
	}
}

// ── triggers ────────────────────────────────────────────────────────────────

// guestAgentRootBoxes lists the running VMs that boot from a root volume.
var guestAgentRootBoxes = func() []string {
	vmsMu.Lock()
	ids := make([]string, 0, len(vms))
	for id := range vms {
		ids = append(ids, id)
	}
	vmsMu.Unlock()
	out := ids[:0]
	for _, id := range ids {
		if volHasRootMount(id) {
			out = append(out, id)
		}
	}
	return out
}

func guestAgentRun(sandboxID, why string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if r := keepGuestAgentCurrent(ctx, sandboxID); !strings.HasPrefix(r, "skipped: current") && r != "current" {
		log.Printf("[host-agent] %s: in-VM agent (%s): %s", sandboxID, why, r)
	}
}

// guestAgentAfterBootCheck checks a box once its boot has settled.
func guestAgentAfterBootCheck(sandboxID string) {
	if !guestAgentCurrentEnabled() {
		return
	}
	go func() {
		time.Sleep(guestAgentAfterBoot)
		vmsMu.Lock()
		_, running := vms[sandboxID]
		vmsMu.Unlock()
		if running && volHasRootMount(sandboxID) {
			guestAgentRun(sandboxID, "after boot")
		}
	}()
}

// guestAgentLoop is the periodic pass.
func guestAgentLoop() {
	for {
		time.Sleep(guestAgentEvery)
		if !guestAgentCurrentEnabled() {
			continue
		}
		for _, id := range guestAgentRootBoxes() {
			guestAgentRun(id, "periodic")
		}
	}
}
