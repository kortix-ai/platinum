package main

import (
	"errors"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// withWedgedPID makes every /proc/<pid>/cmdline read of `pid` block for good,
// the way a process deadlocked on its own mmap_lock does, and passes every other
// read through. It restores the readers and forgets the pid afterwards.
func withWedgedPID(t *testing.T, pid string) {
	t.Helper()
	prevRead, prevExists, prevTimeout := procReadFile, procExists, procReadTimeout
	never := make(chan struct{})
	var once sync.Once
	procReadFile = func(path string) ([]byte, error) {
		if strings.HasPrefix(path, "/proc/"+pid+"/") {
			<-never
		}
		return os.ReadFile(path)
	}
	procReadTimeout = 100 * time.Millisecond
	t.Cleanup(func() {
		once.Do(func() { close(never) })
		procReadFile, procExists, procReadTimeout = prevRead, prevExists, prevTimeout
		wedgedPIDs.Delete(pid)
	})
}

func TestProcCmdlineGivesUpOnAWedgedProcess(t *testing.T) {
	pid := strconv.Itoa(os.Getpid())
	withWedgedPID(t, pid)

	start := time.Now()
	if _, err := procCmdline(pid); !errors.Is(err, errProcWedged) {
		t.Fatalf("first read of a wedged process: got %v, want errProcWedged", err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the read took %s; it must give up at procReadTimeout", took)
	}

	// The second call must not park another thread: it answers from the memo.
	start = time.Now()
	if _, err := procCmdline(pid); !errors.Is(err, errProcWedged) {
		t.Fatalf("second read: got %v, want errProcWedged", err)
	}
	if took := time.Since(start); took > 20*time.Millisecond {
		t.Fatalf("second read took %s; a remembered wedged pid must be skipped at once", took)
	}

	// Once the pid is gone (a reboot, in practice) the entry goes with it.
	procExists = func(string) bool { return false }
	if _, err := procCmdline(pid); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read after the pid is gone: got %v, want os.ErrNotExist", err)
	}
	if _, still := wedgedPIDs.Load(pid); still {
		t.Fatal("a pid that no longer exists is still remembered as wedged")
	}
}

// One that answers after all was only slow: it is asked again.
func TestProcCmdlineAsksASlowProcessAgain(t *testing.T) {
	pid := strconv.Itoa(startJailCH(t, t.TempDir(), ""))
	withWedgedPID(t, pid)
	answer := make(chan struct{})
	procReadFile = func(path string) ([]byte, error) { <-answer; return os.ReadFile(path) }
	if _, err := procCmdline(pid); !errors.Is(err, errProcWedged) {
		t.Fatalf("got %v, want errProcWedged", err)
	}
	close(answer)
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		b, err := procCmdline(pid)
		if err == nil && strings.Contains(string(b), "--api-socket") {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("still %q, %v", b, err)
		}
	}
}

func TestProcCmdlineReadsAHealthyProcess(t *testing.T) {
	b, err := procCmdline(strconv.Itoa(os.Getpid()))
	if err != nil || len(b) == 0 {
		t.Fatalf("own cmdline: %q, %v", b, err)
	}
}

func TestProcReadFileBoundedRoutesOnlyCmdline(t *testing.T) {
	pid := strconv.Itoa(os.Getpid())
	withWedgedPID(t, pid)
	if _, err := procReadFileBounded("/proc/" + pid + "/cmdline"); !errors.Is(err, errProcWedged) {
		t.Fatalf("cmdline via the bounded reader: got %v, want errProcWedged", err)
	}
	// Anything else is read directly: /proc/<pid>/comm never takes mmap_lock.
	if b, err := procReadFileBounded("/proc/" + pid + "/comm"); err != nil || len(b) == 0 {
		t.Fatalf("comm via the bounded reader: %q, %v", b, err)
	}
}

// THE INCIDENT SHAPE: a scan over every process must finish with one of them
// wedged. Before procread.go this read blocked for good, and with it the
// stop/delete teardown and the heartbeat.
func TestScansFinishWithAWedgedProcessOnTheHost(t *testing.T) {
	withWedgedPID(t, strconv.Itoa(os.Getpid()))
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = liveCHPidsForJail("/nonexistent/jail")
		_, _ = scanCHProcs()
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("a /proc scan hung behind a wedged process")
	}
}

// Nothing may read /proc/<pid>/cmdline around the deadline again. The
// JuiceFS closure inventory has its own bounded reader and is not matched.
func TestNoUnboundedCmdlineReads(t *testing.T) {
	raw := regexp.MustCompile(`os\.ReadFile\([^)]*"/proc[^)]*cmdline|os\.ReadFile\(filepath\.Join\("/proc"[^)]*"cmdline"\)`)
	files, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		name := f.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") || name == "procread.go" {
			continue
		}
		b, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for i, line := range strings.Split(string(b), "\n") {
			if raw.MatchString(line) {
				t.Errorf("%s:%d reads /proc/<pid>/cmdline without a deadline — use procCmdline (procread.go):\n\t%s",
					name, i+1, strings.TrimSpace(line))
			}
		}
	}
}

// The 2026-10-19 shape: the wedged hypervisor's main thread is in exit_mm, so
// /proc/<pid>/stat shows PF_EXITING. Such a process is never read at all: no
// host-agent thread is left in __access_remote_vm for it.
func TestProcCmdlineNeverReadsAnExitingProcess(t *testing.T) {
	pid := strconv.Itoa(os.Getpid())
	prevStat, prevRead := procStatusOf, procReadFile
	var reads atomic.Int32
	procReadFile = func(path string) ([]byte, error) { reads.Add(1); return os.ReadFile(path) }
	t.Cleanup(func() { procStatusOf, procReadFile = prevStat, prevRead })

	for _, tc := range []struct {
		state byte
		flags uint64
	}{{'D', pfExiting | 0x400000}, {'Z', 0}, {'X', 0}} {
		procStatusOf = func(string) (byte, uint64, bool) { return tc.state, tc.flags, true }
		if _, err := procCmdline(pid); !errors.Is(err, errProcExiting) {
			t.Fatalf("state=%c flags=%#x: got %v, want errProcExiting", tc.state, tc.flags, err)
		}
	}
	if n := reads.Load(); n != 0 {
		t.Fatalf("cmdline was read %d time(s) for an exiting process", n)
	}
}

func TestParseProcStatHandlesHostileComm(t *testing.T) {
	line := "1234 (a) b (c) R) D 1 1234 1234 0 -1 4194372 0 0 0 0 1 2 0 0 20 0 17 0 100 0 0"
	state, flags, ok := parseProcStat(line)
	if !ok || state != 'D' || flags != 4194372 || flags&pfExiting == 0 {
		t.Fatalf("parsed state=%c flags=%d ok=%v", state, flags, ok)
	}
	own, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		t.Skip("no /proc here")
	}
	if s, f, ok := parseProcStat(string(own)); !ok || s == 'Z' || f&pfExiting != 0 {
		t.Fatalf("own stat parsed as state=%c flags=%#x ok=%v", s, f, ok)
	}
}

// Concurrent scans of one wedged pid share ONE read: one parked thread per
// wedged process, not one per scanner.
func TestProcCmdlineParksOneThreadPerWedgedPid(t *testing.T) {
	pid := strconv.Itoa(os.Getpid())
	// An earlier test's released reader may still be unregistering itself.
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		cmdlineInflightMu.Lock()
		_, busy := cmdlineInflight[pid]
		cmdlineInflightMu.Unlock()
		if !busy {
			break
		}
	}
	withWedgedPID(t, pid)
	inner := procReadFile
	var started atomic.Int32
	procReadFile = func(path string) ([]byte, error) { started.Add(1); return inner(path) }
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, _ = procCmdline(pid) }()
	}
	wg.Wait()
	if n := started.Load(); n != 1 {
		t.Fatalf("%d reads started for one wedged pid, want 1", n)
	}
}

// The process inventories never touch cmdline of a process that cannot be a
// hypervisor, and the build-orphan inventory never touches cmdline at all.
func TestInventoriesDoNotReadCmdlineOfOtherProcesses(t *testing.T) {
	if _, err := os.Stat("/proc/self/comm"); err != nil {
		t.Skip("no /proc here")
	}
	prev := procReadFile
	var mu sync.Mutex
	var read []string
	procReadFile = func(path string) ([]byte, error) {
		mu.Lock()
		read = append(read, path)
		mu.Unlock()
		return os.ReadFile(path)
	}
	t.Cleanup(func() { procReadFile = prev })

	if _, err := scanProcs(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if len(read) != 0 {
		t.Fatalf("scanProcs read cmdline: %v", read)
	}
	mu.Unlock()

	_, _ = liveCHPidsForJail("/nonexistent/jail")
	_, _ = scanCHProcs()
	reserveIPsFromLiveCH()
	_ = voldPids()
	mu.Lock()
	defer mu.Unlock()
	for _, p := range read {
		pid := strings.Split(strings.TrimPrefix(p, "/proc/"), "/")[0]
		comm, ok := procCommAt("/proc", pid)
		if ok && !commMayBeCH(comm) && !strings.HasPrefix(comm, "host-agent") && comm != "exe" && !strings.HasSuffix(os.Args[0], comm) {
			t.Errorf("read %s of %q, which no CH or volume-daemon scan has any business reading", p, comm)
		}
	}
}

func TestCommMayBeCH(t *testing.T) {
	for comm, want := range map[string]bool{"cloud-hyperviso": true, "systemd-run": false, "kworker/3:1": false, "": false} {
		if got := commMayBeCH(comm); got != want {
			t.Errorf("commMayBeCH(%q) = %v, want %v", comm, got, want)
		}
	}
	if !procMayBeCH(t.TempDir(), "1") {
		t.Error("an unreadable comm must fall through to the bounded cmdline read, not rule the process out")
	}
}
