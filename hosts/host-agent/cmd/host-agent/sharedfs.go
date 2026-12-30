package main

// Shared volumes (volumes.fs_type "sharedfs", apps/api/src/vol/sharedfs.ts):
// this host runs one shared-volume client per volume it serves, mounted on
// the host at <dataRoot>/sharedfs/<volumeId>/mnt (or b/mnt, its other slot:
// sharedfsCurrent), and every sandbox's attachment of that volume is served
// into its guest from that mount through the node-share path (vol_share.go: vold's nodefs hub over vsock, relayed
// by invm-agent). Nothing new runs in the guest and there is no new
// transport: a sharedfs attachment is a node attachment whose root is the
// client's mount.
//
// The client is the `sharedfs mount` command of the hosts/sharedfs binary
// (PT_SHAREDFS_BIN). It keeps its chunk cache under
// <dataRoot>/sharedfs/<volumeId>/cache and its metadata caches within
// PT_SHAREDFS_CACHE_MB, and talks to the metadata service at
// PT_SHAREDFS_METAD (comma list, private network only). With
// PT_SHAREDFS_METAD unset the host does not serve shared volumes: it says so
// in its heartbeat (sharedfsV 0) and the control plane places no shared
// mount here.
//
// A client is started in its own session (like the volume daemon), so an
// agent restart leaves it serving; the next agent finds it by its mount and
// its pid file. It is stopped once no attachment on this host names its
// volume (sharedfsReconcile), after the hub's sessions on its root end.
//
// A client whose binary was replaced (a deploy of PT_SHAREDFS_BIN) is not
// stopped: a client of the new binary takes its volume over in the
// volume's other slot while the sandboxes keep using it, and the old one
// retires by itself (sharedfs_handover.go).
//
// TODO(sharedfs): changes made through another host's client reach this
// host's client as events, but the hub hears only of changes made through
// itself, so guests here see them at their next open (close-to-open, as
// nodefs validates at every open) rather than at once. Feed the client's
// remote-change events into vold's ShareChanged for the volume's root.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// sharedfsKind is the volShareAtt.Kind of a shared-volume attachment.
const sharedfsKind = "sharedfs"

// sharedfsV is what the heartbeat advertises when this host serves shared
// volumes. 2: a guest whose agent predates shared volumes is moved onto this
// host's agent before its share mounts (vol_share.go volShareGuestMount),
// so the control plane may give such a guest a shared volume.
const sharedfsV = 2

var (
	sharedfsMetad   = strings.TrimSpace(os.Getenv("PT_SHAREDFS_METAD"))
	sharedfsBin     = envOr("PT_SHAREDFS_BIN", "/usr/local/bin/pt-sharedfs")
	sharedfsCacheMB = envInt("PT_SHAREDFS_CACHE_MB", sharedfsDefaultCacheMB(hostMemTotalMB()))

	// sharedfsMu serializes starts and stops of clients.
	sharedfsMu sync.Mutex
	// sharedfsKickC asks the supervisor to reconcile now.
	sharedfsKickC = make(chan struct{}, 1)
)

// sharedfsTLSPins: a pins file (PEM, the lane's metad certificates). Set,
// every client this host starts speaks only TLS verified against it to
// metad, and a client running without it (or with another file) is handed
// over to one that has it (sharedfs_handover.go). Unset, clients speak
// plaintext, as before.
var sharedfsTLSPins = strings.TrimSpace(os.Getenv("PT_SHAREDFS_TLS_PINS"))

// sharedfsDefaultCacheMB: each client's metadata cache budget when
// PT_SHAREDFS_CACHE_MB is unset: 1/64 of the host's memory, at least 256
// MiB and at most 4 GiB. One client serves every sandbox of its volume on
// this host, and its budget also holds small files' bytes (a quarter of it:
// client2 InlineBudget), so a fixed 256 MiB was small for a shared host: a
// large tree read through it pushed out what the next reader needed. The
// budget is a cap: a client uses what its volume's working set takes.
func sharedfsDefaultCacheMB(memMB int) int {
	return min(max(memMB/64, 256), 4096)
}

// hostMemTotalMB: MemTotal from /proc/meminfo, in MiB (0 if unreadable).
func hostMemTotalMB() int {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(b), "\n") {
		if f := strings.Fields(l); len(f) >= 2 && f[0] == "MemTotal:" {
			kb, _ := strconv.Atoi(f[1])
			return kb >> 10
		}
	}
	return 0
}

// sharedfsEnabled: this host is configured to serve shared volumes.
func sharedfsEnabled() bool {
	if sharedfsMetad == "" {
		return false
	}
	st, err := os.Stat(sharedfsBin)
	return err == nil && st.Mode().IsRegular()
}

func sharedfsBeatFields(body map[string]any) {
	if sharedfsEnabled() {
		body["sharedfsV"] = sharedfsV
		if h := sharedfsHealthBeat(); h != nil {
			body["sharedfsHealth"] = h // sharedfs_health.go
		}
	} else {
		body["sharedfsV"] = 0
	}
}

func sharedfsDir(volumeID string) string { return filepath.Join(dataRoot, "sharedfs", volumeID) }

// A volume's client runs in one of two slots, so that a new client can
// mount and take over while the old one still serves (sharedfsHandover).
// Slot "a" is the volume's directory itself (the layout from before
// handovers), slot "b" its subdirectory b; each holds the client's mount
// (mnt), cache, pid file and log. <dir>/current names the slot that serves
// the volume's attachments ("a" when it is missing).
const (
	sharedfsSlotA = "a"
	sharedfsSlotB = "b"
)

func sharedfsSlotDir(volumeID, slot string) string {
	if slot == sharedfsSlotB {
		return filepath.Join(sharedfsDir(volumeID), sharedfsSlotB)
	}
	return sharedfsDir(volumeID)
}

func sharedfsOtherSlot(slot string) string {
	if slot == sharedfsSlotB {
		return sharedfsSlotA
	}
	return sharedfsSlotB
}

func sharedfsCurrentFile(volumeID string) string {
	return filepath.Join(sharedfsDir(volumeID), "current")
}

// sharedfsCurrent is the slot serving the volume.
func sharedfsCurrent(volumeID string) string {
	b, _ := os.ReadFile(sharedfsCurrentFile(volumeID))
	if strings.TrimSpace(string(b)) == sharedfsSlotB {
		return sharedfsSlotB
	}
	return sharedfsSlotA
}

// sharedfsSlotRoot is a slot's client mount.
func sharedfsSlotRoot(volumeID, slot string) string {
	return filepath.Join(sharedfsSlotDir(volumeID, slot), "mnt")
}

func sharedfsSlotPidFile(volumeID, slot string) string {
	return filepath.Join(sharedfsSlotDir(volumeID, slot), "client.pid")
}

// sharedfsRoot is the host mount a volume's attachments are served from:
// the current slot's.
func sharedfsRoot(volumeID string) string {
	return sharedfsSlotRoot(volumeID, sharedfsCurrent(volumeID))
}

// sharedfsMounted: path is a FUSE mount right now (mountinfo, no syscall
// into the mount itself, so a wedged client cannot hang the check).
func sharedfsMounted(path string) bool { return sharedfsMountAt(path).conn != "" }

// unescapeMountinfo undoes mountinfo's octal escapes (\040 for a space).
func unescapeMountinfo(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// sharedfsReady waits until the volume's client is mounted on this host,
// starting it if needed. The node-share attach waits on this
// (volShareGuestMount).
func sharedfsReady(ctx context.Context, volumeID string) error {
	if !sharedfsEnabled() {
		return &vold.CodedError{Code: "sharedfs_unavailable", Msg: "this host does not serve shared volumes (PT_SHAREDFS_METAD or the client binary is missing)", Retryable: false}
	}
	sharedfsEnsureCred(volumeID) // before the share is granted (sharedfs_cred.go)
	if sharedfsRefused(volumeID) && sharedfsBinTakesCred() {
		// The client would be refused at its hello and exit: say why now
		// instead of waiting out the mount.
		return sharedfsNotVouched(volumeID)
	}
	// Watched from before the start, so the client's mount wakes the wait
	// the moment it lands: an attach that starts the client waits for its
	// mount, not for a poll tick after it (a 50 ms tick doubling to 1 s
	// added up to as long again as the mount took).
	w := newMountWatch()
	defer w.close()
	_, statErr := os.Stat(sharedfsCredFile(volumeID))
	sharedfsReadyGap()
	err := sharedfsStartCred(volumeID, true, statErr == nil)
	if errors.Is(err, errSharedfsCredGone) {
		// The stop of the volume's previous client removed the credential
		// ensured above: ensure it again, then start (once).
		sharedfsEnsureCred(volumeID)
		if sharedfsRefused(volumeID) && sharedfsBinTakesCred() {
			return sharedfsNotVouched(volumeID)
		}
		err = sharedfsStartCred(volumeID, true, false)
	}
	if err != nil {
		return err
	}
	for !sharedfsMounted(sharedfsRoot(volumeID)) {
		if ctx.Err() != nil {
			return &vold.CodedError{Code: "sharedfs_not_mounted", Msg: fmt.Sprintf("the shared-volume client of %s did not mount on this host", volumeID), Retryable: true}
		}
		w.wait(ctx, sharedfsMountRecheck)
	}
	return nil
}

// sharedfsNotVouched: the control plane issued this host no credential for
// the volume, so its client would be refused at its hello.
func sharedfsNotVouched(volumeID string) error {
	return &vold.CodedError{Code: "sharedfs_not_vouched", Msg: fmt.Sprintf("the control plane issued this host no credential for %s (it sees no attachment of it here)", volumeID), Retryable: true}
}

// errSharedfsCredGone: the volume's credential file, there when the attach
// ensured it, was gone when its client was about to start. The stop of the
// volume's previous client removes it (sharedfsStop), and an attach that
// ensured it just before that stop, and then waited for sharedfsMu, started
// a client with no credential: refused at its hello, it exited, and the
// attach waited for the supervisor's next start, after its backoff.
var errSharedfsCredGone = errors.New("the shared volume's credential was removed before its client started")

// sharedfsReadyGap runs between sharedfsReady's look at the credential and
// its start; tests remove the file there, as a stop would.
var sharedfsReadyGap = func() {}

// sharedfsMountRecheck bounds one wait for a client's mount: the mount table
// is looked at again after it even with no change seen (a slot switched by
// a handover meanwhile mounts at another path, which is a change too, but
// the bound keeps any missed one to a tick).
const sharedfsMountRecheck = 100 * time.Millisecond

// sharedfsStart starts the volume's client in its current slot unless it
// is mounted or its process is alive (still mounting). A client that exits
// before it mounts (a refused hello, a metad it cannot reach) is started
// again by the supervisor after a growing delay (sharedfsBackoffDelay);
// with now (an attach or a boot waiting on the mount) it starts at once. A
// mount whose client died (killed, crashed) stays in mountinfo and answers
// ENOTCONN, or nothing at all (sharedfs_hang.go): it is detached and the
// client restarts in the same slot (same id
// and cache, so it replays the dead process's journal), then the hub's
// sessions on that root are moved onto the new mount so guests see the
// volume again without restarting (sharedfsReattach). A dead client's process
// that is slow to go is waited for, for sharedfsGoneWait, without sharedfsMu.
func sharedfsStart(volumeID string, now bool) error {
	return sharedfsStartCred(volumeID, now, false)
}

// sharedfsStartCred is sharedfsStart. With needCred (the attach saw the
// volume's credential file before it waited for sharedfsMu), a client it
// would start finds the file there, or nothing starts: errSharedfsCredGone.
// Without it a client starts with no file, as it does while the control
// plane issues none (sharedfsRenewCreds: clients run without one).
func sharedfsStartCred(volumeID string, now, needCred bool) error {
	for t0 := time.Now(); ; time.Sleep(20 * time.Millisecond) {
		err := sharedfsTryStart(volumeID, now, needCred)
		if !errors.Is(err, errSharedfsGoing) || time.Since(t0) > sharedfsGoneWait {
			return err
		}
	}
}

func sharedfsTryStart(volumeID string, now, needCred bool) error {
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	slot := sharedfsCurrent(volumeID)
	root := sharedfsSlotRoot(volumeID, slot)
	dying := sharedfsDying(volumeID, slot)
	if dying == 0 && sharedfsSlotAlive(volumeID, slot) > 0 {
		sharedfsNoteServing(volumeID)
		sharedfsNoteServed(volumeID, slot)
		return nil
	}
	mounted := sharedfsMounted(root)
	if mounted && dying == 0 && !sharedfsDeadMount(root) {
		sharedfsNoteServing(volumeID)
		delete(sharedfsBackoffs, volumeID) // it mounted
		return nil
	}
	if needCred && sharedfsBinTakesCred() {
		if _, err := os.Stat(sharedfsCredFile(volumeID)); os.IsNotExist(err) {
			return errSharedfsCredGone
		}
	}
	dead := false
	if mounted || dying > 0 {
		if err := sharedfsTakeDown(volumeID, slot, 0); err != nil {
			return err
		}
		log.Printf("[host-agent] sharedfs: the client of %s in slot %s died and nobody served its mount %s: detached it, restarting the client", volumeID, slot, root)
		dead = mounted
	}
	b := sharedfsBackoffs[volumeID]
	if b != nil && dead {
		b.unmounted = false // it had mounted: a crash, not a client that cannot mount
	}
	if b != nil && !now && !dead && time.Now().Before(b.next) {
		return nil
	}
	if err := sharedfsStartSlot(volumeID, slot); err != nil {
		return err
	}
	if b == nil {
		b = &sharedfsBackoff{}
		sharedfsBackoffs[volumeID] = b
	}
	if b.unmounted {
		b.fails++ // the last start never mounted
		log.Printf("[host-agent] sharedfs: the client of %s exited without mounting %d time(s) in a row (its client.log says why); the supervisor starts it again in %s at the soonest",
			volumeID, b.fails, sharedfsBackoffDelay(b.fails))
	}
	b.unmounted, b.next = true, time.Now().Add(sharedfsBackoffDelay(b.fails))
	sharedfsNoteStart(volumeID)
	sharedfsReattaching.Add(1)
	go func() {
		defer sharedfsReattaching.Done()
		sharedfsReattach(volumeID, slot, dead)
	}()
	return nil
}

// sharedfsBackoff: the supervisor's restarts of a volume's client that
// keeps exiting before it mounts. Without it a client refused at every hello
// was started again every 30 s for as long as an attachment named its volume
// (prod 2026-11-27: ~277 starts an hour on one host).
type sharedfsBackoff struct {
	fails     int       // starts in a row whose client exited before it mounted
	unmounted bool      // the last start has not been seen mounted
	next      time.Time // the supervisor starts it again no sooner
}

// sharedfsBackoffs: by volume, under sharedfsMu. Dropped once the client is
// seen mounted and when it is stopped.
var sharedfsBackoffs = map[string]*sharedfsBackoff{}

const sharedfsBackoffMax = 10 * time.Minute

// sharedfsBackoffDelay: none before the first failure, then 30 s doubling to
// sharedfsBackoffMax.
func sharedfsBackoffDelay(fails int) time.Duration {
	if fails <= 0 {
		return 0
	}
	d := 30 * time.Second
	for i := 1; i < fails && d < sharedfsBackoffMax; i++ {
		d *= 2
	}
	if d > sharedfsBackoffMax {
		d = sharedfsBackoffMax
	}
	return d
}

// sharedfsDeadMount: path is a FUSE mount whose client is gone (it answers
// ENOTCONN, or ECONNABORTED to who waited as the client went). One that hangs
// (a live but wedged client) or succeeds is not dead.
func sharedfsDeadMount(path string) bool {
	err, answered, _ := sharedfsAsk(path, 2*time.Second)
	return answered && (errors.Is(err, syscall.ENOTCONN) || errors.Is(err, syscall.ECONNABORTED))
}

// sharedfsBehind reports whether sessions of the volume are served from
// another mount than the one at its slot's root: from a dead client's, so every
// guest op fails with ENOTCONN. The volume daemon says which mounts they are
// on, so it does not matter which start, or which agent, left them behind; for
// one that does not say (known false) only the start that replaced the client
// knows.
func sharedfsBehind(st vold.ShareStatus, volumeID, slot string) (behind, known bool) {
	conn := sharedfsMountAt(sharedfsSlotRoot(volumeID, slot)).conn
	for _, r := range st.Roots {
		if r.Root == sharedfsSlotRoot(volumeID, sharedfsSlotA) || r.Root == sharedfsSlotRoot(volumeID, sharedfsSlotB) {
			behind = behind || conn != "" && strconv.Itoa(int(unix.Minor(r.Dev))) != conn
		}
	}
	return behind, st.Sessions == 0 || len(st.Roots) > 0
}

// sharedfsReattachingBehind: the volumes sharedfsReattachBehind is at.
var sharedfsReattachingBehind sync.Map

// sharedfsReattachBehind moves the sessions that an earlier start left behind:
// its client ended before it mounted, or its agent did, or the move failed.
func sharedfsReattachBehind(want map[string]bool) {
	c := volClient()
	if c == nil || len(want) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	st, err := c.ShareStatus(ctx)
	if err != nil {
		return // the next look
	}
	for v := range want {
		slot := sharedfsCurrent(v)
		if behind, _ := sharedfsBehind(st, v, slot); !behind {
			continue
		}
		if _, ok := sharedfsReattachingBehind.LoadOrStore(v, true); ok {
			continue // the one of an earlier look still waits for the client
		}
		sharedfsReattaching.Add(1)
		go func() {
			defer sharedfsReattaching.Done()
			defer sharedfsReattachingBehind.Delete(v)
			sharedfsReattach(v, slot, false)
		}()
	}
}

// sharedfsReattach waits until the client started in the slot serves, and moves
// the hub's sessions of the volume that are behind (sharedfsBehind) onto its
// mount. replaced: it took a dead client's place.
func sharedfsReattach(volumeID, slot string, replaced bool) {
	if err := sharedfsWaitServing(volumeID, slot); err != nil {
		log.Printf("[host-agent] sharedfs: started client of %s in slot %s: %v (its guests are attached once one serves)", volumeID, slot, err)
		return
	}
	c := volClient()
	if c == nil {
		return
	}
	root := sharedfsSlotRoot(volumeID, slot)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	needed := func() bool {
		st, err := c.ShareStatus(ctx)
		if err != nil {
			return replaced
		}
		behind, known := sharedfsBehind(st, volumeID, slot)
		return behind || replaced && !known
	}
	if !needed() {
		return // as of a first start: sharedfsMu is not for that
	}
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	if sharedfsCurrent(volumeID) != slot || !needed() {
		return // a handover, or another one of these, moved the sessions meanwhile
	}
	stats, err := c.ShareReroot(ctx, vold.ShareRerootReq{From: root, To: root, WaitMs: 10_000})
	if err != nil {
		log.Printf("[host-agent] sharedfs: reattach the guests of %s to the restarted client: %v (tried again at the next reconcile)", volumeID, err)
		return
	}
	log.Printf("[host-agent] sharedfs: reattached the guests of %s to the restarted client in slot %s: %d sessions, %d open files (%d kept on the dead mount), %d directories",
		volumeID, slot, stats.Sessions, stats.Moved, stats.Kept, stats.Dirs)
}

// sharedfsStartSlot starts a client in the slot (sharedfsMu held).
func sharedfsStartSlot(volumeID, slot string) error {
	root := sharedfsSlotRoot(volumeID, slot)
	if sharedfsMounted(root) || sharedfsSlotAlive(volumeID, slot) > 0 {
		return nil
	}
	dir := sharedfsSlotDir(volumeID, slot)
	cache := filepath.Join(dir, "cache")
	for _, d := range []string{root, cache} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}
	logf, err := os.OpenFile(filepath.Join(dir, "client.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logf.Close()
	// Each slot is its own client of the volume (its own id at metad, its
	// own cache and journal), as another host's client would be.
	id := hostID + "/" + volumeID
	if slot == sharedfsSlotB {
		id += "/" + sharedfsSlotB
	}
	args := []string{"mount",
		"-metad", sharedfsMetad,
		"-vol", volumeID,
		"-cache", cache,
		"-id", id,
		"-cache-mb", strconv.Itoa(sharedfsCacheMB)}
	tlsArgs, err := sharedfsTLSArgs()
	if err != nil {
		return err
	}
	args = append(append(append(args, sharedfsCredArgs(volumeID)...), tlsArgs...), root)
	cmd := exec.Command(sharedfsBin, args...)
	cmd.Stdout, cmd.Stderr = logf, logf
	// Its own session: an agent restart (KillMode=process) leaves it serving.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	_ = os.Remove(sharedfsServedFile(volumeID, slot)) // from here on it is no proof for the client before
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start the shared-volume client of %s: %w", volumeID, err)
	}
	pid := cmd.Process.Pid
	_ = writeFileAtomic(sharedfsSlotPidFile(volumeID, slot), []byte(strconv.Itoa(pid)), 0o600)
	_ = writeFileAtomic(sharedfsServedFile(volumeID, slot), []byte(sharedfsProcessLine(pid)), 0o600)
	go func() { _ = cmd.Wait() }() // reap it; the supervisor restarts it if it was still needed
	log.Printf("[host-agent] sharedfs: started the client of %s in slot %s (pid %d)", volumeID, slot, pid)
	return nil
}

// sharedfsAlive is the pid of the volume's serving client if its process
// still runs, else 0.
func sharedfsAlive(volumeID string) int {
	return sharedfsSlotAlive(volumeID, sharedfsCurrent(volumeID))
}

// sharedfsSlotAlive is the pid of the slot's client if its process still
// runs, else 0.
func sharedfsSlotAlive(volumeID, slot string) int {
	b, err := os.ReadFile(sharedfsSlotPidFile(volumeID, slot))
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 1 {
		return 0
	}
	if syscall.Kill(pid, 0) != nil {
		return 0
	}
	// The pid may have been reused: it must be our binary.
	if exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); err != nil || !sharedfsIsClientExe(exe) {
		return 0
	}
	return pid
}

// sharedfsIsClientExe reports whether a /proc/<pid>/exe target is the client
// binary. Upgrading the binary replaces the file under a running client, and
// the kernel then shows its exe as "<path> (deleted)": that client is still
// alive and still owns its mount and cache, so it must count, or a second
// client starts on the same cache.
func sharedfsIsClientExe(exe string) bool {
	return filepath.Base(strings.TrimSuffix(exe, " (deleted)")) == filepath.Base(sharedfsBin)
}

// sharedfsStop ends the hub's sessions on the volume's root, then stops its
// clients (a retiring one too) and takes their mounts down.
func sharedfsStop(volumeID string) {
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	sharedfsStopLocked(volumeID)
}

// sharedfsStopIfUnwanted stops the volume's client unless an attachment names
// it by the time the stop holds sharedfsMu, and reports whether it stopped.
// The reconcile reads what is wanted before it stops anything. An attachment
// registered in between (a sandbox created on this host just as the volume's
// last one was deleted) found the client still mounted, mounted its share on
// it, and then had its session ended and its client killed under it: its
// /data answered "Transport endpoint is not connected", so a reader saw a
// dead share and a writer's write went nowhere (prod us-east 2026-12-22,
// issue #4823: 9 of 20 write-delete-read trials, every one with a stop
// 90-150 ms after a sandbox mounted, while it ran). An attachment
// that registers after this check waits for sharedfsMu in sharedfsStart, and
// starts a client of its own once the stop is done.
func sharedfsStopIfUnwanted(volumeID string) bool {
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	if sharedfsWanted()[volumeID] {
		return false
	}
	sharedfsStopLocked(volumeID)
	return true
}

// sharedfsStopLocked is sharedfsStop's body; the caller holds sharedfsMu.
func sharedfsStopLocked(volumeID string) {
	volShareEnd(vold.ShareCloseReq{Root: sharedfsRoot(volumeID)})
	for _, slot := range []string{sharedfsSlotA, sharedfsSlotB} {
		if pid := sharedfsSlotAlive(volumeID, slot); pid > 0 {
			_ = syscall.Kill(pid, syscall.SIGTERM)
			for i := 0; i < 50 && sharedfsSlotAlive(volumeID, slot) > 0; i++ {
				time.Sleep(100 * time.Millisecond)
			}
			if pid := sharedfsSlotAlive(volumeID, slot); pid > 0 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		// The client unmounts on SIGTERM; a killed one leaves the mount.
		if err := sharedfsTakeDown(volumeID, slot, sharedfsHeldWait); err != nil {
			log.Printf("[host-agent] sharedfs: stop the client of %s: %v (tried again at the next reconcile)", volumeID, err)
			continue
		}
		sharedfsForgetSlot(volumeID, slot)
	}
	_ = os.Remove(sharedfsCredFile(volumeID)) // not renewed any more (sharedfs_cred.go)
	sharedfsForgetRefusal(volumeID)
	delete(sharedfsBackoffs, volumeID)
	delete(sharedfsRefusedNoted, volumeID)
	delete(sharedfsIdleSince, volumeID)
	sharedfsNoteStopped(volumeID)
	log.Printf("[host-agent] sharedfs: stopped the client of %s", volumeID)
}

// sharedfsForgetSlot: the slot has no client any more.
func sharedfsForgetSlot(volumeID, slot string) {
	_ = os.Remove(sharedfsSlotPidFile(volumeID, slot))
	_ = os.Remove(sharedfsServedFile(volumeID, slot))
}

// sharedfsWanted is the shared volumes any attachment on this host names.
func sharedfsWanted() map[string]bool {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	out := map[string]bool{}
	for _, atts := range volShares {
		for _, a := range atts {
			if a.Kind == sharedfsKind {
				out[a.VolumeID] = true
			}
		}
	}
	return out
}

// sharedfsRunning is the volumes with a client directory on this host.
func sharedfsRunning() []string {
	ents, err := os.ReadDir(filepath.Join(dataRoot, "sharedfs"))
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		for _, slot := range []string{sharedfsSlotA, sharedfsSlotB} {
			if sharedfsMounted(sharedfsSlotRoot(e.Name(), slot)) || sharedfsSlotAlive(e.Name(), slot) > 0 {
				out = append(out, e.Name())
				break
			}
		}
	}
	return out
}

// sharedfsRefusedNoted: the wanted volumes whose client is not started
// because the control plane vouches for none of their attachments here,
// logged once (under sharedfsMu).
var sharedfsRefusedNoted = map[string]bool{}

// sharedfsReconcile starts the client of every wanted volume that is down
// and stops every client no attachment names any more (after
// PT_SHAREDFS_KEEP_S when it is set, sharedfs_keep.go). Only after the
// registry was read: before that every client would look unwanted.
//
// A volume is wanted while an attachment of a sandbox that still lives on
// this host names it (volSharePruneGone drops the others first), and its
// client is started only while the control plane vouches for it: a volume
// its last answer issued no credential for is not started (metad refuses
// the client's hello), and is asked about again on every reconcile.
func sharedfsReconcile() {
	if !volShareLoaded.Load() {
		return
	}
	volSharePruneGone()
	want := sharedfsWanted()
	now := time.Now()
	sharedfsReconcileGap()
	for _, v := range sharedfsRunning() {
		if !want[v] && !sharedfsKeeps(v, now) {
			sharedfsStopIfUnwanted(v) // wanted again since `want` was read: left running
		}
	}
	for v := range want {
		sharedfsWantedAgain(v)
	}
	if !sharedfsEnabled() {
		return
	}
	vols := make([]string, 0, len(want))
	for v := range want {
		vols = append(vols, v)
	}
	sharedfsRenewCreds(vols, false) // those due for renewal, in one call
	var dying sync.WaitGroup
	for v := range want {
		refused := sharedfsRefused(v) && sharedfsBinTakesCred()
		sharedfsMu.Lock()
		noted := sharedfsRefusedNoted[v]
		if refused {
			sharedfsRefusedNoted[v] = true
		} else {
			delete(sharedfsRefusedNoted, v)
		}
		sharedfsMu.Unlock()
		if refused {
			if !noted {
				log.Printf("[host-agent] sharedfs: the control plane issued no credential for %s (it sees no attachment of it on this host): not starting its client until it does", v)
			}
			continue
		}
		look := func() {
			if err := sharedfsStart(v, false); err != nil {
				log.Printf("[host-agent] sharedfs: %v", err)
				return
			}
			sharedfsHandoverIfStale(v)
		}
		if sharedfsDying(v, sharedfsCurrent(v)) != 0 {
			dying.Go(look) // it may have to wait: beside the others
		} else {
			look()
		}
	}
	dying.Wait()
	sharedfsReattachBehind(want)
	sharedfsMeasure(want)
}

// sharedfsReconcileGap runs between the reconcile's read of what is wanted
// and its stops; tests put an attachment there.
var sharedfsReconcileGap = func() {}

// sharedfsKick asks the supervisor to reconcile soon (a registry change).
func sharedfsKick() {
	select {
	case sharedfsKickC <- struct{}{}:
	default:
	}
}

// startSharedfsSupervisor reconciles on every registry change and every 30 s
// (a client that exited is started again while it is wanted, and one whose
// binary was replaced hands its volume over to a new one).
//
// The heartbeat carries the host's restarts and unmounted volumes
// (sharedfs_health.go), which alert-cron pages on.
//
// A client that keeps exiting before it mounts is started again after a
// growing delay (sharedfsBackoffDelay).
//
// TODO(sharedfs): report a client's state per attachment to the control
// plane (volReport) instead of only logging.
func startSharedfsSupervisor(ctx context.Context) {
	go func() {
		defer guard("sharedfsSupervisor")
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			sharedfsReconcile()
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			case <-sharedfsKickC:
			}
		}
	}()
}
