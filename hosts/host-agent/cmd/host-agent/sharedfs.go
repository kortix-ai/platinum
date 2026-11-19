package main

// Shared volumes (volumes.fs_type "sharedfs", apps/api/src/vol/sharedfs.ts):
// this host runs one shared-volume client per volume it serves, mounted on
// the host at <dataRoot>/sharedfs/<volumeId>/mnt, and every sandbox's
// attachment of that volume is served into its guest from that mount through
// the node-share path (vol_share.go: vold's nodefs hub over vsock, relayed
// by invm-agent). Nothing new runs in the guest and there is no new
// transport: a sharedfs attachment is a node attachment whose root is the
// client's mount instead of a vold replica.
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
// TODO(sharedfs): changes made through another host's client reach this
// host's client as events, but the hub hears only of changes made through
// itself, so guests here see them at their next open (close-to-open, as
// nodefs validates at every open) rather than at once. Feed the client's
// remote-change events into vold's ShareChanged for the volume's root.

import (
	"bufio"
	"context"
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

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// sharedfsKind is the volShareAtt.Kind of a shared-volume attachment.
const sharedfsKind = "sharedfs"

// sharedfsV is what the heartbeat advertises when this host serves shared
// volumes.
const sharedfsV = 1

var (
	sharedfsMetad   = strings.TrimSpace(os.Getenv("PT_SHAREDFS_METAD"))
	sharedfsBin     = envOr("PT_SHAREDFS_BIN", "/usr/local/bin/pt-sharedfs")
	sharedfsCacheMB = envInt("PT_SHAREDFS_CACHE_MB", 256)

	// sharedfsMu serializes starts and stops of clients.
	sharedfsMu sync.Mutex
	// sharedfsKickC asks the supervisor to reconcile now.
	sharedfsKickC = make(chan struct{}, 1)
)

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
	} else {
		body["sharedfsV"] = 0
	}
}

func sharedfsDir(volumeID string) string { return filepath.Join(dataRoot, "sharedfs", volumeID) }

// sharedfsRoot is the host mount a volume's attachments are served from.
func sharedfsRoot(volumeID string) string { return filepath.Join(sharedfsDir(volumeID), "mnt") }

func sharedfsPidFile(volumeID string) string {
	return filepath.Join(sharedfsDir(volumeID), "client.pid")
}

// sharedfsMounted: path is a FUSE mount right now (mountinfo, no syscall
// into the mount itself, so a wedged client cannot hang the check).
func sharedfsMounted(path string) bool {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		// id parent major:minor root mountpoint opts... - fstype source superopts
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 || unescapeMountinfo(fields[4]) != path {
			continue
		}
		for i, f := range fields {
			if f == "-" && i+1 < len(fields) && strings.HasPrefix(fields[i+1], "fuse") {
				return true
			}
		}
	}
	return false
}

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
// starting it if needed. The node-share attach waits on this the way it
// waits for a vold replica (volShareGuestMount).
func sharedfsReady(ctx context.Context, volumeID string) error {
	if !sharedfsEnabled() {
		return &vold.CodedError{Code: "sharedfs_unavailable", Msg: "this host does not serve shared volumes (PT_SHAREDFS_METAD or the client binary is missing)", Retryable: false}
	}
	if err := sharedfsStart(volumeID); err != nil {
		return err
	}
	delay := 50 * time.Millisecond
	for !sharedfsMounted(sharedfsRoot(volumeID)) {
		select {
		case <-ctx.Done():
			return &vold.CodedError{Code: "sharedfs_not_mounted", Msg: fmt.Sprintf("the shared-volume client of %s did not mount on this host", volumeID), Retryable: true}
		case <-time.After(delay):
		}
		if delay *= 2; delay > time.Second {
			delay = time.Second
		}
	}
	return nil
}

// sharedfsStart starts the volume's client unless it is mounted or its
// process is alive (still mounting).
func sharedfsStart(volumeID string) error {
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	root := sharedfsRoot(volumeID)
	if sharedfsMounted(root) || sharedfsAlive(volumeID) > 0 {
		return nil
	}
	cache := filepath.Join(sharedfsDir(volumeID), "cache")
	for _, d := range []string{root, cache} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}
	logf, err := os.OpenFile(filepath.Join(sharedfsDir(volumeID), "client.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logf.Close()
	args := []string{"mount",
		"-metad", sharedfsMetad,
		"-vol", volumeID,
		"-cache", cache,
		"-id", hostID + "/" + volumeID,
		"-cache-mb", strconv.Itoa(sharedfsCacheMB),
		root}
	cmd := exec.Command(sharedfsBin, args...)
	cmd.Stdout, cmd.Stderr = logf, logf
	// Its own session: an agent restart (KillMode=process) leaves it serving.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start the shared-volume client of %s: %w", volumeID, err)
	}
	pid := cmd.Process.Pid
	_ = writeFileAtomic(sharedfsPidFile(volumeID), []byte(strconv.Itoa(pid)), 0o600)
	go func() { _ = cmd.Wait() }() // reap it; the supervisor restarts it if it was still needed
	log.Printf("[host-agent] sharedfs: started the client of %s (pid %d)", volumeID, pid)
	return nil
}

// sharedfsAlive is the pid of the volume's client if its process still
// runs, else 0.
func sharedfsAlive(volumeID string) int {
	b, err := os.ReadFile(sharedfsPidFile(volumeID))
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
// client and takes the mount down.
func sharedfsStop(volumeID string) {
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	root := sharedfsRoot(volumeID)
	volShareEnd(vold.ShareCloseReq{Root: root})
	if pid := sharedfsAlive(volumeID); pid > 0 {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		for i := 0; i < 50 && sharedfsAlive(volumeID) > 0; i++ {
			time.Sleep(100 * time.Millisecond)
		}
		if pid := sharedfsAlive(volumeID); pid > 0 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
	if sharedfsMounted(root) {
		// The client unmounts on SIGTERM; a killed one leaves the mount.
		_ = exec.Command("umount", "-l", root).Run()
	}
	_ = os.Remove(sharedfsPidFile(volumeID))
	log.Printf("[host-agent] sharedfs: stopped the client of %s", volumeID)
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
		if e.IsDir() && (sharedfsMounted(sharedfsRoot(e.Name())) || sharedfsAlive(e.Name()) > 0) {
			out = append(out, e.Name())
		}
	}
	return out
}

// sharedfsReconcile starts the client of every wanted volume that is down
// and stops every client no attachment names any more. Only after the
// registry was read: before that every client would look unwanted.
func sharedfsReconcile() {
	if !volShareLoaded.Load() {
		return
	}
	want := sharedfsWanted()
	for _, v := range sharedfsRunning() {
		if !want[v] {
			sharedfsStop(v)
		}
	}
	if !sharedfsEnabled() {
		return
	}
	for v := range want {
		if err := sharedfsStart(v); err != nil {
			log.Printf("[host-agent] sharedfs: %v", err)
		}
	}
}

// sharedfsKick asks the supervisor to reconcile soon (a registry change).
func sharedfsKick() {
	select {
	case sharedfsKickC <- struct{}{}:
	default:
	}
}

// startSharedfsSupervisor reconciles on every registry change and every 30 s
// (a client that exited is started again while it is wanted).
//
// TODO(sharedfs): back off a client that keeps exiting, and report its state
// per attachment to the control plane (volReport) instead of only logging.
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
