package nodefs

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
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// This test binary is its own FUSE server, which can wedge it for good:
//
//   - When it dies (an OOM kill, a panic, -timeout) while a thread waits on
//     a FUSE request the server already took, that thread sleeps
//     uninterruptibly for an answer no thread is left to give, and the
//     binary never finishes exiting: not even SIGKILL ends it.
//   - A thread blocked in FUSE I/O from runtime code that cannot be
//     preempted (see openFd) stops a GC's stop-the-world, and with the
//     world stopped no goroutine runs: not the server, not the -timeout
//     alarm.
//
// Either way go test prints nothing of the package and CI can only cancel
// the job, naming no test. The watchdog is a child process, outside this
// runtime. The binary sends it a heartbeat every second and the fusectl id
// of every mount a test makes. When the binary is exiting, or its heartbeat
// stops for watchdogStall, the watchdog prints the binary's blocked kernel
// stacks and the tests holding mounts, and aborts those mounts (only ones
// this binary made, still at their mountpoint): the blocked requests fail,
// and the binary finishes exiting, or (stalled) gets SIGQUIT and exits with
// every goroutine's stack.

const watchdogStall = 60 * time.Second

var watchdog struct {
	mu sync.Mutex
	w  *os.File // nil: no watchdog
}

func TestMain(m *testing.M) {
	if os.Getenv("NODEFS_WATCHDOG") != "" {
		runWatchdog()
		return
	}
	startWatchdog()
	os.Exit(m.Run())
}

func startWatchdog() {
	// No FUSE mounts without root; a guestcpu child is not its own server.
	if os.Geteuid() != 0 || os.Getenv("NODEFS_ROLE") != "" {
		return
	}
	r, w, err := os.Pipe()
	if err != nil {
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	cmd.Env = append(os.Environ(), "NODEFS_WATCHDOG="+strconv.Itoa(os.Getpid()))
	cmd.Stdin, cmd.Stdout, cmd.Stderr = r, os.Stderr, os.Stderr
	if err := cmd.Start(); err != nil {
		r.Close()
		w.Close()
		return
	}
	r.Close()
	watchdog.w = w
	go func() {
		for range time.Tick(time.Second) {
			watchdogSend(".")
		}
	}()
}

func watchdogSend(line string) {
	watchdog.mu.Lock()
	defer watchdog.mu.Unlock()
	if watchdog.w != nil {
		fmt.Fprintln(watchdog.w, line)
	}
}

// watchMount registers a test's mount with the watchdog until the test ends.
func watchMount(t testing.TB, mnt string) {
	id := fuseConnID(os.Getpid(), mnt)
	if id == "" {
		return
	}
	watchdogSend(fmt.Sprintf("+%s %s %s", id, mnt, t.Name())) // MkdirTemp: no spaces
	t.Cleanup(func() { watchdogSend("-" + id) })
}

// fuseConnID is the fusectl id (the minor device number) of the FUSE mount
// at mnt in pid's mount table, read from mountinfo: a stat of the mount
// would itself be a FUSE request.
func fuseConnID(pid int, mnt string) string {
	f, err := os.Open(fmt.Sprintf("/proc/%d/mountinfo", pid))
	if err != nil {
		return ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 || fields[4] != mnt || !strings.Contains(sc.Text(), " - fuse") {
			continue
		}
		if _, minor, ok := strings.Cut(fields[2], ":"); ok {
			return minor
		}
	}
	return ""
}

type watched struct{ mnt, test string }

func runWatchdog() {
	pid, _ := strconv.Atoi(os.Getenv("NODEFS_WATCHDOG"))
	lines := make(chan string)
	go func() {
		sc := bufio.NewScanner(os.Stdin)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines) // the binary exited
	}()
	mounts := map[string]watched{} // fusectl id -> mount
	last := time.Now()
	tick := time.NewTicker(time.Second)
	for {
		select {
		case l, ok := <-lines:
			if !ok {
				return
			}
			last = time.Now()
			switch {
			case strings.HasPrefix(l, "+"):
				f := strings.SplitN(l[1:], " ", 3)
				if len(f) == 3 {
					mounts[f[0]] = watched{f[1], f[2]}
				}
			case strings.HasPrefix(l, "-"):
				delete(mounts, l[1:])
			}
		case <-tick.C:
			switch state := procState(fmt.Sprintf("/proc/%d", pid)); {
			case state == "" || state == "X":
				return
			case exiting(pid, state) && len(mounts) > 0 && time.Since(last) > 5*time.Second:
				watchdogFire(pid, mounts, "is exiting but stuck")
				return
			case time.Since(last) > watchdogStall:
				watchdogFire(pid, mounts, fmt.Sprintf("made no progress for %v", watchdogStall))
				if p, err := os.FindProcess(pid); err == nil {
					p.Signal(syscall.SIGQUIT)
				}
				return
			}
		}
	}
}

// exiting reports a binary that is dying: Go never ends its main thread
// alone, so a zombie leader means the process is exiting, and an exit or a
// kill leaves SIGKILL pending on every thread not yet gone.
func exiting(pid int, leader string) bool {
	if leader == "Z" {
		return true
	}
	tasks, _ := filepath.Glob(fmt.Sprintf("/proc/%d/task/*", pid))
	for _, task := range tasks {
		status, _ := os.ReadFile(task + "/status")
		for _, l := range strings.Split(string(status), "\n") {
			k, v, _ := strings.Cut(l, ":")
			if k != "SigPnd" && k != "ShdPnd" {
				continue
			}
			if n, err := strconv.ParseUint(strings.TrimSpace(v), 16, 64); err == nil && n&(1<<(unix.SIGKILL-1)) != 0 {
				return true
			}
		}
	}
	return false
}

// procState is the state letter of a /proc task directory, "" if gone.
func procState(task string) string {
	stat, _ := os.ReadFile(task + "/stat")
	// The state follows the parenthesised comm.
	if i := strings.LastIndexByte(string(stat), ')'); i >= 0 && i+2 < len(stat) {
		return string(stat[i+2])
	}
	return ""
}

func watchdogFire(pid int, mounts map[string]watched, why string) {
	out := os.Stderr
	fmt.Fprintf(out, "\nnodefs watchdog: test binary %d %s, blocked on its own FUSE mounts\n", pid, why)
	tasks, _ := filepath.Glob(fmt.Sprintf("/proc/%d/task/*", pid))
	for _, task := range tasks {
		if procState(task) != "D" {
			continue
		}
		wchan, _ := os.ReadFile(task + "/wchan")
		stack, _ := os.ReadFile(task + "/stack")
		fmt.Fprintf(out, "task %s state D wchan %s\n%s", filepath.Base(task), wchan, stack)
	}
	for id, m := range mounts {
		// Same mount namespace: the id must still be this mount, not a
		// later mount that reused the device number.
		if fuseConnID(os.Getpid(), m.mnt) != id {
			continue
		}
		waiting, _ := os.ReadFile("/sys/fs/fuse/connections/" + id + "/waiting")
		fmt.Fprintf(out, "%s: aborting its FUSE connection %s (%s), %d requests waiting\n", m.test, id, m.mnt, atoiTrim(waiting))
		os.WriteFile("/sys/fs/fuse/connections/"+id+"/abort", []byte("1"), 0)
		unix.Unmount(m.mnt, unix.MNT_DETACH)
	}
}

func atoiTrim(b []byte) int {
	n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return n
}
