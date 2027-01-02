package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func TestVolPrepNativeMetadataRequiresExactStat(t *testing.T) {
	for _, tc := range []struct {
		name, stat      string
		native, wantErr bool
	}{
		{"missing", "", true, true},
		{"invalid", "bad|42|regular file|2023-11-14 22:13:20.123456789 +0000", true, true},
		{"truncated", "4|42|regular file|2023-11-14 22:13:20.000000000 +0000", true, true},
		{"precise", "4|42|regular file|2023-11-14 22:13:20.123456789 +0000", true, false},
		{"legacy", "4|42|regular file|2023-11-14 22:13:20.000000000 +0000", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := volGuestFS{sandboxID: "sbx_prep_meta", root: t.TempDir()}
			abs := []string{g.abs(".pt-repl.sync1.tmp")}
			fakeGuest(t, g.sandboxID, func(_ map[string]json.RawMessage, c net.Conn) {
				stdout := ""
				if tc.stat != "" {
					stdout = tc.stat + "|" + abs[0] + "\n"
				}
				_ = writeJSON(c, volGuestFileResp{OK: true, Stdout: stdout})
			})
			items := []volStageItem{{path: "file", e: &volimg.Entry{Size: 4, MtimeNs: 1_700_000_000_123_456_789}}}
			_, err := g.prepStaged(context.Background(), abs, items, tc.native)
			if (err != nil) != tc.wantErr {
				t.Fatalf("prep err=%v, wantErr=%v", err, tc.wantErr)
			}
		})
	}
}

// Writable sync must use native metadata even when a file exceeds the
// small-file batch limit. A metadata failure stays behind, and a local file
// created after staging keeps its own content and timestamp.
func TestVolApplyChunkNativeMetadata(t *testing.T) {
	for _, tc := range []struct {
		size uint64
		mt   int64
		fail bool
	}{
		{4, 1_700_000_000_123_456_789, false},
		{volLogSmallFile + 1, 1_700_000_000_123_456_789, false},
		{4, 0, false},
		{4, 1_700_000_000_123_456_789, true},
		{volLogSmallFile + 1, 1_700_000_000_123_456_789, true},
	} {
		t.Run(strconv.FormatUint(tc.size, 10)+"/mtime="+strconv.FormatInt(tc.mt, 10)+"/fail="+strconv.FormatBool(tc.fail), func(t *testing.T) {
			size, mt := tc.size, tc.mt
			root := t.TempDir()
			var calls atomic.Int32
			volExecGuest(t, "sbx_native_meta", func(op string, req map[string]json.RawMessage, c net.Conn) {
				if op != "stage_files" {
					t.Errorf("native staging used %s", op)
					_ = writeJSON(c, volGuestFileResp{Error: "unexpected op"})
					return
				}
				calls.Add(1)
				var files []volStageFileReq
				_ = json.Unmarshal(req["files"], &files)
				res := make([]string, len(files))
				for i, sf := range files {
					f, err := os.OpenFile(sf.Path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
					if err != nil {
						t.Error(err)
						return
					}
					_, err = io.CopyN(f, c, sf.Size)
					_ = f.Close()
					if err != nil {
						t.Error(err)
						return
					}
					if err := os.Chmod(sf.Path, os.FileMode(sf.Mode)); err != nil {
						t.Error(err)
					}
					if sf.MtimeNs != 0 {
						if err := os.Chtimes(sf.Path, time.Unix(0, sf.MtimeNs), time.Unix(0, sf.MtimeNs)); err != nil {
							t.Error(err)
						}
					}
					if tc.fail && sf.MtimeNs == mt {
						// Even if the failed temp remains, the reply prevents
						// it from being adopted or renamed successfully.
						res[i] = "set mtime failed"
					}
				}
				_ = writeJSON(c, volGuestFileResp{OK: true, Results: res})
			})
			g := volGuestFS{sandboxID: "sbx_native_meta", root: root, batchStage: true}
			var items []volStageItem
			for i, p := range []string{"file", "local"} {
				items = append(items, volStageItem{path: p, e: &volimg.Entry{Path: p, Size: size, Mode: 0o100640, MtimeNs: mt + int64(i), Extents: []volimg.Extent{{Len: size}}}, expect: "MISSING"})
			}
			localTime := time.Unix(0, mt+99)
			recorded := false
			g.record = func(entries []vold.AdoptEntry) error {
				recorded = true
				if len(entries) != 2 {
					t.Errorf("adopted %d files, want 2", len(entries))
				}
				if err := os.WriteFile(filepath.Join(root, "local"), []byte("guest edit"), 0o600); err != nil {
					return err
				}
				return os.Chtimes(filepath.Join(root, "local"), localTime, localTime)
			}
			mi := vold.MountInfo{}
			mi.MountID = "vm_native_meta"
			t.Cleanup(func() { volStagedMu.Lock(); delete(volStagedTmps, mi.MountID); volStagedMu.Unlock() })
			done := map[string]volSyncedFile{}
			n, err := g.applyChunk(context.Background(), nil, mi, items, func(e *volimg.Entry, w io.Writer) error {
				_, err := io.CopyN(w, strings.NewReader(strings.Repeat("h", int(size))), int64(e.Size))
				return err
			}, done)
			if tc.fail {
				if err == nil || recorded || n.applied != 0 || len(done) != 0 {
					t.Fatalf("failed metadata: counts=%+v recorded=%v done=%v err=%v", n, recorded, done, err)
				}
				ents, rerr := os.ReadDir(root)
				if rerr != nil || len(ents) != 0 {
					t.Fatalf("failed stage left files: %v %v", ents, rerr)
				}
				return
			}
			if err != nil || n.applied != 1 || n.kept != 1 || len(done) != 1 {
				t.Fatalf("apply: %+v done=%v err=%v", n, done, err)
			}
			wantCalls := int32(1)
			if size > volLogSmallFile {
				wantCalls = 2
			}
			if calls.Load() != wantCalls {
				t.Errorf("%d stage calls, want %d", calls.Load(), wantCalls)
			}
			st, err := os.Stat(filepath.Join(root, "file"))
			if err != nil {
				t.Fatal(err)
			}
			if st.ModTime().UnixNano() != mt || st.Size() != int64(size) || st.Mode().Perm() != 0o640 {
				t.Errorf("staged file: size=%d mode=%o mtime=%d", st.Size(), st.Mode().Perm(), st.ModTime().UnixNano())
			}
			b, err := os.ReadFile(filepath.Join(root, "file"))
			if err != nil || string(b) != strings.Repeat("h", int(size)) {
				t.Error("staged content differs")
			}
			b, err = os.ReadFile(filepath.Join(root, "local"))
			st, serr := os.Stat(filepath.Join(root, "local"))
			if err != nil || serr != nil || string(b) != "guest edit" || st.ModTime().UnixNano() != localTime.UnixNano() {
				t.Error("overwrote concurrent guest content or mtime")
			}
			if tmp, _ := filepath.Glob(root + "/.pt-repl.*"); len(tmp) != 0 {
				t.Errorf("left temps: %v", tmp)
			}
		})
	}
}

// volExecGuest answers "exec" by running the command here, and hands any
// other op to other.
func volExecGuest(t *testing.T, sandboxID string, other func(op string, req map[string]json.RawMessage, c net.Conn)) {
	fakeGuest(t, sandboxID, func(req map[string]json.RawMessage, c net.Conn) {
		var op string
		_ = json.Unmarshal(req["op"], &op)
		if op != "exec" {
			other(op, req, c)
			return
		}
		volGuestExec(req, c)
	})
}

// volGuestExec runs an exec's command, and answers it.
func volGuestExec(req map[string]json.RawMessage, c net.Conn) {
	var cmd []string
	_ = json.Unmarshal(req["cmd"], &cmd)
	x := exec.Command(cmd[0], cmd[1:]...)
	var so, se strings.Builder
	x.Stdout, x.Stderr = &so, &se
	code := 0
	if err := x.Run(); err != nil {
		code = 1
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		}
	}
	_ = writeJSON(c, volGuestFileResp{OK: true, ExitCode: code, Stdout: so.String(), Stderr: se.String()})
}

// A stage_files call the host gave up on (its deadline) may still be running
// in the guest, which creates the temp files after the host's cleanup rm.
// They stay on record, so the next sync or change-log batch removes them.
func TestVolApplyChunkStageTimeoutKeepsTempsOnRecord(t *testing.T) {
	root := t.TempDir()
	created := make(chan struct{})
	volExecGuest(t, "sbx_tmo", func(op string, req map[string]json.RawMessage, c net.Conn) {
		var files []volStageFileReq
		_ = json.Unmarshal(req["files"], &files)
		for _, f := range files {
			_, _ = io.CopyN(io.Discard, c, f.Size)
		}
		time.Sleep(400 * time.Millisecond) // slow: the host has given up by now
		for _, f := range files {
			_ = os.WriteFile(f.Path, []byte("abc"), 0o600)
		}
		close(created)
		_ = writeJSON(c, volGuestFileResp{OK: true, Results: make([]string, len(files))})
	})
	mountID := "vm_tmo"
	t.Cleanup(func() { volStagedMu.Lock(); delete(volStagedTmps, mountID); volStagedMu.Unlock() })
	g := volGuestFS{sandboxID: "sbx_tmo", root: root, batchStage: true}
	var items []volStageItem
	for _, p := range []string{"a", "b", "c"} {
		items = append(items, volStageItem{path: p, e: &volimg.Entry{Path: p, Size: 3, Mode: 0o100644}, expect: "MISSING"})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	mi := vold.MountInfo{}
	mi.MountID = mountID
	_, err := g.applyChunk(ctx, nil, mi, items, func(e *volimg.Entry, w io.Writer) error {
		_, err := io.WriteString(w, "abc")
		return err
	}, map[string]volSyncedFile{})
	if err == nil {
		t.Fatal("the stage call did not time out")
	}
	<-created
	if m, _ := filepath.Glob(root + "/.pt-repl.*"); len(m) != 3 {
		t.Fatalf("the guest staged %d temp files after the host gave up, want 3", len(m))
	}
	volStagedMu.Lock()
	n := len(volStagedTmps[mountID])
	volStagedMu.Unlock()
	if n != 3 {
		t.Fatalf("%d of 3 temp files on record after a failed stage call", n)
	}
	g.dropStaged(context.Background(), mountID)
	if m, _ := filepath.Glob(root + "/.pt-repl.*"); len(m) != 0 {
		t.Fatalf("temp files left after the next sync's leftovers pass: %v", m)
	}
}

// The search for orphaned temp files removes what a sync, a change-log
// batch or a view's catch-up staged, and nothing else: not the guest agent's
// own atomic-replace temp files (one may be in flight), not user files.
func TestVolSweepTempsRemovesOnlySyncTemps(t *testing.T) {
	root := t.TempDir()
	volExecGuest(t, "sbx_sweep", func(op string, _ map[string]json.RawMessage, c net.Conn) {
		_ = writeJSON(c, volGuestFileResp{Error: "unknown op: " + op})
	})
	gone := []string{
		"big/rw5-moved/d153/.pt-repl.sync18db2c08a9ffa0e00000.tmp",
		"big/rw5-moved/d154/.pt-repl.sync18db2c08a9ffb0440006.tmp",
		".pt-repl.sync18db2c08a9ff.tmp",
		"ro/.pt-repl.view18db2c08a9ff-3.tmp",
	}
	kept := []string{
		"big/rw5-moved/d153/f0153",
		"w/.pt-repl.0a1b2c3d.0011223344556677.tmp", // replace_file's own
		"w/notes.pt-repl.sync.tmp.txt",
	}
	// What an unfinished swap_files left, for the agent to name.
	left0 := filepath.Join(root, "w/.pt-keep.0123456789abcdef.two\nlines (conflict 2026-12-28 0900).x(y)")
	kept = append(kept, strings.TrimPrefix(left0, root+"/"))
	for _, p := range append(append([]string{}, gone...), kept...) {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, p), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mountID := "vm_sweep"
	t.Cleanup(func() { volTempSwept.Delete(mountID) })
	g := volGuestFS{sandboxID: "sbx_sweep", root: root}
	n, unfinished, err := g.sweepTemps(context.Background())
	if err != nil || n != len(gone) || !reflect.DeepEqual(unfinished, []volSwapReq{{Path: left0, Kept: true}}) {
		t.Fatalf("sweep: %d removed, %+v to settle, err %v; want %d and %q", n, unfinished, err, len(gone), left0)
	}
	var left []string
	_ = filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
		if err == nil && !fi.IsDir() {
			r, _ := filepath.Rel(root, p)
			left = append(left, r)
		}
		return nil
	})
	sort.Strings(left)
	want := append([]string{}, kept...)
	sort.Strings(want)
	if strings.Join(left, ",") != strings.Join(want, ",") {
		t.Fatalf("left %v, want %v", left, want)
	}
	// Due once per mount generation, then only every volTempSweepEvery.
	_ = os.WriteFile(filepath.Join(root, gone[0]), []byte("x"), 0o644)
	volSweepTempsDue(context.Background(), g, mountID, 1)
	if _, err := os.Stat(filepath.Join(root, gone[0])); !os.IsNotExist(err) {
		t.Fatal("the first sync of a generation did not search")
	}
	_ = os.WriteFile(filepath.Join(root, gone[0]), []byte("x"), 0o644)
	volSweepTempsDue(context.Background(), g, mountID, 1)
	if _, err := os.Stat(filepath.Join(root, gone[0])); err != nil {
		t.Fatal("searched again before it was due")
	}
	volSweepTempsDue(context.Background(), g, mountID, 2)
	if _, err := os.Stat(filepath.Join(root, gone[0])); !os.IsNotExist(err) {
		t.Fatal("a new generation did not search")
	}
}
