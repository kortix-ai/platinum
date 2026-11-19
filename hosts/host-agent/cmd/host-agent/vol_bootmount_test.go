package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// fakeBootGuest stands in for the guest agent and the CP during a boot's
// mounts: mount answers come from fail (per mount path, per attempt), and
// every report is recorded.
type fakeBootGuest struct {
	mu       sync.Mutex
	fail     map[string][]error
	attempts map[string]int
	reports  map[string]vold.MountReport
}

func withFakeBootGuest(t testing.TB, fail map[string][]error) *fakeBootGuest {
	t.Helper()
	g := &fakeBootGuest{fail: fail, attempts: map[string]int{}, reports: map[string]vold.MountReport{}}
	oldMount, oldReport, oldSupport, oldDelays := volGuestMountFn, volReportFn, volGuestSupportFn, volMountRetryDelays
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		g.mu.Lock()
		defer g.mu.Unlock()
		n := g.attempts[req.MountPath]
		g.attempts[req.MountPath]++
		if errs := g.fail[req.MountPath]; n < len(errs) && errs[n] != nil {
			return "", errs[n]
		}
		return "/dev/vdb", nil
	}
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.reports[mountID] = r
		return nil
	}
	volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) {
		return true, []string{vold.GuestCap}, nil
	}
	volMountRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() {
		volGuestMountFn, volReportFn, volGuestSupportFn, volMountRetryDelays = oldMount, oldReport, oldSupport, oldDelays
	})
	return g
}

func stageBootDisks(sandboxID string, paths ...string) {
	disks := make([]volBootDisk, 0, len(paths))
	for i, p := range paths {
		disks = append(disks, volBootDisk{
			Mount:  vold.VolMount{MountID: "vm_" + p[1:], MountPath: p, Generation: 1, Commit: vold.CommitRef{CommitID: "vc_1"}},
			Device: vold.Device{Serial: "ptvol" + string(rune('a'+i)), CHID: "d" + string(rune('a'+i))},
		})
	}
	volBootMu.Lock()
	volBootDisks[sandboxID] = disks
	volBootMu.Unlock()
}

// A boot whose volume cannot be mounted in the guest must never go on with
// an empty directory in its place: the boot is refused, every mount of it is
// reported in the boot's fail state, and a failure that may pass is retried.
func TestVolAfterBootRefusesABootWhoseMountFails(t *testing.T) {
	ebadmsg := errors.New("guest vol_mount: mount_failed mount /dev/vdb on /d: bad message")

	t.Run("create fails and ends every mount", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/d": {ebadmsg, ebadmsg, ebadmsg}})
		stageBootDisks("sbx_a", "/d", "/e")
		refused := volAfterBoot(context.Background(), "sbx_a", volBootFailCreate)
		if refused == nil || !refused.mountFailed || refused.Code != volMountFailed {
			t.Fatalf("refused = %+v, want a mount failure", refused)
		}
		if g.attempts["/d"] != 1+len(volMountRetryDelays) {
			t.Fatalf("attempts at /d = %d, want %d", g.attempts["/d"], 1+len(volMountRetryDelays))
		}
		for _, id := range []string{"vm_d", "vm_e"} {
			if r := g.reports[id]; r.State != "failed" {
				t.Fatalf("report %s = %+v, want failed", id, r)
			}
		}
		if g.reports["vm_d"].Code != volMountFailed {
			t.Fatalf("failing mount's report code = %q", g.reports["vm_d"].Code)
		}
	})

	t.Run("a refused mount path is not retried and names its code", func(t *testing.T) {
		inUse := &vold.CodedError{Code: "mount_path_in_use", Msg: "/tmp is already a mount point (tmpfs)"}
		g := withFakeBootGuest(t, map[string][]error{"/tmp": {inUse, inUse, inUse}})
		stageBootDisks("sbx_b", "/tmp")
		refused := volAfterBoot(context.Background(), "sbx_b", volBootFailStart)
		if refused == nil || !refused.mountFailed || refused.Code != "mount_path_in_use" {
			t.Fatalf("refused = %+v, want mount_path_in_use", refused)
		}
		if g.attempts["/tmp"] != 1 {
			t.Fatalf("attempts = %d, want 1", g.attempts["/tmp"])
		}
		if r := g.reports["vm_tmp"]; r.State != "unmounted" || r.Code != "mount_path_in_use" {
			t.Fatalf("start report = %+v, want unmounted (parked for the next start)", r)
		}
	})

	t.Run("a failure that passes on retry mounts", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/d": {errors.New("guest vol_mount: device_not_found no disk")}})
		stageBootDisks("sbx_c", "/d")
		if refused := volAfterBoot(context.Background(), "sbx_c", volBootFailCreate); refused != nil {
			t.Fatalf("refused = %+v, want the retry to mount", refused)
		}
		if r := g.reports["vm_d"]; r.State != "mounted" || r.Serial == "" {
			t.Fatalf("report = %+v, want mounted", r)
		}
	})

	t.Run("a boot already reported running reports the failure as it is", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/d": {ebadmsg, ebadmsg, ebadmsg}})
		stageBootDisks("sbx_d", "/d")
		if refused := volAfterBoot(context.Background(), "sbx_d", volBootGoesOn); refused != nil {
			t.Fatalf("refused = %+v, want none", refused)
		}
		if r := g.reports["vm_d"]; r.State != "unmounted" {
			t.Fatalf("report = %+v, want unmounted", r)
		}
	})
}

// The startup remount never asks the guest to mount its root filesystem.
func TestVolGuestDataMountExcludesTheRoot(t *testing.T) {
	for p, want := range map[string]bool{"/": false, "//": false, "": false, "d": false, "/d": true, "/home/u/data": true} {
		if got := volGuestDataMount(p); got != want {
			t.Errorf("volGuestDataMount(%q) = %v, want %v", p, got, want)
		}
	}
}

// After a memory resume a drive mount is never pulled: a pull unmounts it in
// the guest until its commit merges, and the guest's writes meanwhile land in
// the bare directory on its root disk. Its catch-up is the CP's volume.sync.
func TestVolPullAfterRestoreLeavesDriveMountsInPlace(t *testing.T) {
	var pulled []string
	old := volPullAfterResumeFn
	volPullAfterResumeFn = func(_ context.Context, _, mountID string, _ *vold.CommitRef) (map[string]any, error) {
		pulled = append(pulled, mountID)
		return map[string]any{}, nil
	}
	t.Cleanup(func() { volPullAfterResumeFn = old })
	volPullAfterRestore("sbx_r", []volMeta{
		{Mount: vold.VolMount{MountID: "vm_drive", Drive: true}},
		{Mount: vold.VolMount{MountID: "vm_git"}},
	})
	if len(pulled) != 1 || pulled[0] != "vm_git" {
		t.Fatalf("pulled %v, want only the git-mode mount", pulled)
	}
}

// A cold boot (a disk-only resume) pulls its git-mode mounts to head after
// the guest is up, as a start promises: an unflushed generation reopened with
// its overlays, or a device opened at the head the start read, is not head
// once others committed. Drive mounts and the root disk are left to their own
// catch-up, and an exclusive mount (the volume's one writer) opens at head.
func TestVolBootPullTargetsAreGitModeMounts(t *testing.T) {
	got := volBootPullTargets([]vold.VolMount{
		{MountID: "vm_git"},
		{MountID: "vm_git_reopened", Reopen: true},
		{MountID: "vm_drive", Drive: true},
		{MountID: "vm_drive_view", Drive: true, ReadOnly: true, View: true},
		{MountID: "vm_root", Root: true},
		{MountID: "vm_work", Exclusive: true},
		{MountID: "vm_git_ro", ReadOnly: true},
	})
	var ids []string
	for _, m := range got {
		ids = append(ids, m.MountID)
	}
	if want := []string{"vm_git", "vm_git_reopened", "vm_git_ro"}; len(ids) != len(want) || ids[0] != want[0] || ids[1] != want[1] || ids[2] != want[2] {
		t.Fatalf("pull targets %v, want %v", ids, want)
	}
}

// A memory resume pulls its mounts to head, but never an exclusive one: the
// start's mount set names it (vol-meta.json does not).
func TestVolResumePullTargetsLeaveExclusiveMountsAlone(t *testing.T) {
	volStashStart("sbx_resume_pull", []vold.VolMount{{MountID: "vm_git"}, {MountID: "vm_work", Exclusive: true}})
	defer volTakeStart("sbx_resume_pull")
	got := volResumePullTargets("sbx_resume_pull", []volMeta{
		{Mount: vold.VolMount{MountID: "vm_git"}},
		{Mount: vold.VolMount{MountID: "vm_work"}},
		{Mount: vold.VolMount{MountID: "vm_marked", Exclusive: true}},
	})
	if len(got) != 1 || got[0].Mount.MountID != "vm_git" {
		t.Fatalf("resume pull targets %v, want only vm_git", got)
	}
	// No start set known (another kind of resume): only what the meta says.
	if got := volResumePullTargets("sbx_unknown", []volMeta{{Mount: vold.VolMount{MountID: "vm_git"}}}); len(got) != 1 {
		t.Fatalf("resume pull targets without a start set %v, want vm_git", got)
	}
}

// The reports of a boot's mounts are independent, so they overlap: a boot with
// three mounts whose reports each take 80 ms waits ~80 ms for them, not 240,
// and still returns only after every report has landed.
func TestVolAfterBootReportsEveryMountAtOnce(t *testing.T) {
	g := withFakeBootGuest(t, nil)
	inner := volReportFn
	volReportFn = func(ctx context.Context, mountID string, r vold.MountReport) error {
		time.Sleep(80 * time.Millisecond)
		return inner(ctx, mountID, r)
	}
	stageBootDisks("sbx_par", "/a", "/b", "/c")
	t0 := time.Now()
	if refused := volAfterBoot(context.Background(), "sbx_par", volBootFailCreate); refused != nil {
		t.Fatalf("refused: %v", refused)
	}
	took := time.Since(t0)
	g.mu.Lock()
	n := len(g.reports)
	states := []string{g.reports["vm_a"].State, g.reports["vm_b"].State, g.reports["vm_c"].State}
	g.mu.Unlock()
	if n != 3 {
		t.Fatalf("got %d reports before volAfterBoot returned, want 3", n)
	}
	for _, s := range states {
		if s != "mounted" {
			t.Fatalf("report states %v, want all mounted", states)
		}
	}
	if took > 200*time.Millisecond {
		t.Fatalf("three 80 ms reports took %v: they ran one after another", took)
	}
}

// A memory resume's reports overlap the same way, and the resume returns only
// once every one has landed. Read-only mounts, so no guest thaw is needed.
func TestVolAfterRestoreReportsEveryMountAtOnce(t *testing.T) {
	nativeGuest(t)
	snap := t.TempDir()
	metas := []volMeta{
		{Mount: vold.VolMount{MountID: "vm_ra", Generation: 3}, ReadOnly: true, Serial: "s_a"},
		{Mount: vold.VolMount{MountID: "vm_rb", Generation: 5}, ReadOnly: true, Serial: "s_b"},
		{Mount: vold.VolMount{MountID: "vm_rc", Generation: 7}, ReadOnly: true, Serial: "s_c"},
	}
	b, _ := json.Marshal(metas)
	if err := os.WriteFile(filepath.Join(snap, volMetaFile), b, 0o644); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	got := map[string]vold.MountReport{}
	oldReport, oldPull := volReportFn, volPullAfterResumeFn
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		time.Sleep(80 * time.Millisecond)
		mu.Lock()
		got[mountID] = r
		mu.Unlock()
		return nil
	}
	// The pull to head runs after the resume returns; the test waits for it so
	// the seams are not restored under it.
	pulled := make(chan string, len(metas))
	volPullAfterResumeFn = func(_ context.Context, _, mountID string, _ *vold.CommitRef) (map[string]any, error) {
		pulled <- mountID
		return map[string]any{}, nil
	}
	t.Cleanup(func() { volReportFn, volPullAfterResumeFn = oldReport, oldPull })
	t0 := time.Now()
	volReportResumeWhileRestoring("sbx_restore_par", snap)
	volAfterRestore("sbx_restore_par", snap, true)
	took := time.Since(t0)
	for range metas {
		select {
		case <-pulled:
		case <-time.After(5 * time.Second):
			t.Fatal("pull after restore never ran")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 3 {
		t.Fatalf("got %d reports before volAfterRestore returned, want 3", len(got))
	}
	for _, m := range metas {
		r := got[m.Mount.MountID]
		if r.State != "mounted" || r.Generation != m.Mount.Generation || r.Serial != m.Serial {
			t.Fatalf("report for %s = %+v, want mounted at generation %d serial %s", m.Mount.MountID, r, m.Mount.Generation, m.Serial)
		}
	}
	if took > 200*time.Millisecond {
		t.Fatalf("three 80 ms reports took %v: they ran one after another", took)
	}
}

// A resume's mounted reports leave while the image restores: the first is
// under way before anything asks the guest, and the resume still waits for it.
func TestVolResumeReportsGoOutBesideTheRestore(t *testing.T) {
	nativeGuest(t)
	const sbx = "sbx_resume_early"
	snap := writeVolMetas(t, []volMeta{{Mount: vold.VolMount{MountID: "vm_early", Generation: 4}, ReadOnly: true, Serial: "s_e"}})
	started, release := make(chan vold.MountReport, 1), make(chan struct{})
	oldReport, oldPull := volReportFn, volPullAfterResumeFn
	volReportFn = func(_ context.Context, _ string, r vold.MountReport) error {
		started <- r
		<-release
		return nil
	}
	// The pull to head runs after the resume returns; the test waits for it so
	// the seams are not restored under it.
	pulled := make(chan struct{}, 1)
	volPullAfterResumeFn = func(context.Context, string, string, *vold.CommitRef) (map[string]any, error) {
		pulled <- struct{}{}
		return map[string]any{}, nil
	}
	t.Cleanup(func() { volReportFn, volPullAfterResumeFn = oldReport, oldPull })

	volReportResumeWhileRestoring(sbx, snap)
	select {
	case r := <-started:
		if r.State != "mounted" || r.Generation != 4 || r.Serial != "s_e" {
			t.Fatalf("report %+v, want mounted at the generation the image serves", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no report while the image restored")
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		volAfterRestore(sbx, snap, true)
	}()
	select {
	case <-done:
		t.Fatal("the resume returned before its report landed")
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the resume never returned")
	}
	select {
	case <-pulled:
	case <-time.After(5 * time.Second):
		t.Fatal("pull after restore never ran")
	}
}

// A mount whose report rides the completion is not sent on its own as well.
func TestVolResumeCarriedReportIsNotSentEarly(t *testing.T) {
	nativeGuest(t)
	const sbx = "sbx_resume_carry"
	snap := writeVolMetas(t, []volMeta{{Mount: vold.VolMount{MountID: "vm_c", Generation: 2}, ReadOnly: true, Serial: "s_c"}})
	sent := make(chan string, 1)
	oldReport, oldPull := volReportFn, volPullAfterResumeFn
	volReportFn = func(_ context.Context, id string, _ vold.MountReport) error {
		sent <- id
		return nil
	}
	volPullAfterResumeFn = func(context.Context, string, string, *vold.CommitRef) (map[string]any, error) {
		return map[string]any{}, nil
	}
	t.Cleanup(func() { volReportFn, volPullAfterResumeFn = oldReport, oldPull })
	take := volCarryReports(sbx)
	volStashStart(sbx, []vold.VolMount{{MountID: "vm_c", Generation: 2}})
	defer volTakeStart(sbx)

	volReportResumeWhileRestoring(sbx, snap)
	volAfterRestore(sbx, snap, true)
	select {
	case id := <-sent:
		t.Fatalf("%s was sent on its own", id)
	default:
	}
	set := take()
	if len(set.Reports) != 1 || set.Reports[0].MountID != "vm_c" || set.Reports[0].Generation != 2 {
		t.Fatalf("carried %+v, want vm_c at generation 2", set.Reports)
	}
	for _, fn := range set.After {
		fn()
	}
}

// A guest without the volume verbs refuses the boot, and every mount's
// failed report goes to the control plane at once: each report here waits
// until all of them are in flight, which one at a time never are.
func TestVolAfterBootRefusalReportsTogether(t *testing.T) {
	g := withFakeBootGuest(t, nil)
	volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) {
		return false, []string{}, nil
	}
	paths := []string{"/a", "/b", "/c", "/d"}
	var arrived sync.WaitGroup
	arrived.Add(len(paths))
	all := make(chan struct{})
	go func() { arrived.Wait(); close(all) }()
	inner := volReportFn
	volReportFn = func(ctx context.Context, mountID string, r vold.MountReport) error {
		arrived.Done()
		select {
		case <-all:
		case <-time.After(2 * time.Second):
			return errors.New("the other reports never arrived alongside this one")
		}
		return inner(ctx, mountID, r)
	}
	stageBootDisks("sbx_r", paths...)
	t0 := time.Now()
	refused := volAfterBoot(context.Background(), "sbx_r", volBootFailCreate)
	t.Logf("%d refusal reports in %s", len(paths), time.Since(t0).Round(time.Millisecond))
	if refused == nil || refused.Code != volTemplateLacksSupport {
		t.Fatalf("refused = %+v, want %s", refused, volTemplateLacksSupport)
	}
	for _, p := range paths {
		if r := g.reports["vm_"+p[1:]]; r.State != "failed" || r.Code != volTemplateLacksSupport {
			t.Fatalf("report %s = %+v, want failed %s", p, r, volTemplateLacksSupport)
		}
	}
}

// A refused boot of 4 mounts with 50 ms per report, about what a prod
// report took (vol_attach.go volReports): the time the boot waits for its
// reports.
func BenchmarkVolAfterBootRefusal4x50ms(b *testing.B) {
	withFakeBootGuest(b, nil)
	volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) {
		return false, []string{}, nil
	}
	inner := volReportFn
	volReportFn = func(ctx context.Context, mountID string, r vold.MountReport) error {
		time.Sleep(50 * time.Millisecond)
		return inner(ctx, mountID, r)
	}
	for range b.N {
		stageBootDisks("sbx_bench", "/a", "/b", "/c", "/d")
		if refused := volAfterBoot(context.Background(), "sbx_bench", volBootFailCreate); refused == nil {
			b.Fatal("the boot was not refused")
		}
	}
}
