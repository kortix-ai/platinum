package main

import (
	"net"
	"net/http"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A daemon adopted while it was still recovering its mounts answers no
// replicas at first: the host advertises a capability without them, and the
// watch's next probe brings replicas back once the daemon serves them,
// instead of waiting for the next reconnect.
func TestVolRecheckReplicasAfterRecovery(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var ready atomic.Bool
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/replicas" {
			http.NotFound(w, r)
			return
		}
		if !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"the volume daemon is still recovering its mounts"}`))
			return
		}
		_, _ = w.Write([]byte(`[]`))
	})}
	go srv.Serve(ln)
	t.Cleanup(func() { _ = srv.Close() })
	prevOK, prevCap := volReplicaOK.Load(), volCapable.Load()
	t.Cleanup(func() { volReplicaOK.Store(prevOK); volCapable.Store(prevCap) })

	c := vold.NewClient(sock)
	volCapable.Store(true)
	volReplicaOK.Store(volProbeReplicas(c)) // what setting the client does
	if volReplicaOK.Load() || volAdvertisedV() != vold.VolCapabilityNoReplica {
		t.Fatalf("a recovering daemon: replicas %v, vol_v %d", volReplicaOK.Load(), volAdvertisedV())
	}
	volRecheckReplicas(c)
	if volReplicaOK.Load() {
		t.Fatal("replicas came back while the daemon still answers no replicas")
	}
	ready.Store(true)
	volRecheckReplicas(c)
	if !volReplicaOK.Load() || volAdvertisedV() != vold.VolCapability {
		t.Fatalf("after recovery: replicas %v, vol_v %d, want %d", volReplicaOK.Load(), volAdvertisedV(), vold.VolCapability)
	}
	volRecheckReplicas(nil) // no daemon: nothing changes
}
