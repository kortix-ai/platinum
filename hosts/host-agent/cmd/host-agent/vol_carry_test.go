package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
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
		resAny, set := volCarryResult(take(), nil, true)
		if set == nil {
			t.Fatal("nothing carried")
		}
		res := resAny.(map[string]any)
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
	t.Run("a refused boot reports on its own", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/b": {errors.New("bad"), errors.New("bad"), errors.New("bad")}})
		const sbx = "sbx_carry_refused"
		take := volCarryReports(sbx)
		stageBootDisks(sbx, "/a", "/b")
		refused := volAfterBoot(context.Background(), sbx, volBootFailCreate)
		if refused == nil {
			t.Fatal("not refused")
		}
		refused.closeDisks(nil)
		for _, id := range []string{"vm_a", "vm_b"} {
			if r := g.reports[id]; r.State != "failed" {
				t.Fatalf("report %s = %+v, want failed, sent", id, r)
			}
		}
		if res, _ := volCarryResult(take(), nil, false); res != nil {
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
		if res, _ := volCarryResult(take(), map[string]any{"code": "x"}, false); res.(map[string]any)["volMounted"] != nil {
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

// After the completion: a control plane that says it handled the carried
// reports gets nothing more; one that does not (an older one) gets each on
// its own at once; a late completion that is not confirmed sends nothing (a
// minutes-late mounted report could undo a park). Work waiting on the reports
// (a resume's pull) runs only after that, and not at all for a failed boot.
func TestVolCarriedReportsAfterTheCompletion(t *testing.T) {
	stage := func(t *testing.T, sbx string) (*fakeBootGuest, *volCarriedSet, chan struct{}) {
		g := withFakeBootGuest(t, nil)
		take := volCarryReports(sbx)
		stageBootDisks(sbx, "/a")
		if refused := volAfterBoot(context.Background(), sbx, volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		ran := make(chan struct{})
		if !volCarryAfter(sbx, func() { close(ran) }) {
			t.Fatal("a carry holding reports did not take the after-work")
		}
		_, set := volCarryResult(take(), nil, true)
		select {
		case <-ran:
			t.Fatal("the after-work ran before the completion was sent")
		case <-time.After(20 * time.Millisecond):
		}
		return g, set, ran
	}
	waitRan := func(t *testing.T, ran chan struct{}) {
		select {
		case <-ran:
		case <-time.After(2 * time.Second):
			t.Fatal("the after-work never ran")
		}
	}
	t.Run("handled: nothing more is sent", func(t *testing.T) {
		g, set, ran := stage(t, "sbx_ack")
		volCarryDelivered(set, true, true)
		waitRan(t, ran)
		if len(g.reports) != 0 {
			t.Fatalf("sent %v after the control plane handled them", g.reports)
		}
	})
	t.Run("not handled, prompt: each is sent before the after-work", func(t *testing.T) {
		g, set, ran := stage(t, "sbx_noack")
		volCarryDelivered(set, false, true)
		g.mu.Lock()
		r := g.reports["vm_a"]
		g.mu.Unlock()
		if r.State != "mounted" {
			t.Fatalf("report = %+v, want the carried mounted report sent", r)
		}
		waitRan(t, ran)
	})
	t.Run("not handled, late: nothing is sent", func(t *testing.T) {
		g, set, ran := stage(t, "sbx_late")
		volCarryDelivered(set, false, false)
		waitRan(t, ran)
		if len(g.reports) != 0 {
			t.Fatalf("sent %v on a late, unconfirmed completion", g.reports)
		}
	})
	t.Run("a failed boot drops the after-work", func(t *testing.T) {
		withFakeBootGuest(t, nil)
		const sbx = "sbx_after_failed"
		take := volCarryReports(sbx)
		stageBootDisks(sbx, "/a")
		if refused := volAfterBoot(context.Background(), sbx, volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		ran := make(chan struct{})
		volCarryAfter(sbx, func() { close(ran) })
		if _, set := volCarryResult(take(), nil, false); set != nil {
			t.Fatal("a failed boot left something to settle")
		}
		select {
		case <-ran:
			t.Fatal("a failed boot ran the work waiting on its reports")
		case <-time.After(50 * time.Millisecond):
		}
	})
	t.Run("a carry without reports runs its work itself", func(t *testing.T) {
		take := volCarryReports("sbx_empty")
		if volCarryAfter("sbx_empty", func() {}) {
			t.Fatal("work deferred behind a carry that holds no reports")
		}
		take()
	})
}

// A memory resume carries a mount's report only when the start's own mount
// set names it at the generation the image serves, and never an exclusive
// mount: until the report re-points the row, the daemon's commits of that
// generation are fenced.
func TestVolResumeMayCarry(t *testing.T) {
	const sbx = "sbx_resume_carry"
	meta := func(id string, gen int, excl bool) volMeta {
		var m volMeta
		m.Mount.MountID, m.Mount.Generation, m.Mount.Exclusive = id, gen, excl
		return m
	}
	if volResumeMayCarry(sbx, meta("vm_a", 1, false)) {
		t.Fatal("carried with no start mount set known")
	}
	volStashStart(sbx, []vold.VolMount{{MountID: "vm_a", Generation: 1}, {MountID: "vm_b", Generation: 3}, {MountID: "vm_x", Generation: 1, Exclusive: true}})
	t.Cleanup(func() { volTakeStart(sbx) })
	for _, c := range []struct {
		m    volMeta
		want bool
	}{
		{meta("vm_a", 1, false), true},
		{meta("vm_b", 2, false), false}, // the start re-pointed it to a newer generation
		{meta("vm_x", 1, false), false}, // exclusive in the start's set
		{meta("vm_a", 1, true), false},  // exclusive in the image
		{meta("vm_gone", 1, false), false},
	} {
		if got := volResumeMayCarry(sbx, c.m); got != c.want {
			t.Fatalf("%s g%d exclusive=%v: carry=%v, want %v", c.m.Mount.MountID, c.m.Mount.Generation, c.m.Mount.Exclusive, got, c.want)
		}
	}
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
