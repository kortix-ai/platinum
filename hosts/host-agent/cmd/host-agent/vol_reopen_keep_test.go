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

// keepVold opens every mount but failing (it answers the device limit) and
// records each close with its discard flag. Closes answer not flushed.
type keepVold struct {
	mu     sync.Mutex
	closes map[string]bool // mount -> discard
}

func newKeepVold(t *testing.T, failing string) *keepVold {
	t.Helper()
	v := &keepVold{closes: map[string]bool{}}
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/open":
			var spec vold.MountSpec
			_ = json.NewDecoder(r.Body).Decode(&spec)
			if spec.MountID == failing {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"ublk: ADD_DEV: host is at its ublk device limit"}`))
				return
			}
			var mi vold.MountInfo
			mi.MountID, mi.Generation = spec.MountID, spec.Generation
			mi.Device = vold.Device{Serial: "s_" + spec.MountID, CHID: "d_" + spec.MountID}
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasSuffix(r.URL.Path, "/close"):
			var body struct {
				Discard bool `json:"discard"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			v.mu.Lock()
			v.closes[strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/mounts/"), "/close")] = body.Discard
			v.mu.Unlock()
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: false})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	setVoldClient(t, vold.NewClient(sock))
	return v
}

func (v *keepVold) closed(t *testing.T, id string) (closed, discard bool) {
	t.Helper()
	v.mu.Lock()
	defer v.mu.Unlock()
	discard, closed = v.closes[id]
	return closed, discard
}

func keepMounts() []vold.VolMount {
	return []vold.VolMount{
		{MountID: "vm_root", MountPath: "/", Generation: 1, Root: true},
		// An unflushed generation reopened on this host: its overlays are the
		// only copy of the last session's writes.
		{MountID: "vm_unflushed", MountPath: "/work", Generation: 4, Reopen: true},
		{MountID: "vm_req", MountPath: "/data", Generation: 1},
	}
}

func recordKeepReports(t *testing.T) func() map[string]vold.MountReport {
	t.Helper()
	var mu sync.Mutex
	got := map[string]vold.MountReport{}
	prev := volReportFn
	volReportFn = func(_ context.Context, id string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		got[id] = r
		return nil
	}
	t.Cleanup(func() { volReportFn = prev })
	return func() map[string]vold.MountReport {
		mu.Lock()
		defer mu.Unlock()
		out := map[string]vold.MountReport{}
		for k, r := range got {
			out[k] = r
		}
		return out
	}
}

// A boot whose required mount cannot open closes what did open. A reopened
// unflushed generation is never discarded: the discard retired it and the
// last session's writes were gone (prod data-loss path). The boot's own
// devices still are.
//
// Still holding writes, the reopened generation is reported unflushed: left
// as the start found it, the control plane parked it, and the next start
// opened the next generation at head while this one still committed (refused
// for an exclusive mount, and its writes lost).
func TestFailedPrepareBootNeverDiscardsAReopenedGeneration(t *testing.T) {
	v := newKeepVold(t, "vm_req")
	reports := recordKeepReports(t)
	const sbx = "sbx_keep_prepare"
	t.Cleanup(func() { volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	if err := volPrepareBoot(context.Background(), sbx, keepMounts()); err == nil {
		t.Fatal("the boot went on without a required mount")
	}
	if closed, discard := v.closed(t, "vm_unflushed"); !closed || discard {
		t.Fatalf("reopened generation closed=%v discard=%v; want closed, its writes kept", closed, discard)
	}
	if closed, discard := v.closed(t, "vm_root"); !closed || !discard {
		t.Fatalf("root closed=%v discard=%v; want the boot's own device discarded", closed, discard)
	}
	r := reports()
	if r["vm_unflushed"].State != "unflushed" || r["vm_unflushed"].Generation != 4 {
		t.Fatalf("reopened generation reported %+v; want unflushed at g4", r["vm_unflushed"])
	}
	if _, ok := r["vm_root"]; ok {
		t.Fatalf("the boot's own device was reported %+v; the failed start speaks for it", r["vm_root"])
	}
}

// A boot that fails after its devices opened (the VM did not start, its guest
// was not ready, or a mount was refused) keeps a reopened generation's writes
// and reports it unflushed, so no start opens the volume afresh before they
// land.
func TestAbortedBootKeepsAReopenedGeneration(t *testing.T) {
	for _, how := range []string{"abort", "abortReport", "refused"} {
		t.Run(how, func(t *testing.T) {
			v := newKeepVold(t, "")
			reports := recordKeepReports(t)
			sbx := "sbx_keep_" + how
			t.Cleanup(func() { volStopHelperListener(sbx); volShareDropSandbox(sbx) })
			if err := volPrepareBoot(context.Background(), sbx, keepMounts()); err != nil {
				t.Fatalf("prepare: %v", err)
			}
			switch how {
			case "abort":
				volAbortBoot(sbx)
			case "abortReport":
				volAbortBootReport(sbx, "restored from a memory image")
			case "refused":
				volBootMu.Lock()
				disks := volBootDisks[sbx]
				delete(volBootDisks, sbx)
				volBootMu.Unlock()
				refused := &volBootRefused{CodedError: &vold.CodedError{Code: "mount_failed", Msg: "guest mount failed"}, sandboxID: sbx, disks: disks}
				for _, d := range disks {
					refused.reports = append(refused.reports, volCarriedReport{MountID: d.Mount.MountID, MountReport: vold.MountReport{State: "unmounted", Generation: d.Mount.Generation}})
				}
				refused.closeDisks(nil)
			}
			if closed, discard := v.closed(t, "vm_unflushed"); !closed || discard {
				t.Fatalf("reopened generation closed=%v discard=%v; want closed, its writes kept", closed, discard)
			}
			if closed, discard := v.closed(t, "vm_req"); !closed || !discard {
				t.Fatalf("plain mount closed=%v discard=%v; want discarded as before", closed, discard)
			}
			r := reports()
			if r["vm_unflushed"].State != "unflushed" || r["vm_unflushed"].Generation != 4 {
				t.Fatalf("reopened generation reported %+v; want unflushed at g4", r["vm_unflushed"])
			}
			if how != "abort" && r["vm_req"].State != "unmounted" {
				t.Fatalf("plain mount reported %+v; want unmounted", r["vm_req"])
			}
		})
	}
}

// A reopen whose generation was gone opened the fallback: still never
// discarded once a guest may have written to it.
func TestAbortedBootKeepsAReopenFallback(t *testing.T) {
	v := newKeepVold(t, "")
	recordKeepReports(t)
	const sbx = "sbx_keep_fallback"
	t.Cleanup(func() { volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	m := vold.VolMount{MountID: "vm_fb", MountPath: "/fb", Generation: 5, Reopen: true,
		Fallback: &vold.VolMount{MountID: "vm_fb", MountPath: "/fb", Generation: 5}}
	if err := volPrepareBoot(context.Background(), sbx, []vold.VolMount{m}); err != nil {
		t.Fatalf("prepare: %v", err)
	}
	volAbortBoot(sbx)
	if closed, discard := v.closed(t, "vm_fb"); !closed || discard {
		t.Fatalf("fallback closed=%v discard=%v; want closed, its writes kept", closed, discard)
	}
}
