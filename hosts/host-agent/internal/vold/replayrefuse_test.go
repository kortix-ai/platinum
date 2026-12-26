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

// hookStore calls onGet before each block read; an error fails the read.
type hookStore struct {
	BlockStore
	onGet func(sha string) error
}

func (h *hookStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	if h.onGet != nil {
		if err := h.onGet(sha); err != nil {
			return nil, err
		}
	}
	return h.BlockStore.Get(ctx, org, sha)
}

// lostHost is a generation that acknowledged fsyncs past its last commit
// (head) and whose host is then lost: acked is the device as of the last one.
type lostHost struct {
	m     *Mount
	d     *Daemon
	store *hookStore
	chain chainBlockStore
	head  CommitRef
	acked []byte
}

func newLostHost(t *testing.T) *lostHost {
	t.Helper()
	old := startMountDevice
	startMountDevice = func(*Mount, bool) error { return nil }
	t.Cleanup(func() { startMountDevice = old })
	m, _, _ := newFastMount(t, 8*BlockSize, false)
	r := &lostHost{m: m, d: m.d, store: &hookStore{BlockStore: m.d.cfg.Store}}
	r.chain = chainBlockStore{BlockStore: r.store, chain: volimg.NewMemStore()}
	r.d.cfg.Store = r.chain
	m.st.Policy.Durability = DurabilityPeer
	ctx := context.Background()
	if err := m.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	r.head = m.BaseRef()
	m.baseWG.Wait()
	for i, b := range []byte{'B', 'C'} {
		if err := m.writeAt(ctx, fill(b), int64(2+i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	r.acked = deviceImage(t, m)
	return r
}

// open is Daemon.Open; a mount it returns is stopped at the test's end.
func (r *lostHost) open(t *testing.T, spec MountSpec) (*Mount, error) {
	t.Helper()
	m, err := r.d.Open(context.Background(), spec)
	if err == nil {
		t.Cleanup(func() { stopLoopForCleanup(t, m); m.closeFiles() })
	}
	return m, err
}

// A replay that fails refuses the open, and so does a retry of it: the host
// opens the same generation again after an error or a daemon restart, and
// what the first try left on disk must not pass for a generation that was
// opened and replayed.
func TestARetriedOpenReplaysAgain(t *testing.T) {
	t.Run("after an error", func(t *testing.T) {
		r := newLostHost(t)
		spec := replaySpec(t, r.m, r.head, 2, 1, 1)
		r.store.onGet = func(string) error { return errors.New("store down") }
		if _, err := r.open(t, spec); err == nil {
			t.Fatal("the open went on without its replay")
		}
		r.store.onGet = nil
		m, err := r.open(t, spec)
		if err != nil {
			t.Fatal(err)
		}
		sameImage(t, "the retried open", deviceImage(t, m), r.acked)
	})
	t.Run("after the daemon died part way", func(t *testing.T) {
		r := newLostHost(t)
		spec := replaySpec(t, r.m, r.head, 2, 1, 1)
		dir, kept := r.d.mountDir(spec.MountID, spec.Generation), filepath.Join(t.TempDir(), "kept")
		gets := 0
		r.store.onGet = func(string) error {
			// The manifest, one block, then death: the directory is as it was then.
			if gets++; gets < 3 {
				return nil
			}
			if err := os.CopyFS(kept, os.DirFS(dir)); err != nil {
				t.Error(err)
			}
			return errors.New("killed")
		}
		if _, err := r.open(t, spec); err == nil {
			t.Fatal("the open went on without its replay")
		}
		r.store.onGet = nil
		_ = os.RemoveAll(dir)
		if err := os.CopyFS(dir, os.DirFS(kept)); err != nil {
			t.Fatal(err)
		}
		if _, err := r.d.Recover(context.Background()); err != nil {
			t.Fatal(err)
		}
		m, err := r.open(t, spec)
		if err != nil {
			t.Fatal(err)
		}
		sameImage(t, "the open on the next daemon", deviceImage(t, m), r.acked)
	})
}

// A generation that acknowledged fsyncs is found however many starts failed
// after it.
func TestReplayWalksPastEveryFailedStart(t *testing.T) {
	r := newLostHost(t)
	m, err := r.open(t, replaySpec(t, r.m, r.head, 42, 41, 1))
	if err != nil {
		t.Fatal(err)
	}
	sameImage(t, "after 40 failed starts", deviceImage(t, m), r.acked)
}

// refused fails the test unless the open was refused as incomplete, twice: a
// retry of the same generation is no way around it.
func (r *lostHost) refused(t *testing.T, spec MountSpec) {
	t.Helper()
	for try := 1; try <= 2; try++ {
		m, err := r.open(t, spec)
		if err == nil {
			sameImage(t, "an open that went on", deviceImage(t, m), r.acked)
			t.Fatal("the open went on")
		}
		var ce *CodedError
		if !errors.As(err, &ce) || ce.Code != ErrCodeReplayIncomplete {
			t.Fatalf("try %d: %v, want %s", try, err, ErrCodeReplayIncomplete)
		}
	}
}

// A store that keeps no chains cannot say what the lost generation
// acknowledged. A later start on a host that can read them has it all.
func TestReplayWithoutAChainStoreIsRefused(t *testing.T) {
	r := newLostHost(t)
	r.d.cfg.Store = r.store
	r.refused(t, replaySpec(t, r.m, r.head, 2, 1, 1))
	r.d.cfg.Store = r.chain
	m, err := r.open(t, replaySpec(t, r.m, r.head, 3, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	sameImage(t, "after a refused start", deviceImage(t, m), r.acked)
}

// The head is a commit the lost generation neither made nor opened on: the
// start is refused, also when failed starts lie between them. After a user's
// restore (not strict) the head is what they asked for, and it boots.
func TestReplayOverAForeignHead(t *testing.T) {
	r := newLostHost(t)
	moved := r.head
	moved.CommitID = "vc_moved"
	for gen := 2; gen <= 4; gen++ {
		spec := replaySpec(t, r.m, moved, gen, gen-1, 1)
		spec.Replay.Strict = true
		r.refused(t, spec)
	}
	m, err := r.open(t, replaySpec(t, r.m, moved, 5, 4, 1))
	if err != nil {
		t.Fatalf("after a restore: %v", err)
	}
	if got := deviceImage(t, m); got[2*BlockSize] != 0 {
		t.Fatal("flushes a restore replaced were laid over it")
	}
}

// A generation that took the chain over, laid nothing (its commit marker is
// all it left) and made the head: the start goes on, strict or not.
func TestReplayAfterALaterGenerationMadeTheHead(t *testing.T) {
	r := newLostHost(t)
	next := r.head
	next.CommitID = "vc_next"
	if err := r.chain.PutFlushCommit(context.Background(), r.m.org(), r.m.st.VolumeID, r.m.st.MountID, 2, next.CommitID, []byte(`{"v":1,"epoch":1}`)); err != nil {
		t.Fatal(err)
	}
	spec := replaySpec(t, r.m, next, 4, 3, 1)
	spec.Replay.Strict = true
	if _, err := r.open(t, spec); err != nil {
		t.Fatal(err)
	}
}

// The head moved past the mount's last commit (a file written through the
// API): with every flush in that commit the start goes on; with one after it,
// it is refused.
func TestReplayUnderAHeadPastTheLastCommit(t *testing.T) {
	r := newLostHost(t)
	moved := r.head
	moved.CommitID = "vc_api"
	spec := func(gen int, last string) MountSpec {
		s := replaySpec(t, r.m, moved, gen, gen-1, 1)
		s.Replay.Strict, s.Replay.LastCommit = true, last
		return s
	}
	r.refused(t, spec(2, r.head.CommitID))
	if err := r.chain.PutFlushCommit(context.Background(), r.m.org(), r.m.st.VolumeID, r.m.st.MountID, 1, "vc_last", []byte(`{"v":1,"epoch":2}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := r.open(t, spec(3, "vc_last")); err != nil {
		t.Fatal(err)
	}
}
