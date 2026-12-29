package main

// Mounts of shared-volume clients that do not answer.
//
// A client syncs its own mount before a lock goes (client2 kernelsync.go).
// Killed at that moment, the thread waits in the kernel for an answer only
// the client could give, and a kill does not end that wait. So the process
// never goes, /dev/fuse stays open, and the kernel never learns that nobody
// serves the mount: every call into it waits for good. Aborting the mount's
// FUSE connection ends all of them, the dead client's own first.

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// sharedfsGoneWait bounds the wait for a dead client's process to go.
const sharedfsGoneWait = 5 * time.Second

// sharedfsSlotPid is the pid of the client last started in the slot, 0 if none.
func sharedfsSlotPid(volumeID, slot string) int {
	b, err := os.ReadFile(sharedfsSlotPidFile(volumeID, slot))
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 1 {
		return 0
	}
	return pid
}

// sharedfsDying is the pid of the slot's client if it was killed or crashed
// and is still there, else 0: it runs none of its code any more, so nobody
// answers its mount.
func sharedfsDying(volumeID, slot string) int {
	pid := sharedfsSlotPid(volumeID, slot)
	if pid == 0 {
		return 0
	}
	st, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return 0
	}
	name := filepath.Base(sharedfsBin) // it has no exe link any more, only its name, cut to 15 bytes
	if !sharedfsStatusDying(string(st), name[:min(len(name), 15)]) {
		return 0
	}
	return pid
}

// sharedfsStatusDying reads /proc/<pid>/status: the process is called name,
// and its main thread has exited (Z, X) or every thread has a SIGKILL to die
// of (one that waits in the kernel cannot yet).
func sharedfsStatusDying(status, name string) bool {
	named, dying := false, false
	for _, l := range strings.Split(status, "\n") {
		k, v, _ := strings.Cut(l, ":")
		v = strings.TrimSpace(v)
		switch k {
		case "Name":
			named = v == name
		case "State":
			dying = dying || strings.HasPrefix(v, "Z") || strings.HasPrefix(v, "X")
		case "SigPnd", "ShdPnd":
			set, _ := strconv.ParseUint(v, 16, 64)
			dying = dying || set&(1<<(syscall.SIGKILL-1)) != 0
		}
	}
	return named && dying
}

// sharedfsTakeDown takes the slot's mount down once its client is gone or
// dying; one that is dying it first helps to go, for its cache is the next
// client's. An error leaves everything as it is, for the next reconcile.
func sharedfsTakeDown(volumeID, slot string) error {
	root, client := sharedfsSlotRoot(volumeID, slot), sharedfsSlotPid(volumeID, slot)
	aborted, err := false, error(nil)
	for t0 := time.Now(); sharedfsDying(volumeID, slot) != 0; time.Sleep(20 * time.Millisecond) {
		if !aborted && sharedfsMounted(root) {
			// an error may only mean that it goes, or unmounts, right now
			err = sharedfsAbort(volumeID, slot, client)
			aborted = err == nil
		}
		if time.Since(t0) > sharedfsGoneWait {
			return fmt.Errorf("the dead client of %s in slot %s (pid %d) does not go (abort of its mount: %v)", volumeID, slot, client, err)
		}
	}
	if pid := sharedfsSlotPid(volumeID, slot); pid != client {
		return fmt.Errorf("slot %s of %s has another client now (pid %d, was %d)", slot, volumeID, pid, client)
	}
	if !sharedfsMounted(root) {
		return nil
	}
	if out, err := exec.Command("umount", "-l", root).CombinedOutput(); err != nil && sharedfsMounted(root) {
		return fmt.Errorf("detach the dead mount %s: %v %s", root, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// sharedfsAbort ends the FUSE connection of the slot's mount: every call that
// waits in it returns an error. Only of the mount that the dying client pid
// served: the open root keeps that mount in place, so its connection number is
// no other mount's, and the slot's pid file still names pid, so no newer
// client has the slot.
func sharedfsAbort(volumeID, slot string, pid int) error {
	root := sharedfsSlotRoot(volumeID, slot)
	fd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0) // asks the client nothing
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	info, err := os.ReadFile(fmt.Sprintf("/proc/self/fdinfo/%d", fd))
	if err != nil {
		return err
	}
	_, id, _ := strings.Cut(string(info), "mnt_id:")
	m := sharedfsMountAt(root)
	if f := strings.Fields(id); len(f) == 0 || f[0] != m.id || m.conn == "" {
		return fmt.Errorf("mount %q on it is no FUSE mount, or a newer one", m.id)
	}
	if sharedfsDying(volumeID, slot) != pid {
		return fmt.Errorf("it is gone, or another client has the slot")
	}
	return os.WriteFile(filepath.Join("/sys/fs/fuse/connections", m.conn, "abort"), []byte("1"), 0)
}

// sharedfsMount is a mount as mountinfo has it; conn is its FUSE connection's
// number, "" if it is no FUSE mount.
type sharedfsMount struct{ id, conn string }

// sharedfsMountAt is the uppermost mount at path (no id: none).
func sharedfsMountAt(path string) (m sharedfsMount) {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return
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
		m = sharedfsMount{id: fields[0]}
		for i, f := range fields {
			if f == "-" && i+1 < len(fields) && strings.HasPrefix(fields[i+1], "fuse") {
				_, m.conn, _ = strings.Cut(fields[2], ":")
			}
		}
	}
	return
}

// sharedfsQuestion is a statfs of a mount on its way: the kernel answers a
// stat from its cache for a second, a statfs never.
type sharedfsQuestion struct {
	since time.Time
	done  chan struct{}
	err   error
}

// sharedfsQuestions: by mount id, the one question open to each mount. A
// thread that waits in a mount cannot be called back, so a mount that does
// not answer keeps one, however often it is looked at. (A mount someone waits
// in keeps its id.)
var (
	sharedfsQuestionsMu sync.Mutex
	sharedfsQuestions   = map[string]*sharedfsQuestion{}
)

// sharedfsAsk asks the client of the mount at path and waits for its answer,
// at most for wait. No answer: since is when the question was asked.
func sharedfsAsk(path string, wait time.Duration) (err error, answered bool, since time.Time) {
	m := sharedfsMountAt(path)
	if m.id == "" {
		return syscall.ENOENT, true, since
	}
	sharedfsQuestionsMu.Lock()
	q := sharedfsQuestions[m.id]
	if q == nil {
		q = &sharedfsQuestion{since: time.Now(), done: make(chan struct{})}
		sharedfsQuestions[m.id] = q
		go func() {
			var st syscall.Statfs_t
			q.err = syscall.Statfs(path, &st)
			sharedfsQuestionsMu.Lock()
			delete(sharedfsQuestions, m.id)
			sharedfsQuestionsMu.Unlock()
			close(q.done)
		}()
	}
	sharedfsQuestionsMu.Unlock()
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-q.done:
		return q.err, true, q.since
	case <-t.C:
		return nil, false, q.since
	}
}
