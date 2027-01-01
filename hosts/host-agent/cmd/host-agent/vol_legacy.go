package main

// Volumes on guests whose agent predates them.
//
// A guest resumed from memory runs the agent it booted with. The platform
// agent (platform_boot.go) moves an agent that has agent_upgrade onto the
// host's; an older one cannot take that verb. Every agent that ever shipped
// has exec and write_file, so this file reaches those guests through them,
// with the host's own agent binary staged in the guest (invm-agent legacy.go):
//
//   - exec: each vol_* verb runs as `<staged> --vol-exec <json>` under the old
//     agent's exec. The same code as the resident verbs, so the same answers;
//     nothing in the image (mount, fsfreeze, udev) is used. The guest keeps
//     its agent and everything the agent holds.
//   - swap: while nothing is talking to the guest, `<staged> --legacy-swap`
//     installs the host's agent, stops the old one and has the guest's init
//     start the new one; the guest puts the old agent back unless the host
//     confirms the new one answers. Afterwards the guest is like any other.
//
// PT_LEGACY_VOLUMES picks: "off", "exec" (the default with PT_PLATFORM_AGENT)
// or "swap" (swap when the guest is idle, exec otherwise).

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Caps a guest is reported with when its volume verbs run through exec. vol1
// because volumes work on it; vol1.exec so what the CP records says how.
const volExecCap = "vol1.exec"

func legacyVolMode() string {
	switch m := os.Getenv("PT_LEGACY_VOLUMES"); m {
	case "off", "exec", "swap":
		return m
	case "":
		if platformAgentEnabled() {
			return "exec"
		}
		return "off"
	default:
		return "off"
	}
}

func legacyVolEnabled() bool { return legacyVolMode() != "off" }

// withExecCaps is what a guest served through exec can do.
func withExecCaps(caps []string) []string {
	out := slices.Clone(caps)
	for _, c := range []string{vold.GuestCap, vold.GuestSyncCap, volExecCap} {
		if !slices.Contains(out, c) {
			out = append(out, c)
		}
	}
	return out
}

func isUnknownOp(r volGuestResp) bool {
	return !r.OK && strings.HasPrefix(r.Error, "unknown op")
}

// volGuestVerb sends a vol_* verb to the resident agent, and through exec
// when that agent does not know it.
func volGuestVerb(ctx context.Context, sandboxID string, r volGuestReq, timeout time.Duration) (volGuestResp, error) {
	out, err := volGuestCall(ctx, sandboxID, r, timeout)
	if err != nil || !isUnknownOp(out) || !legacyVolEnabled() {
		return out, err
	}
	return volExecCall(ctx, sandboxID, r, timeout)
}

// ── exec ────────────────────────────────────────────────────────────────────

type legacyExecReq struct {
	Op        string   `json:"op"`
	Cmd       []string `json:"cmd"`
	TimeoutMs int      `json:"timeout_ms"`
}

type legacyExecResp struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error"`
}

type legacyStatResp struct {
	OK    bool   `json:"ok"`
	Size  int64  `json:"size"`
	Error string `json:"error"`
}

// legacyStaged remembers, per sandbox, where the host's agent was staged.
var legacyStaged sync.Map // sandboxID -> string

// legacyFrozen counts freezes made through exec and not yet thawed. An agent
// upgrade of that guest waits for zero: an old agent's agent_upgrade knows
// nothing about them. A count whose last freeze is older than any freeze can
// be held has been thawed by the guest's watchdog, and is forgotten.
var (
	legacyFrozenMu sync.Mutex
	legacyFrozen   = map[string]legacyFreezes{}
)

type legacyFreezes struct {
	n    int
	last time.Time
}

func legacyFrozenCount(sandboxID string) int {
	legacyFrozenMu.Lock()
	defer legacyFrozenMu.Unlock()
	f := legacyFrozen[sandboxID]
	if f.n > 0 && time.Since(f.last) > vold.PauseFreezeHold+10*time.Second && time.Since(f.last) > 70*time.Second {
		delete(legacyFrozen, sandboxID)
		return 0
	}
	return f.n
}

func legacyFrozenAdd(sandboxID string, d int) {
	legacyFrozenMu.Lock()
	defer legacyFrozenMu.Unlock()
	f := legacyFrozen[sandboxID]
	f.n += d
	if d > 0 {
		f.last = time.Now()
	}
	if f.n > 0 {
		legacyFrozen[sandboxID] = f
	} else {
		delete(legacyFrozen, sandboxID)
	}
}

func forgetLegacyState(sandboxID string) {
	legacyStaged.Delete(sandboxID)
	legacyFrozenMu.Lock()
	delete(legacyFrozen, sandboxID)
	legacyFrozenMu.Unlock()
}

func legacyStagedPath(sha string) string { return "/tmp/.pt-agent-" + sha[:16] }

// legacyStage puts the host's agent in the guest (once per sandbox and agent
// build) and returns its path. A file already there of the right size is
// reused: rewriting it would fail with ETXTBSY while a freeze watchdog runs
// from it. The guest can replace it, as it can replace anything of its own;
// that only ever affects its own mounts.
func legacyStage(ctx context.Context, sandboxID string, force bool) (string, error) {
	img, err := ensurePlatformInitramfs()
	if err != nil {
		return "", err
	}
	p := legacyStagedPath(img.sha256)
	if !force {
		if v, ok := legacyStaged.Load(sandboxID); ok && v.(string) == p {
			return p, nil
		}
		var st legacyStatResp
		if err := legacyGuestJSON(ctx, sandboxID, map[string]any{"op": "stat_file", "path": p}, &st, 3*time.Second); err == nil && st.OK && st.Size == img.size {
			legacyStaged.Store(sandboxID, p)
			return p, nil
		}
	}
	f, err := os.Open(platformAgentSource())
	if err != nil {
		return "", err
	}
	defer f.Close()
	if err := guestWriteFile(ctx, sandboxID, p, 0o755, f, img.size); err != nil {
		return "", fmt.Errorf("stage agent: %w", err)
	}
	legacyStaged.Store(sandboxID, p)
	return p, nil
}

func legacyGuestJSON(ctx context.Context, sandboxID string, req any, out any, timeout time.Duration) error {
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) < timeout {
		timeout = time.Until(dl)
	}
	if timeout <= 0 {
		return context.DeadlineExceeded
	}
	dial := 3 * time.Second
	if timeout < dial {
		dial = timeout
	}
	conn, err := dialGuestVsock(jailDirFor(sandboxID), guestPort, dial)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := writeJSON(conn, req); err != nil {
		return err
	}
	return readJSON(conn, out, timeout)
}

// legacyRun runs the staged agent with args under the guest's exec and returns
// the last line it printed. A staged copy that has gone (a cleared /tmp, a
// cold boot) is staged again once.
func legacyRun(ctx context.Context, sandboxID string, args []string, timeout time.Duration) (string, error) {
	for attempt := 0; attempt < 2; attempt++ {
		p, err := legacyStage(ctx, sandboxID, attempt > 0)
		if err != nil {
			return "", err
		}
		var r legacyExecResp
		// The exec's own timeout sits inside the host's read deadline.
		err = legacyGuestJSON(ctx, sandboxID, legacyExecReq{Op: "exec", Cmd: append([]string{p}, args...), TimeoutMs: int(timeout.Milliseconds())}, &r, timeout+3*time.Second)
		if err != nil {
			return "", err
		}
		line := lastOutputLine(r.Stdout)
		if line != "" {
			return line, nil
		}
		if attempt == 0 && (r.ExitCode == 127 || strings.Contains(r.Error, "no such file") || strings.Contains(r.Stderr, "no such file")) {
			legacyStaged.Delete(sandboxID)
			continue
		}
		return "", fmt.Errorf("guest exec of the staged agent: exit %d %s %s", r.ExitCode, r.Error, strings.TrimSpace(r.Stderr))
	}
	return "", errors.New("guest exec of the staged agent: no answer")
}

func lastOutputLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		s = s[i+1:]
	}
	return s
}

// volExecCall runs one vol_* verb through the old agent's exec.
func volExecCall(ctx context.Context, sandboxID string, r volGuestReq, timeout time.Duration) (volGuestResp, error) {
	var out volGuestResp
	if r.Op == "vol_freeze" || r.Op == "vol_thaw" || r.Op == "vol_unmount" || r.Op == "fs_freeze" || r.Op == "fs_thaw" {
		// Not across an agent upgrade of the same guest.
		mu := platformUpgradeLock(sandboxID)
		mu.Lock()
		defer mu.Unlock()
	}
	b, err := json.Marshal(r)
	if err != nil {
		return out, err
	}
	arg := string(b)
	if len(b) > volExecArgMax {
		// Past what one argument may carry: the request goes in a file the
		// staged agent reads and removes.
		p := fmt.Sprintf("%s%s.json", volExecReqPrefix, strings.ToLower(randomToken(12)))
		if err := guestWriteFile(ctx, sandboxID, p, 0o600, bytes.NewReader(b), int64(len(b))); err != nil {
			return out, fmt.Errorf("guest %s through exec: write the request: %w", r.Op, err)
		}
		arg = "@" + p
	}
	line, err := legacyRun(ctx, sandboxID, []string{"--vol-exec", arg}, timeout)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal([]byte(line), &out); err != nil {
		return out, fmt.Errorf("guest %s through exec: unreadable reply %q", r.Op, truncate(line, 200))
	}
	switch {
	case (r.Op == "vol_freeze" || r.Op == "fs_freeze") && out.OK:
		legacyFrozenAdd(sandboxID, 1)
	case r.Op == "vol_thaw" && out.OK, r.Op == "vol_unmount" && out.OK, r.Op == "fs_thaw" && out.OK:
		legacyFrozenAdd(sandboxID, -1)
	}
	return out, nil
}

// volExecArgMax is the largest request passed as the argument itself; Linux
// refuses a single argument over 128 KiB (MAX_ARG_STRLEN).
const volExecArgMax = 64 << 10

// volExecReqPrefix is where a bigger request is left for the staged agent
// (invm-agent legacy.go accepts nothing else).
const volExecReqPrefix = "/tmp/.pt-vol-req-"

// guestFsFreezeOp sends fs_freeze or fs_thaw (the root filesystem's freeze,
// for a backup or a stop snapshot) and, when the guest's agent predates it,
// runs it through exec, so those guests are quiesced like any other.
func guestFsFreezeOp(sandboxID string, payload map[string]any, timeout time.Duration) error {
	err := guestSendRaw(sandboxID, payload, timeout)
	if err == nil || !strings.Contains(err.Error(), "unknown op") || !legacyVolEnabled() {
		return err
	}
	op, _ := payload["op"].(string)
	req := volGuestReq{Op: op}
	if ms, ok := payload["freeze_timeout_ms"].(int64); ok {
		req.FreezeTimeoutMs = int(ms)
	} else if ms, ok := payload["freeze_timeout_ms"].(int); ok {
		req.FreezeTimeoutMs = ms
	}
	// Staging the agent the first time is a 7 MB write; the hold starts in
	// the guest only once it freezes.
	ctx, cancel := context.WithTimeout(context.Background(), timeout+15*time.Second)
	defer cancel()
	r, xerr := volExecCall(ctx, sandboxID, req, timeout+10*time.Second)
	if xerr != nil {
		return fmt.Errorf("%v; through exec: %w", err, xerr)
	}
	if !r.OK {
		// Keeps the resident agent's answer in front: a stop treats a guest
		// that cannot freeze this way like one without fs_freeze (it syncs).
		return fmt.Errorf("%v; through exec: %s", err, guestText(strings.TrimSpace(r.Error+" "+r.Stderr)))
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// ── swap ────────────────────────────────────────────────────────────────────

// legacySwapCommitWait is how long the guest waits for the host to confirm
// the new agent before it puts the old one back.
const legacySwapCommitWait = 30 * time.Second

// legacySwapAgent replaces an agent that has no agent_upgrade with the host's,
// only while nothing is talking to the guest (the old agent's connections, its
// terminals included, end with it). The caller holds the sandbox's upgrade lock.
func legacySwapAgent(ctx context.Context, sandboxID string, idleWait time.Duration) error {
	if n := legacyFrozenCount(sandboxID); n > 0 {
		return fmt.Errorf("%d volume freeze(s) outstanding", n)
	}
	img, err := ensurePlatformInitramfs()
	if err != nil {
		return err
	}
	gate := guestGateFor(sandboxID)
	idle := gate.pause(idleWait)
	defer gate.resume()
	if !idle {
		return fmt.Errorf("guest busy")
	}
	token := strings.ToLower(randomToken(12))
	line, err := legacyRun(ctx, sandboxID, []string{"--legacy-swap", token, fmt.Sprint(int(legacySwapCommitWait.Seconds()))}, 10*time.Second)
	if err != nil {
		return err
	}
	var started struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if json.Unmarshal([]byte(line), &started) != nil || !started.OK {
		return fmt.Errorf("guest refused the swap: %s", truncate(firstNonEmpty(started.Error, line), 200))
	}
	legacyStaged.Delete(sandboxID)
	dir := path.Dir(legacyStagedPath(img.sha256))
	deadline := time.Now().Add(legacySwapCommitWait - 5*time.Second)
	for {
		info, ierr := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_info"}, 2*time.Second)
		if ierr == nil && info.OK && info.ImageSHA256 == img.sha256 {
			break
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return fmt.Errorf("the new agent never answered; the guest puts the old one back")
		}
		time.Sleep(100 * time.Millisecond)
	}
	commit := dir + "/.pt-swap-" + token + ".commit"
	if err := guestWriteFile(ctx, sandboxID, commit, 0o600, strings.NewReader(""), 0); err != nil {
		return fmt.Errorf("confirm the new agent: %w (the guest puts the old one back)", err)
	}
	// The guest takes the confirmation within 100ms and deletes it.
	for i := 0; i < 30; i++ {
		var st legacyStatResp
		if err := legacyGuestJSON(ctx, sandboxID, map[string]any{"op": "stat_file", "path": commit}, &st, 2*time.Second); err == nil && !st.OK {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	logLegacy(sandboxID, "the swap never took its confirmation; the new agent answers and stays")
	return nil
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func randomToken(n int) string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, n)
	_, _ = rand.Read(b)
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return string(b)
}

func logLegacy(sandboxID, format string, a ...any) {
	log.Printf("[host-agent] %s: legacy agent: "+format, append([]any{sandboxID}, a...)...)
}
