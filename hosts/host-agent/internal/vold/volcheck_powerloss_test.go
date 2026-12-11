//go:build linux

package vold

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Power loss on the host between a fast ack and its S3 copy.
//
// kill -9 keeps the page cache, so it cannot tell "acknowledged" from
// "durable". This test keeps the daemon's data and L1 directories on LazyFS
// (a FUSE file system that holds every write in memory until it is fsynced)
// and kills LazyFS itself to cut the power: whatever the daemon wrote but
// did not fsync is gone, exactly as after a power cut. A fresh daemon then
// recovers from what survived, and every block of every acknowledged commit
// must reach the object store with its exact bytes.
//
// Each round: a format 2 mount with fast ack writes and commits a few times
// with the object store away (so every acknowledged block exists only on L1
// and the L2), power is cut at a random point (after an ack, or in the middle
// of a commit), and the restarted daemon runs with the object store back.
// Half the rounds keep the L2 (only the host lost power), half empty it (the
// host must recover its acknowledged blocks from its own disk alone).
//
// The mount's own directory (the guest's unacknowledged writes) is kept off
// LazyFS, which has no fallocate; LazyFS also persists creates, renames and
// unlinks at once, so it tests file data fsyncs, not directory fsyncs.
//
// Run on a host with LazyFS mounted (hosts/host-agent/cmd/volcheck/lazyctl.sh):
//
//	PT_VOLCHECK_LAZYFS=/tmp/vn-r6-e7/lmnt PT_VOLCHECK_CRASH="/tmp/vn-r6-e7/lazyctl.sh crash" \
//	  go test -run TestVolcheckPowerLoss -count=1 ./internal/vold/
//
// With PT_VOLCHECK_CRASH unset the cut is a plain process kill (page cache
// kept), the control.
func TestVolcheckPowerLoss(t *testing.T) {
	base := os.Getenv("PT_VOLCHECK_LAZYFS")
	if base == "" {
		t.Skip("PT_VOLCHECK_LAZYFS is not set")
	}
	rounds := 20
	if n, err := strconv.Atoi(os.Getenv("PT_VOLCHECK_ROUNDS")); err == nil {
		rounds = n
	}
	seed := time.Now().UnixNano()
	if n, err := strconv.ParseInt(os.Getenv("PT_VOLCHECK_SEED"), 10, 64); err == nil {
		seed = n
	}
	t.Logf("seed %d, %d rounds, crash %q", seed, rounds, os.Getenv("PT_VOLCHECK_CRASH"))
	lost, acked := 0, 0
	for i := 0; i < rounds; i++ {
		var l, a int
		t.Run(fmt.Sprintf("round%03d", i), func(t *testing.T) {
			l, a = powerLossRound(t, base, rand.New(rand.NewSource(seed+int64(i))), i%2 == 1)
		})
		lost += l
		acked += a
	}
	t.Logf("TOTAL: %d acknowledged blocks, %d lost", acked, lost)
	if lost > 0 {
		t.Fatalf("%d of %d acknowledged blocks lost to a power cut", lost, acked)
	}
}

// newMountAt is newTestMount over a data directory the test chooses. The
// mount's own directory (epoch overlays and bitmaps, which need fallocate,
// which LazyFS lacks) is mdir, off the cut file system: it holds the guest's
// unacknowledged writes, not what an ack promised.
func newMountAt(t *testing.T, dir, mdir string, size int64) *Mount {
	t.Helper()
	l1, err := NewL1(filepath.Join(dir, "l1"), 0)
	if err != nil {
		t.Fatal(err)
	}
	d := &Daemon{cfg: Config{Store: &memStore{m: map[string][]byte{}}, Parallelism: 4, DataDir: dir}, l1: l1,
		mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8), l2: newL2Tier(context.Background(), nil), s3Queue: make(chan fastAckPut, 8)}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	t.Cleanup(d.cancel)
	if err := os.MkdirAll(mdir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := d.newMount(mdir)
	m.st = mountState{MountID: "vm_test", OrgID: "org", Generation: 1, NextEpoch: 2, DevID: -1, Epochs: []epochRec{{E: 1, State: epActive}}}
	e, err := openEpoch(mdir, 1, size)
	if err != nil {
		t.Fatal(err)
	}
	m.ls.Store(&layerSet{active: e, base: EmptyImage(size)})
	return m
}

// plStore is a block store that refuses writes while down (S3 away). Its
// own type, so this file builds on older trees too.
type plStore struct {
	chunkStore
	down atomic.Bool
}

func (s *plStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	if s.down.Load() {
		return "", false, errors.New("503 SlowDown")
	}
	return s.chunkStore.Put(ctx, org, raw)
}

type plAck struct {
	commit string
	shas   []string
}

func powerLossRound(t *testing.T, base string, rng *rand.Rand, emptyL2 bool) (lost, acked int) {
	const size = 24 * BlockSize
	ctx := context.Background()
	dir, err := os.MkdirTemp(base, "round-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	m := newMountAt(t, dir, filepath.Join(t.TempDir(), "m"), size)
	cp, objs := newFastCP(), &memObjects{m: map[string][]byte{}}
	m.d.cfg.CP, m.d.cfg.Objects = cp, objs
	m.d.metaQ = make(chan string, 16)
	for _, sub := range []string{"images", "maps", "metapending", "s3pending"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	m.st.VolumeID = "vol_fast"
	m.st.Policy.InlineMeta, m.st.Policy.ZstdBody = true, true
	l2 := &memL2{m: map[string][]byte{}}
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	ms := volimg.NewMemStore()
	ch := &behindHoldChunker{testChunker: testChunker{st: ms}}
	st := &plStore{chunkStore: chunkStore{ms}}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = st, ch, &filesIndex{fakeIndex: fakeIndex{pageBytes: 64}}
	m.st.Policy.Format = FormatChunked
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	go m.d.flushedLoop()
	go m.d.fastAckLoop()

	// The object store is away until after the power cut: every
	// acknowledged block exists only on L1 and the L2.
	st.down.Store(true)
	ch.failAll.Store(true)

	commits := 2 + rng.Intn(4)
	cutMid := rng.Intn(3) == 0 // cut the power while the last commit runs
	var acks []plAck
	for c := 0; c < commits; c++ {
		for w := 0; w < 1+rng.Intn(4); w++ {
			n := 1 + rng.Intn(2*BlockSize)
			off := rng.Int63n(size - int64(n))
			if err := m.writeAt(ctx, behindTextBytes(rng, n), off); err != nil {
				t.Fatal(err)
			}
		}
		e := takeEpoch(t, m)
		if cutMid && c == commits-1 {
			// The ack of this one may or may not happen before the cut.
			done := make(chan struct{})
			go func() { defer close(done); _, _ = m.commitEpoch(ctx, e) }()
			time.Sleep(time.Duration(rng.Intn(30)) * time.Millisecond)
			break
		}
		cp.mu.Lock()
		before := len(cp.reqs)
		cp.mu.Unlock()
		if _, err := m.commitEpoch(ctx, e); err != nil {
			t.Fatalf("commit %d: %v", c, err)
		}
		cp.mu.Lock()
		for _, r := range cp.reqs[before:] {
			acks = append(acks, plAck{commit: r.CommitID, shas: append([]string(nil), r.PendingBlocks...)})
		}
		cp.mu.Unlock()
	}
	// Also anything a commit in flight got acknowledged before the cut.
	cp.mu.Lock()
	seen := map[string]bool{}
	for _, a := range acks {
		seen[a.commit] = true
	}
	for _, r := range cp.reqs {
		if !seen[r.CommitID] && len(r.PendingBlocks) > 0 {
			acks = append(acks, plAck{commit: r.CommitID, shas: append([]string(nil), r.PendingBlocks...)})
		}
	}
	cp.mu.Unlock()

	if os.Getenv("PT_VOLCHECK_MODE") == "outage" {
		// No power cut: S3 stays away a while, comes back, and the same
		// daemon must store every acknowledged block on its own.
		away := 10 * time.Second
		if n, err := strconv.Atoi(os.Getenv("PT_VOLCHECK_OUTAGE_S")); err == nil {
			away = time.Duration(n) * time.Second
		}
		time.Sleep(away)
		st.down.Store(false)
		ch.failAll.Store(false)
		wait := 90 * time.Second
		if n, err := strconv.Atoi(os.Getenv("PT_VOLCHECK_WAIT_S")); err == nil {
			wait = time.Duration(n) * time.Second
		}
		end := time.Now().Add(wait)
		for time.Now().Before(end) && plMissing(ctx, ms, acks) > 0 {
			time.Sleep(250 * time.Millisecond)
		}
		return plVerify(t, ctx, ms, acks, fmt.Sprintf("S3 away %s, waited up to %s after", away, wait))
	}

	// The power cut. The old process can no longer reach anything: its
	// store stays away, its context ends, and its files are whatever the
	// file system kept.
	m.d.cancel()
	if cmd := os.Getenv("PT_VOLCHECK_CRASH"); cmd != "" {
		f := strings.Fields(cmd)
		if out, err := exec.Command(f[0], f[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("crash: %v: %s", err, out)
		}
	}

	// A new daemon over what survived, with the object store back.
	l1, err := newL1(filepath.Join(dir, "l1"), 0, pendingPins(dir))
	if err != nil {
		t.Fatalf("L1 after the cut: %v", err)
	}
	cfg := m.d.cfg
	st2 := &plStore{chunkStore: chunkStore{ms}}
	ch2 := &behindHoldChunker{testChunker: testChunker{st: ms}}
	cfg.Store, cfg.Chunks = st2, ch2
	d2 := &Daemon{cfg: cfg, l1: l1, mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8), s3Queue: make(chan fastAckPut, 8)}
	d2.ctx, d2.cancel = context.WithCancel(context.Background())
	defer d2.cancel()
	d2.metaQ = make(chan string, 16)
	l2b := l2
	if emptyL2 {
		l2b = &memL2{m: map[string][]byte{}}
	}
	d2.cfg.L2 = l2b
	d2.l2 = newL2Tier(d2.ctx, l2b)
	go d2.flushedLoop()
	go d2.fastAckLoop()
	d2.requeueFastAck()
	deadline := time.Now().Add(60 * time.Second)
	for {
		n, b := d2.BehindBacklog()
		if n == 0 && b == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Logf("recovery still has %d commits (%d bytes) behind after 60 s", n, b)
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)

	return plVerify(t, ctx, ms, acks, fmt.Sprintf("power cut, L2 emptied %v, cut mid-commit %v", emptyL2, cutMid))
}

func plMissing(ctx context.Context, ms *volimg.MemStore, acks []plAck) int {
	n := 0
	for _, a := range acks {
		for _, sha := range a.shas {
			whole, _ := ms.Has(ctx, "org", sha)
			if _, rerr := ms.GetRecipe(ctx, "org", sha); !whole && rerr != nil {
				n++
			}
		}
	}
	return n
}

// plVerify: every acknowledged block must be in the store, with its bytes.
func plVerify(t *testing.T, ctx context.Context, ms *volimg.MemStore, acks []plAck, what string) (lost, acked int) {
	for _, a := range acks {
		for _, sha := range a.shas {
			acked++
			whole, _ := ms.Has(ctx, "org", sha)
			_, rerr := ms.GetRecipe(ctx, "org", sha)
			if !whole && rerr != nil {
				lost++
				t.Errorf("LOST: commit %s block %s is in no store (%s)", a.commit, sha[:12], what)
				continue
			}
			if b, err := (chunkStore{ms}).Get(ctx, "org", sha); err == nil {
				if s := sha256.Sum256(b); hex.EncodeToString(s[:]) != sha {
					lost++
					t.Errorf("CORRUPT: commit %s block %s reads back as %x", a.commit, sha[:12], s[:6])
				}
			}
		}
	}
	t.Logf("round: %d commits acknowledged, %d blocks, %d lost (%s)", len(acks), acked, lost, what)
	return lost, acked
}
