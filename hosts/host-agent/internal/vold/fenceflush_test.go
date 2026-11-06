package vold

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A faulted or fenced mount commits nothing through the flush path either:
// AwaitFlushed (a stop's final commit) and a guest fsync refuse it, as
// runCommit and the commit loop already do. Before this, a faulted mount's
// frozen epoch (possibly another mapping's bytes) was committed by a stop,
// and a fenced generation's fsync was acknowledged.
func TestFaultedOrFencedMountNeverFlushes(t *testing.T) {
	for _, tc := range []struct {
		name string
		set  func(m *Mount)
		want error
	}{
		{"faulted", func(m *Mount) { m.faulted.Store(true) }, errMountFaulted},
		{"fenced", func(m *Mount) { m.markFenced() }, ErrFenced},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, _, _ := newFastMount(t, 8*BlockSize, false)
			ctx := context.Background()
			m.d.cfg.Store = chainBlockStore{BlockStore: m.d.cfg.Store, chain: volimg.NewMemStore()}
			m.st.Policy.Durability = DurabilityPeer
			if err := m.writeAt(ctx, fill('A'), 0); err != nil {
				t.Fatal(err)
			}
			takeEpoch(t, m)
			tc.set(m)
			if _, err := m.AwaitFlushed(ctx); !errors.Is(err, tc.want) {
				t.Fatalf("AwaitFlushed of a %s mount: %v, want %v", tc.name, err, tc.want)
			}
			if m.oldestFrozen() == nil {
				t.Fatalf("a %s mount's frozen epoch was committed", tc.name)
			}
			if err := m.writeAt(ctx, fill('B'), BlockSize); err != nil {
				t.Fatal(err)
			}
			if err := m.durableFlush(ctx, DurabilityPeer); !errors.Is(err, tc.want) {
				t.Fatalf("guest flush of a %s mount: %v, want %v", tc.name, err, tc.want)
			}
		})
	}
}

// The fence is kept in state.json: a restarted daemon still knows the
// generation is not the writer, rather than acknowledging its flushes until
// the control plane says so again.
func TestFenceSurvivesADaemonRestart(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_fenced", 3, -1)

	m := d.newMount(dir)
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &m.st); err != nil {
		t.Fatal(err)
	}
	m.st.Closed, m.st.Synced = true, true
	if !m.markFenced() || m.markFenced() {
		t.Fatal("markFenced must fence exactly once")
	}
	b, err = os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var st mountState
	if err := json.Unmarshal(b, &st); err != nil || !st.Fenced {
		t.Fatalf("state.json after the fence: fenced=%v err=%v", st.Fenced, err)
	}

	r, err := d.recoverOne(dir)
	if err != nil || r == nil {
		t.Fatalf("recoverOne: %v %v", r, err)
	}
	t.Cleanup(func() { stopLoopForCleanup(t, r) })
	if !r.Fenced() {
		t.Fatal("a restarted daemon forgot the fence")
	}
	if err := r.durableFlush(context.Background(), DurabilityPeer); !errors.Is(err, ErrFenced) {
		t.Fatalf("flush after the restart: %v, want ErrFenced", err)
	}
}
