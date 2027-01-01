package main

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// chAPIRequest speaks CH's API in-process; see ch_api.go.

// fakeCHAPI serves CH's API on a unix socket in dir. After closeFirst connections
// it has accepted and closed without answering (CH binds api.sock before its
// HTTP server is ready), it answers ping with 200 and vm.resume with resume.
func fakeCHAPI(t *testing.T, closeFirst int32, resume func(w http.ResponseWriter)) (sock string, calls *atomic.Int32) {
	t.Helper()
	sock = filepath.Join(t.TempDir(), "api.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	calls = &atomic.Int32{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/vmm.ping", func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Write([]byte(`{"build_version":"v52"}`))
	})
	mux.HandleFunc("/api/v1/vm.resume", func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		resume(w)
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(&dropFirstListener{Listener: ln, n: closeFirst})
	t.Cleanup(func() { srv.Close() })
	return sock, calls
}

// dropFirstListener closes its first n connections unanswered, then hands the
// rest to the server.
type dropFirstListener struct {
	net.Listener
	n, dropped int32
}

func (l *dropFirstListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil || l.dropped >= l.n {
			return c, err
		}
		l.dropped++
		c.Close()
	}
}

func TestCHAPIPingAndResume(t *testing.T) {
	sock, calls := fakeCHAPI(t, 0, func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) })
	if _, err := chAPIRequest(sock, time.Second, http.MethodGet, "vmm.ping"); err != nil {
		t.Fatalf("ping: %v", err)
	}
	if _, err := chAPIRequest(sock, time.Second, http.MethodPut, "vm.resume"); err != nil {
		t.Fatalf("resume: %v", err)
	}
	if calls.Load() != 2 {
		t.Fatalf("CH saw %d calls, want 2", calls.Load())
	}
}

func TestCHAPIErrorCarriesTheBodyCallersMatchOn(t *testing.T) {
	sock, _ := fakeCHAPI(t, 0, func(w http.ResponseWriter) {
		w.WriteHeader(http.StatusInternalServerError)
		w.Write([]byte("Error resuming VM: InvalidStateTransition(Running, Running)"))
	})
	out, err := chAPIRequest(sock, time.Second, http.MethodPut, "vm.resume")
	if err == nil || !strings.Contains(string(out), "Running") || strings.Contains(err.Error(), "VMM wedged") {
		t.Fatalf("out=%q err=%v: an already-running VM must read as the benign error, not a wedge", out, err)
	}
}

func TestWaitCHAPIReadyRidesOutAHalfInitializedServer(t *testing.T) {
	sock, _ := fakeCHAPI(t, 3, nil) // the first three connections close unanswered
	start := time.Now()
	if err := waitCHAPIReady("sbx_test", sock, filepath.Join(t.TempDir(), "ch.log"), os.Getpid()); err != nil {
		t.Fatalf("waitCHAPIReady: %v", err)
	}
	if d := time.Since(start); d > 200*time.Millisecond {
		t.Fatalf("readiness took %s after three refused pings; the poll should be fine-grained early", d)
	}
}

func TestCHAPITimeoutReadsAsAWedge(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "api.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close() // accept and never answer: a wedged VMM thread
		}
	}()
	_, err = chAPIRequest(sock, 150*time.Millisecond, http.MethodPut, "vm.resume")
	if err == nil || !strings.Contains(err.Error(), "VMM wedged") {
		t.Fatalf("err=%v, want a (VMM wedged) error the resume path fails fast on", err)
	}
}

func TestCHAPIPollDelayIsFineEarlyAndOldLate(t *testing.T) {
	if chAPIPollDelay(10*time.Millisecond) != 2*time.Millisecond || chAPIPollDelay(500*time.Millisecond) != 10*time.Millisecond || chAPIPollDelay(5*time.Second) != 20*time.Millisecond {
		t.Fatal("poll delay schedule changed")
	}
}
