package client2

import (
	"errors"
	"io"
	"log"
	"sync"
	"testing"
)

// A failed journal fsync is never forgotten: the next sync (which would
// return 0 from the kernel) still reports the failure.
func TestJournalSyncFailureSticky(t *testing.T) {
	j, err := openJournal(t.TempDir(), jheader{Vol: "v", Cid: "c", Ep: "e", Dir: 5, Gen: 1}, false)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close(true)
	c := &Client{}
	c.log = log.New(io.Discard, "", 0)
	l := &lease{c: c, dir: 5, gen: 1, j: j}
	l.cond = sync.NewCond(&l.mu)
	fail := errors.New("EIO")
	calls := 0
	j.syncFn = func() error {
		calls++
		if calls == 1 {
			return fail
		}
		return nil
	}
	if err := l.syncJournal(); err != nil || calls != 0 {
		t.Fatalf("clean journal: err=%v calls=%d", err, calls)
	}
	l.mu.Lock()
	j.write(jline{S: 1})
	l.mu.Unlock()
	if err := l.syncJournal(); !errors.Is(err, fail) {
		t.Fatalf("first sync: %v, want the failure", err)
	}
	for i := 0; i < 2; i++ {
		if err := l.syncJournal(); !errors.Is(err, fail) {
			t.Fatalf("sync %d after the failure: %v, want it sticky", i+2, err)
		}
	}
	l.mu.Lock()
	j.write(jline{S: 2})
	l.mu.Unlock()
	if err := l.syncJournal(); !errors.Is(err, fail) {
		t.Fatalf("sync after a new write: %v, want it sticky", err)
	}
}
