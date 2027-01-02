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
	"time"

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
	// info, when set, changes what the daemon says of the mount.
	info func(mi *vold.MountInfo)
	// posted, when set, sees each request to the daemon first.
	posted func(r *http.Request)
	// hold, when set, answers a hold first (true: answered).
	hold func(w http.ResponseWriter, r *http.Request, holdMs int64) bool
	// adopt, when set, runs before the daemon answers that it recorded copies,
	// or that they are in place.
	adopt func(r *http.Request)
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
		if rig.posted != nil {
			rig.posted(r)
		}
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount):
			mi := vold.MountInfo{MountPath: "/mnt/drive", VolumeID: "vol_settle", OrgID: "org_settle", Drive: true}
			mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
			mi.BaseRef = vold.CommitRef{CommitID: "vc_base", ImageSha: "a", IndexSha: "b"}
			mi.Policy.DriveLog = driveLog
			if rig.info != nil {
				rig.info(&mi)
			}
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
			if rig.hold != nil && rig.hold(w, r, b.HoldMs) {
				return
			}
			rig.mu.Lock()
			rig.held = b.HoldMs > 0
			rig.mu.Unlock()
			_, _ = w.Write([]byte(`{}`))
		default:
			if rig.adopt != nil && (strings.HasSuffix(r.URL.Path, "/adopt") || strings.HasSuffix(r.URL.Path, "/placed")) {
				rig.adopt(r)
			}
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
		volSyncStallEnd(mount)
	})
	return rig
}

// run runs one volume.sync of the mount: its result, or what it failed with.
func (rig *settleRig) run() (map[string]any, string) {
	payload, _ := json.Marshal(map[string]string{"sandboxId": rig.sbx, "mountId": rig.mount})
	res, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_settle", Op: "volume.sync", Payload: payload})
	if !ok {
		return nil, "volume.sync was not handled"
	}
	r, _ := res.(map[string]any)
	return r, msg
}

func (rig *settleRig) sync(t *testing.T) map[string]any {
	t.Helper()
	r, msg := rig.run()
	if msg != "" {
		t.Fatalf("the sync failed (and would page): %s", msg)
	}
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

// A detach that wants the mount while the sync only waits (on its commit's
// merge, or for head to settle) takes it at once, and the sync ends deferred,
// not failed: it had applied nothing. Before, the detach waited out the
// merge wait and every settle try, a minute and more on a hot writer.
func TestVolSyncYieldsToADetachWhileItOnlyWaits(t *testing.T) {
	prevRun := volSyncRetryRun
	volSyncRetryRun = func(string, string) {}
	t.Cleanup(func() { volSyncRetryRun = prevRun })
	for _, phase := range []string{"merge wait", "settle wait"} {
		t.Run(phase, func(t *testing.T) {
			rig := newSettleRig(t, "sbx_yield", "vm_yield_"+strings.ReplaceAll(phase, " ", "_"), false)
			waiting := make(chan struct{}, 4)
			block := func(r *http.Request) {
				waiting <- struct{}{}
				<-r.Context().Done() // a merge (or head) that does not land while the test runs
			}
			if phase == "merge wait" {
				rig.commit = func(w http.ResponseWriter, r *http.Request) { block(r) }
			} else {
				rig.head = func(w http.ResponseWriter, r *http.Request, waitMs int) {
					if waitMs >= 20000 { // the unheld wait between tries
						block(r)
						return
					}
					_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: vold.CommitRef{CommitID: "vc_head", ImageSha: "c", IndexSha: "d"}, Unsettled: true})
				}
			}
			type result struct {
				r   map[string]any
				msg string
			}
			out := make(chan result, 1)
			go func() { r, msg := rig.run(); out <- result{r, msg} }()
			select {
			case <-waiting:
			case <-time.After(10 * time.Second):
				t.Fatalf("the sync never reached its %s", phase)
			}
			got := make(chan time.Duration, 1)
			start := time.Now()
			go func() {
				release := volMountOp(rig.mount) // what volCmdUnmount takes first
				got <- time.Since(start)
				release()
			}()
			select {
			case d := <-got:
				if d > 2*time.Second {
					t.Fatalf("the detach waited %v for the gate", d)
				}
			case <-time.After(10 * time.Second):
				t.Fatalf("the detach waited out the sync's %s", phase)
			}
			select {
			case r := <-out:
				if r.msg != "" || r.r["deferred"] != "yielded" {
					t.Fatalf("result = %v (failure %q), want deferred=yielded", r.r, r.msg)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the sync did not end after yielding")
			}
		})
	}
}
