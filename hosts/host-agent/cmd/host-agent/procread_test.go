package main

import (
	"errors"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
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
		_ = liveCHPidsForJail("/nonexistent/jail")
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
