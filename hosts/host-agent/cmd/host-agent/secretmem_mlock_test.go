//go:build linux

package main

import (
	"errors"
	"testing"

	"golang.org/x/sys/unix"
)

// withSecretSyscalls swaps the allocator's kernel calls for the test.
func withSecretSyscalls(t *testing.T, mlock func([]byte) error, getr func(int, *unix.Rlimit) error, setr func(int, *unix.Rlimit) error) {
	t.Helper()
	pm, pg, ps := secretMlock, secretGetrlimit, secretSetrlimit
	secretMlock, secretGetrlimit, secretSetrlimit = mlock, getr, setr
	t.Cleanup(func() { secretMlock, secretGetrlimit, secretSetrlimit = pm, pg, ps })
}

var errNoLock = errors.New("mlock refused")

// An mlock that fails, with a limit already high enough that a retry would not
// help, is an error: unpinned memory must never come back as the arena.
func TestSecretMemAllocReportsAFailedPin(t *testing.T) {
	withSecretSyscalls(t,
		func([]byte) error { return errNoLock },
		func(_ int, l *unix.Rlimit) error { l.Cur, l.Max = 1<<40, 1<<40; return nil },
		func(int, *unix.Rlimit) error { t.Fatal("no retry when the limit is not the cause"); return nil })
	b, err := secretMemAlloc(4096)
	if err == nil || !errors.Is(err, errNoLock) {
		t.Fatalf("secretMemAlloc = %d bytes, err %v; want the mlock error", len(b), err)
	}
	if b != nil {
		t.Fatal("returned memory although the pin failed")
	}
}

// A low RLIMIT_MEMLOCK is raised and the pin retried; the retry's result is
// what counts, both ways.
func TestSecretMemAllocRetriesAfterRaisingTheLimit(t *testing.T) {
	low := func(_ int, l *unix.Rlimit) error { l.Cur, l.Max = 64<<10, 1<<40; return nil }
	raised := 0
	setr := func(int, *unix.Rlimit) error { raised++; return nil }

	tries := 0
	withSecretSyscalls(t, func([]byte) error {
		tries++
		if tries == 1 {
			return errNoLock
		}
		return nil
	}, low, setr)
	b, err := secretMemAlloc(1 << 20)
	if err != nil || len(b) != 1<<20 || tries != 2 || raised != 1 {
		t.Fatalf("retry that pins: %d bytes, err %v, tries %d, raised %d", len(b), err, tries, raised)
	}
	_ = unix.Munmap(b)

	withSecretSyscalls(t, func([]byte) error { return errNoLock }, low, setr)
	b, err = secretMemAlloc(1 << 20)
	if err == nil || b != nil {
		t.Fatalf("retry that fails again: %d bytes, err %v; want the error and no memory", len(b), err)
	}
}
