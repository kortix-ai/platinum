package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// swapGuest answers swap_files with answer, one line per file (nil: not at
// all), and stages files as a guest does.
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
			if lines := answer(files); lines != nil {
				_ = writeJSON(c, volGuestFileResp{OK: true, Results: lines})
			} else {
				_, _ = c.Read(make([]byte, 1)) // until the host has given up
			}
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

// A volume on a filesystem that swap_files is not for: the agent changed
// nothing, and the scripts do both steps.
func TestVolSwapFilesOnAnotherFilesystem(t *testing.T) {
	root := t.TempDir()
	volExecGuest(t, "sbx_otherfs", func(op string, _ map[string]json.RawMessage, c net.Conn) {
		_ = writeJSON(c, volGuestFileResp{Error: errVolNoSwap.Error()})
	})
	g := volGuestFS{sandboxID: "sbx_otherfs", mountID: "vm_otherfs", root: root, swap: true}
	stat := func(n string) volLocal {
		if err := os.WriteFile(filepath.Join(root, n), []byte(n), 0o644); err != nil {
			t.Fatal(err)
		}
		return volParseLocal(volGuardSh(t, volStatAllScript, filepath.Join(root, n)))
	}
	res, err := g.renameChunk(context.Background(), []volChunkOp{{path: root + "/f", tmp: root + "/new", id: stat("new").raw, expect: stat("f").guard()}})
	if err != nil || len(res) != 1 || !res[0].done {
		t.Errorf("chunk: %+v %v", res, err)
	}
	if b, _ := os.ReadFile(root + "/f"); string(b) != "new" {
		t.Errorf("f holds %q", b)
	}
	dels, err := g.guarded(context.Background(), []volGuardOp{{del: true, path: "gone", expect: stat("gone").guard()}})
	if err != nil || len(dels) != 1 || !dels[0].done {
		t.Errorf("removals: %+v %v", dels, err)
	}
	if _, err := os.Stat(root + "/gone"); err == nil {
		t.Error("gone is still there")
	}
}

// A file a program holds open is put off, and past volSwapBusyFor the agent
// is told to go on without it. One that fails is tried volSwapTries times;
// then it counts as kept, whenever it is tried, and is not logged again.
// Another answer in between starts the count again, and it is each mount's own.
func TestVolSwapFilesNotInPlaceForLong(t *testing.T) {
	prev := volSwapBusyFor
	t.Cleanup(func() { volSwapBusyFor = prev })
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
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
	if n := strings.Count(logged.String(), "swap /data/f: ERR no\n"); n != 2*(volSwapTries+1) {
		t.Errorf("%d failures logged, want %d each time in the first mount and one in the other: %s", n, volSwapTries, logged.String())
	}
	if volSwapMu.Lock(); len(volSwapStates) != 0 {
		t.Errorf("still known: %v", volSwapStates)
	}
	volSwapMu.Unlock()
}

// What an unfinished swap left is found at the start of a sync, and the agent
// asked to settle it: again until it has, and at once after a call that did
// not come back, however lately the mount was searched. An older agent, which
// would not know the name, is not asked, nor is anything done in a view.
func TestVolSwapFilesUnfinished(t *testing.T) {
	const sbx, mount = "sbx_swaperr", "vm_swaperr"
	root := t.TempDir()
	left := volSwapReq{Path: filepath.Join(root, ".pt-keep.0123456789abcdef.notes (conflict 2026-12-27 1816).md"), Kept: true}
	if err := os.WriteFile(left.Path, []byte("guest"), 0o644); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var asked []volSwapReq
	var info, answer string
	volExecGuest(t, sbx, func(op string, req map[string]json.RawMessage, c net.Conn) {
		mu.Lock()
		defer mu.Unlock()
		if op == "agent_info" {
			_, _ = c.Write([]byte{0, 0, 0, byte(len(info))})
			_, _ = c.Write([]byte(info))
			return
		}
		if asked = nil; answer != "" {
			_ = json.Unmarshal(req["swaps"], &asked)
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: []string{answer}})
		}
	})
	t.Cleanup(func() { volTempSwept.Delete(mount) })
	mi := vold.MountInfo{MountPath: root}
	mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
	step := func(when, caps, says string, want bool) {
		t.Helper()
		mu.Lock()
		asked, info, answer = nil, caps, says
		mu.Unlock()
		volSyncLeftovers(context.Background(), nil, sbx, mi)
		mu.Lock()
		defer mu.Unlock()
		if got := reflect.DeepEqual(asked, []volSwapReq{left}); got != want || !got && asked != nil {
			t.Errorf("%s: asked %+v, want %+v asked: %v", when, asked, left, want)
		}
	}
	const has, older = `{"ok":true,"caps":["vol1.swap"]}`, `{"ok":true,"caps":["vol1"]}`
	step("older agent", older, "COPY /x", false)
	step("searched lately", has, "COPY /x", false)
	mu.Lock()
	answer = ""
	mu.Unlock()
	g := volGuestFS{sandboxID: sbx, mountID: mount, root: root}
	if _, err := g.swapFiles(context.Background(), []volSwapReq{{Path: root + "/f", Del: true, Expect: &volSwapStamp{}}}); err == nil {
		t.Fatal("a call the agent did not answer succeeded")
	}
	step("the agent does not say what it has", `{"ok":false}`, "COPY /x", false)
	step("no time for it", has, "AGAIN", true)
	step("settled", has, "COPY /x", true)
	step("searched since", has, "COPY /x", false)
	if _, err := os.Stat(left.Path); err != nil {
		t.Error("the search removed it")
	}
	volTempSwept.Delete(mount)
	g.mountID = "" // as volSyncView does
	volSweepTempsDue(context.Background(), g, mount, 1)
	if asked != nil {
		t.Errorf("asked %+v of a view", asked)
	}
}

// A commit that comes before the host has settled a file that an unfinished swap
// left has it, under the name it has by then: it could be all there is of what a
// program wrote. Two mounts get it so, and each gives it its conflict copy name.
// The merge has one file in the end, and nothing more to do.
func TestACommitBeforeTheSettlingKeepsTheFile(t *testing.T) {
	ctx := context.Background()
	const left, copied = ".pt-keep.0123456789abcdef.f (conflict 2026-12-27 1816).txt", "f (conflict 2026-12-27 1816).txt"
	entry := func(p string, vid byte) *volimg.Entry {
		e := &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: 5, MtimeNs: 5, Vid: [16]byte{vid}}
		if p == "" {
			e.Type, e.Mode = volimg.TypeDir, 0o40755
		}
		return e
	}
	empty, has := volHeadMap{"": entry("", 1)}, volHeadMap{"": entry("", 1), left: entry(left, 1)}
	if ops := volDropTransient([]volimg.EntryOp{{Entry: has[left]}}); len(ops) != 1 {
		t.Fatal("the commit's index does not have the file")
	}
	head := empty
	for _, vid := range []byte{1, 2, 3} {
		base, mine, changes := empty, has, []volimg.Change{{Path: left, M: has[left]}}
		if vid > 1 {
			base, mine = has, volHeadMap{"": entry("", 1), copied: entry(copied, vid)}
			changes = []volimg.Change{{Path: left, Del: true, B: base[left]}, {Path: copied, M: mine[copied]}}
		}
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
		if head = next; vid == 1 && (len(head) != 2 || head[left] == nil) {
			t.Fatalf("head has %v, want %q", head, left)
		}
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
	const sbx, mount = "sbx_syncbusy", "vm_syncbusy"
	d := newSwapDrive(t, sbx, mount)
	root, rig := d.root, d.rig
	d.base = d.commit("vc_base", d.has("busy"), d.has("gone"))
	d.head = d.commit("vc_head", d.file("busy", 2, 4), d.file("more", 2, 4))
	retried := make(chan string, 1)
	volSyncRetryRun = func(_, m string) { retried <- m }
	left := filepath.Join(root, ".pt-keep.0123456789abcdef.x (conflict 2026-12-27 1816)")
	if err := os.WriteFile(left, []byte("guest"), 0o644); err != nil {
		t.Fatal(err)
	}
	refuse := map[string]string{"busy": "BUSY", "gone": "ERR input/output error"}
	var asked []string
	swapGuest(t, sbx, func(files []volSwapReq) []string {
		var out []string
		for _, f := range files {
			name := filepath.Base(f.Path)
			asked = append(asked, name)
			switch no := refuse[name]; {
			case f.Kept:
				_ = os.Rename(f.Path, filepath.Join(root, "x (conflict)"))
				out = append(out, "COPY")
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
	holds("x (conflict)", "guest") // what an earlier step left, before all else
	again(filepath.Base(left), "busy", "gone", "more")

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

// swapDrive is a drive's mount in a sandbox whose files are in root, with
// commits of its own making.
type swapDrive struct {
	t          *testing.T
	root       string
	rig        *settleRig
	st         *volimg.MemStore
	base, head vold.CommitRef // what the mount is at, and the drive
	block      []byte         // the contents of its files, in every image
}

func newSwapDrive(t *testing.T, sbx, mount string) *swapDrive {
	d := &swapDrive{t: t, root: t.TempDir(), st: volimg.NewMemStore()}
	gw, err := volgw.New(volgw.Config{Store: d.st, ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	d.rig = newSettleRig(t, sbx, mount, false)
	d.rig.info = func(mi *vold.MountInfo) { mi.MountPath, mi.BaseRef = d.root, d.base }
	d.rig.head = func(w http.ResponseWriter, _ *http.Request, _ int) {
		_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: d.head})
	}
	volGW.Store(gw)
	prevRun, prevMin := volSyncRetryRun, volSyncRetryMin
	volSyncRetryRun, volSyncRetryMin = func(string, string) {}, time.Millisecond
	t.Cleanup(func() {
		volSyncRetryRun, volSyncRetryMin = prevRun, prevMin
		volSyncedForget(mount)
		volTempSwept.Delete(mount)
	})
	return d
}

func (d *swapDrive) file(p string, vid byte, size uint64) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: size, MtimeNs: 5_000_000_000, Vid: [16]byte{vid}}
}

// with is an entry whose content is b.
func (d *swapDrive) with(p string, vid byte, b []byte) *volimg.Entry {
	e := d.file(p, vid, uint64(len(b)))
	n := (len(b) + 4095) &^ 4095
	e.Extents = []volimg.Extent{{ImageOff: uint64(len(d.block)), Len: uint64(n)}}
	d.block = append(append(d.block, b...), make([]byte, n-len(b))...)
	return e
}

// here writes the file of an entry in the guest, as the entry then has it.
func (d *swapDrive) here(e *volimg.Entry, b []byte) *volimg.Entry {
	if err := os.WriteFile(filepath.Join(d.root, e.Path), b, 0o644); err != nil {
		d.t.Fatal(err)
	}
	s := swapStamp(d.t, filepath.Join(d.root, e.Path))
	e.Ino, e.MtimeNs, e.CtimeNs = s.Ino, s.MtimeNs, s.CtimeNs
	return e
}

// has makes a file in the guest, and is its entry as committed.
func (d *swapDrive) has(p string) *volimg.Entry {
	if err := os.WriteFile(filepath.Join(d.root, p), []byte("old"), 0o644); err != nil {
		d.t.Fatal(err)
	}
	s, e := swapStamp(d.t, filepath.Join(d.root, p)), d.file(p, 1, 3)
	e.Ino, e.MtimeNs, e.CtimeNs = s.Ino, s.MtimeNs, s.CtimeNs
	return e
}

func (d *swapDrive) commit(id string, entries ...*volimg.Entry) vold.CommitRef {
	ctx := context.Background()
	ops := []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}}
	for _, e := range entries {
		ops = append(ops, volimg.EntryOp{Entry: e})
	}
	x, err := volimg.WriteIndex(ctx, d.st, "org_settle", nil, ops)
	if err != nil {
		d.t.Fatal(err)
	}
	ref := volimg.CommitRef{CommitID: id, IndexSha: volimg.Sum(x.Raw).String(), SizeBytes: 64 << 20}
	dir := volimg.RefDir("org_settle", "vol_settle", ref)
	if err := volimg.SaveIndex(ctx, d.st, dir, x); err != nil {
		d.t.Fatal(err)
	}
	img := volimg.NewEmptyMap(ref.SizeBytes, volimg.FSInfo{})
	if len(d.block) > 0 {
		sha, _, err := d.st.Put(ctx, "org_settle", append(d.block, make([]byte, volimg.BlockSize-len(d.block))...))
		if err != nil {
			d.t.Fatal(err)
		}
		img, _ = img.With(map[int64]string{0: sha})
	}
	if ref.ImageSha, err = volimg.SaveImage(ctx, d.st, "org_settle", dir, img, nil); err != nil {
		d.t.Fatal(err)
	}
	return vold.CommitRef{CommitID: ref.CommitID, ImageSha: ref.ImageSha, IndexSha: ref.IndexSha, SizeBytes: ref.SizeBytes}
}

// A step that puts a file in place or removes one, of a sync and of a
// change-log batch, asks the agent only while the hold of the commits it
// runs under is sure to last, as it may count from before its answer came. The
// hold is ended with the step, but not when the agent did not answer: then it
// runs out, a sync's as soon as a batch's.
func TestVolSwapFilesOnlyUnderTheHold(t *testing.T) {
	const old, lease = "old", int64(volLogHoldLease / time.Millisecond)
	for _, tc := range []struct {
		name  string
		log   bool
		lease time.Duration
	}{{"sync", false, vold.MaxHold}, {"log", true, volLogHoldLease}} {
		for _, del := range []bool{false, true} {
			late := tc.lease - volSwapAfter
			// slow: how long the record of the step takes. slowHolds: how
			// many answers to requests for a hold do, until it is ended.
			run := func(name string, slow time.Duration, slowHolds int, answers bool, wantAsked bool, wantHold int64) {
				t.Run(fmt.Sprintf("%s, removal %v, %s", tc.name, del, name), func(t *testing.T) {
					sbx, mount := "sbx_held", fmt.Sprintf("vm_held_%v_%v", tc.log, del)
					d := newSwapDrive(t, sbx, mount)
					e := volLogEntry{Seq: 1, Path: "f", Op: "put", Vid: volimg.VidString([16]byte{2}), BaseVid: volimg.VidString([16]byte{1}), Size: 4, Inline: true, Mode: 0o100644, MtimeNs: 5, Data: []byte("head")}
					d.base = d.commit("vc_base", d.has("f"))
					if d.head = d.commit("vc_head", d.file("f", 2, 4)); del {
						d.head, e = d.commit("vc_head"), volLogEntry{Seq: 1, Path: "f", Op: "del", BaseVid: e.BaseVid}
					}
					info := d.rig.info
					d.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
					var mu sync.Mutex
					var holds []int64
					held := 0
					d.rig.hold = func(_ http.ResponseWriter, _ *http.Request, ms int64) bool {
						mu.Lock()
						defer mu.Unlock()
						if held++; ms == 0 {
							held = 0
						} else if held <= slowHolds {
							t.Cleanup(monoclock.Advance(late))
						}
						holds = append(holds, ms)
						return false
					}
					d.rig.adopt = func(r *http.Request) {
						if strings.HasSuffix(r.URL.Path, "/adopt") {
							t.Cleanup(monoclock.Advance(slow))
						}
					}
					var asked atomic.Bool
					swapGuest(t, sbx, func([]volSwapReq) []string {
						if asked.Store(true); !answers {
							return nil
						}
						return []string{"KEPT"}
					})
					t0 := time.Now()
					var err error
					if tc.log {
						st := &volLogRunState{gate: volLogGate{mountID: mount}}
						_, _, err = volLogApply(context.Background(), st, sbx, mount, volLogFold(nil, []volLogEntry{e}), 0, func() bool { return false })
						st.gate.drop()
					} else if _, msg := d.rig.run(); msg != "" {
						err = errors.New(msg)
					}
					if (err == nil) != answers || asked.Load() != wantAsked {
						t.Errorf("asked: %v, want %v; %v", asked.Load(), wantAsked, err)
					}
					if took := time.Since(t0); took > 3*time.Second {
						t.Errorf("took %s", took)
					}
					mu.Lock()
					defer mu.Unlock()
					if len(holds) == 0 || holds[len(holds)-1] != wantHold {
						t.Errorf("holds %v, want %d at the end", holds, wantHold)
					}
					if b, _ := os.ReadFile(d.root + "/f"); string(b) != old {
						t.Errorf("f holds %q", b)
					}
				})
			}
			run("in time", 0, 0, true, true, 0)
			run("too late to ask", late, 0, false, false, 0)
			run("no answer", late-500*time.Millisecond, 0, false, true, lease)
			run("slow hold", 0, 1, true, true, 0)
			run("slow holds", 0, 2, false, false, 0)
		}
	}
}

// Reaching the agent, the request and the answer share one limit, whichever
// of them the agent leaves undone.
func TestVolGuestCallHasOneDeadline(t *testing.T) {
	defer func(d string) { dataRoot = d }(dataRoot)
	dataRoot = t.TempDir()
	ended := make(chan struct{})
	defer close(ended)
	for i, tc := range []struct {
		name  string
		after time.Duration // the agent is reached
		body  int64         // more than a socket takes that nobody reads
	}{{"not reached", time.Hour, 0}, {"no answer", 600 * time.Millisecond, 0}, {"does not read", 600 * time.Millisecond, 8 << 20}} {
		sbx := fmt.Sprintf("sbx_slow%d", i)
		if err := os.MkdirAll(jailDirFor(sbx), 0o755); err != nil {
			t.Fatal(err)
		}
		ln, err := net.Listen("unix", filepath.Join(jailDirFor(sbx), "vsock.sock"))
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		go func() {
			if c, err := ln.Accept(); err == nil {
				defer c.Close()
				time.Sleep(tc.after)
				_, _ = c.Write([]byte("OK 1\n"))
				<-ended
			}
		}()
		var body func(io.Writer) error
		if tc.body > 0 {
			body = func(w io.Writer) error { _, err := w.Write(make([]byte, tc.body)); return err }
		}
		ctx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
		t0 := time.Now()
		_, err = (volGuestFS{sandboxID: sbx, root: "/"}).call(ctx, volGuestFileReq{Op: "stage_files", Size: tc.body}, body, volSwapTimeout)
		cancel()
		if err == nil || errors.Is(err, errVolNotAsked) != (i == 0) {
			t.Errorf("%s: %v", tc.name, err)
		}
		if took := time.Since(t0); took > 1200*time.Millisecond {
			t.Errorf("%s: took %s, the limit was 800 ms", tc.name, took)
		}
	}
}
