//go:build linux

package vold

import (
	"context"
	"errors"
	"math/rand"
	"testing"
	"time"
)

// settleRig is a rig whose control plane takes batched reports.
func settleRig(t *testing.T, build func(*testing.T, int64) *behindRig, size int64) (*behindRig, *batchCP) {
	t.Helper()
	withReports(t, true)
	var bc *batchCP
	behindRigCP = func(cp *fastCP) CPClient { bc = &batchCP{fastCP: cp, answer: map[string]error{}}; return bc }
	defer func() { behindRigCP = nil }()
	return build(t, size), bc
}

// settled is the StoredBytes of every report of a commit, once all its
// pending blocks were reported: nil when none carried one.
func settled(t *testing.T, r *behindRig, bc *batchCP, commit string) *int64 {
	t.Helper()
	want := 0
	r.cp.mu.Lock()
	for _, q := range r.cp.reqs {
		if q.CommitID == commit {
			want = len(q.PendingBlocks)
		}
	}
	r.cp.mu.Unlock()
	r.waitIdle(t)
	r.waitFlushed(t, commit, want)
	bc.bmu.Lock()
	defer bc.bmu.Unlock()
	var out *int64
	seen := 0
	for _, b := range bc.batches {
		for _, rep := range b {
			if rep.CommitID != commit {
				continue
			}
			if seen++; seen > 1 && (out == nil) != (rep.StoredBytes == nil) {
				t.Fatal("only some reports of the commit carry its stored bytes")
			}
			out = rep.StoredBytes
		}
	}
	return out
}

func settleWrite(t *testing.T, r *behindRig, seed, blk, blocks int64) *epoch {
	t.Helper()
	if err := r.m.writeAt(context.Background(), behindTextBytes(rand.New(rand.NewSource(seed)), int(blocks*BlockSize)), blk*BlockSize); err != nil {
		t.Fatal(err)
	}
	return takeEpoch(t, r.m)
}

// A commit's pending blocks are counted whole at the ack; the write behind it
// reports what it uploaded, which is less. Every later commit does the same.
func TestBehindReportsWhatItStored(t *testing.T) {
	r, bc := settleRig(t, newBehindRig, 12*BlockSize)
	for i := int64(0); i < 2; i++ {
		e := settleWrite(t, r, 41+i, 2+4*i, 4)
		if _, err := r.m.commitEpoch(context.Background(), e); err != nil {
			t.Fatal(err)
		}
		req := r.cp.reqs[i]
		if !req.Stats.SettlesBehind || req.Stats.UploadedBytes != 4*BlockSize {
			t.Fatalf("commit %d: settles %v, counted %d", i, req.Stats.SettlesBehind, req.Stats.UploadedBytes)
		}
		n := settled(t, r, bc, e.commitID)
		if n == nil || *n != r.ch.uploaded.Load() || *n <= 0 || *n >= 4*BlockSize {
			t.Fatalf("commit %d: reported %v, the write uploaded %d", i, n, r.ch.uploaded.Load())
		}
	}
}

// A write that is not certainly all the commit stored reports no figure.
func TestBehindReportsNothingUncertain(t *testing.T) {
	old := behindRetry
	behindRetry = time.Millisecond
	t.Cleanup(func() { behindRetry = old })
	ctx := context.Background()
	for _, c := range []struct {
		name    string
		before  func(*behindRig, *epoch)
		during  func(*behindRig, *epoch)
		settles bool
	}{
		{name: "a second try of the commit", before: func(_ *behindRig, e *epoch) { e.tried.Store(true) }},
		{name: "an epoch of an earlier process", before: func(_ *behindRig, e *epoch) { e.unsure.Store(true) }},
		{name: "a seed beside the write", settles: true, during: func(r *behindRig, e *epoch) {
			r.m.wb.mu.Lock()
			r.m.wb.wholeThrough = e.id + 1
			r.m.wb.mu.Unlock()
		}},
		{name: "a write that failed once", settles: true, during: func(r *behindRig, _ *epoch) {
			for r.ch.calls.Load() == 0 { // the first write is held
				time.Sleep(time.Millisecond)
			}
			err := errors.New("the object store is away")
			r.ch.failWith.Store(&err)
			go func() { // the store is back once the next try started
				for r.ch.calls.Load() < 2 {
					time.Sleep(50 * time.Microsecond)
				}
				r.ch.failWith.Store(nil)
			}()
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r, bc := settleRig(t, newBehindRig, 8*BlockSize)
			e := settleWrite(t, r, 51, 1, 3)
			if c.before != nil {
				c.before(r, e)
			}
			r.ch.hold(e.commitID)
			if _, err := r.m.commitEpoch(ctx, e); err != nil {
				t.Fatal(err)
			}
			if got := r.cp.reqs[0].Stats.SettlesBehind; got != c.settles {
				t.Fatalf("settles %v, want %v", got, c.settles)
			}
			if c.during != nil {
				c.during(r, e)
			}
			r.ch.letGo()
			if n := settled(t, r, bc, e.commitID); n != nil {
				t.Fatalf("reported %d", *n)
			}
		})
	}
}

// A job resumed after a restart reports its blocks and no figure.
func TestBehindResumedJobReportsNoStoredBytes(t *testing.T) {
	r, bc := settleRig(t, newBehindRig, 8*BlockSize)
	d := r.m.d
	d.behindS.manual = true
	e := settleWrite(t, r, 61, 1, 2)
	if _, err := r.m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	d.behindS.mu.Lock()
	d.behindS.runs, d.behindS.bytes, d.behindS.manual = nil, 0, false
	d.behindS.mu.Unlock()
	d.requeueFastAck()
	if n := settled(t, r, bc, e.commitID); n != nil {
		t.Fatalf("reported %d", *n)
	}
}

// Chunks a seed stored ahead are in no commit's count: the commit that takes
// its recipes reports nothing, the one after it does again.
func TestBehindSeededCommitReportsNoStoredBytes(t *testing.T) {
	old := seedMin
	seedMin = 8
	t.Cleanup(func() { seedMin = old })
	r, bc := settleRig(t, newStageRig, 48*BlockSize)
	ctx := context.Background()
	if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(71)), 36*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, r.m)
	r.m.d.wb.seedStaged(r.m)
	for r.m.d.wb.seedBusy.Load() {
		time.Sleep(time.Millisecond)
	}
	e := takeEpoch(t, r.m)
	if _, err := r.m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if n := settled(t, r, bc, e.commitID); n != nil {
		t.Fatalf("a seeded commit reported %d", *n)
	}
	e = settleWrite(t, r, 72, 40, 2)
	if _, err := r.m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if n := settled(t, r, bc, e.commitID); n == nil {
		t.Fatal("the commit after it reported nothing")
	}
}

// The mount's own paths that store bytes outside a commit, or hand an epoch
// another's blocks, keep the next commit's whole count. Where the mark is the
// epoch's, the commit after it reports again.
func TestBehindOtherUploadsReportNoStoredBytes(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		name  string
		setup func(*testing.T, *behindRig)
		after bool // a later commit reports
	}{
		{name: "a guest flush put off the host", setup: func(t *testing.T, r *behindRig) {
			raw := behindTextBytes(rand.New(rand.NewSource(5)), BlockSize)
			if _, err := r.m.putFlushObject(ctx, sum(raw).String(), raw); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "a flush copied to the store later", setup: func(t *testing.T, r *behindRig) {
			if err := r.m.storeFlushRecord(ctx, &flushRecord{}); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "a move from format 1", after: true, setup: func(t *testing.T, r *behindRig) {
			r.m.st.Policy.Format = 1
			ls := r.m.acquire()
			(&writeBehind{}).upload(r.m, ls, ls.active, 0) // ahead of the commit
			r.m.release(ls)
			if f, err := r.m.SetFormat(ctx, FormatChunked); err != nil || f != FormatChunked {
				t.Fatal(f, err)
			}
		}},
		{name: "an older epoch folded in", after: true, setup: func(t *testing.T, r *behindRig) {
			settleWrite(t, r, 80, 6, 1)
			settleWrite(t, r, 81, 5, 1)
			if _, err := r.m.foldOnce(); err != nil || len(r.m.ls.Load().frozen) != 1 {
				t.Fatalf("%d frozen: %v", len(r.m.ls.Load().frozen), err)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r, bc := settleRig(t, newBehindRig, 16*BlockSize)
			if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(79)), 2*BlockSize), 0); err != nil {
				t.Fatal(err)
			}
			c.setup(t, r)
			var e *epoch
			if fz := r.m.ls.Load().frozen; len(fz) > 0 {
				e = fz[len(fz)-1]
			} else {
				e = takeEpoch(t, r.m)
			}
			if _, err := r.m.commitEpoch(ctx, e); err != nil {
				t.Fatal(err)
			}
			if n := settled(t, r, bc, e.commitID); n != nil {
				t.Fatalf("reported %d", *n)
			}
			e = settleWrite(t, r, 90, 10, 2)
			if _, err := r.m.commitEpoch(ctx, e); err != nil {
				t.Fatal(err)
			}
			if n := settled(t, r, bc, e.commitID); (n != nil) != c.after {
				t.Fatalf("the commit after it reported %v, want a figure: %v", n, c.after)
			}
		})
	}
}
