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
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// swapGuest answers swap_files with answer, one line per file, or an error
// ("!…"), and everything else as a guest with files under root does.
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
			res := answer(files)
			if len(res) == 1 && strings.HasPrefix(res[0], "!") {
				_ = writeJSON(c, volGuestFileResp{Error: res[0][1:]})
				return
			}
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: res})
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
	if err != nil || !reflect.DeepEqual(res, []volSwapAnswer{{done: true, ctimeNs: 1798395824626000000}, {done: true}, {}, {}, {again: true}, {again: true}}) {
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

	// A filesystem that cannot do it: the scripts, as with an older agent.
	answers = []string{"!" + errVolNoSwap.Error()}
	if err := os.WriteFile(ops[0].tmp, []byte("head"), 0o644); err != nil {
		t.Fatal(err)
	}
	if res, err = g.renameChunk(context.Background(), ops[:1]); err != nil || !res[0].done {
		t.Errorf("chunk by script: %+v %v", res, err)
	}
	if b, _ := os.ReadFile(root + "/in place"); string(b) != "head" {
		t.Errorf("in place holds %q", b)
	}
	if dels, err = g.guarded(context.Background(), []volGuardOp{{del: true, path: "in place", expect: expect("in place")}}); err != nil || !dels[0].done {
		t.Errorf("removal by script: %+v %v", dels, err)
	}
}

// A file a program holds open is put off, and past volSwapBusyFor the agent
// is told to go on without it; another answer in between starts the count
// again, and it is each mount's own.
func TestVolSwapFilesBusyForLong(t *testing.T) {
	prev := volSwapBusyFor
	t.Cleanup(func() { volSwapBusyFor = prev; volSyncedForget("vm_a") })
	var forced []bool
	answer := "BUSY"
	swapGuest(t, "sbx_busy", func(files []volSwapReq) []string {
		forced = append(forced, files[0].Force)
		return []string{answer}
	})
	ask := func(mount string) {
		t.Helper()
		g := volGuestFS{sandboxID: "sbx_busy", mountID: mount, root: "/data", swap: true}
		if _, err := g.swapFiles(context.Background(), []volSwapReq{{Path: "/data/f", Del: true, Expect: &volSwapStamp{}}}); err != nil {
			t.Fatal(err)
		}
	}
	volSwapBusyFor = time.Hour
	ask("vm_a") // refused for the first time
	ask("vm_a")
	volSwapBusyFor = 0
	ask("vm_b")
	ask("vm_a")
	answer = "DEL"
	ask("vm_a")
	ask("vm_b")
	ask("vm_a")
	if want := []bool{false, false, false, true, true, true, false}; !reflect.DeepEqual(forced, want) {
		t.Errorf("forced %v, want %v", forced, want)
	}
	if volSwapBusyMu.Lock(); len(volSwapBusySince) != 0 {
		t.Errorf("still counted: %v", volSwapBusySince)
	}
	volSwapBusyMu.Unlock()
}

// A call that did not come back may have left a file under its kept name: the
// next sync searches the mount, however lately one did.
func TestVolSwapFilesFailedCallSearches(t *testing.T) {
	root := t.TempDir()
	mount := "vm_swaperr"
	t.Cleanup(func() { volTempSwept.Delete(mount) })
	volExecGuest(t, "sbx_swaperr", func(_ string, _ map[string]json.RawMessage, c net.Conn) { c.Close() })
	g := volGuestFS{sandboxID: "sbx_swaperr", mountID: mount, root: root, swap: true}
	volSweepTempsDue(context.Background(), g, mount, 1)
	const copyName = "notes (conflict 2026-12-27 1816).md"
	if err := os.WriteFile(filepath.Join(root, ".pt-keep."+copyName), []byte("guest"), 0o644); err != nil {
		t.Fatal(err)
	}
	volSweepTempsDue(context.Background(), g, mount, 1)
	if _, err := os.Stat(filepath.Join(root, copyName)); err == nil {
		t.Fatal("searched again before it was due")
	}
	if _, err := g.swapFiles(context.Background(), []volSwapReq{{Path: root + "/f", Del: true, Expect: &volSwapStamp{}}}); err == nil {
		t.Fatal("a call the agent did not answer succeeded")
	}
	volSweepTempsDue(context.Background(), g, mount, 1)
	if b, err := os.ReadFile(filepath.Join(root, copyName)); err != nil || string(b) != "guest" {
		t.Fatalf("the kept file is not under its name: %q %v", b, err)
	}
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
	again("busy", "gone", "more")

	delete(refuse, "gone")
	r = rig.sync(t)
	// more is there already, and in no commit of this mount yet: behind too.
	if _, at := r["mountedCommitId"]; at || r["applied"] != 1 {
		t.Fatalf("result %v, want the removal applied and busy still behind", r)
	}
	holds("gone", "")
	again("busy", "gone")

	delete(refuse, "busy")
	if r = rig.sync(t); r["applied"] != 1 {
		t.Fatalf("result %v, want busy applied", r)
	}
	holds("busy", "\x00\x00\x00\x00")
}
