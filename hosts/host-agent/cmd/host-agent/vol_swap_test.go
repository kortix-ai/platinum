package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// With an agent that has swap_files, a chunk's renames and a batch of
// removals go through it: no script compares in one process and acts in the
// next. Each file is named with the version the sync decided on, as the
// kernel has it, and only a copy the agent put in place counts as applied.
func TestVolSwapFilesReplacesTheScripts(t *testing.T) {
	root := t.TempDir()
	var expects []string
	for _, n := range []string{"in place", "kept"} {
		if err := os.WriteFile(filepath.Join(root, n), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
		expects = append(expects, volParseLocal(volGuardSh(t, volStatAllScript, filepath.Join(root, n))).guard())
	}
	stamp := func(n string) *volSwapStamp {
		var st syscall.Stat_t
		if err := syscall.Lstat(filepath.Join(root, n), &st); err != nil {
			t.Fatal(err)
		}
		return &volSwapStamp{Size: st.Size, Ino: st.Ino, MtimeNs: st.Mtim.Nano(), CtimeNs: st.Ctim.Nano()}
	}
	var got []volSwapReq
	var answers []string
	fakeGuest(t, "sbx_swap", func(req map[string]json.RawMessage, c net.Conn) {
		var r volGuestFileReq
		b, _ := json.Marshal(req)
		_ = json.Unmarshal(b, &r)
		if r.Op != "swap_files" || r.Root != root || !strings.HasPrefix(r.Label, "conflict 20") {
			t.Errorf("asked %s", b)
		}
		got = r.Swaps
		_ = writeJSON(c, volGuestFileResp{OK: true, Results: answers})
	})
	g := volGuestFS{sandboxID: "sbx_swap", root: root, swap: true}

	ops := []volChunkOp{
		{path: root + "/in place", tmp: root + "/.pt-repl.sync1.tmp", expect: expects[0]},
		{path: root + "/new", tmp: root + "/.pt-repl.sync2.tmp", expect: "MISSING"},
		{path: root + "/kept", tmp: root + "/.pt-repl.sync3.tmp", expect: expects[1]},
		{path: root + "/unknown", tmp: root + "/.pt-repl.sync4.tmp", expect: ""},
	}
	answers = []string{"OK 1798395824626000000", "OK 0", "KEPT", "COPY " + root + "/unknown (conflict)"}
	ok, ctimes, err := g.renameChunk(context.Background(), ops)
	if err != nil || !reflect.DeepEqual(ok, []bool{true, true, false, false}) || !reflect.DeepEqual(ctimes, []int64{1798395824626000000, 0, 0, 0}) {
		t.Errorf("chunk: %v %v %v", ok, ctimes, err)
	}
	want := []volSwapReq{
		{Path: ops[0].path, Tmp: ops[0].tmp, Expect: stamp("in place")},
		{Path: ops[1].path, Tmp: ops[1].tmp},
		{Path: ops[2].path, Tmp: ops[2].tmp, Expect: stamp("kept")},
		{Path: ops[3].path, Tmp: ops[3].tmp, Expect: &volSwapStamp{}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("chunk asked %+v, want %+v", got, want)
	}

	answers = []string{"DEL", "KEPT"}
	res, err := g.guarded(context.Background(), []volGuardOp{{del: true, path: "in place", expect: expects[0]}, {del: true, path: "kept", expect: "MISSING"}})
	if err != nil || len(res) != 2 || !res[0].done || res[1].done {
		t.Errorf("removals: %+v %v", res, err)
	}
	if len(got) != 2 || !got[0].Del || !reflect.DeepEqual(got[0].Expect, stamp("in place")) || !got[1].Del || got[1].Expect == nil {
		t.Errorf("removals asked %+v", got)
	}
	for _, s := range got {
		if filepath.Dir(s.Tmp) != filepath.Dir(s.Path) || !volimg.IsTransient(strings.TrimPrefix(s.Tmp, root+"/")) {
			t.Errorf("removal of %s goes through %s", s.Path, s.Tmp)
		}
	}

	answers = []string{"OK 1"}
	if _, _, err := g.renameChunk(context.Background(), ops); err == nil {
		t.Error("one answer for four files was taken")
	}
}

// A chunk whose copy the agent did not put in place records nothing for it:
// the guest's own version is the one the next commit reads.
func TestVolSwapFilesKeptIsNotApplied(t *testing.T) {
	fakeGuest(t, "sbx_swapk", func(req map[string]json.RawMessage, c net.Conn) {
		var r volGuestFileReq
		b, _ := json.Marshal(req)
		_ = json.Unmarshal(b, &r)
		out := volGuestFileResp{OK: true}
		switch r.Op {
		case "stage_files":
			for _, f := range r.Files {
				_, _ = io.CopyN(io.Discard, c, f.Size)
				out.Results = append(out.Results, "")
			}
		case "exec": // the staged copies' stats
			for _, p := range r.Cmd[4:] {
				if strings.HasPrefix(p, "/data/") {
					out.Stdout += "4|7|regular file|1970-01-01 00:00:05.000000000 +0000|" + p + "\n"
				}
			}
		case "swap_files":
			out.Results = []string{"KEPT", "OK 5"}
		}
		_ = writeJSON(c, out)
	})
	g := volGuestFS{sandboxID: "sbx_swapk", root: "/data", batchStage: true, swap: true, record: func([]vold.AdoptEntry) error { return nil }}
	e := func() *volimg.Entry {
		return &volimg.Entry{Type: volimg.TypeFile, Size: 4, MtimeNs: 5_000_000_000, Vid: [16]byte{1}}
	}
	mi := vold.MountInfo{}
	mi.MountID = "vm_swapk"
	done := map[string]volSyncedFile{}
	n, err := g.applyChunk(context.Background(), nil, mi,
		[]volStageItem{{path: "a", e: e(), expect: "MISSING"}, {path: "b", e: e(), expect: "MISSING"}},
		func(_ *volimg.Entry, w io.Writer) error { _, err := w.Write([]byte("head")); return err }, done)
	if _, ok := done["b"]; err != nil || n.applied != 1 || n.kept != 1 || len(done) != 1 || !ok {
		t.Errorf("counts %+v, recorded %v, %v", n, done, err)
	}
}
