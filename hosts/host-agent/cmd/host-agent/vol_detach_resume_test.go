package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A detach the agent died in the middle of is sent again to the agent that
// replaced it (control plane vol/hostApi.ts resumeDetach), from the top. Rig
// 2026-11-02, allen-metal: the agent restarted two minutes into a volume.unmount,
// the restarted vold reopened the mount, and nothing finished the detach, so the
// mount sat attached and every attach at its path answered 503 until someone
// detached it by hand.
//
// What the re-sent detach meets depends on where the first one died: the guest
// path may already be unmounted, the disk already gone from the VM. Neither
// stops it: the guest unmount of a path that is no longer mounted answers OK,
// a failed remove-device is logged, and the commit, close and report run as on
// any detach. Sent once more after that (its completion lost), the daemon no
// longer holds the mount and the detach answers at once.
func TestVolDetachSentAgainAfterAnAgentRestartFinishes(t *testing.T) {
	const sbx, mount = "sbx_detachresume", "vm_detachresume"
	forgetAttachState(mount)
	t.Cleanup(func() { forgetAttachState(mount) })

	// The guest: the first agent already unmounted the path, so the disk has
	// no holders and the unmount finds nothing mounted (doVolUnmount: OK).
	var gmu sync.Mutex
	var guestOps []string
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		var op string
		_ = json.Unmarshal(req["op"], &op)
		gmu.Lock()
		guestOps = append(guestOps, op)
		gmu.Unlock()
		_ = writeJSON(c, volGuestResp{OK: true})
	})

	// The daemon after its own restart: it reopened the mount (generation 1,
	// device still named), and retires it on close.
	var vmu sync.Mutex
	open, commits, closes := true, 0, 0
	mi := vold.MountInfo{MountPath: "/v"}
	mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
	mi.Device.CHID, mi.Device.Serial = "vol1", "pv-resume"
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
		case p == "mounts/"+mount && r.Method == http.MethodGet:
			if !open {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"no such mount"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			commits++
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_final", Outcome: "fast"})
		case p == "mounts/"+mount+"/close":
			closes++
			open = false
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()

	// The VM is up; its API socket answers nothing, as after a remove-device
	// the first agent already made (the failed remove is logged, not fatal).
	vmsMu.Lock()
	vms[sbx] = &vmEntry{apiSock: filepath.Join(t.TempDir(), "api.sock"), cpu: 1}
	vmsMu.Unlock()
	var rmu sync.Mutex
	var reports []vold.MountReport
	prevReport := volReportFn
	volReportFn = func(_ context.Context, id string, r vold.MountReport) error {
		if id == mount {
			rmu.Lock()
			reports = append(reports, r)
			rmu.Unlock()
		}
		return nil
	}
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

	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "commit": true, "detachResumes": 1})
	res, err := volCmdUnmount(context.Background(), payload)
	if err != nil {
		t.Fatalf("the detach sent again after a restart failed: %v", err)
	}
	if m, _ := res.(map[string]any); m == nil || m["finalCommit"] == nil {
		t.Fatalf("detach answered %v, want its final commit", res)
	}
	vmu.Lock()
	if commits != 1 || closes != 1 {
		t.Fatalf("daemon saw %d commits and %d closes, want 1 and 1", commits, closes)
	}
	vmu.Unlock()
	gmu.Lock()
	if strings.Join(guestOps, ",") != "vol_busy,vol_unmount" {
		t.Fatalf("guest was asked %v, want the busy check and the unmount", guestOps)
	}
	gmu.Unlock()
	rmu.Lock()
	if len(reports) != 1 || reports[0].State != "unmounted" {
		t.Fatalf("reported %+v, want one unmounted", reports)
	}
	rmu.Unlock()

	// Its completion lost, the control plane sends it once more: nothing left.
	res, err = volCmdUnmount(context.Background(), payload)
	if err != nil {
		t.Fatalf("a detach of a mount the daemon no longer holds: %v", err)
	}
	if m, _ := res.(map[string]any); m == nil || m["finalCommit"] != nil {
		t.Fatalf("second detach answered %v, want no final commit", res)
	}
	vmu.Lock()
	defer vmu.Unlock()
	if commits != 1 || closes != 1 {
		t.Fatalf("the second detach reached the daemon again (%d commits, %d closes)", commits, closes)
	}
}

// A re-sent detach can reach a host whose volume daemon is still coming back.
// It changed nothing there, so it must not read as a failed final commit: that
// code made the control plane park an attached, clean mount unflushed. It
// answers volume_unavailable, retryable, and the control plane sends it again.
func TestVolDetachWithTheDaemonDownIsUnavailableNotACommitFailure(t *testing.T) {
	const sbx, mount = "sbx_detachnodaemon", "vm_detachnodaemon"
	forgetAttachState(mount)
	t.Cleanup(func() { forgetAttachState(mount) })
	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "commit": true})

	// A daemon socket nothing listens on (the daemon restarting) and no daemon at all.
	gone := vold.NewClient(filepath.Join(t.TempDir(), "vold.sock"))
	for _, c := range []*vold.Client{gone, nil} {
		volClientMu.Lock()
		prev := volClientV
		volClientV = c
		volClientMu.Unlock()
		res, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_detachnodaemon", Op: "volume.unmount", Payload: payload})
		volClientMu.Lock()
		volClientV = prev
		volClientMu.Unlock()
		r, _ := res.(map[string]any)
		if !ok || msg == "" || r["code"] != "volume_unavailable" || r["retryable"] != true {
			t.Fatalf("daemon %v: detach answered %v %q, want a retryable volume_unavailable", c != nil, res, msg)
		}
	}
}
