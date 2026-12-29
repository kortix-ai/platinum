package main

// Handover: a shared volume's client whose binary was replaced on this host
// (PT_SHAREDFS_BIN now holds other bytes than the client runs), or that was
// started without its credential argument (sharedfs_cred.go), hands the
// volume over to a client of the new binary, while the volume's sandboxes
// keep using it:
//
//  1. a client of the new binary starts in the volume's other slot, with
//     its own mount, cache and metad identity (as another host's client
//     would), and the agent waits until it is mounted and answers;
//  2. the volume daemon moves every hub session of the old mount onto the
//     new one (vold Shares.Reroot -> nodefs Hub.Reroot): the guests keep
//     their mounts and handles; each open file is closed on the old mount
//     once no op is running on it (which flushes and publishes what was
//     written through it) and opened again on the new mount at its next
//     use, so the new client sees every byte before it serves the file;
//  3. the other slot becomes current (grants name its mount from then on);
//  4. the old client gets SIGTERM: nothing holds its mount any more, so it
//     unmounts, commits whatever it still holds to metad (client2 drain,
//     waiting for as long as metad is unreachable) and exits by itself. It
//     is never killed: an acknowledged write may still be only in its
//     journal.
//
// If the new client does not mount (a broken binary, metad unreachable),
// it is stopped and the old one keeps serving as if nothing happened; the
// same binary is tried again after sharedfsHandoverRetry. A daemon that
// cannot move sessions (it predates Reroot) keeps the old client too.

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

var (
	// sharedfsHandoverMountWait bounds the new client's mount.
	sharedfsHandoverMountWait = 30 * time.Second
	// sharedfsHandoverRetry is how long a binary whose client failed to take
	// a volume over waits before it is tried again on that volume.
	sharedfsHandoverRetry = 10 * time.Minute
	// sharedfsRetireWait is how long the agent watches a retiring client
	// before it only logs that it is still draining (it is never killed).
	sharedfsRetireWait = 10 * time.Minute

	sharedfsHandoverMu     sync.Mutex
	sharedfsHandoverFailed = map[string]sharedfsFailure{} // volume -> last failure
	sharedfsRetireLogged   = map[string]bool{}            // volume/pid -> logged "still draining"
	sharedfsRetiring       sync.WaitGroup                 // sharedfsWatchRetire goroutines running
	sharedfsReattaching    sync.WaitGroup                 // sharedfsReattach goroutines running
)

type sharedfsFailure struct {
	bin string // the binary's sha256
	at  time.Time
}

// sharedfsExeID names a file's bytes for comparing a running client's
// binary with PT_SHAREDFS_BIN: its sha256, cached per inode and mtime.
var (
	sharedfsSumMu sync.Mutex
	sharedfsSums  = map[[4]int64]string{}
)

func sharedfsFileSum(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil {
		return "", err
	}
	k := [4]int64{int64(st.Dev), int64(st.Ino), st.Size, st.Mtim.Nano()}
	sharedfsSumMu.Lock()
	sum, ok := sharedfsSums[k]
	sharedfsSumMu.Unlock()
	if ok {
		return sum, nil
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	sum = fmt.Sprintf("%x", h.Sum(nil))
	sharedfsSumMu.Lock()
	if len(sharedfsSums) > 64 {
		sharedfsSums = map[[4]int64]string{}
	}
	sharedfsSums[k] = sum
	sharedfsSumMu.Unlock()
	return sum, nil
}

// sharedfsStale reports whether the client pid runs other bytes than
// PT_SHAREDFS_BIN holds now, and the binary's sum. Same inode is the
// same binary; otherwise the bytes decide (a deploy that rewrites the same
// binary hands nothing over). /proc/<pid>/exe opens the running binary even
// after its file was replaced.
func sharedfsStale(pid int) (bool, string, error) {
	want, err := sharedfsFileSum(sharedfsBin)
	if err != nil {
		return false, "", err
	}
	var a, b syscall.Stat_t
	exe := fmt.Sprintf("/proc/%d/exe", pid)
	if syscall.Stat(exe, &a) == nil && syscall.Stat(sharedfsBin, &b) == nil && a.Dev == b.Dev && a.Ino == b.Ino {
		return false, want, nil
	}
	have, err := sharedfsFileSum(exe)
	if err != nil {
		return false, want, err
	}
	return have != want, want, nil
}

// sharedfsRunsWithoutCred: the client pid was started without -cred
// although the binary takes it now.
func sharedfsRunsWithoutCred(pid int) bool {
	b, err := procCmdline(strconv.Itoa(pid))
	if err != nil {
		return false
	}
	for _, a := range strings.Split(string(b), "\x00") {
		if a == "-cred" {
			return false
		}
	}
	return sharedfsBinTakesCred()
}

// sharedfsRunsWithOtherTLS: the client pid's -tls-pins is not this host's
// PT_SHAREDFS_TLS_PINS (a plaintext client after TLS was turned on, a TLS
// one after it was turned off, or another pins file), and a client of the
// current binary would be started with it.
func sharedfsRunsWithOtherTLS(pid int) bool {
	b, err := procCmdline(strconv.Itoa(pid))
	if err != nil {
		return false
	}
	have := ""
	args := strings.Split(string(b), "\x00")
	for i, a := range args {
		if a == "-tls-pins" && i+1 < len(args) {
			have = args[i+1]
		} else if v, ok := strings.CutPrefix(a, "-tls-pins="); ok {
			have = v
		}
	}
	if have == sharedfsTLSPins {
		return false
	}
	if sharedfsTLSPins == "" || sharedfsBinTakes("-tls-pins") {
		return true
	}
	if !sharedfsTLSNoFlagLogged.Swap(true) {
		log.Printf("[host-agent] sharedfs: PT_SHAREDFS_TLS_PINS is set but %s takes no -tls-pins: running clients stay in PLAINTEXT until a binary that does is installed", sharedfsBin)
	}
	return false
}

// sharedfsTLSNoFlagLogged: the binary-without-TLS line is said once.
var sharedfsTLSNoFlagLogged atomic.Bool

// sharedfsHandoverIfStale hands the volume over to a client of the current
// binary (started with the credential argument) when its serving client
// runs another binary or none.
func sharedfsHandoverIfStale(volumeID string) {
	if err := sharedfsHandover(volumeID, false); err != nil {
		log.Printf("[host-agent] sharedfs: handover of %s: %v", volumeID, err)
	}
}

// errSharedfsNoHandover: nothing to hand over (the client runs the current
// binary, or is not up).
var errSharedfsNoHandover = errors.New("nothing to hand over")

// sharedfsHandover runs the handover of the volume (see the top of this
// file) if its client is stale, or always when force is set (tests). It
// returns nil when nothing needed doing.
func sharedfsHandover(volumeID string, force bool) error {
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	err := sharedfsHandoverLocked(volumeID, force)
	if errors.Is(err, errSharedfsNoHandover) {
		return nil
	}
	return err
}

func sharedfsHandoverLocked(volumeID string, force bool) error {
	cur := sharedfsCurrent(volumeID)
	oldPid := sharedfsSlotAlive(volumeID, cur)
	from := sharedfsSlotRoot(volumeID, cur)
	if oldPid == 0 || !sharedfsMounted(from) {
		return errSharedfsNoHandover
	}
	stale, sum, err := sharedfsStale(oldPid)
	if err != nil {
		return fmt.Errorf("compare the client's binary with %s: %w", sharedfsBin, err)
	}
	// a client started without the credential argument (by an agent that
	// predates it) never presents one; metad refuses it once its -allow
	// has "cred", so it is handed over to one that does
	stale = stale || sharedfsRunsWithoutCred(oldPid)
	// likewise a client whose TLS setting is not this host's: turning
	// PT_SHAREDFS_TLS_PINS on (or off) moves every volume to a client that
	// has it, with no remount
	stale = stale || sharedfsRunsWithOtherTLS(oldPid)
	if !stale && !force {
		return errSharedfsNoHandover
	}
	sharedfsHandoverMu.Lock()
	f, failed := sharedfsHandoverFailed[volumeID]
	sharedfsHandoverMu.Unlock()
	if failed && f.bin == sum && time.Since(f.at) < sharedfsHandoverRetry && !force {
		return errSharedfsNoHandover
	}
	c := volClient()
	if c == nil {
		return errors.New("no volume daemon to move the sessions")
	}

	next := sharedfsOtherSlot(cur)
	to := sharedfsSlotRoot(volumeID, next)
	newPid := sharedfsSlotAlive(volumeID, next)
	if newPid > 0 {
		// A client already runs there: one retiring from an earlier
		// handover (still committing), or one an agent started before it
		// restarted in the middle of a handover.
		st, _, err := sharedfsStale(newPid)
		if err != nil || st || sharedfsRunsWithOtherTLS(newPid) || !sharedfsMounted(to) {
			k := fmt.Sprintf("%s/%d", volumeID, newPid)
			sharedfsHandoverMu.Lock()
			logged := sharedfsRetireLogged[k]
			sharedfsRetireLogged[k] = true
			sharedfsHandoverMu.Unlock()
			if !logged {
				log.Printf("[host-agent] sharedfs: handover of %s waits: the client in slot %s (pid %d) has not retired yet", volumeID, next, newPid)
			}
			return errSharedfsNoHandover
		}
		log.Printf("[host-agent] sharedfs: handover of %s: taking over with the client already mounted in slot %s (pid %d)", volumeID, next, newPid)
	} else {
		if err := sharedfsTakeDown(volumeID, next); err != nil { // a dead client's leftover
			sharedfsHandoverFail(volumeID, sum)
			return err
		}
		if err := sharedfsStartSlot(volumeID, next); err != nil {
			sharedfsHandoverFail(volumeID, sum)
			return err
		}
		newPid = sharedfsSlotAlive(volumeID, next)
		if err := sharedfsWaitServing(volumeID, next); err != nil {
			sharedfsAbandonSlot(volumeID, next)
			sharedfsHandoverFail(volumeID, sum)
			return fmt.Errorf("the new client did not take over, the old one (pid %d) keeps serving: %w", oldPid, err)
		}
	}

	// Move the sessions. A refusal leaves them where they are; a transport
	// error may or may not have moved them, so the new client stays up (the
	// next reconcile takes over with it, and the move is idempotent).
	req := vold.ShareRerootReq{From: from, To: to, WaitMs: 10_000}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	stats, err := c.ShareReroot(ctx, req)
	cancel()
	if err != nil {
		var ce *vold.CodedError
		if errors.Is(err, vold.ErrNotFound) || (errors.As(err, &ce) && ce.Code == "bad_request") {
			sharedfsAbandonSlot(volumeID, next)
			sharedfsHandoverFail(volumeID, sum)
			return fmt.Errorf("the volume daemon cannot move the sessions (%v); the old client (pid %d) keeps serving", err, oldPid)
		}
		return fmt.Errorf("move the sessions onto slot %s: %w (retried at the next reconcile)", next, err)
	}

	// The new slot serves from now on: grants name its mount.
	if err := writeFileAtomic(sharedfsCurrentFile(volumeID), []byte(next), 0o600); err != nil {
		return fmt.Errorf("record slot %s as current: %w (sessions already moved; retried)", next, err)
	}
	volSharesMu.Lock()
	volShareChangedLocked()
	volSharesMu.Unlock()
	volSharePushNoted()
	sharedfsHandoverMu.Lock()
	delete(sharedfsHandoverFailed, volumeID)
	sharedfsHandoverMu.Unlock()
	log.Printf("[host-agent] sharedfs: handover of %s: slot %s (pid %d) serves; moved %d sessions, %d open files (%d kept on the old mount), %d directories",
		volumeID, next, newPid, stats.Sessions, stats.Moved, stats.Kept, stats.Dirs)

	// Retire the old client: nothing holds its mount, so it unmounts,
	// commits what it holds and exits.
	_ = syscall.Kill(oldPid, syscall.SIGTERM)
	sharedfsRetiring.Add(1)
	go sharedfsWatchRetire(volumeID, cur, oldPid)
	return nil
}

// sharedfsWaitServing waits until the slot's client is mounted and its
// root answers a stat.
func sharedfsWaitServing(volumeID, slot string) error {
	root := sharedfsSlotRoot(volumeID, slot)
	deadline := time.Now().Add(sharedfsHandoverMountWait)
	w := newMountWatch()
	defer w.close()
	for {
		if sharedfsMounted(root) {
			done := make(chan error, 1)
			go func() {
				var st syscall.Statfs_t
				done <- syscall.Statfs(root, &st)
			}()
			select {
			case err := <-done:
				if err == nil {
					return nil
				}
			case <-time.After(time.Until(deadline)):
				return fmt.Errorf("its mount %s does not answer", root)
			}
		}
		if sharedfsSlotAlive(volumeID, slot) == 0 {
			return fmt.Errorf("it exited (see %s/client.log)", sharedfsSlotDir(volumeID, slot))
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("not mounted after %v", sharedfsHandoverMountWait)
		}
		// Woken by the new client's mount; the bound also catches the
		// client exiting (no mount change) within a tick.
		w.wait(context.Background(), sharedfsMountRecheck)
	}
}

// sharedfsAbandonSlot stops a new client that will not serve (nothing was
// moved onto it, so no write can be lost).
func sharedfsAbandonSlot(volumeID, slot string) {
	if pid := sharedfsSlotAlive(volumeID, slot); pid > 0 {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		for i := 0; i < 50 && sharedfsSlotAlive(volumeID, slot) > 0; i++ {
			time.Sleep(100 * time.Millisecond)
		}
		if pid := sharedfsSlotAlive(volumeID, slot); pid > 0 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
	if err := sharedfsTakeDown(volumeID, slot); err != nil {
		log.Printf("[host-agent] sharedfs: abandon slot %s of %s: %v (tried again when the slot is used)", slot, volumeID, err)
		return
	}
	_ = os.Remove(sharedfsSlotPidFile(volumeID, slot))
}

func sharedfsHandoverFail(volumeID, sum string) {
	sharedfsHandoverMu.Lock()
	sharedfsHandoverFailed[volumeID] = sharedfsFailure{bin: sum, at: time.Now()}
	sharedfsHandoverMu.Unlock()
}

// sharedfsWatchRetire logs how the old client's retirement went.
func sharedfsWatchRetire(volumeID, slot string, pid int) {
	defer sharedfsRetiring.Done()
	defer guard("sharedfsWatchRetire")
	t0 := time.Now()
	for time.Since(t0) < sharedfsRetireWait {
		if syscall.Kill(pid, 0) != nil || sharedfsSlotAlive(volumeID, slot) != pid {
			log.Printf("[host-agent] sharedfs: the old client of %s (slot %s, pid %d) exited after %v",
				volumeID, slot, pid, time.Since(t0).Round(time.Millisecond))
			sharedfsMu.Lock()
			if sharedfsSlotAlive(volumeID, slot) == 0 && sharedfsCurrent(volumeID) != slot {
				if err := sharedfsTakeDown(volumeID, slot); err != nil {
					log.Printf("[host-agent] sharedfs: the old client of %s: %v (tried again when the slot is used)", volumeID, err)
				} else {
					_ = os.Remove(sharedfsSlotPidFile(volumeID, slot))
				}
			}
			sharedfsMu.Unlock()
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	log.Printf("[host-agent] sharedfs: the old client of %s (slot %s, pid %d) is still committing after %v; it exits once metad has everything (see %s/client.log)",
		volumeID, slot, pid, sharedfsRetireWait, sharedfsSlotDir(volumeID, slot))
}
