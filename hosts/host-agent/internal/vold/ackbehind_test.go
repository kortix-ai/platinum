//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"
)

// gatedCP holds the n-th SubmitCommit (0-based) until gates[n] is closed,
// and says on arrived which submit came in.
type gatedCP struct {
	fastCP
	gates   []chan struct{}
	arrived chan int
	n       int
}

func newGatedCP(n int) *gatedCP {
	c := &gatedCP{fastCP: *newFastCP(), arrived: make(chan int, 16)}
	for i := 0; i < n; i++ {
		c.gates = append(c.gates, make(chan struct{}))
	}
	return c
}

func (c *gatedCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	n := c.n
	c.n++
	c.mu.Unlock()
	c.arrived <- n
	if n < len(c.gates) {
		select {
		case <-c.gates[n]:
		case <-ctx.Done():
			return CommitResp{}, ctx.Err()
		}
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

func (c *gatedCP) headNow() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.head
}

// refusingL2 refuses every pinned write: an L2 that is down.
type refusingL2 struct{ memL2 }

func (l *refusingL2) PutPinned(context.Context, string, []byte, time.Time) (string, error) {
	return "", errors.New("l2 down")
}
func (l *refusingL2) Put(context.Context, string, []byte) error { return errors.New("l2 down") }
func (l *refusingL2) PutProducer(context.Context, string, []byte) error {
	return errors.New("l2 down")
}

// newAckBehindMount is a format 1 mount that acks fast on an L2, its
// commits submitted to cp.
func newAckBehindMount(t *testing.T, cp CPClient, l2 any) *Mount {
	t.Helper()
	m, _, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.CP = cp
	switch l := l2.(type) {
	case *pinL2:
		m.d.cfg.L2 = l
		m.d.l2 = newL2Tier(m.d.ctx, l)
	case *refusingL2:
		m.d.cfg.L2 = l
		m.d.l2 = newL2Tier(m.d.ctx, l)
	}
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	go m.d.fastAckLoop()
	go m.d.flushedLoop()
	return m
}

type flushAnswer struct {
	res CommitResult
	err error
	at  time.Time
}

func flushBehindAsync(ctx context.Context, m *Mount) chan flushAnswer {
	ch := make(chan flushAnswer, 1)
	go func() {
		res, err := m.AwaitFlushedBehind(ctx)
		ch <- flushAnswer{res, err, time.Now()}
	}()
	return ch
}

func waitLanded(t *testing.T, m *Mount, cp *gatedCP, commitID string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for m.Stats().Landing != "" || cp.headNow() != commitID || len(m.ls.Load().frozen) != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("commit %s never landed: landing=%q head=%q frozen=%d", commitID, m.Stats().Landing, cp.headNow(), len(m.ls.Load().frozen))
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A stop's flush is answered once its epoch is on L1 and the L2, while the
// head CAS is still held: the answer names the commit the CAS then lands.
func TestStopFlushAnsweredBeforeTheHeadCAS(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cp := newGatedCP(1)
	m := newAckBehindMount(t, cp, newPinL2())
	if err := m.writeAt(ctx, bytes.Repeat([]byte("stop "), 2000), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	ans := flushBehindAsync(ctx, m)
	var a flushAnswer
	select {
	case a = <-ans:
	case <-ctx.Done():
		t.Fatal("the flush was not answered while the head CAS was held")
	}
	if a.err != nil || !a.res.Landing || a.res.Ref == nil || a.res.Ref.CommitID != e.commitID {
		t.Fatalf("answer %+v (ref %+v) err %v; want landing at %s", a.res, a.res.Ref, a.err, e.commitID)
	}
	if h := cp.headNow(); h == e.commitID {
		t.Fatal("the head moved before the gate opened")
	}
	if got := m.Stats().Landing; got != e.commitID {
		t.Fatalf("Stats().Landing = %q, want %q", got, e.commitID)
	}
	close(cp.gates[0])
	waitLanded(t, m, cp, e.commitID)
}

// With the L2 down the blocks go to S3 before the ack, and the stop waits
// for the whole commit, as it always did.
func TestStopFlushWaitsForTheHeadCASWhenTheL2Refuses(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cp := newGatedCP(1)
	m := newAckBehindMount(t, cp, &refusingL2{memL2{m: map[string][]byte{}}})
	if err := m.writeAt(ctx, bytes.Repeat([]byte("stop "), 2000), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	ans := flushBehindAsync(ctx, m)
	select {
	case <-cp.arrived:
	case a := <-ans:
		t.Fatalf("answered before the submit: %+v %v", a.res, a.err)
	case <-ctx.Done():
		t.Fatal("no submit")
	}
	select {
	case a := <-ans:
		t.Fatalf("answered while the head CAS was held: %+v %v", a.res, a.err)
	case <-time.After(300 * time.Millisecond):
	}
	close(cp.gates[0])
	a := <-ans
	if a.err != nil || a.res.Landing || a.res.Ref == nil || a.res.Ref.CommitID != e.commitID {
		t.Fatalf("answer %+v err %v; want the landed commit %s", a.res, a.err, e.commitID)
	}
}

// The loop's try already committing the stop's epoch answers the stop: it
// lands the older epoch first (the stop's is built on it), and the stop is
// answered before the head CAS of its own epoch.
func TestStopFlushAnsweredByTheTryUnderWay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cp := newGatedCP(2)
	m := newAckBehindMount(t, cp, newPinL2())
	if err := m.writeAt(ctx, bytes.Repeat([]byte("cadence "), 1000), 1*BlockSize); err != nil {
		t.Fatal(err)
	}
	e1 := takeEpoch(t, m)
	if err := m.writeAt(ctx, bytes.Repeat([]byte("stop "), 1000), 3*BlockSize); err != nil {
		t.Fatal(err)
	}
	e2 := takeEpoch(t, m)
	loop := make(chan error, 1)
	m.commitMu.Lock()
	go func() {
		defer m.commitMu.Unlock()
		_, err := m.drainFrozen(ctx)
		loop <- err
	}()
	if n := <-cp.arrived; n != 0 {
		t.Fatalf("submit %d first", n)
	}
	ans := flushBehindAsync(ctx, m)
	select {
	case a := <-ans:
		t.Fatalf("answered while the older epoch's CAS was held: %+v %v", a.res, a.err)
	case <-time.After(200 * time.Millisecond):
	}
	close(cp.gates[0])
	var a flushAnswer
	select {
	case a = <-ans:
	case <-ctx.Done():
		t.Fatal("the stop was not answered before its own head CAS")
	}
	if a.err != nil || !a.res.Landing || a.res.Ref == nil || a.res.Ref.CommitID != e2.commitID {
		t.Fatalf("answer %+v err %v; want landing at %s (after %s)", a.res, a.err, e2.commitID, e1.commitID)
	}
	if h := cp.headNow(); h != e1.commitID {
		t.Fatalf("head %q at the answer, want the older epoch's %s", h, e1.commitID)
	}
	close(cp.gates[1])
	if err := <-loop; err != nil {
		t.Fatal(err)
	}
	waitLanded(t, m, cp, e2.commitID)
}

// The pause arms the wait on its epoch: the loop's try that commits it while
// the VM snapshots, and passes its durable point before the stop's flush is
// sent, still answers that flush at once, before its head CAS lands.
func TestStopFlushAnsweredByATryThatPassedItsDurablePointFirst(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cp := newGatedCP(1)
	m := newAckBehindMount(t, cp, newPinL2())
	if err := m.writeAt(ctx, bytes.Repeat([]byte("stop "), 2000), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if m.armDurable(e) == nil {
		t.Fatal("not armed")
	}
	loop := make(chan error, 1)
	m.commitMu.Lock()
	go func() {
		defer m.commitMu.Unlock()
		_, err := m.drainFrozen(ctx)
		loop <- err
	}()
	<-cp.arrived // the try is past its durable point, its CAS held
	t0 := time.Now()
	res, err := m.AwaitFlushedBehind(ctx)
	if err != nil || !res.Landing || res.Ref == nil || res.Ref.CommitID != e.commitID || res.LandingRecord == nil {
		t.Fatalf("answer %+v err %v; want landing at %s", res, err, e.commitID)
	}
	if d := time.Since(t0); d > time.Second {
		t.Fatalf("answered after %s", d)
	}
	close(cp.gates[0])
	if err := <-loop; err != nil {
		t.Fatal(err)
	}
	waitLanded(t, m, cp, e.commitID)
}

// A policy without fast ack (no L2 copy) never answers early.
func TestStopFlushWithoutFastAckWaits(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cp := newGatedCP(1)
	m := newAckBehindMount(t, cp, newPinL2())
	m.st.Policy.FastAck = false
	if err := m.writeAt(ctx, bytes.Repeat([]byte("stop "), 2000), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	ans := flushBehindAsync(ctx, m)
	<-cp.arrived
	select {
	case a := <-ans:
		t.Fatalf("answered while the head CAS was held: %+v %v", a.res, a.err)
	case <-time.After(300 * time.Millisecond):
	}
	close(cp.gates[0])
	if a := <-ans; a.err != nil || a.res.Landing || a.res.Ref == nil || a.res.Ref.CommitID != e.commitID {
		t.Fatalf("answer %+v err %v", a.res, a.err)
	}
}

// A host that goes silent after its stop was answered early leaves the head
// CAS to another host: the stop's commit request is pinned on the L2 (the
// landing record the answer names), and another daemon of the same L2 ring
// lands it for the silent host, its intent left out.
func TestLandingRecordLandsTheCommitFromAnotherHost(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cp := newGatedCP(1) // the first host's head CAS never lands: it went silent
	l2 := newPinL2()
	a := newAckBehindMount(t, cp, l2)
	if err := a.writeAt(ctx, bytes.Repeat([]byte("last writes "), 2000), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, a)
	ans := <-flushBehindAsync(ctx, a)
	if ans.err != nil || !ans.res.Landing || ans.res.LandingRecord == nil {
		t.Fatalf("answer %+v err %v: want landing with a landing record", ans.res, ans.err)
	}
	rec := *ans.res.LandingRecord
	other := newGatedCP(0)
	b := newAckBehindMount(t, other, l2)
	req := LandReq{OrgID: a.org(), VolumeID: a.st.VolumeID, MountID: a.st.MountID, Generation: a.st.Generation,
		CommitID: e.commitID, FromHostID: "host_silent", L2Node: rec.Node, L2Sha: rec.Sha}
	bad := req
	bad.CommitID = "vc_other"
	if _, err := b.d.Land(ctx, bad); err == nil {
		t.Fatal("a landing record landed as another commit")
	}
	resp, err := b.d.Land(ctx, req)
	if err != nil || resp.Outcome != "fast" {
		t.Fatalf("land: %+v %v", resp, err)
	}
	other.mu.Lock()
	got := other.reqs
	other.mu.Unlock()
	if len(got) != 1 || got[0].CommitID != e.commitID || got[0].LandFor != "host_silent" || got[0].IntentID != "" ||
		got[0].ImageSha != ans.res.Ref.ImageSha || len(got[0].PendingBlocks) == 0 {
		t.Fatalf("landed request %+v; want commit %s at %s for host_silent with its pending blocks", got, e.commitID, ans.res.Ref.ImageSha)
	}
	close(cp.gates[0]) // the first host's own CAS, before its directory goes
	waitLanded(t, a, cp, e.commitID)
}
