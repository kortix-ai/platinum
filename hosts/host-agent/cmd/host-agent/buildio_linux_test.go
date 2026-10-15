//go:build linux

package main

import (
	"runtime"
	"testing"
)

func TestIoprioSetIdleSelfRestoresPriority(t *testing.T) {
	// Keep our own pin after the returned closure releases its pin, otherwise the
	// final ioprio_get could run on a different thread and miss the leaked class.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	before, errno := ioprioGetSelf()
	if errno != 0 {
		t.Fatalf("ioprio_get before: %v", errno)
	}
	ok, unlock := ioprioSetIdleSelf()
	if !ok {
		unlock()
		t.Fatal("ioprioSetIdleSelf failed")
	}
	restored := false
	defer func() {
		if !restored {
			unlock()
		}
	}()

	during, errno := ioprioGetSelf()
	if errno != 0 {
		t.Fatalf("ioprio_get while held: %v", errno)
	}
	if class := during >> ioprioClassShift; class != ioprioClassIdle {
		t.Fatalf("I/O priority class while held = %d, want IDLE (%d)", class, ioprioClassIdle)
	}

	unlock()
	restored = true
	after, errno := ioprioGetSelf()
	if errno != 0 {
		t.Fatalf("ioprio_get after unlock: %v", errno)
	}
	if after != before {
		t.Fatalf("I/O priority after unlock = %#x, want previous value %#x", after, before)
	}
}
