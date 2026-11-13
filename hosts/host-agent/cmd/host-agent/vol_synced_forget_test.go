package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// What a sync wrote into a mount (volSynced) goes with the mount: a detach
// and a replica's close each drop it. Kept, every mount a host ever had held
// one entry per path a sync wrote there, for the agent's whole life.
func TestVolSyncedGoesWithItsMount(t *testing.T) {
	const sbx = "sbx_syncedforget"
	fakeGuest(t, sbx, func(_ map[string]json.RawMessage, c net.Conn) { _ = writeJSON(c, volGuestResp{OK: true}) })

	// A daemon that holds whichever mount it is asked about until it closes it.
	var vmu sync.Mutex
	closed := map[string]bool{}
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := strings.TrimPrefix(r.URL.Path, "/v1/")
		vmu.Lock()
		defer vmu.Unlock()
		switch {
		case strings.HasPrefix(p, "mounts/") && strings.Count(p, "/") == 1 && r.Method == http.MethodGet:
			id := strings.TrimPrefix(p, "mounts/")
			if closed[id] {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"no such mount"}`))
				return
			}
			mi := vold.MountInfo{MountPath: "/v"}
			mi.MountID, mi.SandboxID, mi.Generation = id, sbx, 1
			mi.Device.CHID, mi.Device.Serial = "vol1", "pv-"+id
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasSuffix(p, "/commit"):
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_final", Outcome: "fast"})
		case strings.HasSuffix(p, "/close") && strings.HasPrefix(p, "mounts/"):
			closed[strings.TrimSuffix(strings.TrimPrefix(p, "mounts/"), "/close")] = true
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
		case p == "replicas" && r.Method == http.MethodGet:
			_, _ = w.Write([]byte(`[]`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	vmsMu.Lock()
	vms[sbx] = &vmEntry{apiSock: filepath.Join(t.TempDir(), "api.sock"), cpu: 1}
	vmsMu.Unlock()
	prevReport := volReportFn
	volReportFn = func(context.Context, string, vold.MountReport) error { return nil }
	t.Cleanup(func() {
		_ = srv.Close()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volReportFn = prevReport
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volKnownMu.Lock()
		delete(volKnown, sbx)
		volKnownMu.Unlock()
	})

	// What a sync and the stream leave: a synced file per path written.
	synced := func(id string) {
		m, _ := volSynced.LoadOrStore(id, map[string]volSyncedFile{})
		for i := 0; i < 100; i++ {
			m.(map[string]volSyncedFile)[fmt.Sprintf("d/f%03d", i)] = volSyncedFile{raw: "1|2|regular file|x"}
		}
		volSyncedNote(id, "d/streamed", volSyncedFile{raw: "1|3|regular file|y"}, false)
	}
	held := func() (n int) {
		volSynced.Range(func(k, _ any) bool {
			if strings.HasPrefix(k.(string), "vm_syncedforget") || strings.HasPrefix(k.(string), "vnr_syncedforget") {
				n++
			}
			return true
		})
		volSyncedPendMu.Lock()
		for k := range volSyncedPend {
			if strings.HasPrefix(k, "vm_syncedforget") || strings.HasPrefix(k, "vnr_syncedforget") {
				n++
			}
		}
		volSyncedPendMu.Unlock()
		return n
	}

	for i := 0; i < 20; i++ {
		mount := fmt.Sprintf("vm_syncedforget%02d", i)
		forgetAttachState(mount)
		synced(mount)
		payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "commit": true})
		if _, err := volCmdUnmount(context.Background(), payload); err != nil {
			t.Fatalf("detach %s: %v", mount, err)
		}
		forgetAttachState(mount)

		replica := fmt.Sprintf("vnr_syncedforget%02d", i)
		synced(replica)
		payload, _ = json.Marshal(vold.ReplicaCloseReq{ReplicaID: replica, Epoch: 1, Commit: true})
		if _, err := volCmdReplicaClose(context.Background(), payload); err != nil {
			t.Fatalf("close replica %s: %v", replica, err)
		}
	}
	if n := held(); n != 0 {
		t.Fatalf("after 20 detaches and 20 replica closes the agent still holds synced files of %d of them", n)
	}
}
