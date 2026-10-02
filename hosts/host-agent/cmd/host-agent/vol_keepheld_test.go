package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A sync's hold is renewed as the sync's own holder: a renewal under any
// other name is a second hold the sync's release does not end.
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
	stop := volKeepHeld(context.Background(), vold.NewClient(sock), "vm_1", 1, "sync:7")
	time.Sleep(90 * time.Millisecond)
	stop()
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
