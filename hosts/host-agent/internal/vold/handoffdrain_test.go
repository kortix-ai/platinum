//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// gateStore holds every block PUT until release closes (or the try's
// context ends): a commit stays in flight, mid-upload, for as long as the
// test wants.
type gateStore struct {
	*memStore
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *gateStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	s.once.Do(func() { close(s.entered) })
	select {
	case <-s.release:
	case <-ctx.Done():
		return "", false, ctx.Err()
	}
	return s.memStore.Put(ctx, org, raw)
}

// handoffMidCommit starts a commit try the way the mount's loop does (under
// commitMu, on a context of the daemon's) and returns once its upload is
// held in the store.
func handoffMidCommit(t *testing.T) (*Mount, *fastCP, *gateStore, *epoch, chan error) {
	t.Helper()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.mounts[m.key()] = m
	st := &gateStore{memStore: m.d.cfg.Store.(*memStore), entered: make(chan struct{}), release: make(chan struct{})}
	m.d.cfg.Store = st
	ctx := context.Background()
	for i := range 4 {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i + 1), 0x5A}, BlockSize/2), int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	e := takeEpoch(t, m)
	done := make(chan error, 1)
	go func() {
		m.commitMu.Lock()
		defer m.commitMu.Unlock()
		cctx, cancel := m.d.commitCtx(m.d.ctx)
		defer cancel()
		_, err := m.commitEpoch(cctx, e)
		done <- err
	}()
	select {
	case <-st.entered:
	case err := <-done:
		t.Fatalf("the commit ended before its upload: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the commit never reached its upload")
	}
	return m, cp, st, e, done
}

// frozenOnDisk lists the epochs state.json still names as frozen or
// uploading: what a daemon recovering this mount would commit again.
func frozenOnDisk(t *testing.T, m *Mount) []int {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(m.dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var st mountState
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatal(err)
	}
	var out []int
	for _, r := range st.Epochs {
		if r.State != epActive {
			out = append(out, int(r.E))
		}
	}
	return out
}

// An agent restart hands the daemon off while a commit uploads. The daemon
// finishes that commit before it exits: the next daemon finds nothing to
// commit again, so the commit id is submitted once, by one process. (jang,
// 2026-11-02: the old daemon exited mid-commit after its submit, the next
// one committed the epoch again under the same id with other index bytes,
// and every merge based on it failed with "index.bin sha mismatch".)
func TestHandoffLetsTheCommitInFlightFinish(t *testing.T) {
	m, cp, st, e, done := handoffMidCommit(t)
	if err := m.saveState(); err != nil {
		t.Fatal(err)
	}
	if got := frozenOnDisk(t, m); len(got) == 0 {
		t.Fatal("the epoch in flight is not on disk as frozen: the test proves nothing")
	}
	handed := make(chan struct{})
	go func() {
		m.d.Handoff(HandoffDrain)
		close(handed)
	}()
	select {
	case <-handed:
		t.Fatal("the daemon handed off with a commit in flight")
	case <-time.After(300 * time.Millisecond):
	}
	if !m.d.HandingOff() {
		t.Fatal("the daemon does not say it is handing off")
	}
	close(st.release)
	if err := <-done; err != nil {
		t.Fatalf("the commit in flight failed: %v", err)
	}
	select {
	case <-handed:
	case <-time.After(10 * time.Second):
		t.Fatal("the handoff did not end once the commit landed")
	}
	cp.mu.Lock()
	reqs := append([]CommitReq(nil), cp.reqs...)
	cp.mu.Unlock()
	if len(reqs) != 1 || reqs[0].CommitID != e.commitID {
		t.Fatalf("submits %v, want exactly %s once", reqs, e.commitID)
	}
	if f := m.oldestFrozen(); f != nil {
		t.Fatalf("epoch %d left frozen for the next daemon", f.id)
	}
	if got := frozenOnDisk(t, m); len(got) != 0 {
		t.Fatalf("state.json still names epochs %v to commit: the next daemon would commit them again", got)
	}
	if m.commitMu.TryLock() {
		t.Fatal("a commit could start after the handoff")
	}
	if m.d.ctx.Err() == nil {
		t.Fatal("the daemon still runs after its handoff")
	}
}

// A commit still uploading past the drain, before its submit, is cut, and
// the handoff waits for it to return: no request of the old daemon is in
// flight when the next one starts, and the epoch is left whole for it to
// commit (nothing names the commit yet).
func TestHandoffCutsACommitBeforeItsSubmit(t *testing.T) {
	m, cp, _, e, done := handoffMidCommit(t)
	t0 := time.Now()
	m.d.Handoff(200 * time.Millisecond)
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("the held commit succeeded")
		}
	default:
		t.Fatal("the handoff returned with the commit still running")
	}
	if el := time.Since(t0); el > 5*time.Second {
		t.Fatalf("handoff took %s", el)
	}
	cp.mu.Lock()
	n := len(cp.reqs)
	cp.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d submits of a commit cancelled before its submit", n)
	}
	if f := m.oldestFrozen(); f != e {
		t.Fatalf("oldest frozen epoch %v, want %d kept for the next daemon", f, e.id)
	}
	if m.commitMu.TryLock() {
		t.Fatal("a commit could start after the handoff")
	}
}

// Once the handoff begins the mount's loop starts no commit, however dirty
// the device, and answers its waiters with a retryable refusal.
func TestHandoffStopsTheCommitLoop(t *testing.T) {
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{7}, BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	m.d.handoff.Store(true)
	m.runLoop()
	w := &commitWaiter{opts: CommitOpts{Reason: "api"}, ctx: context.Background(), at: time.Now(), done: make(chan commitOutcome, 1)}
	m.commitCh <- w
	select {
	case <-m.loopDone:
	case <-time.After(5 * time.Second):
		t.Fatal("the loop kept running after the handoff began")
	}
	select {
	case out := <-w.done:
		if out.err != ErrHandingOff {
			t.Fatalf("waiter answered %v, want ErrHandingOff", out.err)
		}
	default:
		// The loop may have stopped before it took the waiter: it stays
		// queued, never committed.
	}
	cp.mu.Lock()
	n := len(cp.reqs)
	cp.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d commits started after the handoff began", n)
	}
}

// From the handoff request on, the old daemon answers only version (which
// says it is handing off), config, handoff and a pause's thaw: the new agent
// neither adopts it nor sends it mount calls while it settles its commits.
func TestServerRefusesMountCallsWhileHandingOff(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	srv := NewServer(m0.d, ServerHooks{Version: "v1"})
	call := func(method, path string) (int, map[string]any) {
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, httptest.NewRequest(method, "/v1/"+path, nil))
		var body map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		return w.Code, body
	}
	if code, body := call(http.MethodGet, "version"); code != 200 || body["handingOff"] != false {
		t.Fatalf("version before the handoff = %d %v", code, body)
	}
	if code, _ := call(http.MethodPost, "handoff"); code != 200 {
		t.Fatalf("handoff = %d", code)
	}
	if code, body := call(http.MethodGet, "version"); code != 200 || body["handingOff"] != true {
		t.Fatalf("version while handing off = %d %v", code, body)
	}
	for _, p := range []string{"mounts", "mounts/vm_x", "stats"} {
		code, body := call(http.MethodGet, p)
		if code == 200 || body["code"] != "unavailable" || body["retryable"] != true {
			t.Fatalf("%s while handing off = %d %v; want a retryable refusal", p, code, body)
		}
	}
	// A thaw reaches the mount (here: one that does not exist).
	if code, body := call(http.MethodPost, "mounts/vm_x/thaw"); body["code"] == "unavailable" {
		t.Fatalf("thaw while handing off = %d %v; want it served", code, body)
	}
}

// submitGateCP holds the head CAS until release closes, and records whether the
// call's context was cancelled under it.
type submitGateCP struct {
	*fastCP
	entered   chan struct{}
	release   chan struct{}
	once      sync.Once
	cancelled atomic.Bool
}

func (c *submitGateCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.once.Do(func() { close(c.entered) })
	select {
	case <-c.release:
	case <-ctx.Done():
		c.cancelled.Store(true)
		return CommitResp{}, ctx.Err()
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// submitHeld commits one epoch through run, with the head CAS held, and
// returns once the CAS is in flight.
func submitHeld(t *testing.T, run func(m *Mount, e *epoch) error) (*Mount, *submitGateCP, *epoch, chan error) {
	t.Helper()
	m, fcp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.mounts[m.key()] = m
	cp := &submitGateCP{fastCP: fcp, entered: make(chan struct{}), release: make(chan struct{})}
	m.d.cfg.CP = cp
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{9}, BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	done := make(chan error, 1)
	go func() { done <- run(m, e) }()
	select {
	case <-cp.entered:
	case err := <-done:
		t.Fatalf("the commit ended before its submit: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the commit never reached its submit")
	}
	return m, cp, e, done
}

// landedOnce checks the held commit landed exactly once and left nothing
// for the next daemon to commit again.
func landedOnce(t *testing.T, m *Mount, cp *submitGateCP, e *epoch) {
	t.Helper()
	if cp.cancelled.Load() {
		t.Fatal("the head CAS in flight was cancelled")
	}
	cp.mu.Lock()
	reqs := append([]CommitReq(nil), cp.reqs...)
	cp.mu.Unlock()
	if len(reqs) != 1 || reqs[0].CommitID != e.commitID {
		t.Fatalf("submits %v, want exactly %s once", reqs, e.commitID)
	}
	if f := m.oldestFrozen(); f != nil {
		t.Fatalf("epoch %d left frozen under a submitted id: the split the handoff exists to prevent", f.id)
	}
	if got := frozenOnDisk(t, m); len(got) != 0 {
		t.Fatalf("state.json still names epochs %v to commit", got)
	}
}

// The submit is the point of no return: a try whose head CAS is in flight
// when the drain ends is never cut (its id may already be recorded), and
// the handoff waits for the answer however long the drain was.
func TestHandoffNeverCutsASubmittingCommit(t *testing.T) {
	m, cp, e, done := submitHeld(t, func(m *Mount, e *epoch) error {
		m.commitMu.Lock()
		defer m.commitMu.Unlock()
		ctx, cancel := m.d.commitCtx(m.d.ctx)
		defer cancel()
		_, err := m.commitEpoch(ctx, e)
		return err
	})
	handed := make(chan struct{})
	go func() {
		m.d.Handoff(20 * time.Millisecond)
		close(handed)
	}()
	select {
	case <-handed:
		t.Fatal("the handoff ended with a head CAS in flight")
	case err := <-done:
		t.Fatalf("the submitting commit was cut: %v", err)
	case <-time.After(500 * time.Millisecond):
	}
	close(cp.release)
	if err := <-done; err != nil {
		t.Fatalf("the submitting commit failed: %v", err)
	}
	select {
	case <-handed:
	case <-time.After(10 * time.Second):
		t.Fatal("the handoff did not end once the submit was answered")
	}
	landedOnce(t, m, cp, e)
}

// A stop's final flush runs on its RPC's context, outside the mount's loop
// and the daemon's context: a handoff waits for it like any try, and does
// not cut its head CAS.
func TestHandoffWaitsForAStopsFlush(t *testing.T) {
	m, cp, e, done := submitHeld(t, func(m *Mount, _ *epoch) error {
		_, err := m.AwaitFlushed(context.Background())
		return err
	})
	handed := make(chan struct{})
	go func() {
		m.d.Handoff(20 * time.Millisecond)
		close(handed)
	}()
	select {
	case <-handed:
		t.Fatal("the handoff ended with a flush's head CAS in flight")
	case <-time.After(500 * time.Millisecond):
	}
	close(cp.release)
	if err := <-done; err != nil {
		t.Fatalf("the flush failed: %v", err)
	}
	select {
	case <-handed:
	case <-time.After(10 * time.Second):
		t.Fatal("the handoff did not end once the flush landed")
	}
	landedOnce(t, m, cp, e)
}

// Once a handoff began a flush starts nothing: it is refused, retryably.
func TestFlushRefusedWhileHandingOff(t *testing.T) {
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{3}, BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	takeEpoch(t, m)
	m.d.handoff.Store(true)
	if _, err := m.AwaitFlushed(context.Background()); err != ErrHandingOff {
		t.Fatalf("flush while handing off: %v, want ErrHandingOff", err)
	}
	cp.mu.Lock()
	n := len(cp.reqs)
	cp.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d submits after the handoff began", n)
	}
}

// A late index in its report stage (the root over the commit's key, then
// the report) is waited for; none enters it once a handoff began.
func TestHandoffWaitsForALateIndexReport(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, true)
	release, ok := m.d.enterIndexReport()
	if !ok {
		t.Fatal("report stage refused before any handoff")
	}
	handed := make(chan struct{})
	go func() {
		m.d.Handoff(0)
		close(handed)
	}()
	select {
	case <-handed:
		t.Fatal("the handoff ended with a late index mid-report")
	case <-time.After(300 * time.Millisecond):
	}
	if _, ok := m.d.enterIndexReport(); ok {
		t.Fatal("a late index entered its report stage during a handoff")
	}
	release()
	select {
	case <-handed:
	case <-time.After(10 * time.Second):
		t.Fatal("the handoff did not end once the report did")
	}
}

// The handoff RPC and SIGTERM can both hand off: the second waits for the
// first instead of running its own. Two at once each took a subset of the
// commit locks, so neither could hold them all; the loser drained to the
// total and cancelled tries the winner was waiting for, then blocked on
// the freeze locks the winner's Shutdown held.
func TestConcurrentHandoffsRunOnce(t *testing.T) {
	prevTotal, prevAbort := handoffTotal, handoffAbortWait
	handoffTotal, handoffAbortWait = 2*time.Second, 500*time.Millisecond
	t.Cleanup(func() { handoffTotal, handoffAbortWait = prevTotal, prevAbort })
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m.d
	d.mu.Lock()
	d.mounts[m.key()] = m
	d.mu.Unlock()
	m.commitMu.Lock() // a commit in flight
	done := make(chan struct{}, 2)
	for range 2 {
		go func() {
			d.Handoff(time.Second)
			done <- struct{}{}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	m.commitMu.Unlock() // it finishes; one handoff takes the lock for good
	for i := range 2 {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("handoff %d of 2 never returned", i+1)
		}
	}
}

// A quick handoff (a faulted mount's) asks for no drain.
func TestQuickHandoffSkipsTheDrain(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	got := make(chan time.Duration, 1)
	srv := NewServer(m0.d, ServerHooks{Version: "v1", Handoff: func(d time.Duration) { got <- d }})
	for _, c := range []struct {
		body string
		want time.Duration
	}{{`{"quick":true}`, 0}, {``, HandoffDrain}} {
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/v1/handoff", strings.NewReader(c.body)))
		if w.Code != 200 {
			t.Fatalf("handoff %q = %d", c.body, w.Code)
		}
		if d := <-got; d != c.want {
			t.Fatalf("handoff %q drains %s, want %s", c.body, d, c.want)
		}
	}
}

// A stop's flush still uploading when the drain ends is cut like any try,
// though its context is the RPC's, which the daemon's cancel never reaches:
// the handoff returns only once it has, so the process never exits with
// the flush's requests in flight.
func TestHandoffCutsAStopsFlushBeforeItsSubmit(t *testing.T) {
	prevTotal, prevAbort := handoffTotal, handoffAbortWait
	handoffTotal, handoffAbortWait = 2*time.Second, time.Second
	t.Cleanup(func() { handoffTotal, handoffAbortWait = prevTotal, prevAbort })
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.mounts[m.key()] = m
	st := &gateStore{memStore: m.d.cfg.Store.(*memStore), entered: make(chan struct{}), release: make(chan struct{})}
	m.d.cfg.Store = st
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{5}, BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	done := make(chan error, 1)
	go func() {
		_, err := m.AwaitFlushed(context.Background())
		done <- err
	}()
	select {
	case <-st.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the flush never reached its upload")
	}
	m.d.Handoff(20 * time.Millisecond)
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("the held flush succeeded")
		}
	default:
		t.Fatal("the handoff returned with the flush still uploading")
	}
	cp.mu.Lock()
	n := len(cp.reqs)
	cp.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d submits of a flush cut before its submit", n)
	}
	if f := m.oldestFrozen(); f != e {
		t.Fatalf("oldest frozen epoch %v, want %d kept for the next daemon", f, e.id)
	}
}

// The whole handoff, drain and submits together, ends within handoffTotal
// (plus the abort's wait), whatever drain it was asked for: the host's
// volume work waits for the next daemon only within a start's budget. A
// submit not answered by then is cancelled after all; its epoch stays
// frozen under the id, and the next daemon's retry adopts what the control
// plane recorded (#2522).
func TestHandoffEndsWithinItsTotal(t *testing.T) {
	prevTotal, prevAbort := handoffTotal, handoffAbortWait
	handoffTotal, handoffAbortWait = 400*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { handoffTotal, handoffAbortWait = prevTotal, prevAbort })
	if w := HandoffWait(); w > 60*time.Second {
		t.Fatalf("HandoffWait %s", w)
	}
	m, cp, e, done := submitHeld(t, func(m *Mount, _ *epoch) error {
		_, err := m.AwaitFlushed(context.Background())
		return err
	})
	t0 := time.Now()
	m.d.Handoff(time.Minute) // a drain longer than the total
	if el := time.Since(t0); el > handoffTotal+handoffAbortWait+300*time.Millisecond {
		t.Fatalf("handoff took %s, past its total %s (+%s abort)", el, handoffTotal, handoffAbortWait)
	}
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("the unanswered submit succeeded")
		}
	default:
		t.Fatal("the handoff returned with the submit still running")
	}
	if !cp.cancelled.Load() {
		t.Fatal("the submit was not cancelled")
	}
	if f := m.oldestFrozen(); f != e {
		t.Fatalf("oldest frozen epoch %v, want %d kept for the next daemon's retry", f, e.id)
	}
}
