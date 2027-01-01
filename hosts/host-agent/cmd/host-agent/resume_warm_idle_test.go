//go:build linux

package main

// The resume readahead (warmStopSnapMemoryAsync) bulk-reads the whole memory
// image while the guest is waking, and the guest's demand faults read the same
// file. At the default class the faults queue behind gigabytes of readahead on a
// busy disk; at the idle class they go first. These pin that the readahead takes
// the idle class, that the kill switch reverts it, and that the class is set on
// the thread that issues the readahead.

import (
	"os"
	"strings"
	"testing"
)

func TestResumeWarmIdleIODefaultsOnAndHasAKillSwitch(t *testing.T) {
	t.Setenv("PT_RESUME_WARM_IDLE_IO", "")
	if !resumeWarmIdleIO() {
		t.Fatal("the resume readahead must run at the idle I/O class by default")
	}
	t.Setenv("PT_RESUME_WARM_IDLE_IO", "0")
	if resumeWarmIdleIO() {
		t.Fatal("PT_RESUME_WARM_IDLE_IO=0 must keep the default class (per-host rollback)")
	}
}

func TestResumeWarmLowersItsOwnThreadBeforeTheReadahead(t *testing.T) {
	src, err := os.ReadFile("resume_prefault_linux.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	fn := s[strings.Index(s, "func warmStopSnapMemoryAsync("):]
	fn = fn[:strings.Index(fn, "\n}\n")]
	idle := strings.Index(fn, "ioprioSetIdleSelf()")
	advise := strings.Index(fn, "unix.FADV_WILLNEED")
	if idle < 0 || advise < 0 || idle > advise {
		t.Fatalf("warmStopSnapMemoryAsync must call ioprioSetIdleSelf in its goroutine before FADV_WILLNEED (idle at %d, advise at %d)", idle, advise)
	}
	if !strings.Contains(fn[:advise], "defer unlock()") {
		t.Fatal("the idle class must be restored (defer unlock) so the OS thread does not keep it")
	}
}
