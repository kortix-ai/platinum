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

// A detach whose guest unmount cannot reach the guest changed nothing: the
// disk is attached and serving, nothing was committed. It must answer a
// refusal the control plane keeps as mounted (guest_unavailable), never
// commit_failed, which parks the mount as unflushed with nothing to drain it.
// Prod 2026-11-05: a /drives/me detach sent 3 s after a resume met "guest
// vsock ... unreachable", and every retry answered 503 commit_failed.
func TestVolDetachTheGuestDoesNotAnswerIsARefusalNotAFailedCommit(t *testing.T) {
	const sbx, mount = "sbx_detachnoguest", "vm_detachnoguest"
	forgetAttachState(mount)
	t.Cleanup(func() { forgetAttachState(mount) })

	// The guest answers the busy check (no holders), then drops the
	// connection on the unmount, as a guest whose agent is not there.
	var gmu sync.Mutex
	var guestOps []string
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		var op string
		_ = json.Unmarshal(req["op"], &op)
		gmu.Lock()
		guestOps = append(guestOps, op)
		gmu.Unlock()
		if op == "vol_unmount" {
			_ = c.Close()
			return
		}
		_ = writeJSON(c, volGuestResp{OK: true})
	})

	var vmu sync.Mutex
	commits, closes := 0, 0
	mi := vold.MountInfo{MountPath: "/drives/me"}
	mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
	mi.Device.CHID, mi.Device.Serial = "vol1", "pv-noguest"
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
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			commits++
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_final", Outcome: "fast"})
		case p == "mounts/"+mount+"/close":
			closes++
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

	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "commit": true})
	res, _, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_detachnoguest", Op: "volume.unmount", Payload: payload})
	if !ok {
		t.Fatal("volume.unmount was not handled")
	}
	r, _ := res.(map[string]any)
	if r == nil || r["code"] != errGuestUnavailable || r["retryable"] != true {
		t.Fatalf("detach answered %v, want code %q (retryable): the detach changed nothing", res, errGuestUnavailable)
	}
	vmu.Lock()
	if commits != 0 || closes != 0 {
		t.Fatalf("daemon saw %d commits and %d closes, want none: the disk stays attached", commits, closes)
	}
	vmu.Unlock()
	rmu.Lock()
	for _, rep := range reports {
		if rep.State == "unflushed" || rep.State == "unmounted" {
			t.Fatalf("reported %+v: nothing changed, so nothing may be reported", rep)
		}
	}
	rmu.Unlock()
	gmu.Lock()
	if strings.Join(guestOps, ",") != "vol_busy,vol_unmount" {
		t.Fatalf("guest was asked %v, want the busy check and the unmount", guestOps)
	}
	gmu.Unlock()
}
