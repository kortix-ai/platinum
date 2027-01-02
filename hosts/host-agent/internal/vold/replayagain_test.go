//go:build linux

package vold

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// failingReplayStore fails a replay once, after it sealed the old chain.
type failingReplayStore struct {
	chainBlockStore
	atFail func() // what the disk looks like while the replay runs
	failed *bool
}

var errReplayRead = errors.New("the store did not answer")

func (s failingReplayStore) GetFlushCommit(ctx context.Context, org, vol, mount string, gen int, id string) ([]byte, error) {
	if !*s.failed {
		*s.failed = true
		s.atFail()
		return nil, errReplayRead
	}
	return s.chainBlockStore.GetFlushCommit(ctx, org, vol, mount, gen, id)
}

// failReplay fails the open of the generation after a lost host's, whose
// replay cannot read the store once. atFail holds the generation's directory
// as it was then, and acked what the lost host acknowledged.
func failReplay(t *testing.T) (d *Daemon, spec MountSpec, atFail string, acked []byte) {
	t.Helper()
	m1, _, _ := newFastMount(t, 8*BlockSize, false)
	d, ctx := m1.d, context.Background()
	old := startMountDevice
	startMountDevice = func(*Mount, bool) error { return nil }
	t.Cleanup(func() { startMountDevice = old })
	m1.st.Policy.Durability = DurabilityPeer
	g1 := m1.st.Generation
	atFail = t.TempDir()
	failed := false
	cs := chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	d.cfg.Store = failingReplayStore{chainBlockStore: cs, failed: &failed, atFail: func() {
		if err := os.CopyFS(atFail, os.DirFS(d.mountDir(m1.st.MountID, g1+1))); err != nil {
			t.Error(err)
		}
	}}
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	m1.baseWG.Wait()
	if err := m1.writeAt(ctx, fill('B'), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m1.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	acked = deviceImage(t, m1)
	spec = replaySpec(t, m1, m1.BaseRef(), g1+1, g1, g1)
	if _, err := d.Open(ctx, spec); !errors.Is(err, errReplayRead) {
		t.Fatalf("the open whose replay failed: %v, want %v", err, errReplayRead)
	}
	return d, spec, atFail, acked
}

// A start whose replay failed is tried again at the same generation: the
// second open replays too, so its device has every acknowledged write. Once
// a replay finished, a further open attaches to its mount.
func TestFailedReplayRunsAgainAtTheSameGeneration(t *testing.T) {
	d, spec, _, acked := failReplay(t)
	m, err := d.Open(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stopLoopForCleanup(t, m); m.closeFiles() })
	sameImage(t, "the second open after a failed replay", deviceImage(t, m), acked)
	if again, err := d.Open(context.Background(), spec); err != nil || again != m {
		t.Fatalf("an open of the replayed mount: %p (%v), want %p", again, err, m)
	}
	if _, err := os.Stat(filepath.Join(m.dir, "state.json")); err != nil {
		t.Fatalf("the replayed mount is not recoverable: %v", err)
	}
	if _, err := os.Stat(filepath.Join(m.dir, replayingMarker)); !os.IsNotExist(err) {
		t.Fatalf("the replayed mount is marked as one whose replay did not finish (%v)", err)
	}
}

// A daemon that dies while a replay runs leaves nothing its successor
// recovers: that mount lacks acknowledged writes.
func TestUnfinishedReplayIsNotRecovered(t *testing.T) {
	d, spec, atFail, _ := failReplay(t)
	dir := d.mountDir(spec.MountID, spec.Generation)
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(dir, os.DirFS(atFail)); err != nil {
		t.Fatal(err)
	}
	ovl, _ := epochPaths(dir, 1)
	if err := os.WriteFile(ovl, fill('B'), 0o600); err != nil { // what it had laid down by then
		t.Fatal(err)
	}
	if m, err := d.recoverOne(dir); m != nil || err != nil {
		if m != nil {
			stopLoopForCleanup(t, m)
			m.closeFiles()
		}
		t.Fatalf("a restart recovered a mount whose replay had not finished (%v)", err)
	}
	if _, err := os.Lstat(asideRoot(d)); !os.IsNotExist(err) {
		t.Fatalf("what the replay laid down is kept as a guest's writes (%v)", err)
	}
}

// A replay starts from its commit alone: what an unfinished one wrote at the
// same generation is not under it.
func TestFailedReplayLeavesNoWritesBehind(t *testing.T) {
	m1, _, _ := newFastMount(t, 8*BlockSize, false)
	d, ctx := m1.d, context.Background()
	dir := d.mountDir(m1.st.MountID, m1.st.Generation+1)
	d.cfg.Store = chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head := m1.BaseRef()
	m1.baseWG.Wait()
	want := deviceImage(t, m1)

	if err := mkdirGeneration(dir); err != nil {
		t.Fatal(err)
	}
	e, err := openEpoch(dir, 1, 8*BlockSize)
	if err != nil {
		t.Fatal(err)
	}
	half := d.newMount(dir)
	half.st = m1.st
	half.ls.Store(&layerSet{base: m1.ls.Load().base, active: e})
	if err := half.writeAt(ctx, fill('Z'), 5*BlockSize); err != nil {
		t.Fatal(err)
	}
	half.closeFiles()

	m2, err := d.create(ctx, dir, replaySpec(t, m1, head, m1.st.Generation+1, m1.st.Generation, m1.st.Generation))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m2.closeFiles)
	sameImage(t, "after an unfinished replay", deviceImage(t, m2), want)
}

// A daemon that dies between the end of a replay and the save of its mount
// replays once more. The generation's chain then holds both, and a start
// after the next host loss still finds every acknowledged write.
func TestReplayTwiceAtTheSameGeneration(t *testing.T) {
	d, spec, _, acked := failReplay(t)
	ctx, dir := context.Background(), d.mountDir(spec.MountID, spec.Generation)
	first, err := d.create(ctx, dir, spec)
	if err != nil {
		t.Fatal(err)
	}
	first.closeFiles()
	m, err := d.create(ctx, dir, spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.closeFiles)
	sameImage(t, "the second replay", deviceImage(t, m), acked)
	if err := m.writeAt(ctx, fill('C'), 4*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	acked = deviceImage(t, m)
	next, err := d.create(ctx, d.mountDir(spec.MountID, spec.Generation+1), replaySpec(t, m, spec.Commit, spec.Generation+1, spec.Generation, spec.Generation))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(next.closeFiles)
	sameImage(t, "after the next host loss", deviceImage(t, next), acked)
}
