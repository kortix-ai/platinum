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
	"sync"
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
		m.d.Handoff()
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

// A commit that does not finish within the drain is cancelled, and the
// handoff waits for it to return: no request of the old daemon is in flight
// when the next one starts, and the epoch is left whole for it to commit.
func TestHandoffCancelsACommitPastTheDrain(t *testing.T) {
	prevDrain, prevAbort := HandoffDrain, handoffAbortWait
	HandoffDrain, handoffAbortWait = 200*time.Millisecond, 10*time.Second
	t.Cleanup(func() { HandoffDrain, handoffAbortWait = prevDrain, prevAbort })
	m, cp, _, e, done := handoffMidCommit(t)
	t0 := time.Now()
	m.d.Handoff()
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
