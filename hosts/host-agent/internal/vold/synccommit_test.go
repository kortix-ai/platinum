//go:build linux

package vold

import (
	"context"
	"testing"
	"time"
)

// A drive sync diffs from the commit it asks for first, so that commit must
// hold what the guest has written so far, page cache included: the copies
// the sync's previous pass renamed in moments ago can still be only there
// (a rename reaches the device with the guest's next journal commit). A
// commit that looked at the clean device and answered with the older base
// had the next pass read those copies as the guest's own changes: it kept
// them and reported the mount at head with an older version of the files.
func TestSyncCommitBringsDownTheGuestPageCache(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	g.onSync = func() {
		if g.syncs == 1 {
			if err := m.writeAt(ctx, []byte("a rename still in the guest's page cache"), 9*UnitSize); err != nil {
				t.Error(err)
			}
		}
	}
	m.startLoop()
	defer m.stopLoop()
	res, err := m.Commit(ctx, g, CommitOpts{Reason: "sync"})
	if err != nil {
		t.Fatal(err)
	}
	cp.mu.Lock()
	n := len(cp.reqs)
	cp.mu.Unlock()
	if g.syncs == 0 || res.Outcome == "noop" || n != 1 {
		t.Fatalf("guest syncs=%d outcome=%s commits=%d: the sync's commit answered without the guest's write", g.syncs, res.Outcome, n)
	}
}
