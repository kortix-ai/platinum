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
	"slices"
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
	if pid == 0 || sharedfsReusedPid(volumeID, slot, pid) {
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
	if pid := sharedfsSlotAlive(volumeID, slot); pid != 0 {
		return fmt.Errorf("the client of %s in slot %s (pid %d) runs", volumeID, slot, pid)
	}
	m, err := sharedfsHold(root)
	if err != nil {
		if !sharedfsMounted(root) {
			return nil
		}
		return err
	}
	defer m.close()
	if !m.servedBy(volumeID, slot, client) && !m.dead(sharedfsHeldWait) {
		return fmt.Errorf("nothing shows that the dead client (pid %d) served mount %s at %s, and it is not known to be dead", client, m.id, root)
	}
	return m.detach()
}

// sharedfsHeld is the mount at a slot's root, held by an open descriptor. It
// stays the same mount, whatever is mounted at that path meanwhile, and its
// connection's number is no other's.
type sharedfsHeld struct {
	fd       int
	id, conn string // its number in mountinfo, and its FUSE connection's
}

func sharedfsHold(root string) (*sharedfsHeld, error) {
	fd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0) // asks the client nothing
	if err != nil {
		return nil, err
	}
	h := &sharedfsHeld{fd: fd}
	info, err := os.ReadFile(fmt.Sprintf("/proc/self/fdinfo/%d", fd))
	if err != nil {
		h.close()
		return nil, err
	}
	_, id, _ := strings.Cut(string(info), "mnt_id:")
	m := sharedfsMountAt(root)
	if f := strings.Fields(id); len(f) == 0 || f[0] != m.id || m.conn == "" {
		h.close()
		return nil, fmt.Errorf("mount %q on %s is no FUSE mount, or a newer one", m.id, root)
	}
	h.id, h.conn = m.id, m.conn
	return h, nil
}

func (h *sharedfsHeld) close() { unix.Close(h.fd) }

// keep is a second descriptor, for a call that may never come back.
func (h *sharedfsHeld) keep() (int, error) {
	return unix.FcntlInt(uintptr(h.fd), unix.F_DUPFD_CLOEXEC, 0)
}

// dead: nobody serves it. It answers so by itself then, ENOTCONN, or
// ECONNABORTED to who waited as its client went. One that says nothing is not
// known to be dead.
func (h *sharedfsHeld) dead(wait time.Duration) bool {
	err, answered, _ := h.ask(wait)
	return answered && (errors.Is(err, syscall.ENOTCONN) || errors.Is(err, syscall.ECONNABORTED))
}

// sharedfsDetaching: by mount id, the detach of it under way. (A mount someone
// holds keeps its id.)
var sharedfsDetaching sync.Map // string -> *sharedfsQuestion

// detach takes the mount out of the tree, whoever still uses it. The kernel
// asks the client nothing for that; should it wait all the same, the caller does
// so for sharedfsGoneWait at most, and nobody starts a second.
func (h *sharedfsHeld) detach() error {
	d := &sharedfsQuestion{since: time.Now(), done: make(chan struct{})}
	if was, ok := sharedfsDetaching.LoadOrStore(h.id, d); ok {
		d = was.(*sharedfsQuestion)
	} else {
		fd, err := h.keep()
		if err != nil {
			sharedfsDetaching.Delete(h.id)
			return err
		}
		go func() {
			d.err = unix.Unmount(fmt.Sprintf("/proc/self/fd/%d", fd), unix.MNT_DETACH)
			sharedfsDetaching.Delete(h.id)
			close(d.done)
			unix.Close(fd)
		}()
	}
	select {
	case <-d.done:
		if d.err != nil {
			return fmt.Errorf("detach the dead mount %s: %w", h.id, d.err)
		}
		return nil
	case <-time.After(sharedfsGoneWait):
		return fmt.Errorf("detach the dead mount %s: no end after %v", h.id, sharedfsGoneWait)
	}
}

// Whose mount it is. As soon as a client has mounted, at every look at one that
// runs and before one is stopped it is written down which process serves which
// mount (sharedfsServedFile): the process by its pid and start, the mount by its
// number. The kernel gives neither twice, so what is written there proves later,
// when the client is dead and another may have mounted at the same path, that a
// mount is the dead one's. Without that proof its connection is not aborted,
// and it is only detached if it says itself that nobody serves it. So a client
// that was dying already when the first agent to write it down came stays as it
// is, and the alarm for a mount that does not answer (sharedfs_health.go) has a
// person look.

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
	p, m := sharedfsProcessLine(pid), sharedfsMountNumber(fd)
	if p == "" || m == "" {
		return ""
	}
	return fmt.Sprintf("%s mount %s\n", strings.TrimSpace(p), m)
}

// sharedfsMountNumber is the number, never given again, of the mount that fd is
// open in, "" if the kernel has none.
func sharedfsMountNumber(fd int) string {
	var st unix.Statx_t
	if unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_DONT_SYNC, unix.STATX_MNT_ID_UNIQUE, &st) != nil ||
		st.Mask&unix.STATX_MNT_ID_UNIQUE == 0 {
		return ""
	}
	return strconv.FormatUint(st.Mnt_id, 10)
}

// sharedfsServed is what is written down: the process, and its mount if that was
// seen.
func sharedfsServed(volumeID, slot string) (pid, start, mount string) {
	b, _ := os.ReadFile(sharedfsServedFile(volumeID, slot))
	f := strings.Fields(string(b)) // pid N started N mount N
	if len(f) < 4 {
		return "", "", ""
	}
	if len(f) > 5 {
		mount = f[5]
	}
	return f[1], f[3], mount
}

// sharedfsReusedPid: the slot's client had the number pid, and another process
// has it now.
func sharedfsReusedPid(volumeID, slot string, pid int) bool {
	was, start, _ := sharedfsServed(volumeID, slot)
	st := sharedfsStat(pid)
	return was == strconv.Itoa(pid) && len(st) > 19 && st[19] != start
}

// sharedfsOwnProcess: pid is the client that was started in the slot, and not a
// later process with its number. One that an older agent started is known by its
// arguments: they name the slot's root.
func sharedfsOwnProcess(volumeID, slot string, pid int) bool {
	if was, start, _ := sharedfsServed(volumeID, slot); was == strconv.Itoa(pid) {
		st := sharedfsStat(pid)
		return len(st) > 19 && st[19] == start
	}
	args, err := procCmdline(strconv.Itoa(pid))
	return err == nil && slices.Contains(strings.Split(string(args), "\x00"), sharedfsSlotRoot(volumeID, slot))
}

// sharedfsSignal sends sig to the slot's client and returns its pid, 0 if none
// runs. The descriptor is one process's for good: what is looked at is what gets
// the signal.
func sharedfsSignal(volumeID, slot string, sig syscall.Signal) int {
	pid := sharedfsSlotPid(volumeID, slot)
	if pid == 0 {
		return 0
	}
	fd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return 0
	}
	defer unix.Close(fd)
	if sharedfsSlotAlive(volumeID, slot) != pid {
		return 0
	}
	sharedfsNoteServed(volumeID, slot)
	if err := unix.PidfdSendSignal(fd, sig, nil, 0); err != nil && err != unix.ESRCH {
		log.Printf("[host-agent] sharedfs: %v to the client of %s in slot %s (pid %d): %v", sig, volumeID, slot, pid, err)
	}
	return pid
}

// sharedfsEnd stops the slot's client. It unmounts and exits on SIGTERM; one
// that has not after 5 s is killed, and leaves its mount.
func sharedfsEnd(volumeID, slot string) {
	if sharedfsSignal(volumeID, slot, syscall.SIGTERM) == 0 {
		return
	}
	for i := 0; i < 50 && sharedfsSlotAlive(volumeID, slot) > 0; i++ {
		time.Sleep(100 * time.Millisecond)
	}
	sharedfsSignal(volumeID, slot, syscall.SIGKILL)
}

// sharedfsNoteMu: what one of these saw is written down before the next one
// looks, so the client that runs now is the last one written down.
var sharedfsNoteMu sync.Mutex

// sharedfsNoteServed writes it down for the client that runs in the slot, once
// it has mounted: no client is started at a path that has a mount, nor in a slot
// whose client runs.
func sharedfsNoteServed(volumeID, slot string) {
	sharedfsNoteMu.Lock()
	defer sharedfsNoteMu.Unlock()
	root, pid := sharedfsSlotRoot(volumeID, slot), sharedfsSlotAlive(volumeID, slot)
	if pid == 0 {
		return
	}
	m, err := sharedfsHold(root)
	if err != nil {
		return // not mounted, as a rule
	}
	defer m.close()
	line, file := sharedfsServedLine(pid, m.fd), sharedfsServedFile(volumeID, slot)
	if was, _ := os.ReadFile(file); line == "" || string(was) == line || sharedfsSlotAlive(volumeID, slot) != pid {
		return
	}
	if err := writeFileAtomic(file, []byte(line), 0o600); err != nil {
		log.Printf("[host-agent] sharedfs: note the mount of %s in slot %s: %v", volumeID, slot, err)
	}
}

// servedBy: it is written down that the slot's client pid served this mount.
func (h *sharedfsHeld) servedBy(volumeID, slot string, pid int) bool {
	was, _, mount := sharedfsServed(volumeID, slot)
	return pid != 0 && was == strconv.Itoa(pid) && mount != "" && mount == sharedfsMountNumber(h.fd)
}

// sharedfsAbort ends the FUSE connection of the mount that the dying client
// pid served: every call that waits in it returns an error.
func sharedfsAbort(volumeID, slot string, pid int) error {
	m, err := sharedfsHold(sharedfsSlotRoot(volumeID, slot))
	if err != nil {
		return err
	}
	defer m.close()
	if !m.servedBy(volumeID, slot, pid) {
		return fmt.Errorf("nothing shows that it served mount %s, connection %s, which is there now", m.id, m.conn)
	}
	if sharedfsDying(volumeID, slot) != pid {
		return fmt.Errorf("it is gone, or another client has the slot")
	}
	return os.WriteFile(filepath.Join("/sys/fs/fuse/connections", m.conn, "abort"), []byte("1"), 0)
}

// sharedfsMount is a mount as mountinfo has it; conn is its FUSE connection's
// number, "" if it is no FUSE mount.
type sharedfsMount struct {
	id, conn string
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
	m, err := sharedfsHold(path)
	if err != nil {
		return syscall.ENOENT, true, since
	}
	defer m.close()
	return m.ask(wait)
}

func (h *sharedfsHeld) ask(wait time.Duration) (err error, answered bool, since time.Time) {
	sharedfsQuestionsMu.Lock()
	q := sharedfsQuestions[h.id]
	if q == nil {
		fd, err := h.keep()
		if err != nil {
			sharedfsQuestionsMu.Unlock()
			return err, true, since
		}
		q = &sharedfsQuestion{since: time.Now(), done: make(chan struct{})}
		sharedfsQuestions[h.id] = q
		go func() {
			var st unix.Statfs_t
			q.err = unix.Fstatfs(fd, &st)
			sharedfsQuestionsMu.Lock()
			delete(sharedfsQuestions, h.id)
			sharedfsQuestionsMu.Unlock()
			unix.Close(fd)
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
