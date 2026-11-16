//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// flakyL2 is a memL2 that can fail its writes and add a round trip.
type flakyL2 struct {
	memL2
	fail  atomic.Bool
	delay time.Duration
	puts  atomic.Int64
}

func newFlakyL2() *flakyL2 { return &flakyL2{memL2: memL2{m: map[string][]byte{}}} }

func (l *flakyL2) PutProducer(ctx context.Context, key string, b []byte) error {
	if l.delay > 0 {
		time.Sleep(l.delay)
	}
	if l.fail.Load() {
		return errors.New("l2 down")
	}
	l.puts.Add(1)
	return l.memL2.PutProducer(ctx, key, b)
}

func (l *flakyL2) Put(ctx context.Context, key string, b []byte) error {
	return l.PutProducer(ctx, key, b)
}

// get reads one object back from the L2, verified.
func (l *flakyL2) get(org, sha string) ([]byte, error) {
	key := regionalcache.VolKey(org, sha)
	l.mu.Lock()
	blob, ok := l.m[key]
	l.mu.Unlock()
	if !ok {
		return nil, os.ErrNotExist
	}
	return L2Verify(key, blob)
}

// flushingStore is a memStore whose Puts can fail.
type flushingStore struct {
	memStore
	fail atomic.Bool
}

func (s *flushingStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	if s.fail.Load() {
		return "", false, errors.New("s3 down")
	}
	return s.memStore.Put(ctx, org, raw)
}

func (s *flushingStore) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.m)
}

// newDurMount is a test mount at the given flush level with an in-memory L2
// and a store that keeps flush chains, as S3Store does.
func newDurMount(t testing.TB, size int64, level string) (*Mount, *flakyL2, *flushingStore) {
	m := newTestMount(t, size)
	st := &flushingStore{memStore: memStore{m: map[string][]byte{}}}
	m.d.cfg.Store = chainedStore{flushingStore: st, chain: volimg.NewMemStore()}
	l2 := newFlakyL2()
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	m.st.VolumeID = "vol_flush"
	m.st.Policy.L2 = true
	m.st.Policy.Durability = level
	return m, l2, st
}

// headOf reads the mount's flush head file.
func headOf(t testing.TB, m *Mount) flushHead {
	t.Helper()
	b, err := os.ReadFile(m.d.flushHeadPath(m.st.MountID, m.st.Generation))
	if err != nil {
		t.Fatalf("flush head: %v", err)
	}
	var h flushHead
	if err := json.Unmarshal(b, &h); err != nil {
		t.Fatal(err)
	}
	return h
}

// rebuilt reads the image RebuildFromFlushes makes from base (of epoch
// baseEpoch) and the L2's manifests, every block from the L2 or the store.
// It fails when a manifest or a block the manifests name is not on the L2.
func rebuilt(t testing.TB, m *Mount, l2 *flakyL2, base *ImageMap, baseEpoch int, requireL2 bool) []byte {
	t.Helper()
	org := m.org()
	h := headOf(t, m)
	mfs, err := LoadFlushManifests(h.Head, func(sha string) ([]byte, error) {
		b, err := l2.get(org, sha)
		if err != nil && !requireL2 {
			return m.d.cfg.Store.Get(context.Background(), org, sha)
		}
		return b, err
	})
	if err != nil {
		t.Fatalf("manifests: %v", err)
	}
	if len(mfs) == 0 || mfs[len(mfs)-1].Seq != h.Seq || mfs[0].Seq != 1 {
		t.Fatalf("manifest chain: %d manifests, head seq %d", len(mfs), h.Seq)
	}
	for _, mf := range mfs {
		if mf.Generation != m.st.Generation || mf.MountID != m.st.MountID || mf.VolumeID != m.st.VolumeID {
			t.Fatalf("manifest %d names %s/%s g%d", mf.Seq, mf.VolumeID, mf.MountID, mf.Generation)
		}
		if requireL2 {
			for blk, s := range mf.Blocks {
				if s == "" {
					continue
				}
				if _, err := l2.get(org, s); err != nil {
					// Only a block the base already holds may be absent.
					if p, _ := ParseSha(s); blk >= base.NBlocks() || blockAt(t, base, int64(blk)) != p {
						t.Fatalf("manifest %d block %d (%s) not on the L2: %v", mf.Seq, blk, s[:12], err)
					}
				}
			}
		}
	}
	img, err := RebuildFromFlushes(context.Background(), base, baseEpoch, mfs)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]byte, img.SizeBytes)
	for blk, sha := range blocksOf(t, img) {
		if sha.IsZero() {
			continue
		}
		raw, err := l2.get(org, sha.String())
		if err != nil {
			raw, err = m.d.cfg.Store.Get(context.Background(), org, sha.String())
		}
		if err != nil {
			t.Fatalf("block %d (%s): %v", blk, sha.String()[:12], err)
		}
		copy(out[int64(blk)*BlockSize:], raw)
	}
	return out
}

func deviceImage(t testing.TB, m *Mount) []byte {
	t.Helper()
	img := make([]byte, m.ls.Load().base.SizeBytes)
	if err := m.readAt(context.Background(), img, 0); err != nil {
		t.Fatal(err)
	}
	return img
}

// committedEpoch commits the oldest frozen epoch the way commitOldest does
// and returns its id.
func committedEpoch(t *testing.T, m *Mount) int {
	e := m.oldestFrozen()
	if e == nil {
		t.Fatal("nothing frozen")
	}
	commitOldest(t, m)
	return e.id
}

// Under peer, once a flush returns 0, every block written before it and the
// manifest are on the L2, and the image rebuilt from them (over the newest
// commit, as epochs are switched and committed in between) is the device's
// byte for byte.
func TestFlushPeerRebuildsImage(t *testing.T) {
	const size = 16 * BlockSize
	m, l2, st := newDurMount(t, size, DurabilityPeer)
	q := newFakeQueue(m)
	rng := rand.New(rand.NewSource(11))
	base, baseEpoch := EmptyImage(size), 0
	for round := 0; round < 25; round++ {
		// A batch of writes, discards and write-zeroes in flight together.
		var res []<-chan int32
		for i := 0; i < 1+rng.Intn(12); i++ {
			off := int64(rng.Intn(size/512)) * 512
			n := (rng.Intn(512) + 1) * 512
			if rng.Intn(5) == 0 {
				n = BlockSize + rng.Intn(2)*BlockSize
			}
			if off+int64(n) > size {
				n = int(size - off)
			}
			switch rng.Intn(8) {
			case 0:
				res = append(res, q.submit(ublk.OpDiscard, 0, off, nil, n))
			case 1:
				res = append(res, q.submit(ublk.OpWriteZeroes, 0, off, nil, n))
			default:
				p := make([]byte, n)
				rng.Read(p)
				res = append(res, q.submit(ublk.OpWrite, 0, off, p, n))
			}
		}
		for _, r := range res {
			if v := <-r; v < 0 {
				t.Fatalf("round %d: request failed %d", round, v)
			}
		}
		if rc := q.flush(); rc != 0 {
			t.Fatalf("round %d: flush %d", round, rc)
		}
		want := deviceImage(t, m)
		if got := rebuilt(t, m, l2, base, baseEpoch, true); !bytes.Equal(got, want) {
			t.Fatalf("round %d: the rebuilt image differs from the device", round)
		}
		// Epochs switch and commit behind the flushes.
		switch rng.Intn(4) {
		case 0:
			if _, err := m.switchEpoch(false); err != nil {
				t.Fatal(err)
			}
		case 1:
			if m.oldestFrozen() != nil {
				baseEpoch = committedEpoch(t, m)
				base = m.ls.Load().base
				// The commit's base alone plus the later manifests.
				if got := rebuilt(t, m, l2, base, baseEpoch, false); !bytes.Equal(got, want) {
					t.Fatalf("round %d: rebuilt over commit of epoch %d differs", round, baseEpoch)
				}
			}
		}
	}
	q.wait()
	if l2.puts.Load() == 0 {
		t.Fatal("nothing went to the L2")
	}
	_ = st
}

// A flush that finds the L2 down puts its blocks and manifest in S3 instead;
// one that can reach neither fails with EIO and keeps its blocks for the
// next flush, which then puts them.
func TestFlushPeerFallbackAndFailure(t *testing.T) {
	const size = 8 * BlockSize
	m, l2, st := newDurMount(t, size, DurabilityPeer)
	q := newFakeQueue(m)
	p := bytes.Repeat([]byte{7}, 3*UnitSize)
	if rc := q.write(BlockSize+UnitSize, p); rc < 0 {
		t.Fatal(rc)
	}
	l2.fail.Store(true)
	if rc := q.flush(); rc != 0 {
		t.Fatalf("flush with the L2 down: %d", rc)
	}
	if st.count() < 2 {
		t.Fatalf("the block and manifest did not go to S3 (%d objects)", st.count())
	}
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, false); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("S3 fallback: rebuilt image differs")
	}

	old := flushTimeout
	flushTimeout = 300 * time.Millisecond
	t.Cleanup(func() { flushTimeout = old })
	st.fail.Store(true)
	q.write(5*BlockSize, bytes.Repeat([]byte{9}, UnitSize))
	if rc := q.flush(); rc >= 0 {
		t.Fatalf("flush with nowhere to put the blocks returned %d", rc)
	}
	if s := m.Stats(); s.LastError == "" {
		t.Fatal("the failed flush left no error")
	}
	l2.fail.Store(false)
	st.fail.Store(false)
	if rc := q.flush(); rc != 0 {
		t.Fatalf("flush after recovery: %d", rc)
	}
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, false); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("the blocks of the failed flush were lost")
	}
}

// Writes made under commit, before the policy turned to peer (a reopen), or
// before a daemon restart forgot the set, are taken by the first peer flush.
func TestFlushPeerFirstFlushTakesUncommitted(t *testing.T) {
	const size = 8 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityCommit)
	q := newFakeQueue(m)
	q.write(0, bytes.Repeat([]byte{1}, BlockSize))
	if rc := q.flush(); rc != 0 {
		t.Fatal(rc)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	q.write(3*BlockSize+512, bytes.Repeat([]byte{2}, 1024))
	if l2.puts.Load() != 0 {
		t.Fatal("commit put something on the L2")
	}
	m.st.Policy.Durability = DurabilityPeer
	if rc := q.flush(); rc != 0 {
		t.Fatal(rc)
	}
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("the first peer flush missed uncommitted writes")
	}
	// A restarted daemon's Mount starts with no set: the same holds.
	m.fdur.Store(nil)
	q.write(6*BlockSize, bytes.Repeat([]byte{3}, UnitSize))
	if rc := q.flush(); rc != 0 {
		t.Fatal(rc)
	}
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("after a restart the flush missed writes")
	}
}

// node makes the overlay durable on this host and puts nothing elsewhere;
// both levels still schedule a commit, and neither does for a commit
// freeze's own write-back.
func TestFlushNodeAndFreezeExemption(t *testing.T) {
	const size = 4 * BlockSize
	for _, level := range []string{DurabilityNode, DurabilityPeer} {
		t.Run(level, func(t *testing.T) {
			m, l2, st := newDurMount(t, size, level)
			q := newFakeQueue(m)
			q.write(0, bytes.Repeat([]byte{4}, UnitSize))
			if rc := q.flush(); rc != 0 {
				t.Fatal(rc)
			}
			select {
			case <-m.flushCh:
			default:
				t.Fatal("the flush scheduled no commit")
			}
			q.write(BlockSize, bytes.Repeat([]byte{5}, UnitSize))
			m.freezing.Store(true)
			if rc := q.flush(); rc != 0 {
				t.Fatal(rc)
			}
			m.freezing.Store(false)
			select {
			case <-m.flushCh:
				t.Fatal("a freeze's write-back scheduled a commit")
			default:
			}
			_, err := os.Stat(m.d.flushHeadPath(m.st.MountID, m.st.Generation))
			if level == DurabilityNode {
				if l2.puts.Load() != 0 || st.count() != 0 || err == nil {
					t.Fatal("node put blocks off the host")
				}
				if f := m.fdur.Load(); f == nil || f.done != 2 {
					t.Fatal("node flushes did not run")
				}
				return
			}
			// The freeze's write-back is durable too.
			if got := rebuilt(t, m, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m)) {
				t.Fatal("the freeze write-back was not made durable")
			}
		})
	}
}

// A FUA write under peer is on the L2 when it completes.
func TestFlushPeerFUAWrite(t *testing.T) {
	const size = 4 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityPeer)
	q := newFakeQueue(m)
	p := bytes.Repeat([]byte{6}, UnitSize)
	if rc := q.do(ublk.OpWrite, ublk.FlagFUA, 2*BlockSize, p, len(p)); rc != int32(len(p)) {
		t.Fatal(rc)
	}
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("the FUA write is not on the L2")
	}
}

// Flushes that arrive together share flushes, and each still covers every
// write that completed before it; a flush's manifest may span parts.
func TestFlushPeerConcurrent(t *testing.T) {
	const size = 16 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityPeer)
	old := flushManifestPartBlocks
	flushManifestPartBlocks = 3
	t.Cleanup(func() { flushManifestPartBlocks = old })
	l2.delay = time.Millisecond
	q := newFakeQueue(m)
	// Each writer owns blocks and writes rising versions into them. A flush
	// must show, for each block, at least the version that completed before
	// the flush was sent.
	const writers = 4
	var done [writers]atomic.Int64
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			p := make([]byte, 2*UnitSize)
			for v := int64(1); ; v++ {
				select {
				case <-stop:
					return
				default:
				}
				binary.LittleEndian.PutUint64(p, uint64(v))
				blk := int64(w*4) + v%4
				if rc := q.write(blk*BlockSize+UnitSize, p); rc < 0 {
					t.Errorf("write %d", rc)
					return
				}
				done[w].Store(v)
				time.Sleep(200 * time.Microsecond)
			}
		}(w)
	}
	// A flush with nothing written makes no manifest (there is nothing to
	// rebuild), so the rounds start once every writer has completed a write.
	// Under load (a full -race package run) the writers can lag the first
	// flush, which then had no head to rebuild from.
	for w := range done {
		for done[w].Load() == 0 {
			if t.Failed() { // a writer's write failed
				close(stop)
				wg.Wait()
				t.FailNow()
			}
			time.Sleep(100 * time.Microsecond)
		}
	}
	for i := 0; i < 8; i++ {
		var floor [writers]int64
		for w := range floor {
			floor[w] = done[w].Load()
		}
		var rcs []<-chan int32
		for j := 0; j < 4; j++ {
			rcs = append(rcs, q.submit(ublk.OpFlush, 0, 0, nil, 0))
		}
		for _, r := range rcs {
			if rc := <-r; rc != 0 {
				t.Fatalf("flush %d", rc)
			}
		}
		img := rebuilt(t, m, l2, EmptyImage(size), 0, true)
		for w := 0; w < writers; w++ {
			v := floor[w]
			if v == 0 {
				continue
			}
			blk := int64(w*4) + v%4
			if got := int64(binary.LittleEndian.Uint64(img[blk*BlockSize+UnitSize:])); got < v {
				t.Fatalf("flush %d: writer %d version %d completed before it, the rebuilt image has %d", i, w, v, got)
			}
		}
	}
	close(stop)
	wg.Wait()
	if rc := q.flush(); rc != 0 {
		t.Fatal(rc)
	}
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("final rebuild differs")
	}
	f := m.fdur.Load()
	t.Logf("33 flushes sent, %d run, %d manifests", f.started.Load(), f.seq)
}

func TestValidDurability(t *testing.T) {
	for in, want := range map[string]string{"peer": "peer", " Node ": "node", "commit": "commit", "": "", "s3": ""} {
		got, ok := validDurability(in)
		if got != want || ok != (want != "") {
			t.Fatalf("%q: %q %v", in, got, ok)
		}
	}
	m := newTestMount(t, BlockSize)
	m.st.Policy.Durability = "peer"
	if m.durability() != DurabilityPeer {
		t.Fatal("policy level ignored")
	}
	m.st.ReadOnly = true
	if m.durability() != DurabilityCommit {
		t.Fatal("a read-only mount is not commit")
	}
}

// BenchmarkFlushLatency: one write and one flush per op at each level, for
// a small write (one 4 KiB unit) and a wide one (16 blocks dirty), with the
// in-memory L2 answering at once and after a 1 ms round trip.
func BenchmarkFlushLatency(b *testing.B) {
	cases := []struct {
		level string
		delay time.Duration
	}{{DurabilityCommit, 0}, {DurabilityNode, 0}, {DurabilityPeer, 0}, {DurabilityPeer, time.Millisecond}}
	for _, c := range cases {
		for _, blocks := range []int{0, 16} {
			name := fmt.Sprintf("%s/l2rtt=%s/dirty=", c.level, c.delay)
			if blocks == 0 {
				name += "4KiB"
			} else {
				name += fmt.Sprintf("%dMiB", blocks)
			}
			b.Run(name, func(b *testing.B) {
				m, l2, _ := newDurMount(b, 64*BlockSize, c.level)
				l2.delay = c.delay
				q := newFakeQueue(m)
				p := make([]byte, UnitSize)
				wide := make([]byte, BlockSize)
				var flushNs time.Duration
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					if blocks == 0 {
						p[0] = byte(i)
						q.write(int64(i%64)*BlockSize, p)
					} else {
						for k := 0; k < blocks; k++ {
							wide[0], wide[1] = byte(i), byte(k)
							q.write(int64((i*blocks+k)%64)*BlockSize, wide)
						}
					}
					t0 := time.Now()
					if rc := q.flush(); rc != 0 {
						b.Fatal(rc)
					}
					flushNs += time.Since(t0)
					select {
					case <-m.flushCh:
					default:
					}
				}
				b.ReportMetric(float64(flushNs.Microseconds())/float64(b.N), "flush-µs/op")
			})
		}
	}
}

// A retired mount removes the flush head it wrote; one that never wrote a
// head (a kept view, always commit) leaves the head of the same generation
// alone.
func TestFlushHeadDroppedOnRetire(t *testing.T) {
	const size = 4 * BlockSize
	m, _, _ := newDurMount(t, size, DurabilityPeer)
	q := newFakeQueue(m)
	q.write(0, bytes.Repeat([]byte{8}, UnitSize))
	if rc := q.flush(); rc != 0 {
		t.Fatal(rc)
	}
	p := m.d.flushHeadPath(m.st.MountID, m.st.Generation)
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("no head after a peer flush: %v", err)
	}
	view := &Mount{d: m.d, st: mountState{MountID: m.st.MountID, Generation: m.st.Generation, LocalWrites: true}}
	view.dropFlushHead()
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("a mount that wrote no head removed the generation's: %v", err)
	}
	q.wait()
	m.d.retire(m)
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the head outlived its retired mount: %v", err)
	}
}

// Epochs switch and commit while a flush runs and writes land: the flush
// that follows, with nothing in flight, rebuilds (over the newest commit) to
// the device byte for byte. A flush that read its blocks through a layer set
// pinned before it took them would read a write of the new epoch from the
// old one, consume its bit, and leave the next flush without it.
func TestFlushPeerEpochSwitchDuringFlush(t *testing.T) {
	const size = 16 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityPeer)
	l2.delay = 200 * time.Microsecond
	q := newFakeQueue(m)
	base, baseEpoch := EmptyImage(size), 0
	rng := rand.New(rand.NewSource(5))
	for i := 0; i < 40; i++ {
		// One untouched-after block per round, so a lost bit stays lost.
		var writes []<-chan int32
		for k := 0; k < 6; k++ {
			p := make([]byte, UnitSize)
			rng.Read(p)
			writes = append(writes, q.submit(ublk.OpWrite, 0, int64(rng.Intn(16))*BlockSize+int64(rng.Intn(4))*UnitSize, p, len(p)))
		}
		rc := q.submit(ublk.OpFlush, 0, 0, nil, 0)
		for k := 0; k < 6; k++ {
			p := make([]byte, UnitSize)
			rng.Read(p)
			writes = append(writes, q.submit(ublk.OpWrite, 0, int64(rng.Intn(16))*BlockSize+int64(rng.Intn(4))*UnitSize, p, len(p)))
		}
		time.Sleep(time.Duration(rng.Intn(800)) * time.Microsecond)
		if _, err := m.switchEpoch(false); err != nil {
			t.Fatal(err)
		}
		for _, w := range writes {
			if v := <-w; v < 0 {
				t.Fatalf("round %d: write %d", i, v)
			}
		}
		if v := <-rc; v != 0 {
			t.Fatalf("round %d: flush %d", i, v)
		}
		if rng.Intn(3) == 0 && m.oldestFrozen() != nil {
			baseEpoch = committedEpoch(t, m)
			base = m.ls.Load().base
		}
		if v := q.flush(); v != 0 {
			t.Fatalf("round %d: flush %d", i, v)
		}
		if got := rebuilt(t, m, l2, base, baseEpoch, false); !bytes.Equal(got, deviceImage(t, m)) {
			t.Fatalf("round %d: rebuilt over the commit of epoch %d differs from the device", i, baseEpoch)
		}
	}
	q.wait()
}
