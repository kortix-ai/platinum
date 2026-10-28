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

// A delete's close names the mounts it left unflushed, so its completion can
// carry them: the CP must not end such a row on the delete when the separate
// unflushed report was lost.
func TestVolCloseAllReturnsTheMountsItLeftUnflushed(t *testing.T) {
	const sbx = "sbx_closeunflushed"
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/mounts":
			var clean, dirty vold.MountInfo
			clean.MountID, clean.SandboxID, clean.Generation = "vm_clean", sbx, 1
			dirty.MountID, dirty.SandboxID, dirty.Generation, dirty.DirtyBytes = "vm_dirty", sbx, 3, 5<<20
			_ = json.NewEncoder(w).Encode([]vold.MountInfo{clean, dirty})
		case strings.HasSuffix(r.URL.Path, "/close"):
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: strings.Contains(r.URL.Path, "vm_clean")})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	var mu sync.Mutex
	reports := map[string]vold.MountReport{}
	volClientMu.Lock()
	prevC, prevReport := volClientV, volReportFn
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		reports[mountID] = r
		return nil
	}
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volReportFn = prevReport
	})
	volNoteSandbox(sbx)

	got := volCloseAll(sbx, true)
	want := []volUnflushedMount{{MountID: "vm_dirty", Generation: 3, SandboxID: sbx, DirtyBytes: 5 << 20, Closed: true, Error: "final commit failed; retrying"}}
	if len(got) != 1 || got[0] != want[0] {
		t.Fatalf("unflushed = %+v, want %+v", got, want)
	}
	if r := reports["vm_dirty"]; r.State != "unflushed" || r.DirtyBytes != 5<<20 || r.Generation != 3 {
		t.Fatalf("dirty mount reported %+v", r)
	}
	if r := reports["vm_clean"]; r.State != "unmounted" {
		t.Fatalf("clean mount reported %+v", r)
	}
}

// A close report is asked again while the CP is failing or unreachable, but
// a refusal is final, and so is any report that is not a close.
func TestVolReportRetriesACloseOnlyOnTransientFailures(t *testing.T) {
	prevReport, prevDelays := volReportFn, volReportRetryDelays
	volReportRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() { volReportFn, volReportRetryDelays = prevReport, prevDelays })

	calls := func(state string, errs ...error) int {
		n := 0
		volReportFn = func(context.Context, string, vold.MountReport) error {
			n++
			if n <= len(errs) {
				return errs[n-1]
			}
			return nil
		}
		volReport("sbx_retry", "vm_retry", vold.MountReport{State: state, Generation: 1})
		return n
	}
	unavailable := &httpStatusError{status: http.StatusServiceUnavailable}
	refused := &httpStatusError{status: http.StatusForbidden}
	connErr := errors.New("dial tcp 10.0.0.1:443: connect: connection refused")
	for _, c := range []struct {
		name, state string
		errs        []error
		want        int
	}{
		{"503 twice, then ok", "unflushed", []error{unavailable, unavailable}, 3},
		{"always 503: three attempts", "unmounted", []error{unavailable, unavailable, unavailable, unavailable}, 3},
		{"timeout then ok", "unmounted", []error{context.DeadlineExceeded}, 2},
		{"connection refused then ok", "unflushed", []error{connErr}, 2},
		{"403 is final", "unflushed", []error{refused, nil}, 1},
		{"a mounted report is not retried", "mounted", []error{unavailable}, 1},
	} {
		if got := calls(c.state, c.errs...); got != c.want {
			t.Errorf("%s: %d attempts, want %d", c.name, got, c.want)
		}
	}
}

// An unflushed close report is asked again only while the daemon still holds
// the mount unflushed: once the drain lands the daemon reports "unmounted"
// itself, and a retry landing after it would mark the row unflushed again,
// for good (nothing on this host reports that mount any more).
func TestVolReportDropsAnUnflushedRetryOnceTheDaemonDrained(t *testing.T) {
	const sbx = "sbx_drained"
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var listed []vold.MountInfo
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()
		_ = json.NewEncoder(w).Encode(listed)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	volClientMu.Lock()
	prevC, prevReport, prevDelays := volClientV, volReportFn, volReportRetryDelays
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	volReportRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volReportFn, volReportRetryDelays = prevReport, prevDelays
	})

	var still vold.MountInfo
	still.MountID, still.SandboxID, still.Generation, still.Closed, still.Unflushed = "vm_drain", sbx, 4, true, true
	drained := still
	drained.Unflushed = false
	for _, c := range []struct {
		name   string
		listed []vold.MountInfo
		want   int
	}{
		{"still unflushed: retried", []vold.MountInfo{still}, 2},
		{"drained and forgotten: dropped", nil, 1},
		{"drained, not yet forgotten: dropped", []vold.MountInfo{drained}, 1},
		{"another generation unflushed: dropped", []vold.MountInfo{func() vold.MountInfo { o := still; o.Generation = 5; return o }()}, 1},
	} {
		mu.Lock()
		listed = c.listed
		mu.Unlock()
		n := 0
		volReportFn = func(context.Context, string, vold.MountReport) error {
			n++
			if n == 1 {
				return &httpStatusError{status: http.StatusServiceUnavailable}
			}
			return nil
		}
		volReport(sbx, "vm_drain", vold.MountReport{State: "unflushed", Generation: 4})
		if n != c.want {
			t.Errorf("%s: %d attempts, want %d", c.name, n, c.want)
		}
	}
}
