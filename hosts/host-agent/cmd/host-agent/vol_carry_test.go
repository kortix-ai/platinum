package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// With the carry armed, a boot's mounted reports are not sent: they wait for
// the completion, which carries them only for a boot that ends running.
func TestVolMountedReportsRideTheCompletion(t *testing.T) {
	t.Run("mounted reports are carried, not sent", func(t *testing.T) {
		g := withFakeBootGuest(t, nil)
		const sbx = "sbx_carry"
		take := volCarryReports(sbx)
		stageBootDisks(sbx, "/a", "/b")
		if refused := volAfterBoot(context.Background(), sbx, volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		if len(g.reports) != 0 {
			t.Fatalf("sent %v, want nothing before the completion", g.reports)
		}
		res := volCarryResult(sbx, nil, true, take).(map[string]any)
		reps, _ := res["volMounted"].([]volCarriedReport)
		if len(reps) != 2 {
			t.Fatalf("carried %v, want both mounts", res)
		}
		for _, r := range reps {
			if r.State != "mounted" || r.Generation != 1 || r.MountedCommitID != "vc_1" || r.Serial == "" || r.DeviceID == "" {
				t.Fatalf("carried report %+v is not the mounted report", r)
			}
		}
		// Disarmed: a later report of the sandbox goes out on its own.
		if volCarried(sbx, "vm_a", reps[0].MountReport) {
			t.Fatal("a report after the take was carried")
		}
	})
	t.Run("a refused boot still reports at once", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/b": {errors.New("bad"), errors.New("bad"), errors.New("bad")}})
		const sbx = "sbx_carry_refused"
		take := volCarryReports(sbx)
		stageBootDisks(sbx, "/a", "/b")
		if refused := volAfterBoot(context.Background(), sbx, volBootFailCreate); refused == nil {
			t.Fatal("not refused")
		}
		for _, id := range []string{"vm_a", "vm_b"} {
			if r := g.reports[id]; r.State != "failed" {
				t.Fatalf("report %s = %+v, want failed, sent at once", id, r)
			}
		}
		if res := volCarryResult(sbx, nil, false, take); res != nil {
			t.Fatalf("a failed boot's result carries %v", res)
		}
	})
	t.Run("a boot that does not end running drops what it carried", func(t *testing.T) {
		g := withFakeBootGuest(t, nil)
		const sbx = "sbx_carry_failed"
		take := volCarryReports(sbx)
		stageBootDisks(sbx, "/a")
		if refused := volAfterBoot(context.Background(), sbx, volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		if res := volCarryResult(sbx, map[string]any{"code": "x"}, false, take).(map[string]any); res["volMounted"] != nil {
			t.Fatalf("a failed boot's result carries %v", res)
		}
		time.Sleep(20 * time.Millisecond)
		if len(g.reports) != 0 {
			t.Fatalf("sent %v after the boot failed: a mounted report would undo the park", g.reports)
		}
	})
	t.Run("without the carry each report is sent", func(t *testing.T) {
		g := withFakeBootGuest(t, nil)
		stageBootDisks("sbx_nocarry", "/a")
		if refused := volAfterBoot(context.Background(), "sbx_nocarry", volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		if r := g.reports["vm_a"]; r.State != "mounted" {
			t.Fatalf("report = %+v, want mounted, sent", r)
		}
	})
}

// A create's volume opens run beside its preparation: the await sees their
// outcome, every attempt sees the same one, and an abandoned create closes
// what they opened.
func TestVolPrepareBootAsync(t *testing.T) {
	t.Run("opens overlap the caller and are awaited", func(t *testing.T) {
		fakeOpenDaemon(t, 80*time.Millisecond, "")
		const sbx = "sbx_async"
		t.Cleanup(func() { volDropBootPrepare(sbx); volAbortBoot(sbx) })
		mounts := bootMounts("vm_a", "vm_b")
		if !volBootPrepAsyncOK(mounts) {
			t.Fatal("data volumes alone may open beside the clone")
		}
		t0 := time.Now()
		volPrepareBootAsync(context.Background(), sbx, mounts)
		if took := time.Since(t0); took > 40*time.Millisecond {
			t.Fatalf("the async start waited %v for the opens", took)
		}
		if err := volAwaitBootPrepare(sbx); err != nil {
			t.Fatal(err)
		}
		if err := volAwaitBootPrepare(sbx); err != nil {
			t.Fatalf("a second attempt's await: %v", err)
		}
		volBootMu.Lock()
		n := len(volBootDisks[sbx])
		volBootMu.Unlock()
		if n != 2 {
			t.Fatalf("%d disks staged, want 2", n)
		}
	})
	t.Run("a root disk opens first", func(t *testing.T) {
		if volBootPrepAsyncOK(bootMounts("vm_root", "vm_a")) {
			t.Fatal("a root volume decides the clone: it must not open beside it")
		}
		if volBootPrepAsyncOK(nil) {
			t.Fatal("no mounts, nothing to open")
		}
	})
	t.Run("a failed open is the await's error", func(t *testing.T) {
		closed := fakeOpenDaemon(t, 0, "vm_b")
		const sbx = "sbx_async_fail"
		t.Cleanup(func() { volDropBootPrepare(sbx); volAbortBoot(sbx) })
		volPrepareBootAsync(context.Background(), sbx, bootMounts("vm_a", "vm_b"))
		if err := volAwaitBootPrepare(sbx); err == nil {
			t.Fatal("a refused open did not fail the await")
		}
		if got := closed.String(); !strings.Contains(got, "vm_a") || strings.Contains(got, "vm_b") {
			t.Fatalf("closed %q, want the mount that did open", got)
		}
	})
	t.Run("an abandoned create closes what opened", func(t *testing.T) {
		closed := fakeOpenDaemon(t, 20*time.Millisecond, "")
		const sbx = "sbx_async_abandon"
		volPrepareBootAsync(context.Background(), sbx, bootMounts("vm_a"))
		volAbandonBootPrepare(sbx)
		if got := closed.String(); !strings.Contains(got, "vm_a") {
			t.Fatalf("closed %q, want vm_a", got)
		}
		if err := volAwaitBootPrepare(sbx); err != nil {
			t.Fatalf("the prepare was not forgotten: %v", err)
		}
	})
}
