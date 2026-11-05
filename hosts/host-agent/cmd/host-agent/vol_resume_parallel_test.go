package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"golang.org/x/sys/unix"
)

// A resume with several volumes asks the guest about all of them at once: the
// mount check of the first cannot finish until the second has been asked too.
func TestMountCheckAfterRestoreRunsTogether(t *testing.T) {
	nativeGuest(t)
	var mu sync.Mutex
	inFlight := 0
	both := make(chan struct{})
	old := volGuestMountFn
	t.Cleanup(func() { volGuestMountFn = old })
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		mu.Lock()
		inFlight++
		if inFlight == 2 {
			close(both)
		}
		mu.Unlock()
		select {
		case <-both:
			return "/dev/vdb", nil
		case <-time.After(5 * time.Second):
			return "", errors.New("the second mount was never asked while the first waited")
		}
	}
	snap := writeVolMetas(t, []volMeta{meta("a", "/a"), meta("b", "/b")})
	if err := volEnsureMountedAfterRestore("sbx_par", snap, true); err != nil {
		t.Fatal(err)
	}
}

// The first failing mount in the image's order is the one reported.
func TestMountCheckAfterRestoreReportsFirstFailureInOrder(t *testing.T) {
	nativeGuest(t)
	old := volGuestMountFn
	t.Cleanup(func() { volGuestMountFn = old })
	oldDelays := volMountRetryDelays
	volMountRetryDelays = nil
	t.Cleanup(func() { volMountRetryDelays = oldDelays })
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		if req.Serial == "a" {
			time.Sleep(50 * time.Millisecond)
		}
		return "", errors.New("no such disk " + req.Serial)
	}
	snap := writeVolMetas(t, []volMeta{meta("a", "/a"), meta("b", "/b")})
	err := volEnsureMountedAfterRestore("sbx_par", snap, true)
	var ce *vold.CodedError
	if !errors.As(err, &ce) || ce.Msg == "" || !strings.Contains(ce.Msg, "/a") {
		t.Fatalf("err = %v, want the failure of /a", err)
	}
}

// nativeGuest makes the caps probe answer as a guest whose agent has the
// volume verbs itself.
func nativeGuest(t *testing.T) {
	t.Helper()
	old := volGuestSupportFn
	t.Cleanup(func() { volGuestSupportFn = old })
	volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) {
		return true, []string{vold.GuestCap}, nil
	}
	oldCaps := volResumeCapsFn
	t.Cleanup(func() { volResumeCapsFn = oldCaps })
	volResumeCapsFn = func(context.Context, string) ([]string, error) { return []string{vold.GuestCap}, nil }
}

// overlapTracker records the most calls in flight at once and the order they began.
type overlapTracker struct {
	mu       sync.Mutex
	now, max int
	order    []string
}

func (o *overlapTracker) enter(id string) func() {
	o.mu.Lock()
	o.now++
	o.max = max(o.max, o.now)
	o.order = append(o.order, id)
	o.mu.Unlock()
	time.Sleep(20 * time.Millisecond)
	return func() { o.mu.Lock(); o.now--; o.mu.Unlock() }
}

// A guest served through exec stages the host's agent at one path in the
// guest, so a resume with several volumes asks it about them one at a time:
// for the pre-thaw, the mount check and the thaw alike.
func TestResumeWithExecGuestNeverOverlaps(t *testing.T) {
	for _, tc := range []struct {
		name string
		caps func(context.Context, string) ([]string, error)
	}{
		{"exec cap", func(context.Context, string) ([]string, error) {
			return []string{vold.GuestCap, volExecCap}, nil
		}},
		{"probe fails", func(context.Context, string) ([]string, error) {
			return nil, errors.New("no answer")
		}},
		{"no volume verbs", func(context.Context, string) ([]string, error) {
			return []string{"upgrade"}, nil
		}},
		{"unknown caps", func(context.Context, string) ([]string, error) {
			return nil, nil
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldC, oldM, oldT := volResumeCapsFn, volGuestMountFn, volPreThawFn
			t.Cleanup(func() { volResumeCapsFn, volGuestMountFn, volPreThawFn = oldC, oldM, oldT })
			volResumeCapsFn = tc.caps
			var tr overlapTracker
			volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
				defer tr.enter("mount " + req.Serial)()
				return "/dev/vdb", nil
			}
			volPreThawFn = func(_ context.Context, _ string, serial string) error {
				defer tr.enter("thaw " + serial)()
				return nil
			}
			snap := writeVolMetas(t, []volMeta{meta("a", "/a"), meta("b", "/b"), meta("c", "/c")})
			together := volResumeTogether("sbx_exec", volReadMetas(snap))
			if together {
				t.Fatal("a guest not known to carry the volume verbs itself must be served one at a time")
			}
			volThawBeforeMountCheck("sbx_exec", snap, together)
			if err := volEnsureMountedAfterRestore("sbx_exec", snap, together); err != nil {
				t.Fatal(err)
			}
			if tr.max != 1 {
				t.Fatalf("%d calls were in flight at once on an exec-served guest, want 1; order %v", tr.max, tr.order)
			}
			want := []string{"thaw a", "thaw b", "thaw c", "mount a", "mount b", "mount c"}
			if !slices.Equal(tr.order, want) {
				t.Fatalf("order %v, want %v", tr.order, want)
			}
		})
	}
}

// The resume's probe only reads the guest's caps: it never runs the upgrade or
// swap ensureGuestAgent may (the root disk is still frozen, and a wake must
// not pay for a move), and it asks once however many volumes there are.
func TestResumeProbeIsReadOnlyAndOnce(t *testing.T) {
	oldC, oldS, oldMove, oldProbe := volResumeCapsFn, volGuestSupportFn, ensureGuestMove, ensureGuestProbe
	t.Cleanup(func() {
		volResumeCapsFn, volGuestSupportFn, ensureGuestMove, ensureGuestProbe = oldC, oldS, oldMove, oldProbe
	})
	var asked atomic.Int32
	volResumeCapsFn = func(context.Context, string) ([]string, error) {
		asked.Add(1)
		return []string{}, nil // an agent too old for the volume verbs
	}
	volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) {
		t.Error("the resume ran the probe that may swap the guest's agent")
		return false, nil, nil
	}
	ensureGuestProbe = func(context.Context, string) (bool, []string, error) {
		t.Error("the resume reached ensureGuestAgent")
		return false, nil, nil
	}
	ensureGuestMove = func(context.Context, string, time.Duration, bool, bool) (bool, []string, error) {
		t.Error("the resume moved the guest's agent")
		return false, nil, nil
	}
	oldM, oldT := volGuestMountFn, volPreThawFn
	t.Cleanup(func() { volGuestMountFn, volPreThawFn = oldM, oldT })
	volGuestMountFn = func(context.Context, string, vold.GuestMountReq) (string, error) { return "/dev/vdb", nil }
	volPreThawFn = func(context.Context, string, string) error { return nil }
	snap := writeVolMetas(t, []volMeta{meta("a", "/a"), meta("b", "/b")})
	together := volResumeTogether("sbx_ro", volReadMetas(snap))
	volThawBeforeMountCheck("sbx_ro", snap, together)
	if err := volEnsureMountedAfterRestore("sbx_ro", snap, together); err != nil {
		t.Fatal(err)
	}
	if together || asked.Load() != 1 {
		t.Fatalf("together=%v, probes=%d, want serial and one probe", together, asked.Load())
	}
}

// Two volumes at one path are nested for ordering: the later mount would hide
// the earlier one if they were asked at once.
func TestResumeSamePathVolumesAreNotTogether(t *testing.T) {
	nativeGuest(t)
	if volResumeTogether("sbx_same", []volMeta{meta("a", "/data"), meta("b", "/data/")}) {
		t.Fatal("two volumes at one path were asked together")
	}
	if !volResumeTogether("sbx_same", []volMeta{meta("a", "/data"), meta("b", "/database")}) {
		t.Fatal("siblings sharing a name prefix should go together")
	}
}

// A volume mounted inside another is mounted after it, in the image's order:
// mounted first it would sit under the outer mount, hidden, and the guest's
// writes would land in the wrong volume.
func TestResumeMountsNestedVolumesParentFirst(t *testing.T) {
	nativeGuest(t)
	oldM := volGuestMountFn
	t.Cleanup(func() { volGuestMountFn = oldM })
	var tr overlapTracker
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		defer tr.enter(req.MountPath)()
		return "/dev/vdb", nil
	}
	snap := writeVolMetas(t, []volMeta{meta("a", "/work"), meta("b", "/work/data"), meta("c", "/other")})
	if err := volEnsureMountedAfterRestore("sbx_nest", snap, volResumeTogether("sbx_nest", volReadMetas(snap))); err != nil {
		t.Fatal(err)
	}
	if tr.max != 1 || !slices.Equal(tr.order, []string{"/work", "/work/data", "/other"}) {
		t.Fatalf("order %v (max in flight %d), want /work, /work/data, /other one at a time", tr.order, tr.max)
	}
}

// Independent volumes on a native guest still go together, and the root disk's
// meta is not counted as a volume that everything nests under.
func TestResumeIndependentVolumesGoTogetherBesideRoot(t *testing.T) {
	nativeGuest(t)
	root := meta("r", "/")
	root.Mount.Root = true
	metas := []volMeta{root, meta("a", "/a"), meta("b", "/b")}
	if !volResumeTogether("sbx_ok", metas) {
		t.Fatal("two independent volumes on a native guest should be asked together")
	}
	if volResumeTogether("sbx_ok", metas[:2]) {
		t.Fatal("one volume has nothing to overlap with")
	}
}

// resumeFakeVold serves open and close on a unix socket: mount ids in cold answer
// not_restorable, in fail answer an error, and every open and close is recorded.
type resumeFakeVold struct {
	mu      sync.Mutex
	opens   []string
	closes  []string
	cold    map[string]bool
	fail    map[string]bool
	opening atomic.Int32
}

func startResumeFakeVold(t *testing.T, node string, fv *resumeFakeVold) {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Stat(node, &st); err != nil {
		t.Fatal(err)
	}
	dev := vold.Device{NodePath: node, Major: unix.Major(uint64(st.Rdev)), Minor: unix.Minor(uint64(st.Rdev))}
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/open", func(w http.ResponseWriter, r *http.Request) {
		var spec vold.MountSpec
		_ = json.NewDecoder(r.Body).Decode(&spec)
		fv.mu.Lock()
		fv.opens = append(fv.opens, spec.MountID)
		fv.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case fv.cold[spec.MountID]:
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "changed", "code": vold.ErrNotRestorable.Code})
		case fv.fail[spec.MountID]:
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "boom", "code": "commit_failed"})
		default:
			mi := vold.MountInfo{}
			mi.Device = dev
			_ = json.NewEncoder(w).Encode(mi)
		}
	})
	mux.HandleFunc("POST /v1/mounts/{id}/close", func(w http.ResponseWriter, r *http.Request) {
		fv.mu.Lock()
		fv.closes = append(fv.closes, r.PathValue("id"))
		fv.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	volClientMu.Lock()
	old := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	t.Cleanup(func() {
		srv.Close()
		volClientMu.Lock()
		volClientV = old
		volClientMu.Unlock()
	})
}

func anyBlockNode(t *testing.T) string {
	t.Helper()
	for _, g := range []string{"/dev/loop[0-9]*", "/dev/sd[a-z]", "/dev/vd[a-z]", "/dev/nvme[0-9]n[0-9]"} {
		ms, _ := filepath.Glob(g)
		for _, p := range ms {
			if fi, err := os.Stat(p); err == nil && fi.Mode()&os.ModeDevice != 0 && fi.Mode()&os.ModeCharDevice == 0 {
				return p
			}
		}
	}
	t.Skip("no block device node to stand in for a volume's")
	return ""
}

func restoreMetas(ids ...string) []volMeta {
	var ms []volMeta
	for _, id := range ids {
		m := meta(id, "/"+id)
		m.Mount.MountID = id
		m.Portable = true
		ms = append(ms, m)
	}
	return ms
}

// A mount that comes back cold sends the start to a cold boot, and the mounts
// that had already reopened go back. A first mount that is cold opens nothing
// else; a later one closes the others (never itself, which never opened).
func TestPrepareForRestoreColdDecisionClosesWhatOpened(t *testing.T) {
	node := anyBlockNode(t)
	for _, tc := range []struct {
		name      string
		cold      string
		wantOpens []string
		wantClose []string
	}{
		{"first cold opens nothing else", "m1", []string{"m1"}, nil},
		{"middle cold closes the others", "m2", []string{"m1", "m2", "m3"}, []string{"m1", "m3"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fv := &resumeFakeVold{cold: map[string]bool{tc.cold: true}}
			startResumeFakeVold(t, node, fv)
			snap := writeVolMetas(t, restoreMetas("m1", "m2", "m3"))
			cold, why := volPrepareForRestore(context.Background(), "sbx_prep", snap)
			if !cold || why == "" {
				t.Fatalf("cold=%v why=%q, want a cold boot with a reason", cold, why)
			}
			fv.mu.Lock()
			defer fv.mu.Unlock()
			o, c := slices.Clone(fv.opens), slices.Clone(fv.closes)
			slices.Sort(o)
			slices.Sort(c)
			if !slices.Equal(o, tc.wantOpens) || !slices.Equal(c, tc.wantClose) {
				t.Fatalf("opens %v closes %v, want %v and %v", o, c, tc.wantOpens, tc.wantClose)
			}
		})
	}
}

// A hard error on one mount sends the start to a cold boot naming it, and the
// others that reopened go back.
func TestPrepareForRestoreErrorClosesWhatOpened(t *testing.T) {
	prev := volReopenRetryDelay
	volReopenRetryDelay = 10 * time.Millisecond
	t.Cleanup(func() { volReopenRetryDelay = prev })
	node := anyBlockNode(t)
	fv := &resumeFakeVold{fail: map[string]bool{"m2": true}}
	startResumeFakeVold(t, node, fv)
	snap := writeVolMetas(t, restoreMetas("m1", "m2", "m3"))
	cold, why := volPrepareForRestore(context.Background(), "sbx_prep", snap)
	if !cold || !strings.Contains(why, "m2") {
		t.Fatalf("cold=%v why=%q, want a cold boot naming m2", cold, why)
	}
	fv.mu.Lock()
	defer fv.mu.Unlock()
	c := slices.Clone(fv.closes)
	slices.Sort(c)
	if !slices.Equal(c, []string{"m1", "m3"}) {
		t.Fatalf("closed %v, want m1 and m3", c)
	}
}
