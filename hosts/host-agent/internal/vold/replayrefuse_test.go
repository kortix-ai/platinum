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
