//go:build linux

package vold

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// fakeQueue stands in for a ublk queue: like the real one (ublk.queue
// dispatch), every request runs Mount.handle on its own goroutine, and the
// caller sees the request's result when it completes.
type fakeQueue struct {
	m   *Mount
	ctx context.Context
	wg  sync.WaitGroup
}

func newFakeQueue(m *Mount) *fakeQueue { return &fakeQueue{m: m, ctx: context.Background()} }

// submit queues one request and returns a channel with its result.
func (q *fakeQueue) submit(op uint8, flags uint32, off int64, buf []byte, n int) <-chan int32 {
	r := &ublk.Request{Ctx: q.ctx, Op: op, Flags: flags, Off: off, Len: n, Buf: buf}
	done := make(chan int32, 1)
	q.wg.Add(1)
	go func() {
		defer q.wg.Done()
		done <- q.m.handle(r)
	}()
	return done
}

// do runs one request to completion.
func (q *fakeQueue) do(op uint8, flags uint32, off int64, buf []byte, n int) int32 {
	return <-q.submit(op, flags, off, buf, n)
}

func (q *fakeQueue) write(off int64, p []byte) int32 {
	return q.do(ublk.OpWrite, 0, off, p, len(p))
}

func (q *fakeQueue) flush() int32 { return q.do(ublk.OpFlush, 0, 0, nil, 0) }

func (q *fakeQueue) wait() { q.wg.Wait() }

// goldenOps is a fixed request stream: partial and whole units, writes that
// straddle blocks, discards, write-zeroes and flushes in between.
func goldenOps(size int64) []struct {
	op  uint8
	off int64
	n   int
	b   byte
} {
	rng := rand.New(rand.NewSource(42))
	var ops []struct {
		op  uint8
		off int64
		n   int
		b   byte
	}
	for i := 0; i < 300; i++ {
		var op uint8
		switch k := rng.Intn(10); {
		case k < 6:
			op = ublk.OpWrite
		case k < 8:
			op = ublk.OpFlush
		case k < 9:
			op = ublk.OpDiscard
		default:
			op = ublk.OpWriteZeroes
		}
		off := int64(rng.Intn(int(size/512))) * 512
		n := (rng.Intn(256) + 1) * 512
		if off+int64(n) > size {
			n = int(size - off)
		}
		ops = append(ops, struct {
			op  uint8
			off int64
			n   int
			b   byte
		}{op, off, n, byte(rng.Intn(255) + 1)})
	}
	return ops
}

// goldenDigest drives goldenOps through the fake queue one request at a
// time and hashes everything the commit policy leaves behind: each result,
// whether each flush scheduled a commit, the device image, the overlay and
// bitmap files, the mount directory, and the L2 and the store (both empty).
func goldenDigest(t *testing.T, m *Mount, l2 *memL2) string {
	t.Helper()
	q := newFakeQueue(m)
	h := sha256.New()
	size := m.ls.Load().base.SizeBytes
	for i, o := range goldenOps(size) {
		var buf []byte
		if o.op == ublk.OpWrite {
			buf = make([]byte, o.n)
			for j := range buf {
				buf[j] = o.b ^ byte(j*7)
			}
		}
		res := q.do(o.op, 0, o.off, buf, o.n)
		scheduled := false
		select {
		case <-m.flushCh:
			scheduled = true
		default:
		}
		fmt.Fprintf(h, "%d %d %d %d %v\n", i, o.op, o.off, res, scheduled)
	}
	q.wait()
	img := make([]byte, size)
	if err := m.readAt(context.Background(), img, 0); err != nil {
		t.Fatal(err)
	}
	h.Write(img)
	ls := m.ls.Load()
	op, bp := epochPaths(m.dir, ls.active.id)
	b, err := os.ReadFile(op)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(h, "%s %x\n", filepath.Base(op), sha256.Sum256(b))
	// The bitmap by what it says (each unit's state), not by its file's
	// layout.
	states := make([]byte, size/UnitSize)
	for u := range states {
		states[u] = byte(ls.active.bm.state(int64(u)))
	}
	fmt.Fprintf(h, "%s %x\n", filepath.Base(bp), sha256.Sum256(states))
	ents, _ := os.ReadDir(m.dir)
	var names []string
	for _, e := range ents {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	fmt.Fprintf(h, "dir %v\n", names)
	l2.mu.Lock()
	fmt.Fprintf(h, "l2 %d\n", len(l2.m))
	l2.mu.Unlock()
	st := m.d.cfg.Store.(*memStore)
	st.mu.Lock()
	fmt.Fprintf(h, "store %d\n", len(st.m))
	st.mu.Unlock()
	fmt.Fprintf(h, "flushes %d writes %d\n", m.flushes.Load(), m.writes.Load())
	return hex.EncodeToString(h.Sum(nil))
}

// goldenCommitDigest is goldenDigest on origin/main d72c74017, before flush
// durability levels existed: the commit policy must stay byte for byte what
// it was. Re-pinned when zeroing units that already read as zero stopped
// marking them (the ops' data changed, not the policy); with that skip turned
// off the old digest, 53067b1b, comes back. Re-pinned again when the bitmap
// came to be hashed by its unit states instead of its file bytes (its file
// layout changed, not what it says): 0e9b8c3d is the digest of the dense
// layout's states too.
const goldenCommitDigest = "0e9b8c3d29035810ae4703592ceb4b3e1de634821ea2d431bd62b9e2f868951a"

func TestFlushCommitPolicyGolden(t *testing.T) {
	m := newTestMount(t, 8*BlockSize)
	l2 := &memL2{m: map[string][]byte{}}
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	m.st.Policy.L2 = true
	got := goldenDigest(t, m, l2)
	if got != goldenCommitDigest {
		t.Fatalf("the commit policy changed: digest %s, want %s", got, goldenCommitDigest)
	}
}
