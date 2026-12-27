package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// swapGuest answers swap_files with answer, one line per file, and stages
// files as a guest does.
func swapGuest(t *testing.T, sandboxID string, answer func(files []volSwapReq) []string) {
	volExecGuest(t, sandboxID, func(op string, req map[string]json.RawMessage, c net.Conn) {
		switch op {
		case "agent_info":
			_ = writeJSON(c, volGuestResp{OK: true, Caps: []string{vold.GuestCap, volGuestStageCap, volGuestSwapCap}})
		case "stage_files":
			var files []volStageFileReq
			_ = json.Unmarshal(req["files"], &files)
			for _, f := range files {
				b := make([]byte, f.Size)
				_, _ = io.ReadFull(c, b)
				_ = os.WriteFile(f.Path, b, 0o644)
				_ = os.Chtimes(f.Path, time.Unix(0, f.MtimeNs), time.Unix(0, f.MtimeNs))
			}
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: make([]string, len(files))})
		case "swap_files":
			var files []volSwapReq
			_ = json.Unmarshal(req["swaps"], &files)
			var label string
			if _ = json.Unmarshal(req["label"], &label); !strings.HasPrefix(label, "conflict 20") {
				t.Errorf("label %q", label)
			}
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: answer(files)})
		default:
			t.Errorf("asked %s", op)
			_ = writeJSON(c, volGuestFileResp{Error: "unknown op: " + op})
		}
	})
}

func swapStamp(t *testing.T, p string) *volSwapStamp {
	t.Helper()
	var st syscall.Stat_t
	if err := syscall.Lstat(p, &st); err != nil {
		t.Fatal(err)
	}
	return &volSwapStamp{Size: st.Size, Ino: st.Ino, MtimeNs: st.Mtim.Nano(), CtimeNs: st.Ctim.Nano()}
}

// With an agent that has swap_files, a chunk's renames and a batch of
// removals go through it: no script compares in one process and acts in the
// next. Each file is named with the version the sync decided on and the copy
// it staged, as the kernel has them.
func TestVolSwapFilesReplacesTheScripts(t *testing.T) {
	root := t.TempDir()
	expect := func(n string) string {
		if err := os.WriteFile(filepath.Join(root, n), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
		return volParseLocal(volGuardSh(t, volStatAllScript, filepath.Join(root, n))).guard()
	}
	t.Cleanup(func() { volSyncedForget("vm_swap") })
	var got []volSwapReq
	var answers []string
	swapGuest(t, "sbx_swap", func(files []volSwapReq) []string { got = files; return answers })
	g := volGuestFS{sandboxID: "sbx_swap", mountID: "vm_swap", root: root, swap: true}

	const id = "4|7|regular file|1970-01-01 00:00:05.000000000 +0000"
	staged := &volSwapStamp{Size: 4, Ino: 7, MtimeNs: 5_000_000_000}
	ops := []volChunkOp{
		{path: root + "/in place", tmp: root + "/.pt-repl.sync1.tmp", id: id, expect: expect("in place")},
		{path: root + "/new", tmp: root + "/.pt-repl.sync2.tmp", id: id, expect: "MISSING"},
		{path: root + "/kept", tmp: root + "/.pt-repl.sync3.tmp", id: id, expect: expect("kept")},
		{path: root + "/unknown", tmp: root + "/.pt-repl.sync4.tmp", id: id, expect: ""},
		{path: root + "/busy", tmp: root + "/.pt-repl.sync5.tmp", id: id, expect: "MISSING"},
		{path: root + "/failed", tmp: root + "/.pt-repl.sync6.tmp", id: id, expect: "MISSING"},
	}
	answers = []string{"OK 1798395824626000000 COPY " + root + "/in place (conflict)", "OK 0", "KEPT", "KEPT", "BUSY", "ERR no space"}
	res, err := g.renameChunk(context.Background(), ops)
	if err != nil || !reflect.DeepEqual(res, []volSwapAnswer{{done: true, ctimeNs: 1798395824626000000}, {done: true, ctimeNs: volSwapTouched}, {}, {}, {again: true}, {again: true}}) {
		t.Errorf("chunk: %+v %v", res, err)
	}
	want := []volSwapReq{
		{Path: ops[0].path, Tmp: ops[0].tmp, Staged: staged, Expect: swapStamp(t, root+"/in place")},
		{Path: ops[1].path, Tmp: ops[1].tmp, Staged: staged},
		{Path: ops[2].path, Tmp: ops[2].tmp, Staged: staged, Expect: swapStamp(t, root+"/kept")},
		{Path: ops[3].path, Tmp: ops[3].tmp, Staged: staged, Expect: &volSwapStamp{}},
		{Path: ops[4].path, Tmp: ops[4].tmp, Staged: staged},
		{Path: ops[5].path, Tmp: ops[5].tmp, Staged: staged},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("chunk asked %+v, want %+v", got, want)
	}

	answers = []string{"DEL", "KEPT", "BUSY"}
	dels, err := g.guarded(context.Background(), []volGuardOp{{del: true, path: "in place", expect: ops[0].expect}, {del: true, path: "kept", expect: "MISSING"}, {del: true, path: "busy", expect: ""}})
	if err != nil || !reflect.DeepEqual(dels, []volGuardResult{{done: true}, {}, {again: true}}) {
		t.Errorf("removals: %+v %v", dels, err)
	}
	if !reflect.DeepEqual(got, []volSwapReq{
		{Path: root + "/in place", Del: true, Expect: swapStamp(t, root+"/in place")},
		{Path: root + "/kept", Del: true, Expect: &volSwapStamp{}},
		{Path: root + "/busy", Del: true, Expect: &volSwapStamp{}},
	}) {
		t.Errorf("removals asked %+v", got)
	}

	answers = []string{"OK 1"}
	if _, err := g.renameChunk(context.Background(), ops); err == nil {
		t.Error("one answer for six files was taken")
	}
}

// A file a program holds open is put off, and past volSwapBusyFor the agent
// is told to go on without it. One that fails is tried volSwapTries times;
// then it counts as kept, whenever it is tried. Another answer in between
// starts the count again, and it is each mount's own.
func TestVolSwapFilesNotInPlaceForLong(t *testing.T) {
	prev := volSwapBusyFor
	t.Cleanup(func() { volSwapBusyFor = prev })
	var answer string
	var forced bool
	swapGuest(t, "sbx_busy", func(files []volSwapReq) []string { forced = files[0].Force; return []string{answer} })
	ask := func(mount, says string, wantForced, wantAgain bool) {
		t.Helper()
		answer = says
		g := volGuestFS{sandboxID: "sbx_busy", mountID: mount, root: "/data", swap: true}
		r, err := g.swapFiles(context.Background(), []volSwapReq{{Path: "/data/f", Del: true, Expect: &volSwapStamp{}}})
		if err != nil || forced != wantForced || r[0].again != wantAgain {
			t.Errorf("%s: %+v %v, forced %v; want again %v, forced %v", says, r, err, forced, wantAgain, wantForced)
		}
	}
	volSwapBusyFor = time.Hour
	ask("vm_a", "BUSY", false, true) // refused for the first time
	ask("vm_a", "BUSY", false, true)
	volSwapBusyFor = 0
	ask("vm_b", "BUSY", false, true)
	ask("vm_a", "AGAIN", true, true)
	ask("vm_a", "DEL", true, false)
	ask("vm_b", "DEL", true, false)
	for i := 0; i < 2; i++ {
		ask("vm_a", "ERR no", false, true)
		ask("vm_a", "ERR no", false, true)
		ask("vm_a", "ERR no", false, false)
		ask("vm_a", "ERR no", false, false)
		ask("vm_b", "ERR no", false, true)
		ask("vm_b", "KEPT", false, false)
		ask("vm_a", "DEL", false, false)
	}
	if volSwapMu.Lock(); len(volSwapStates) != 0 {
		t.Errorf("still known: %v", volSwapStates)
	}
	volSwapMu.Unlock()
}

// What an unfinished swap left is found by the search for temp files, and
// the agent is asked to settle it: at once after a call that did not come
// back, however lately the mount was searched. Nothing is done about it for
// an agent that would not know the name.
func TestVolSwapFilesUnfinished(t *testing.T) {
	root := t.TempDir()
	mount := "vm_swaperr"
	t.Cleanup(func() { volTempSwept.Delete(mount) })
	var asked []volSwapReq
	var hangUp atomic.Bool
	volExecGuest(t, "sbx_swaperr", func(_ string, req map[string]json.RawMessage, c net.Conn) {
		if hangUp.Load() {
			c.Close()
			return
		}
		_ = json.Unmarshal(req["swaps"], &asked)
		_ = writeJSON(c, volGuestFileResp{OK: true, Results: []string{"COPY /x"}})
	})
	left := volSwapReq{Path: filepath.Join(root, ".pt-keep.0123456789abcdef.notes (conflict 2026-12-27 1816).md"), Kept: true}
	if err := os.WriteFile(left.Path, []byte("guest"), 0o644); err != nil {
		t.Fatal(err)
	}
	g := volGuestFS{sandboxID: "sbx_swaperr", mountID: mount, root: root}
	volSweepTempsDue(context.Background(), g, mount, 1)
	g.swap = true
	volSweepTempsDue(context.Background(), g, mount, 1)
	if asked != nil {
		t.Fatalf("asked %+v of an older agent, or before a search was due", asked)
	}
	hangUp.Store(true)
	if _, err := g.swapFiles(context.Background(), []volSwapReq{{Path: root + "/f", Del: true, Expect: &volSwapStamp{}}}); err == nil {
		t.Fatal("a call the agent did not answer succeeded")
	}
	hangUp.Store(false)
	volSweepTempsDue(context.Background(), g, mount, 1)
	if !reflect.DeepEqual(asked, []volSwapReq{left}) {
		t.Fatalf("asked %+v, want %+v", asked, left)
	}
	if _, err := os.Stat(left.Path); err != nil {
		t.Fatal("the search removed it")
	}
}

// Two mounts got the file an unfinished swap left with a commit, and each
// gives it its conflict copy name. The merge has one file in the end, and
// nothing more to do.
func TestTwoMountsSettleTheSameFile(t *testing.T) {
	ctx := context.Background()
	const left, copied = ".pt-keep.0123456789abcdef.f (conflict 2026-12-27 1816).txt", "f (conflict 2026-12-27 1816).txt"
	entry := func(p string, vid byte) *volimg.Entry {
		e := &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: 5, MtimeNs: 5, Vid: [16]byte{vid}}
		if p == "" {
			e.Type, e.Mode = volimg.TypeDir, 0o40755
		}
		return e
	}
	base := volHeadMap{"": entry("", 1), left: entry(left, 1)}
	head := base
	for _, vid := range []byte{2, 3} {
		mine := volHeadMap{"": entry("", 1), copied: entry(copied, vid)}
		changes := []volimg.Change{{Path: left, Del: true, B: base[left]}, {Path: copied, M: mine[copied]}}
		plan, err := volimg.PlanJobOpts(ctx, volimg.NewHeadView(head), base, mine, changes, "", volimg.PlanOpts{KeepBoth: true, SideVid: [16]byte{vid},
			SameBytes: func(context.Context, volimg.FileRef, volimg.FileRef) (bool, error) { return true, nil }})
		if err != nil {
			t.Fatal(err)
		}
		next := volHeadMap{}
		for p, e := range head {
			next[p] = e
		}
		for _, a := range plan.Actions {
			if delete(next, a.Path); a.Kind == volimg.ActPut {
				next[a.Path] = a.Entry
			} else if a.Kind != volimg.ActRemove {
				t.Errorf("action %+v", a)
			}
		}
		head = next
	}
	if len(head) != 2 || head[copied] == nil {
		t.Errorf("head has %v, want %q alone", head, copied)
	}
}

type volHeadMap map[string]*volimg.Entry

func (m volHeadMap) Lookup(_ context.Context, p string) (*volimg.Entry, bool, error) {
	e, ok := m[p]
	return e, ok, nil
}

func (m volHeadMap) Children(_ context.Context, dir, after string, limit int) (out []volimg.Entry, _ error) {
	for p, e := range m {
		if p != "" && volimg.ParentOf(p) == dir && p > after {
			out = append(out, *e)
		}
	}
	slices.SortFunc(out, func(a, b volimg.Entry) int { return strings.Compare(a.Path, b.Path) })
	return out[:min(len(out), limit)], nil
}

// A whole sync, with a file a program holds open and one the guest could not
// remove: the other files are applied, the mount is not reported at head,
// and the host syncs it again until they are in place.
func TestVolSyncGoesOnUntilABusyFileIsInPlace(t *testing.T) {
	ctx := context.Background()
	const sbx, mount = "sbx_syncbusy", "vm_syncbusy"
	root := t.TempDir()
	st := volimg.NewMemStore()
	gw, err := volgw.New(volgw.Config{Store: st, ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	// The mount's commit holds busy and gone as the guest has them. Head has
	// a new busy, a file more, and gone removed.
	file := func(p string, vid byte, size uint64) *volimg.Entry {
		return &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: size, MtimeNs: 5_000_000_000, Vid: [16]byte{vid}}
	}
	has := func(p string) *volimg.Entry {
		if err := os.WriteFile(filepath.Join(root, p), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
		s, e := swapStamp(t, filepath.Join(root, p)), file(p, 1, 3)
		e.Ino, e.MtimeNs, e.CtimeNs = s.Ino, s.MtimeNs, s.CtimeNs
		return e
	}
	commit := func(id string, entries ...*volimg.Entry) vold.CommitRef {
		ops := []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}}
		for _, e := range entries {
			ops = append(ops, volimg.EntryOp{Entry: e})
		}
		x, err := volimg.WriteIndex(ctx, st, "org_settle", nil, ops)
		if err != nil {
			t.Fatal(err)
		}
		ref := volimg.CommitRef{CommitID: id, IndexSha: volimg.Sum(x.Raw).String(), SizeBytes: 64 << 20}
		dir := volimg.RefDir("org_settle", "vol_settle", ref)
		if err := volimg.SaveIndex(ctx, st, dir, x); err != nil {
			t.Fatal(err)
		}
		if ref.ImageSha, err = volimg.SaveImage(ctx, st, "org_settle", dir, volimg.NewEmptyMap(ref.SizeBytes, volimg.FSInfo{}), nil); err != nil {
			t.Fatal(err)
		}
		return vold.CommitRef{CommitID: ref.CommitID, ImageSha: ref.ImageSha, IndexSha: ref.IndexSha, SizeBytes: ref.SizeBytes}
	}
	base := commit("vc_base", has("busy"), has("gone"))
	head := commit("vc_head", file("busy", 2, 4), file("more", 2, 4))

	rig := newSettleRig(t, sbx, mount, false)
	rig.info = func(mi *vold.MountInfo) { mi.MountPath, mi.BaseRef = root, base }
	rig.head = func(w http.ResponseWriter, _ *http.Request, _ int) {
		_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: head})
	}
	volGW.Store(gw)
	retried := make(chan string, 1)
	prevRun, prevMin := volSyncRetryRun, volSyncRetryMin
	volSyncRetryRun, volSyncRetryMin = func(_, m string) { retried <- m }, time.Millisecond
	t.Cleanup(func() {
		volSyncRetryRun, volSyncRetryMin = prevRun, prevMin
		volSyncedForget(mount)
		volTempSwept.Delete(mount)
	})
	refuse := map[string]string{"busy": "BUSY", "gone": "ERR input/output error"}
	var asked []string
	swapGuest(t, sbx, func(files []volSwapReq) []string {
		var out []string
		for _, f := range files {
			name := filepath.Base(f.Path)
			asked = append(asked, name)
			switch no := refuse[name]; {
			case no != "":
				_ = os.Remove(f.Tmp)
				out = append(out, no)
			case f.Del:
				_ = os.Remove(f.Path)
				out = append(out, "DEL")
			default:
				_ = os.Rename(f.Tmp, f.Path)
				out = append(out, "OK 0")
			}
		}
		return out
	})
	holds := func(p, want string) {
		t.Helper()
		if b, _ := os.ReadFile(filepath.Join(root, p)); string(b) != want {
			t.Errorf("%s holds %q, want %q", p, b, want)
		}
	}
	again := func(want ...string) {
		t.Helper()
		if slices.Sort(asked); !reflect.DeepEqual(asked, want) {
			t.Errorf("asked for %q, want %q", asked, want)
		}
		asked = nil
		select {
		case <-retried:
		case <-time.After(10 * time.Second):
			t.Fatal("no sync follows")
		}
	}

	r := rig.sync(t)
	if _, at := r["mountedCommitId"]; at || r["behind"] != 2 || r["applied"] != 1 {
		t.Fatalf("result %v, want one file applied and two behind", r)
	}
	holds("busy", "old")
	holds("gone", "old")
	holds("more", "\x00\x00\x00\x00")
	if m, _ := volSynced.Load(mount); m != nil {
		if _, ok := m.(map[string]volSyncedFile)["more"]; ok {
			t.Error("a file a program touched since is known as the sync's own copy")
		}
	}
	again("busy", "gone", "more")

	delete(refuse, "busy")
	r = rig.sync(t)
	if _, at := r["mountedCommitId"]; at || r["applied"] != 1 {
		t.Fatalf("result %v, want busy applied and the removal still behind", r)
	}
	holds("busy", "\x00\x00\x00\x00")
	again("busy", "gone")

	// The third failure: the file counts as kept, as with the script, and no
	// sync follows for its sake. The next one still tries it.
	if r = rig.sync(t); r["mountedCommitId"] != "vc_head" || !reflect.DeepEqual(asked, []string{"gone"}) {
		t.Fatalf("result %v, asked for %q; want the removal given up", r, asked)
	}
	volSyncRetryMu.Lock()
	if volSyncRetries[mount] != nil {
		t.Error("a sync follows")
	}
	volSyncRetryMu.Unlock()
	delete(refuse, "gone")
	if r = rig.sync(t); r["applied"] != 1 {
		t.Fatalf("result %v, want the removal applied", r)
	}
	holds("gone", "")
}
