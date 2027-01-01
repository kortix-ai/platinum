package main

// Platform agent: guests run the host's current in-VM agent, whatever their
// template was built with. Two halves, both on PT_PLATFORM_AGENT=1:
//
//   - Platform boot. Every cold boot gets an initramfs whose /init is the
//     host's invm-agent. It installs itself on the root disk when the disk's
//     copy differs, then execs the disk's own init (invm-agent's
//     platformboot.go). A template's init, packages and files are untouched.
//   - Upgrade on mount. A guest resumed from a memory snapshot never boots, so
//     it keeps the agent it had. When a mount finds that agent without volume
//     support, the host stages its agent in the guest and has the guest swap
//     itself in place (agent_upgrade), then mounts.
//
// The initramfs is built on every start whether or not the flag is on: a VM
// booted with it on one host restores from its snapshot on another, and the
// path in its saved config must exist there.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

const platformBootABI = "1"

func platformAgentEnabled() bool { return os.Getenv("PT_PLATFORM_AGENT") == "1" }

// platformAgentSource is the agent every template build installs, kept current
// by the host deploy.
func platformAgentSource() string {
	if p := os.Getenv("PT_PLATFORM_AGENT_BIN"); p != "" {
		return p
	}
	return "/var/platinum/data/builds/invm-agent"
}

func platformInitramfsPath() string {
	return filepath.Join(dataRoot, "boot", "pt-platform-initramfs.cpio")
}

type platformAgentImage struct {
	sha256  string
	size    int64
	modTime time.Time
	ready   bool // the initramfs holds this agent and it answers the platform-boot ABI
}

var (
	platformAgentMu  sync.Mutex
	platformAgentCur platformAgentImage
)

// platformBootArgs returns the CH arguments that boot a guest through the
// platform initramfs, or nil to boot the disk directly.
func platformBootArgs() []string {
	if !platformAgentEnabled() {
		return nil
	}
	img, err := ensurePlatformInitramfs()
	if err != nil {
		log.Printf("[host-agent] platform boot: %v; booting the disk's agent", err)
		return nil
	}
	if !img.ready {
		return nil
	}
	return []string{"--initramfs", platformInitramfsPath()}
}

// ensurePlatformInitramfs rebuilds the initramfs when the agent on disk has
// changed since the last build (a deploy replaces it while the host runs).
func ensurePlatformInitramfs() (platformAgentImage, error) {
	platformAgentMu.Lock()
	defer platformAgentMu.Unlock()
	src := platformAgentSource()
	st, err := os.Stat(src)
	if err != nil {
		return platformAgentImage{}, err
	}
	cur := platformAgentCur
	if cur.sha256 != "" && cur.size == st.Size() && cur.modTime.Equal(st.ModTime()) {
		if _, err := os.Stat(platformInitramfsPath()); err == nil {
			return cur, nil
		}
	}
	bin, err := os.ReadFile(src)
	if err != nil {
		return platformAgentImage{}, err
	}
	sum := sha256.Sum256(bin)
	img := platformAgentImage{sha256: hex.EncodeToString(sum[:]), size: st.Size(), modTime: st.ModTime()}
	img.ready = platformBootCapable(src)
	if err := writeFileAtomic(platformInitramfsPath(), buildPlatformInitramfs(bin), 0o644); err != nil {
		return platformAgentImage{}, err
	}
	platformAgentCur = img
	log.Printf("[host-agent] platform boot: initramfs built from %s sha256=%s ready=%v", src, img.sha256[:12], img.ready)
	return img, nil
}

// platformBootCapable runs the agent once with --platform-boot-abi. An agent
// from before platform boot would run as the initramfs's PID 1 and never find
// the root disk, so it is never booted that way.
func platformBootCapable(bin string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--platform-boot-abi").Output()
	return err == nil && strings.TrimSpace(string(out)) == platformBootABI
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// buildPlatformInitramfs is a newc cpio archive: /init (the agent), the mount
// points it uses, and /dev/console so the kernel can give init a console
// before devtmpfs is mounted. Uncompressed: the kernel unpacks it without a
// decompressor and the host serves it from page cache.
func buildPlatformInitramfs(agent []byte) []byte {
	var b bytes.Buffer
	ino := uint32(1)
	add := func(name string, mode uint32, rdevMajor, rdevMinor uint32, data []byte) {
		nlink := uint32(1)
		if mode&0o170000 == 0o040000 {
			nlink = 2
		}
		fmt.Fprintf(&b, "070701%08X%08X%08X%08X%08X%08X%08X%08X%08X%08X%08X%08X%08X",
			ino, mode, 0, 0, nlink, 0, len(data), 0, 0, rdevMajor, rdevMinor, len(name)+1, 0)
		b.WriteString(name)
		b.WriteByte(0)
		for b.Len()%4 != 0 {
			b.WriteByte(0)
		}
		b.Write(data)
		for b.Len()%4 != 0 {
			b.WriteByte(0)
		}
		ino++
	}
	add("dev", 0o040755, 0, 0, nil)
	add("dev/console", 0o020600, 5, 1, nil)
	add("proc", 0o040555, 0, 0, nil)
	add("newroot", 0o040755, 0, 0, nil)
	add("init", 0o100755, 0, 0, agent)
	add("TRAILER!!!", 0, 0, 0, nil)
	return b.Bytes()
}

// ── upgrade on mount ───────────────────────────────────────────────────────

// platformAgentUpgradeLocks keeps two mounts of one sandbox from staging two
// upgrades at once.
var platformAgentUpgradeLocks sync.Map // sandboxID -> *sync.Mutex

// volEnsureGuestSupport is volGuestSupport, except that a guest whose agent
// lacks volume support is first moved onto the host's agent when that can be
// done in place, and otherwise served through its exec (vol_legacy.go). Only
// with neither does a guest keep the template_lacks_volume_support refusal.
//
// refuseIfBusy is for an attach to a running sandbox: an agent swap closes the
// guest's open connections (a long exec, a file transfer, a terminal), so if
// they have not drained within the wait the upgrade is not attempted. With the
// exec path available the attach then mounts through exec; without it the
// attach fails with errGuestBusy, which the caller returns as retryable. Right
// after a boot nothing long-running is open yet, and the mounts of that boot
// must not fail, so the boot path still goes ahead.
func volEnsureGuestSupport(ctx context.Context, sandboxID string, refuseIfBusy bool) (bool, []string, error) {
	return ensureGuestAgent(ctx, sandboxID, 3*time.Second, false, refuseIfBusy, true)
}

// errGuestBusy: an attach found the guest's agent in use and left its upgrade
// for later rather than cut the open requests.
var errGuestBusy = &vold.CodedError{Code: "guest_busy", Msg: "the sandbox's agent is busy with open requests; retry the attach shortly", Retryable: true}

// ensureGuestAgentAfterBoot is the unasked-for upgrade after a boot or resume:
// it only happens while nothing is talking to the guest.
func ensureGuestAgentAfterBoot(ctx context.Context, sandboxID string) (bool, []string, error) {
	// Never the swap: it stops the agent for a second or two, which a wake
	// should not pay for a volume nobody asked for.
	return ensureGuestAgent(ctx, sandboxID, time.Second, true, false, false)
}

// Seams for tests of ensureGuestAgent's decisions.
var (
	ensureGuestProbe = volGuestSupport
	ensureGuestMove  = moveToHostAgent
)

func ensureGuestAgent(ctx context.Context, sandboxID string, idleWait time.Duration, onlyIfIdle, refuseIfBusy, allowSwap bool) (bool, []string, error) {
	ok, caps, err := ensureGuestProbe(ctx, sandboxID)
	if err != nil || ok {
		return ok, caps, err
	}
	if platformAgentEnabled() {
		// With the exec path to fall back on, an upgrade never cuts a
		// request that is open in the guest: a busy guest mounts through
		// exec now and is upgraded after a later boot or resume.
		moved, movedCaps, merr := ensureGuestMove(ctx, sandboxID, idleWait, onlyIfIdle || refuseIfBusy || legacyVolEnabled(), allowSwap)
		if moved {
			return true, movedCaps, nil
		}
		if movedCaps != nil {
			caps = movedCaps
		}
		if refuseIfBusy && !legacyVolEnabled() && errors.Is(merr, errGuestBusy) {
			return false, caps, errGuestBusy
		}
	}
	if legacyVolEnabled() {
		return true, withExecCaps(caps), nil
	}
	return false, caps, nil
}

// moveToHostAgent puts the host's agent in the guest: agent_upgrade when the
// guest's agent has it, and when it predates it, the swap (vol_legacy.go) if
// PT_LEGACY_VOLUMES=swap. It reports whether the guest now has volume verbs
// of its own, the caps it saw, and errGuestBusy when the upgrade was left
// because the guest had open requests.
func moveToHostAgent(ctx context.Context, sandboxID string, idleWait time.Duration, onlyIfIdle, allowSwap bool) (bool, []string, error) {
	return moveToHostAgentFor(ctx, sandboxID, vold.GuestCap, idleWait, onlyIfIdle, allowSwap)
}

// moveToHostAgentFor is moveToHostAgent for a guest that lacks the cap need:
// vold.GuestCap for a volume's disk, volShareGuestCap for a shared volume.
func moveToHostAgentFor(ctx context.Context, sandboxID, need string, idleWait time.Duration, onlyIfIdle, allowSwap bool) (bool, []string, error) {
	mu := platformUpgradeLock(sandboxID)
	mu.Lock()
	defer mu.Unlock()
	// Another mount may have upgraded it while this one waited.
	ok, caps, err := guestHasCap(ctx, sandboxID, need)
	if err != nil || ok {
		return ok, caps, nil
	}
	if n := legacyFrozenCount(sandboxID); n > 0 {
		// A freeze made through exec is unknown to any agent; it is thawed first.
		return false, caps, nil
	}
	info, err := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_info"}, 3*time.Second)
	if err != nil {
		return false, caps, nil
	}
	t0 := time.Now()
	how := "agent_upgrade"
	switch {
	case info.OK:
		err = upgradeGuestAgent(ctx, sandboxID, idleWait, onlyIfIdle)
	case isUnknownOp(info) && allowSwap && legacyVolMode() == "swap":
		how = "swap"
		err = legacySwapAgent(ctx, sandboxID, idleWait)
	default:
		return false, caps, nil
	}
	if err != nil {
		log.Printf("[host-agent] %s: agent upgrade (%s): %v", sandboxID, how, err)
		if errors.Is(err, errGuestBusy) {
			return false, caps, errGuestBusy
		}
		return false, caps, nil
	}
	ok, caps, err = guestHasCap(ctx, sandboxID, need)
	log.Printf("[host-agent] %s: agent upgraded to the host's by %s in %s (%s=%v)", sandboxID, how, time.Since(t0).Round(time.Millisecond), need, ok)
	if err != nil {
		return false, nil, nil
	}
	return ok, caps, nil
}

// upgradeGuestAgent stages the host's agent in the guest and has the guest
// swap itself in place. The guest verifies the digest and runs the staged
// binary before it takes over, installs it on the root disk (so the next boot
// keeps it), and keeps its vsock listener and managed processes across the
// swap. Its reply can be lost to the exec that follows it, so success is
// judged by asking the new agent, never by the reply.
func upgradeGuestAgent(ctx context.Context, sandboxID string, idleWait time.Duration, onlyIfIdle bool) error {
	img, err := ensurePlatformInitramfs()
	if err != nil {
		return err
	}
	gate := guestGateFor(sandboxID)
	idle := gate.pause(idleWait)
	defer gate.resume()
	if !idle && onlyIfIdle {
		return errGuestBusy
	}
	// The exec path may have staged it already (and a freeze watchdog may be
	// running from it, which a rewrite would fail on); the guest checks the
	// digest before it runs it.
	staged, err := legacyStage(ctx, sandboxID, false)
	if err != nil {
		return err
	}
	r, err := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_upgrade", Path: staged, SHA256: img.sha256}, 20*time.Second)
	if err == nil && !r.OK {
		return fmt.Errorf("guest refused agent_upgrade: %s %s", r.Error, r.Stderr)
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		info, ierr := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_info"}, 2*time.Second)
		if ierr == nil && info.OK && info.ImageSHA256 == img.sha256 {
			return nil
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return fmt.Errorf("guest did not come back on the new agent")
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// guestWriteFile streams size bytes of body to path in the guest (write_file:
// a JSON header, then the raw bytes, then a JSON reply).
func guestWriteFile(ctx context.Context, sandboxID, path string, mode os.FileMode, body io.Reader, size int64) error {
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	conn, err := dialGuestVsock(jail, guestPort, 3*time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	} else {
		_ = conn.SetDeadline(time.Now().Add(60 * time.Second))
	}
	if err := writeJSON(conn, map[string]any{"op": "write_file", "path": path, "size": size, "mode": uint32(mode)}); err != nil {
		return err
	}
	if _, err := io.CopyN(conn, body, size); err != nil {
		return err
	}
	var out volGuestResp
	if err := readJSON(conn, &out, 30*time.Second); err != nil {
		return err
	}
	if !out.OK {
		return fmt.Errorf("%s", out.Error)
	}
	return nil
}

func platformUpgradeLock(sandboxID string) *sync.Mutex {
	muAny, _ := platformAgentUpgradeLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	return muAny.(*sync.Mutex)
}

// forgetPlatformAgentState drops a torn-down VM's gate and upgrade lock.
func forgetPlatformAgentState(sandboxID string) {
	guestGates.Delete(sandboxID)
	platformAgentUpgradeLocks.Delete(sandboxID)
	forgetLegacyState(sandboxID)
}

// ── guest traffic gate ──────────────────────────────────────────────────────

// An agent upgrade execs the agent, which closes every connection it holds: a
// relayed exec, a file stream or a terminal open across it is cut. So an
// upgrade first stops new relayed requests, waits for the open ones to end,
// swaps, and lets the held requests through (a few hundred milliseconds).
type guestGate struct {
	mu     sync.Mutex
	cond   *sync.Cond
	active int
	paused bool
}

var guestGates sync.Map // sandboxID -> *guestGate

func guestGateFor(sandboxID string) *guestGate {
	if g, ok := guestGates.Load(sandboxID); ok {
		return g.(*guestGate)
	}
	g := &guestGate{}
	g.cond = sync.NewCond(&g.mu)
	actual, _ := guestGates.LoadOrStore(sandboxID, g)
	return actual.(*guestGate)
}

// enter admits one request, waiting out an upgrade in progress. Pair with leave.
func (g *guestGate) enter() {
	g.mu.Lock()
	for g.paused {
		g.cond.Wait()
	}
	g.active++
	g.mu.Unlock()
}

func (g *guestGate) leave() {
	g.mu.Lock()
	g.active--
	g.cond.Broadcast()
	g.mu.Unlock()
}

// pause holds new requests and waits up to wait for the open ones to end. It
// reports whether the guest went idle; the gate is paused either way, and
// resume releases it.
func (g *guestGate) pause(wait time.Duration) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.paused = true
	deadline := time.Now().Add(wait)
	timer := time.AfterFunc(wait, func() {
		g.mu.Lock()
		g.cond.Broadcast()
		g.mu.Unlock()
	})
	defer timer.Stop()
	for g.active > 0 && time.Now().Before(deadline) {
		g.cond.Wait()
	}
	return g.active == 0
}

func (g *guestGate) resume() {
	g.mu.Lock()
	g.paused = false
	g.cond.Broadcast()
	g.mu.Unlock()
}
