package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// lateAttachVold is a daemon whose open of one mount waits for release, as
// a slow open (tens of seconds) does. It records what reached it.
type lateAttachVold struct {
	mu       sync.Mutex
	opened   bool
	closes   int
	opens    int
	openSeen chan struct{}
	release  chan struct{}
}

// forgetAttachState drops the process-wide attach registry's entry for one
// mount: a detach leaves a mark that refuses any later attach of the mount
// id, so a test that detaches would poison its own re-run (-count=N) and any
// other test using the id.
func forgetAttachState(mount string) {
	volAttachMu.Lock()
	delete(volDetached, mount)
	delete(volAttaches, mount)
	volAttachMu.Unlock()
}

func startLateAttachVold(t *testing.T, mount string) *lateAttachVold {
	t.Helper()
	forgetAttachState(mount)
	t.Cleanup(func() { forgetAttachState(mount) })
	v := &lateAttachVold{openSeen: make(chan struct{}, 4), release: make(chan struct{})}
	mi := vold.MountInfo{MountPath: "/data"}
	mi.MountID, mi.Generation = mount, 1
	mi.Device.CHID, mi.Device.Serial = "vol1", "pv-late"
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := strings.TrimPrefix(r.URL.Path, "/v1/")
		switch {
		case p == "open":
			v.mu.Lock()
			v.opens++
			v.mu.Unlock()
			v.openSeen <- struct{}{}
			<-v.release
			v.mu.Lock()
			v.opened = true
			v.mu.Unlock()
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount && r.Method == http.MethodGet:
			v.mu.Lock()
			opened := v.opened
			v.mu.Unlock()
			if !opened {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"no such mount"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/close":
			v.mu.Lock()
			v.closes++
			v.opened = false // a discarding close retires the mount
			v.mu.Unlock()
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
	t.Cleanup(func() {
		close(v.release)
		_ = srv.Close()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
	})
	return v
}

func (v *lateAttachVold) counts() (opens, closes int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.opens, v.closes
}

// lateAttachSandbox puts a running sandbox in vms and records any step of
// an attach that reaches its guest.
func lateAttachSandbox(t *testing.T, sbx string) func() int {
	t.Helper()
	vmsMu.Lock()
	vms[sbx] = &vmEntry{apiSock: filepath.Join(t.TempDir(), "api.sock"), cpu: 1}
	vmsMu.Unlock()
	var mu sync.Mutex
	touched := 0
	prevProbe, prevReport := ensureGuestProbe, volReportFn
	// The first step after the open that reaches the guest: asked, it ends
	// the attach (busy), which rolls back what it opened.
	ensureGuestProbe = func(context.Context, string) (bool, []string, error) {
		mu.Lock()
		touched++
		mu.Unlock()
		return false, nil, errGuestBusy
	}
	volReportFn = func(context.Context, string, vold.MountReport) error { return nil }
	t.Cleanup(func() {
		ensureGuestProbe, volReportFn = prevProbe, prevReport
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volKnownMu.Lock()
		delete(volKnown, sbx)
		volKnownMu.Unlock()
	})
	return func() int {
		mu.Lock()
		defer mu.Unlock()
		return touched
	}
}

func lateAttachPayloads(sbx, mount string) (attach, detach json.RawMessage) {
	attach, _ = json.Marshal(map[string]any{"sandboxId": sbx, "mount": map[string]any{
		"mountId": mount, "generation": 1, "mountPath": "/data", "commit": map[string]any{"commitId": "vc_head"},
	}})
	detach, _ = json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount})
	return attach, detach
}

// A detach that arrives while its attach is still in the daemon's open: the
// detach found nothing to unmount and answered at once, the CP ended the
// row, and the attach went on to add the disk and mount it in the guest.
// The detach now waits for the attach, which closes what it opened without
// the guest ever seeing it.
func TestVolDetachDuringSlowOpenKeepsDiskFromGuest(t *testing.T) {
	const sbx, mount = "sbx_lateattach", "vm_lateattach"
	v := startLateAttachVold(t, mount)
	guestTouched := lateAttachSandbox(t, sbx)
	attach, detach := lateAttachPayloads(sbx, mount)

	attachErr := make(chan error, 1)
	go func() {
		_, err := volCmdMount(context.Background(), attach)
		attachErr <- err
	}()
	<-v.openSeen // the attach is opening

	detached := make(chan error, 1)
	go func() {
		_, err := volCmdUnmount(context.Background(), detach)
		detached <- err
	}()
	// The open is slow: the detach must not answer before the attach is over.
	select {
	case err := <-detached:
		if _, closes := v.counts(); closes == 0 {
			t.Fatalf("the detach answered (%v) while its attach was still opening: the CP ends the row and the attach goes on into the guest", err)
		}
	case <-time.After(300 * time.Millisecond):
	}
	v.release <- struct{}{} // the open finishes

	if err := <-attachErr; err == nil {
		t.Fatal("the attach of a detached mount succeeded")
	}
	select {
	case err := <-detached:
		if err != nil {
			t.Fatalf("detach: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the detach never answered after its attach ended")
	}
	if n := guestTouched(); n != 0 {
		t.Fatalf("the attach of a detached mount went on to the guest (%d steps)", n)
	}
	if _, closes := v.counts(); closes != 1 {
		t.Fatalf("the attach closed what it opened %d times, want 1", closes)
	}
}

// A detach the host runs before the attach it overtook: the attach must not
// start at all, here or after the detach answered.
func TestVolAttachAfterItsDetachDoesNotOpen(t *testing.T) {
	const sbx, mount = "sbx_lateattach2", "vm_lateattach2"
	v := startLateAttachVold(t, mount)
	guestTouched := lateAttachSandbox(t, sbx)
	attach, detach := lateAttachPayloads(sbx, mount)

	if _, err := volCmdUnmount(context.Background(), detach); err != nil {
		t.Fatalf("detach of a mount not open yet: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := volCmdMount(context.Background(), attach)
		done <- err
	}()
	var err error
	select {
	case err = <-done:
	case <-v.openSeen:
		v.release <- struct{}{}
		err = <-done
	}
	var ce *vold.CodedError
	if !errors.As(err, &ce) || ce.Code != "mount_gone" {
		t.Fatalf("an attach after its detach answered %v, want mount_gone", err)
	}
	if opens, _ := v.counts(); opens != 0 || guestTouched() != 0 {
		t.Fatalf("an attach after its detach opened %d times and reached the guest %d times, want neither", opens, guestTouched())
	}
}
