package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A sync's hold is renewed as the sync's own holder: a renewal under any
// other name is a second hold the sync's release does not end. What runs
// under the hold has its time again after one.
func TestVolKeepHeldRenewsTheSyncsOwnHold(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var holders []string
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Holder string `json:"holder"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		holders = append(holders, r.URL.Path+" "+req.Holder)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{}"))
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	defer func(d time.Duration) { volKeepHeldEvery = d }(volKeepHeldEvery)
	volKeepHeldEvery = 20 * time.Millisecond
	held := new(volHeld)
	stop := volKeepHeld(context.Background(), vold.NewClient(sock), "vm_1", 1, "sync:7", held)
	time.Sleep(90 * time.Millisecond)
	stop()
	if left := held.left(); left != volSwapTimeout {
		t.Errorf("a call may take %s after a renewal, want %s", left, volSwapTimeout)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(holders) == 0 {
		t.Fatal("no renewal")
	}
	for _, h := range holders {
		if h != "/v1/mounts/vm_1/hold sync:7" {
			t.Fatalf("renewed %q, want the sync's own holder", h)
		}
	}
}

// A sync holds the mount's commits only between on and off (each chunk's
// records and renames, the removals, the links and directories), so the
// mount commits while the next chunk stages; pin keeps the hold to the end of
// the pass; a nil hold does nothing.
func TestVolStepHoldHoldsOnlyItsSteps(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var reqs []string
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			HoldMs int64 `json:"holdMs"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		state := "hold"
		if req.HoldMs == 0 {
			state = "release"
		}
		reqs = append(reqs, state)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{}"))
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	got := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := append([]string(nil), reqs...)
		reqs = nil
		return out
	}

	var none *volStepHold
	if none.on() != nil || none.pin() != nil {
		t.Fatal("a nil step hold failed")
	}
	none.off()
	none.release()

	s := &volStepHold{ctx: context.Background(), c: vold.NewClient(sock), mountID: "vm_1", gen: 1}
	s.off() // nothing held: no request
	if r := got(); len(r) != 0 {
		t.Fatalf("off with nothing held sent %v", r)
	}
	for i := 0; i < 2; i++ { // two chunks, through the stepHold a chunk takes
		release, err := s.step(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		_ = s.on() // already held: no second hold
		release()
	}
	if r := got(); !reflect.DeepEqual(r, []string{"hold", "release", "hold", "release"}) {
		t.Fatalf("two steps sent %v, want a hold and a release each", r)
	}
	if err := s.pin(); err != nil {
		t.Fatal(err)
	}
	s.off() // pinned: stays held
	if r := got(); !reflect.DeepEqual(r, []string{"hold"}) {
		t.Fatalf("a pinned hold sent %v", r)
	}
	s.release()
	if r := got(); !reflect.DeepEqual(r, []string{"release"}) {
		t.Fatalf("the pass's end sent %v, want the release", r)
	}
	for _, unsure := range []bool{true, false} { // the agent may be at work still; the next hold is a new one
		if err := s.on(); err != nil {
			t.Fatal(err)
		}
		want := "release"
		if unsure {
			s.held.unsure.Store(true)
			want = "hold"
		}
		s.release()
		if r := got(); !reflect.DeepEqual(r, []string{"hold", want}) {
			t.Fatalf("unsure %v: sent %v, want a hold and a %s", unsure, r, want)
		}
	}
}
