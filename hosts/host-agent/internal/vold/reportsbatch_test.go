//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

// batchCP is fastCP with the batched report (vol_v 17): every batch it is
// sent, and per commit the answer to give.
type batchCP struct {
	*fastCP
	bmu     sync.Mutex
	batches [][]FlushedReport
	answer  map[string]error // per commit id; nil: recorded
	fail    error            // the whole request fails
}

func (c *batchCP) BlocksFlushedBatch(ctx context.Context, reports []FlushedReport) ([]error, error) {
	c.bmu.Lock()
	defer c.bmu.Unlock()
	cp := make([]FlushedReport, len(reports))
	for i, r := range reports {
		cp[i] = FlushedReport{CommitID: r.CommitID, Shas: slices.Clone(r.Shas), StoredBytes: r.StoredBytes}
	}
	c.batches = append(c.batches, cp)
	if c.fail != nil {
		return nil, c.fail
	}
	errs := make([]error, len(reports))
	for i, r := range reports {
		errs[i] = c.answer[r.CommitID]
		if errs[i] == nil {
			_ = c.fastCP.BlocksFlushed(ctx, r.CommitID, r.Shas)
		}
	}
	return errs, nil
}

func withReports(t *testing.T, on bool) {
	t.Helper()
	prev := cpTakesReports.Load()
	cpTakesReports.Store(on)
	t.Cleanup(func() { cpTakesReports.Store(prev) })
}

func flushedShas(d *Daemon) []string {
	d.flushedMu.Lock()
	defer d.flushedMu.Unlock()
	var out []string
	for _, f := range d.flushed {
		out = append(out, f.commit+"/"+f.sha)
	}
	return out
}

// Every commit's flushed blocks go in one request; an answer that is not a
// recording or a refusal for good keeps that commit's blocks for the next
// send, and a failed request keeps them all.
func TestFlushedBlocksOfEveryCommitGoInOneReport(t *testing.T) {
	withReports(t, true)
	cp := &batchCP{fastCP: newFastCP(), answer: map[string]error{}}
	d := &Daemon{ctx: context.Background()}
	d.cfg.CP = cp
	for c := 0; c < 3; c++ {
		for b := 0; b < 4; b++ {
			d.noteFlushed(fmt.Sprintf("vc_%d", c), fmt.Sprintf("%064d", c*10+b))
		}
	}
	d.noteFlushed("", fmt.Sprintf("%064d", 99)) // a block whose commit is not known
	cp.answer["vc_1"] = statusErr(503)
	cp.answer["vc_2"] = statusErr(404) // the CP no longer knows it: dropped
	d.reportFlushedBatch(cp)
	if len(cp.batches) != 1 || len(cp.batches[0]) != 4 {
		t.Fatalf("one request with 4 reports wanted, got %+v", cp.batches)
	}
	for _, r := range cp.batches[0] {
		if want := map[string]int{"": 1}[r.CommitID]; r.CommitID == "" && len(r.Shas) != want || r.CommitID != "" && len(r.Shas) != 4 {
			t.Fatalf("report %s carries %d blocks", r.CommitID, len(r.Shas))
		}
	}
	left := flushedShas(d)
	if len(left) != 4 || !slices.ContainsFunc(left, func(s string) bool { return s[:5] == "vc_1/" }) {
		t.Fatalf("only vc_1's 4 blocks should stay queued: %v", left)
	}
	// Noted while the request was out: kept behind what is retried.
	cp.answer = map[string]error{}
	cp.fail = errors.New("connection reset")
	d.noteFlushed("vc_3", fmt.Sprintf("%064d", 31))
	d.reportFlushedBatch(cp)
	if got := flushedShas(d); len(got) != 5 {
		t.Fatalf("a failed request must keep every block: %v", got)
	}
	cp.fail = nil
	d.reportFlushedBatch(cp)
	if got := flushedShas(d); len(got) != 0 {
		t.Fatalf("all answered, nothing should be queued: %v", got)
	}
	if got := cp.blocks["vc_1"]; len(got) != 4 {
		t.Fatalf("vc_1 recorded %d blocks", len(got))
	}
}

// A queue past one batch's bounds goes in several, at once.
func TestFlushedReportBounds(t *testing.T) {
	withReports(t, true)
	cp := &batchCP{fastCP: newFastCP(), answer: map[string]error{}}
	d := &Daemon{ctx: context.Background()}
	d.cfg.CP = cp
	for c := 0; c < flushedBatchCommits+6; c++ {
		d.noteFlushed(fmt.Sprintf("vc_%d", c), fmt.Sprintf("%064d", c))
	}
	for d.reportFlushedBatch(cp) {
	}
	if len(cp.batches) != 2 || len(cp.batches[0]) != flushedBatchCommits || len(cp.batches[1]) != 6 {
		t.Fatalf("batches %d (%d, ...)", len(cp.batches), len(cp.batches[0]))
	}
}

// A commit answer's ack policy is what decides: reports go batched only
// after one said the control plane takes them, and one-route-each again
// after an answer without it (a control plane rolled back).
func TestAckPolicyDecidesBatchedReports(t *testing.T) {
	withReports(t, false)
	NoteAckPolicy(nil)
	if CPTakesReports() {
		t.Fatal("no answer yet")
	}
	NoteAckPolicy(&AckPolicy{L2: true, FastAck: true, Reports: true})
	if !CPTakesReports() {
		t.Fatal("an answer said it takes them")
	}
	NoteAckPolicy(nil) // a gateway commit's answer carries none: says nothing
	if !CPTakesReports() {
		t.Fatal("an answer without a policy changed it")
	}
	NoteAckPolicy(&AckPolicy{L2: true, FastAck: true})
	if CPTakesReports() {
		t.Fatal("a control plane without the route answered")
	}
	cpTakesReports.Store(true)
	if !SetCPLacksReports() || CPTakesReports() || SetCPLacksReports() {
		t.Fatal("a 404 of the route turns it off, once")
	}
}

// A fast-acked commit whose answer says the control plane takes batched
// reports has its blocks reported flushed through the batch, never one route
// per commit.
func TestFastAckFlushedThroughBatch(t *testing.T) {
	withReports(t, false)
	m, fcp, _ := newFastMount(t, 8*BlockSize, true)
	cp := &batchCP{fastCP: fcp, answer: map[string]error{}}
	m.d.cfg.CP = cp
	fcp.ack = &AckPolicy{L2: true, FastAck: true, Reports: true}
	l2 := &memL2{m: map[string][]byte{}}
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	goLoop(t, m.d, m.d.fastAckLoop)
	goLoop(t, m.d, m.d.flushedLoop)
	ctx := context.Background()
	var shas []string
	for i := 0; i < 3; i++ {
		raw := bytes.Repeat([]byte{byte(20 + i)}, BlockSize)
		shas = append(shas, sum(raw).String())
		if err := m.writeAt(ctx, raw, int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	if len(fcp.reqs) != 1 || len(fcp.reqs[0].PendingBlocks) == 0 {
		t.Fatalf("not a fast-acked commit: %+v", res)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		fcp.mu.Lock()
		got := slices.Clone(fcp.blocks[res.Ref.CommitID])
		early := len(fcp.early)
		fcp.mu.Unlock()
		if early > 0 {
			t.Fatalf("%d blocks reported before their commit", early)
		}
		if len(got) >= len(fcp.reqs[0].PendingBlocks) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("blocks never reported flushed (got %v of %v)", got, fcp.reqs[0].PendingBlocks)
		}
		time.Sleep(10 * time.Millisecond)
	}
	cp.bmu.Lock()
	n := len(cp.batches)
	cp.bmu.Unlock()
	if n == 0 {
		t.Fatal("the blocks went one route per commit, not batched")
	}
}
