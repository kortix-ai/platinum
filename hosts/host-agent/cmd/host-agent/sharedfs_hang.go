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
	"bytes"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// sharedfsGoneWait bounds the wait for a dead client's process to go, and
// sharedfsHeldWait that of a caller who holds sharedfsMu for all of it.
const (
	sharedfsGoneWait = 5 * time.Second
	sharedfsHeldWait = time.Second
)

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
	if !sharedfsStatusDying(string(st), sharedfsStat(pid), name[:min(len(name), 15)]) {
		return 0
	}
	return pid
}

// sharedfsStat is /proc/<pid>/stat from the third field on, nil if there is no
// such process.
func sharedfsStat(pid int) []string {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return nil
	}
	return strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
}

// sharedfsStatusDying reads /proc/<pid>/status and sharedfsStat: the process is
// called name, and its main thread has exited (Z, X), is exiting (it may close
// a file in its own mount for that) or every thread has a SIGKILL to die of (one
// that waits in the kernel cannot yet).
func sharedfsStatusDying(status string, stat []string, name string) bool {
	const exiting = 4 // PF_EXITING
	named, dying := false, false
	if len(stat) > 6 {
		flags, _ := strconv.ParseUint(stat[6], 10, 64)
		dying = flags&exiting != 0
	}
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

// errSharedfsGoing: a dead client's process is not gone yet.
var errSharedfsGoing = errors.New("the dead client's process is still there")

// sharedfsTakeDown takes the slot's mount down once its client is gone or
// dying; one that is dying it first helps to go, for its cache is the next
// client's. It waits for that at most for wait (sharedfsMu is held), then says
// errSharedfsGoing. An error leaves everything as it is, for another try.
func sharedfsTakeDown(volumeID, slot string, wait time.Duration) error {
	root, client := sharedfsSlotRoot(volumeID, slot), sharedfsSlotPid(volumeID, slot)
	aborted, err := false, error(nil)
	for t0 := time.Now(); sharedfsDying(volumeID, slot) != 0; time.Sleep(20 * time.Millisecond) {
		if !aborted && sharedfsMounted(root) {
			// an error may only mean that it goes, or unmounts, right now
			err = sharedfsAbort(volumeID, slot, client)
			aborted = err == nil
		}
		if time.Since(t0) >= wait {
			return fmt.Errorf("slot %s of %s (pid %d; end of its mount: %v): %w", slot, volumeID, client, err, errSharedfsGoing)
		}
	}
	if pid := sharedfsSlotPid(volumeID, slot); pid != client {
		return fmt.Errorf("slot %s of %s has another client now (pid %d, was %d)", slot, volumeID, pid, client)
	}
	if !sharedfsMounted(root) {
		return nil
	}
	return sharedfsDetach(root)
}

// sharedfsDetaching: by path, the detach under way there.
var sharedfsDetaching sync.Map // string -> chan error

// sharedfsDetach takes the mount at root out of the tree, whoever still uses
// it. The kernel asks the client nothing for that; should it wait all the same,
// the caller does so for sharedfsGoneWait at most, and nobody starts a second.
func sharedfsDetach(root string) error {
	done := make(chan error, 1)
	if was, ok := sharedfsDetaching.LoadOrStore(root, done); ok {
		done = was.(chan error)
	} else {
		go func() {
			err := unix.Unmount(root, unix.MNT_DETACH|unix.UMOUNT_NOFOLLOW)
			sharedfsDetaching.Delete(root)
			done <- err
		}()
	}
	select {
	case err := <-done:
		if err != nil && sharedfsMounted(root) {
			return fmt.Errorf("detach the dead mount %s: %w", root, err)
		}
		return nil
	case <-time.After(sharedfsGoneWait):
		return fmt.Errorf("detach the dead mount %s: no end after %v", root, sharedfsGoneWait)
	}
}

// Whose mount it is. Every look at a client that runs writes down which
// process serves which mount (sharedfsServedFile): the process by its pid and
// start, the mount by its number. The kernel gives neither twice, so what is
// written there proves later, when the client is dead and another may have
// mounted at the same path, that a mount is the dead one's. Until the first
// look only the process is there: it was started with no mount at the path, and
// nobody else after it, so the one mount that is there since is its.

func sharedfsServedFile(volumeID, slot string) string {
	return filepath.Join(sharedfsSlotDir(volumeID, slot), "client.mount")
}

// sharedfsProcessLine names the process pid, "" if there is none.
func sharedfsProcessLine(pid int) string {
	f := sharedfsStat(pid)
	if len(f) < 20 {
		return ""
	}
	return fmt.Sprintf("pid %d started %s\n", pid, f[19])
}

// sharedfsServedLine names the process pid and the mount that fd is open in, ""
// if one cannot be named for sure. It asks the mount's client nothing.
func sharedfsServedLine(pid, fd int) string {
	p := sharedfsProcessLine(pid)
	var st unix.Statx_t
	if p == "" || unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_DONT_SYNC, unix.STATX_MNT_ID_UNIQUE, &st) != nil ||
		st.Mask&unix.STATX_MNT_ID_UNIQUE == 0 {
		return ""
	}
	return fmt.Sprintf("%s mount %d\n", strings.TrimSpace(p), st.Mnt_id)
}

// sharedfsNoteServed writes it down for the client that runs in the slot, once
// it has mounted: no client is started at a path that has a mount.
func sharedfsNoteServed(volumeID, slot string) {
	root, pid := sharedfsSlotRoot(volumeID, slot), sharedfsSlotAlive(volumeID, slot)
	if pid == 0 || !sharedfsMounted(root) {
		return
	}
	fd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return
	}
	defer unix.Close(fd)
	line, file := sharedfsServedLine(pid, fd), sharedfsServedFile(volumeID, slot)
	if was, _ := os.ReadFile(file); line == "" || string(was) == line || !sharedfsMounted(root) {
		return
	}
	if err := writeFileAtomic(file, []byte(line), 0o600); err != nil {
		log.Printf("[host-agent] sharedfs: note the mount of %s in slot %s: %v", volumeID, slot, err)
	}
}

// sharedfsAbort ends the FUSE connection of the mount that the dying client
// pid served: every call that waits in it returns an error. The open root keeps
// the mount in place, so its connection number is no other mount's.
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
	served, _ := os.ReadFile(sharedfsServedFile(volumeID, slot))
	line := sharedfsServedLine(pid, fd)
	if young := m.n == 1 && string(served) == sharedfsProcessLine(pid); line == "" || line != string(served) && !young {
		return fmt.Errorf("nothing shows that it served the mount there now (%q, noted %q)", line, served)
	}
	if f := strings.Fields(id); len(f) == 0 || f[0] != m.id || m.conn == "" {
		return fmt.Errorf("mount %q on it is no FUSE mount, or a newer one", m.id)
	}
	if sharedfsDying(volumeID, slot) != pid {
		return fmt.Errorf("it is gone, or another client has the slot")
	}
	return os.WriteFile(filepath.Join("/sys/fs/fuse/connections", m.conn, "abort"), []byte("1"), 0)
}

// sharedfsMount is a mount as mountinfo has it; conn is its FUSE connection's
// number, "" if it is no FUSE mount. n mounts lie one over the other there.
type sharedfsMount struct {
	id, conn string
	n        int
}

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
		m = sharedfsMount{id: fields[0], n: m.n + 1}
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
