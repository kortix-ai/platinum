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

// fakeOpenDaemon serves the volume daemon's open and close over a unix
// socket: every open takes delay, an open of a mount in failing is refused,
// and every close is recorded.
// closedList is what a fake daemon closed.
type closedList struct {
	mu  *sync.Mutex
	ids *[]string
}

func (c *closedList) String() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(*c.ids, " ")
}

func fakeOpenDaemon(t *testing.T, delay time.Duration, failing string) *closedList {
	t.Helper()
	root, err := os.MkdirTemp("", "ptvb")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	prevRoot := dataRoot
	dataRoot = root
	sock := filepath.Join(root, "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	closed := []string{}
	// published: the mounts an open finished, as the daemon lists them (an
	// open its caller gave up on included).
	published := map[string]vold.MountInfo{}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/open":
			var spec vold.MountSpec
			_ = json.NewDecoder(r.Body).Decode(&spec)
			time.Sleep(delay)
			if spec.MountID == failing {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "refused", "code": "volume_gone"})
				return
			}
			var mi vold.MountInfo
			mi.MountID, mi.Generation, mi.SandboxID = spec.MountID, spec.Generation, spec.SandboxID
			mi.Device = vold.Device{Serial: "s_" + spec.MountID, CHID: "d_" + spec.MountID}
			mu.Lock()
			published[spec.MountID] = mi
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(mi)
		case r.URL.Path == "/v1/mounts":
			out := []vold.MountInfo{}
			mu.Lock()
			for _, mi := range published {
				if mi.SandboxID == r.URL.Query().Get("sandbox") {
					out = append(out, mi)
				}
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(out)
		case strings.HasSuffix(r.URL.Path, "/close"):
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/mounts/"), "/close")
			mu.Lock()
			closed = append(closed, id)
			delete(published, id)
			mu.Unlock()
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
		_ = srv.Close()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		dataRoot = prevRoot
	})
	return &closedList{mu: &mu, ids: &closed}
}

func bootMounts(ids ...string) []vold.VolMount {
	out := make([]vold.VolMount, 0, len(ids))
	for _, id := range ids {
		out = append(out, vold.VolMount{MountID: id, MountPath: "/" + id, Generation: 1, Root: id == "vm_root"})
	}
	if out[0].Root {
		out[0].MountPath = "/"
	}
	return out
}

// A boot's devices open at once: three opens of 80 ms each take ~80 ms, not
// 240, and the disks keep the order the mounts were given in.
func TestVolPrepareBootOpensEveryMountAtOnce(t *testing.T) {
	fakeOpenDaemon(t, 80*time.Millisecond, "")
	const sbx = "sbx_openpar"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	t0 := time.Now()
	if err := volPrepareBoot(context.Background(), sbx, bootMounts("vm_root", "vm_a", "vm_b")); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(t0); took > 200*time.Millisecond {
		t.Fatalf("three 80 ms opens took %v: they ran one after another", took)
	}
	volBootMu.Lock()
	disks := volBootDisks[sbx]
	volBootMu.Unlock()
	var got []string
	for _, d := range disks {
		got = append(got, d.Mount.MountID+"="+d.Device.Serial)
	}
	if want := "vm_root=s_vm_root vm_a=s_vm_a vm_b=s_vm_b"; strings.Join(got, " ") != want {
		t.Fatalf("disks %v, want %s", got, want)
	}
}

// A boot's opens are bounded: a daemon that never answers an open fails the
// boot within volPrepareBootMax instead of holding the start for good.
func TestVolPrepareBootIsBounded(t *testing.T) {
	prev := volPrepareBootMax
	volPrepareBootMax = 300 * time.Millisecond
	t.Cleanup(func() { volPrepareBootMax = prev })
	fakeOpenDaemon(t, 5*time.Second, "")
	const sbx = "sbx_openbound"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	t0 := time.Now()
	err := volPrepareBoot(context.Background(), sbx, bootMounts("vm_root", "vm_a"))
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the open's deadline", err)
	}
	if took := time.Since(t0); took > 3*time.Second {
		t.Fatalf("an unanswered open held the boot for %v", took)
	}
}

// The reopen of an unflushed generation is not held to volPrepareBootMax:
// the daemon waits out the commit in flight on it first, which for a large
// volume runs far longer, and the boot waits with it.
func TestVolPrepareBootWaitsOutAReopen(t *testing.T) {
	prev := volPrepareBootMax
	volPrepareBootMax = 100 * time.Millisecond
	t.Cleanup(func() { volPrepareBootMax = prev })
	fakeOpenDaemon(t, 500*time.Millisecond, "")
	const sbx = "sbx_reopenwait"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	ms := bootMounts("vm_root")
	ms[0].Reopen = true
	if err := volPrepareBoot(context.Background(), sbx, ms); err != nil {
		t.Fatalf("a reopen slower than volPrepareBootMax failed the boot: %v", err)
	}
}

// One refused open fails the boot, names that mount, and closes every
// device that did open: none of them is ever attached.
func TestVolPrepareBootClosesWhatOpenedWhenOneOpenFails(t *testing.T) {
	closed := fakeOpenDaemon(t, 10*time.Millisecond, "vm_a")
	const sbx = "sbx_openfail"
	t.Cleanup(func() { volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	err := volPrepareBoot(context.Background(), sbx, bootMounts("vm_root", "vm_a", "vm_b"))
	if err == nil || !strings.Contains(err.Error(), "vm_a") {
		t.Fatalf("err = %v, want the refusal of vm_a", err)
	}
	got := closed.String()
	if !strings.Contains(got, "vm_root") || !strings.Contains(got, "vm_b") || strings.Contains(got, "vm_a") {
		t.Fatalf("closed %q, want vm_root and vm_b only", got)
	}
	volBootMu.Lock()
	_, staged := volBootDisks[sbx]
	volBootMu.Unlock()
	if staged {
		t.Fatal("a failed prepare staged disks for the boot")
	}
}

// The guest mounts of a boot overlap: three mounts of 80 ms each take ~80 ms,
// and the first failing mount (in the boot's order) is still the one the
// refusal names.
func TestVolAfterBootMountsEveryVolumeAtOnce(t *testing.T) {
	t.Run("mounts overlap", func(t *testing.T) {
		withFakeBootGuest(t, nil)
		inner := volGuestMountFn
		volGuestMountFn = func(ctx context.Context, sbx string, req vold.GuestMountReq) (string, error) {
			time.Sleep(80 * time.Millisecond)
			return inner(ctx, sbx, req)
		}
		stageBootDisks("sbx_mountpar", "/a", "/b", "/c")
		t0 := time.Now()
		if refused := volAfterBoot(context.Background(), "sbx_mountpar", volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		if took := time.Since(t0); took > 200*time.Millisecond {
			t.Fatalf("three 80 ms guest mounts took %v: they ran one after another", took)
		}
	})
	t.Run("a guest served through exec mounts one at a time", func(t *testing.T) {
		withFakeBootGuest(t, nil)
		volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) {
			return true, withExecCaps(nil), nil
		}
		var mu sync.Mutex
		inFlight, most := 0, 0
		inner := volGuestMountFn
		volGuestMountFn = func(ctx context.Context, sbx string, req vold.GuestMountReq) (string, error) {
			mu.Lock()
			inFlight++
			most = max(most, inFlight)
			mu.Unlock()
			time.Sleep(20 * time.Millisecond)
			mu.Lock()
			inFlight--
			mu.Unlock()
			return inner(ctx, sbx, req)
		}
		stageBootDisks("sbx_mountexec", "/a", "/b", "/c")
		if refused := volAfterBoot(context.Background(), "sbx_mountexec", volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		if most != 1 {
			t.Fatalf("%d exec-served guest mounts ran at once, want 1", most)
		}
	})
	t.Run("the first failure in order names the refusal", func(t *testing.T) {
		inUse := &vold.CodedError{Code: "mount_path_in_use", Msg: "in use"}
		bad := &vold.CodedError{Code: "mount_failed", Msg: "bad"}
		g := withFakeBootGuest(t, map[string][]error{"/b": {inUse}, "/c": {bad}})
		stageBootDisks("sbx_mountorder", "/a", "/b", "/c")
		refused := volAfterBoot(context.Background(), "sbx_mountorder", volBootFailCreate)
		if refused == nil || refused.Code != "mount_path_in_use" {
			t.Fatalf("refused = %+v, want mount_path_in_use (the first failing mount)", refused)
		}
		refused.closeDisks(nil)
		for _, id := range []string{"vm_a", "vm_b", "vm_c"} {
			if r := g.reports[id]; r.State != "failed" {
				t.Fatalf("report %s = %+v, want failed", id, r)
			}
		}
	})
}

// stageRootBoot stages a root disk and one volume for a boot.
func stageRootBoot(sandboxID string) {
	volBootMu.Lock()
	volBootDisks[sandboxID] = []volBootDisk{
		{Mount: vold.VolMount{MountID: "vm_root", MountPath: "/", Root: true, Generation: 2, Commit: vold.CommitRef{CommitID: "vc_r"}},
			Device: vold.Device{Serial: "ptvolr", CHID: "dr"}},
		{Mount: vold.VolMount{MountID: "vm_d", MountPath: "/d", Generation: 1, Commit: vold.CommitRef{CommitID: "vc_d"}},
			Device: vold.Device{Serial: "ptvold", CHID: "dd"}},
	}
	volBootMu.Unlock()
}

// The root disk is reported mounted while the guest boots, once, and the
// boot's own reports follow it: a boot that comes up does not report the root
// again, and one refused after the root report ends the root's row in its
// fail state, sent after the root report has landed.
func TestVolRootReportedWhileTheGuestBoots(t *testing.T) {
	t.Run("reported during the boot, not again after it", func(t *testing.T) {
		g := withFakeBootGuest(t, nil)
		var mu sync.Mutex
		count := map[string]int{}
		inner := volReportFn
		volReportFn = func(ctx context.Context, id string, r vold.MountReport) error {
			mu.Lock()
			count[id]++
			mu.Unlock()
			return inner(ctx, id, r)
		}
		stageRootBoot("sbx_rootearly")
		volReportRootWhileBooting("sbx_rootearly")
		volReportRootWhileBooting("sbx_rootearly") // a relaunch of the same boot sends nothing more
		deadline := time.Now().Add(2 * time.Second)
		for {
			g.mu.Lock()
			r, ok := g.reports["vm_root"]
			g.mu.Unlock()
			if ok {
				if r.State != "mounted" || r.Generation != 2 || r.MountedCommitID != "vc_r" || r.Serial != "ptvolr" {
					t.Fatalf("root report = %+v", r)
				}
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("the root was not reported while the guest booted")
			}
			time.Sleep(5 * time.Millisecond)
		}
		if refused := volAfterBoot(context.Background(), "sbx_rootearly", volBootFailCreate); refused != nil {
			t.Fatalf("refused: %v", refused)
		}
		mu.Lock()
		defer mu.Unlock()
		if count["vm_root"] != 1 || count["vm_d"] != 1 {
			t.Fatalf("reports %v, want the root once and the volume once", count)
		}
	})

	t.Run("a refusal is the last word", func(t *testing.T) {
		ebad := errors.New("guest vol_mount: mount_failed bad message")
		g := withFakeBootGuest(t, map[string][]error{"/d": {ebad, ebad, ebad}})
		var mu sync.Mutex
		var order []string
		inner := volReportFn
		volReportFn = func(ctx context.Context, id string, r vold.MountReport) error {
			if r.State == "mounted" {
				time.Sleep(50 * time.Millisecond) // the early report is still in flight when the boot fails
			}
			mu.Lock()
			order = append(order, id+":"+r.State)
			mu.Unlock()
			return inner(ctx, id, r)
		}
		stageRootBoot("sbx_rootrefused")
		volReportRootWhileBooting("sbx_rootrefused")
		refused := volAfterBoot(context.Background(), "sbx_rootrefused", volBootFailCreate)
		if refused == nil || !refused.mountFailed {
			t.Fatalf("refused = %+v, want a mount failure", refused)
		}
		refused.closeDisks(nil)
		mu.Lock()
		defer mu.Unlock()
		if len(order) == 0 || order[0] != "vm_root:mounted" {
			t.Fatalf("reports %v, want the early root report first", order)
		}
		if r := g.reports["vm_root"]; r.State != "failed" {
			t.Fatalf("root ends %+v, want failed", r)
		}
	})

	t.Run("a boot that fails waits for it", func(t *testing.T) {
		withFakeBootGuest(t, nil)
		landed := make(chan struct{})
		inner := volReportFn
		volReportFn = func(ctx context.Context, id string, r vold.MountReport) error {
			time.Sleep(50 * time.Millisecond)
			defer close(landed)
			return inner(ctx, id, r)
		}
		volBootMu.Lock()
		volBootDisks["sbx_rootabort"] = []volBootDisk{{Mount: vold.VolMount{MountID: "vm_root", MountPath: "/", Root: true, Generation: 1}}}
		volBootMu.Unlock()
		volReportRootWhileBooting("sbx_rootabort")
		volAbortBoot("sbx_rootabort")
		select {
		case <-landed:
		default:
			t.Fatal("volAbortBoot returned before the root report landed: the failure could be overwritten by it")
		}
	})
}

// A boot's reopen ends a margin before its command's reaper deadline, sized
// by the command (a create waits far longer than a restore), and falls back
// to the shortest such command's when it carries none.
func TestVolReopenDeadlineFollowsTheCommand(t *testing.T) {
	now := time.Now()
	for _, c := range []struct {
		op   string
		visS int64
		want time.Duration
	}{
		{"sandbox.restore", 900, 13 * time.Minute},
		{"sandbox.create", 2400, 38 * time.Minute},
		{"sandbox.restore_from_backup", 1800, 28 * time.Minute},
	} {
		v := c.visS
		ctx := withVolCmdDeadline(context.Background(), hostCommand{Op: c.op, VisibilityTimeoutS: &v, receivedAt: now})
		if got := volBootOpenDeadline(ctx, now, true).Sub(now); got != c.want {
			t.Errorf("%s: reopen bound %s, want %s", c.op, got, c.want)
		}
	}
	// Measured from receipt: time already spent comes off it.
	v := int64(900)
	ctx := withVolCmdDeadline(context.Background(), hostCommand{VisibilityTimeoutS: &v, receivedAt: now.Add(-5 * time.Minute)})
	if got := volBootOpenDeadline(ctx, now, true).Sub(now); got != 8*time.Minute {
		t.Errorf("after 5 min: %s, want 8m", got)
	}
	for _, c := range []hostCommand{{}, {VisibilityTimeoutS: &v}} {
		if got := volBootOpenDeadline(withVolCmdDeadline(context.Background(), c), now, true).Sub(now); got != volReopenBootMax {
			t.Errorf("no deadline (%+v): %s, want %s", c, got, volReopenBootMax)
		}
	}
}

// Every boot open is bounded by its command, not by volPrepareBootMax: a root
// disk's open slowed by a throttled object store, under a command with time
// left, boots instead of failing the start.
func TestVolPrepareBootOpenFollowsItsCommand(t *testing.T) {
	prev := volPrepareBootMax
	volPrepareBootMax = 100 * time.Millisecond
	t.Cleanup(func() { volPrepareBootMax = prev })
	fakeOpenDaemon(t, 500*time.Millisecond, "")
	const sbx = "sbx_opencmd"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	v := int64(2400)
	ctx := withVolCmdDeadline(context.Background(), hostCommand{Op: "sandbox.create", VisibilityTimeoutS: &v, receivedAt: time.Now()})
	if err := volPrepareBoot(ctx, sbx, bootMounts("vm_root")); err != nil {
		t.Fatalf("a root open slower than volPrepareBootMax failed a create with time left: %v", err)
	}

	now := time.Now()
	if got := volBootOpenDeadline(ctx, now, false).Sub(now); got < 37*time.Minute || got > 38*time.Minute {
		t.Errorf("a create's open bound %s, want ~38m", got)
	}
	if got := volBootOpenDeadline(context.Background(), now, false).Sub(now); got != volPrepareBootMax {
		t.Errorf("no command deadline: %s, want %s", got, volPrepareBootMax)
	}
}

// A command whose budget is already spent still tries its opens once, within
// volBootOpenMin, instead of failing them before they are sent: a reopen
// included.
func TestVolPrepareBootSpentBudgetTriesOnce(t *testing.T) {
	prevMin := volBootOpenMin
	volBootOpenMin = 2 * time.Second
	t.Cleanup(func() { volBootOpenMin = prevMin })
	fakeOpenDaemon(t, 200*time.Millisecond, "")
	const sbx = "sbx_openspent"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	v := int64(900)
	now := time.Now()
	ctx := withVolCmdDeadline(context.Background(), hostCommand{Op: "sandbox.create", VisibilityTimeoutS: &v, receivedAt: now.Add(-time.Hour)})
	for _, reopen := range []bool{false, true} {
		if got := volBootOpenDeadline(ctx, now, reopen).Sub(now); got != volBootOpenMin {
			t.Errorf("reopen=%v: a spent budget bound %s, want %s", reopen, got, volBootOpenMin)
		}
	}
	ms := bootMounts("vm_root", "vm_a")
	ms[0].Reopen = true
	if err := volPrepareBoot(ctx, sbx, ms); err != nil {
		t.Fatalf("a command past its budget failed its opens without trying them: %v", err)
	}
}

// A fresh open the boot gave up on, published by the daemon after, is closed
// when nothing attaches it; a later boot of the sandbox keeps it (it may
// attach it).
func TestVolLateBootOpenIsClosed(t *testing.T) {
	prev, prevPoll, prevWatch := volPrepareBootMax, volLateOpenPoll, volLateOpenWatch
	volPrepareBootMax, volLateOpenPoll, volLateOpenWatch = 100*time.Millisecond, 20*time.Millisecond, 5*time.Second
	t.Cleanup(func() { volPrepareBootMax, volLateOpenPoll, volLateOpenWatch = prev, prevPoll, prevWatch })
	closed := fakeOpenDaemon(t, 400*time.Millisecond, "")
	const sbx = "sbx_openlate"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	if err := volPrepareBoot(context.Background(), sbx, bootMounts("vm_root")); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the open's deadline", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(closed.String(), "vm_root") {
		if time.Now().After(deadline) {
			t.Fatal("the mount the daemon published after its boot gave up was never closed")
		}
		time.Sleep(20 * time.Millisecond)
	}

	// A boot that follows takes the watch over: what it opens stays open.
	const sbx2 = "sbx_openlate2"
	t.Cleanup(func() { volAbortBoot(sbx2); volStopHelperListener(sbx2); volShareDropSandbox(sbx2) })
	if err := volPrepareBoot(context.Background(), sbx2, bootMounts("vm_b")); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the open's deadline", err)
	}
	volPrepareBootMax = time.Second
	if err := volPrepareBoot(context.Background(), sbx2, bootMounts("vm_b")); err != nil {
		t.Fatalf("retry: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	if strings.Contains(closed.String(), "vm_b") {
		t.Fatalf("a late open a later boot attached was closed: %s", closed.String())
	}
}
