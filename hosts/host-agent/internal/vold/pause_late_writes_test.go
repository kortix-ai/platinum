//go:build linux

package vold

import (
	"context"
	"testing"
)

// What a stop's finish reads after the final flush (host-agent
// commitLateWrites): a mount that thawed before the VM paused shows the
// writes it took since in DirtyBytes, the superblock a thaw rewrites
// included, though the close would call that alone clean. Such writes are
// taken by a commit without a freeze only once the pause freeze is ended:
// while it holds the freeze lock, a commit takes no epoch.
func TestPauseLateWritesShowAsDirtyAfterTheFlush(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		name      string
		off, n    int64 // the write after the pause freeze (n 0: none)
		wantDirty bool
		wantClean bool // isClean, what a close reports as Flushed
	}{
		{"nothing after the freeze", 0, 0, false, true},
		{"a file write", 9 * UnitSize, UnitSize, true, false},
		{"the superblock alone", 0, 1024, true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			m := newTestMount(t, 4*BlockSize)
			if err := m.writeAt(ctx, []byte("before the stop"), 5*UnitSize); err != nil {
				t.Fatal(err)
			}
			thaw, frozen, err := m.FreezeForPause(ctx, &fakeGuest{caps: []string{GuestCap}})
			if err != nil || !frozen {
				t.Fatalf("pause freeze: frozen=%v err=%v", frozen, err)
			}
			if c.n > 0 {
				if err := m.writeAt(ctx, make([]byte, c.n), c.off); err != nil {
					t.Fatal(err)
				}
			}
			commitOldest(t, m) // the stop's final flush
			if len(m.ls.Load().frozen) != 0 {
				t.Fatal("the paused epoch is still frozen after the flush")
			}
			if mi := m.Info(); (mi.DirtyBytes+mi.NoiseBytes > 0) != c.wantDirty {
				t.Fatalf("DirtyBytes %d + NoiseBytes %d after the flush, want dirty %v", mi.DirtyBytes, mi.NoiseBytes, c.wantDirty)
			}
			if got := m.isClean(); got != c.wantClean {
				t.Fatalf("isClean = %v, want %v", got, c.wantClean)
			}
			e, _, err := m.freezeSwitch(ctx, CommitOpts{Reason: "final", NoFreeze: true})
			if err != nil || e != nil {
				t.Fatalf("commit under the pause freeze: epoch=%v err=%v, want none taken", e, err)
			}
			thaw(false)
			e, _, err = m.freezeSwitch(ctx, CommitOpts{Reason: "final", NoFreeze: true})
			if err != nil {
				t.Fatal(err)
			}
			// activeClean(true) lets the superblock alone go uncommitted; the
			// host then still keeps the image from being resumed elsewhere.
			if wantEpoch := c.wantDirty && !c.wantClean; (e != nil) != wantEpoch || (e != nil && !e.crash) {
				t.Fatalf("commit after the thaw: epoch=%v, want a crash epoch %v", e, wantEpoch)
			}
		})
	}
}
