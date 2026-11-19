package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// inDaemonWindow puts the agent in a handoff (or recovery) window: no client,
// a daemon on its way.
func inDaemonWindow(t *testing.T, wait time.Duration) {
	t.Helper()
	setVoldClient(t, nil)
	prevStart, prevStop, prevMount, prevRec := volWaitStart, volWaitStop, volWaitMount, volDaemonRecovering.Load()
	volWaitStart, volWaitStop, volWaitMount = wait, wait, wait
	volDaemonRecovering.Store(true)
	volWaitsReset()
	t.Cleanup(func() {
		volWaitStart, volWaitStop, volWaitMount = prevStart, prevStop, prevMount
		volDaemonRecovering.Store(prevRec)
		volWaitsReset()
	})
}

// daemonArrives installs c as the next daemon's client after d, the way the
// supervisor does once the old one exited and the new one recovered.
func daemonArrives(d time.Duration, c *vold.Client) {
	go func() {
		time.Sleep(d)
		volClientMu.Lock()
		volClientV = c
		volClientMu.Unlock()
		volDaemonRecovering.Store(false)
	}()
}

// A start with a required volume during a handoff waits for the next daemon
// and boots, instead of failing the start (the control plane retries no
// sandbox that never started).
func TestVolPrepareBootWaitsOutAHandoff(t *testing.T) {
	withFakeBootGuest(t, nil)
	fakeVold(t, nil)
	c := volClient()
	inDaemonWindow(t, 30*time.Second)
	const sbx = "sbx_handoff_boot"
	daemonArrives(300*time.Millisecond, c)
	t0 := time.Now()
	if err := volPrepareBoot(context.Background(), sbx, []vold.VolMount{{MountID: "vm_req", MountPath: "/data", Generation: 1}}); err != nil {
		t.Fatalf("volPrepareBoot during a handoff = %v, want it to wait and boot", err)
	}
	if el := time.Since(t0); el < 250*time.Millisecond {
		t.Fatalf("returned after %s: it did not wait for the daemon", el)
	}
	volBootMu.Lock()
	disks := volBootDisks[sbx]
	delete(volBootDisks, sbx)
	volBootMu.Unlock()
	if len(disks) != 1 || disks[0].Mount.MountID != "vm_req" {
		t.Fatalf("boot disks = %+v, want vm_req", disks)
	}
}

// A window that outlasts the wait fails the start as an unavailable daemon
// always did: retryably.
func TestVolPrepareBootGivesUpAfterTheWait(t *testing.T) {
	withFakeBootGuest(t, nil)
	inDaemonWindow(t, 200*time.Millisecond)
	err := volPrepareBoot(context.Background(), "sbx_handoff_late", []vold.VolMount{{MountID: "vm_req", MountPath: "/data", Generation: 1}})
	if !errors.Is(err, errVolUnavailable) {
		t.Fatalf("volPrepareBoot past the wait = %v, want errVolUnavailable", err)
	}
}

// closeVold answers a sandbox's listing with one dirty mount and records
// its close.
func closeVold(t *testing.T, sbx string) (*vold.Client, *[]string) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var closed []string
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/mounts":
			var m vold.MountInfo
			m.MountID, m.SandboxID, m.Generation, m.DirtyBytes = "vm_dirty", sbx, 2, 1<<20
			_ = json.NewEncoder(w).Encode([]vold.MountInfo{m})
		case strings.HasSuffix(r.URL.Path, "/close"):
			mu.Lock()
			closed = append(closed, r.URL.Path)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return vold.NewClient(sock), &closed
}

func captureReports(t *testing.T) func() map[string]vold.MountReport {
	t.Helper()
	var mu sync.Mutex
	reports := map[string]vold.MountReport{}
	prev := volReportFn
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		reports[mountID] = r
		return nil
	}
	t.Cleanup(func() { volReportFn = prev })
	return func() map[string]vold.MountReport {
		mu.Lock()
		defer mu.Unlock()
		out := map[string]vold.MountReport{}
		for k, v := range reports {
			out[k] = v
		}
		return out
	}
}

// A stop during a handoff waits for the next daemon, then closes (and so
// flushes) the sandbox's mounts, instead of reading "no daemon" as "no
// mounts" and reporting nothing to save.
func TestVolCloseAllWaitsOutAHandoff(t *testing.T) {
	const sbx = "sbx_handoff_stop"
	c, closed := closeVold(t, sbx)
	reports := captureReports(t)
	inDaemonWindow(t, 30*time.Second)
	volNoteSandbox(sbx)
	daemonArrives(300*time.Millisecond, c)
	if got := volCloseAll(sbx, false); len(got) != 0 {
		t.Fatalf("unflushed = %+v, want none: the close flushed", got)
	}
	if len(*closed) != 1 || !strings.Contains((*closed)[0], "vm_dirty") {
		t.Fatalf("closes = %v, want vm_dirty closed once the daemon was back", *closed)
	}
	if r := reports()["vm_dirty"]; r.State != "unmounted" {
		t.Fatalf("vm_dirty reported %+v, want unmounted", r)
	}
}

// A stop whose daemon does not come back within its budget: its steps
// (listing, final commit, hold, close) share the one budget, so together
// they wait no longer than one of them, and it reports what the daemon's
// state on disk holds for the sandbox unflushed, never "nothing to do".
func TestVolStopPastItsBudgetReportsUnflushedWithinIt(t *testing.T) {
	const sbx = "sbx_handoff_nodaemon"
	const budget = 400 * time.Millisecond
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	dir := filepath.Join(volDataDir(), "mounts", "vm_disk", "g4")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	st := `{"mountId":"vm_disk","sandboxId":"` + sbx + `","generation":4,"mountPath":"/data"}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(st), 0o600); err != nil {
		t.Fatal(err)
	}
	reports := captureReports(t)
	inDaemonWindow(t, budget)
	volNoteSandbox(sbx)
	t0 := time.Now()
	if _, err := volSandboxMountsErr(sbx); !errors.Is(err, errVolUnavailable) {
		t.Fatalf("listing = %v, want errVolUnavailable", err)
	}
	failed := volFinalCommit(sbx, false)
	volHoldForTeardown(sbx)
	got := volCloseAll(sbx, false)
	el := time.Since(t0)
	if el < budget-50*time.Millisecond {
		t.Fatalf("the stop waited %s, less than its budget", el)
	}
	if el > budget+300*time.Millisecond {
		t.Fatalf("the stop's steps waited %s in all: each took its own budget of %s", el, budget)
	}
	if !failed["vm_disk"] {
		t.Fatalf("final commit failed = %v, want vm_disk", failed)
	}
	if len(got) != 1 || got[0].MountID != "vm_disk" || got[0].Generation != 4 {
		t.Fatalf("unflushed = %+v, want vm_disk g4", got)
	}
	if r := reports()["vm_disk"]; r.State != "unflushed" || r.Generation != 4 {
		t.Fatalf("vm_disk reported %+v, want unflushed", r)
	}
}
