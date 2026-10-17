package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
)

// settleRig is a live drive mount on a stand-in vold, and a stand-in control
// plane whose settled head says the mount's own commit is still merging.
type settleRig struct {
	sbx, mount string
	mu         sync.Mutex
	heldWaits  []int // waitMs of each settled head read made with the commits held
	held       bool
	// commit, when set, answers the sync's commit (the merge wait).
	commit func(w http.ResponseWriter, r *http.Request)
	// head, when set, answers a settled head read.
	head func(w http.ResponseWriter, r *http.Request, waitMs int)
}

func newSettleRig(t *testing.T, sbx, mount string, driveLog bool) *settleRig {
	t.Helper()
	rig := &settleRig{sbx: sbx, mount: mount}
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount):
			mi := vold.MountInfo{MountPath: "/mnt/drive", VolumeID: "vol_settle", OrgID: "org_settle", Drive: true}
			mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
			mi.BaseRef = vold.CommitRef{CommitID: "vc_base", ImageSha: "a", IndexSha: "b"}
			mi.Policy.DriveLog = driveLog
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasSuffix(r.URL.Path, "/commit"):
			if rig.commit != nil {
				rig.commit(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_base", Outcome: "noop", HeadCommitID: "vc_base"})
		case strings.HasSuffix(r.URL.Path, "/hold"):
			var b struct {
				HoldMs int64 `json:"holdMs"`
			}
			_ = json.NewDecoder(r.Body).Decode(&b)
			rig.mu.Lock()
			rig.held = b.HoldMs > 0
			rig.mu.Unlock()
			_, _ = w.Write([]byte(`{}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/mounts/"+mount+"/head") {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		waitMs, _ := strconv.Atoi(r.URL.Query().Get("waitMs"))
		rig.mu.Lock()
		if rig.held {
			rig.heldWaits = append(rig.heldWaits, waitMs)
		}
		rig.mu.Unlock()
		if rig.head != nil {
			rig.head(w, r, waitMs)
			return
		}
		_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: vold.CommitRef{CommitID: "vc_head", ImageSha: "c", IndexSha: "d"}, Unsettled: true})
	}))
	t.Cleanup(cp.Close)

	defer func(d string) { t.Cleanup(func() { dataRoot = d }) }(dataRoot)
	dataRoot = t.TempDir()
	prevCP := cpURL
	cpURL = cp.URL
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevGW := volGW.Swap(&volgw.Gateway{})
	vmsMu.Lock()
	vms[sbx] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() {
		cpURL = prevCP
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volGW.Store(prevGW)
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volSyncRetryMu.Lock()
		if r := volSyncRetries[mount]; r != nil {
			r.timer.Stop()
			delete(volSyncRetries, mount)
		}
		volSyncRetryMu.Unlock()
	})
	return rig
}

func (rig *settleRig) sync(t *testing.T) map[string]any {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"sandboxId": rig.sbx, "mountId": rig.mount})
	res, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_settle", Op: "volume.sync", Payload: payload})
	if !ok {
		t.Fatal("volume.sync was not handled")
	}
	if msg != "" {
		t.Fatalf("the sync failed (and would page): %s", msg)
	}
	r, _ := res.(map[string]any)
	return r
}

// A sync whose own commit is still merging waits at most two seconds with
// the mount's commits held, however many syncs in a row gave up so: a 20 s
// hold stalled a hot writer's commits, and every other mount's view of them.
func TestVolSyncHeldWaitNeverEscalates(t *testing.T) {
	for _, driveLog := range []bool{false, true} {
		t.Run("driveLog="+strconv.FormatBool(driveLog), func(t *testing.T) {
			rig := newSettleRig(t, "sbx_settle", "vm_settle_"+strconv.FormatBool(driveLog), driveLog)
			// A drive-log mount used to escalate after three short holds.
			runs := 1
			if driveLog {
				runs = 4
			}
			for i := 0; i < runs; i++ {
				if r := rig.sync(t); r["deferred"] != "unsettled" {
					t.Fatalf("sync %d = %v, want deferred=unsettled", i, r)
				}
			}
			rig.mu.Lock()
			defer rig.mu.Unlock()
			if len(rig.heldWaits) == 0 {
				t.Fatal("no head was read with the commits held")
			}
			for i, w := range rig.heldWaits {
				if w > 2000 {
					t.Fatalf("held head read %d waited %d ms (all %v), want at most 2000", i, w, rig.heldWaits)
				}
			}
		})
	}
}
