package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// One stage_files call: every file lands with its bytes, mode and mtime; a
// file that cannot be created fails alone, and the files after it still get
// their own bytes (the stream stays framed).
func TestStageFilesPartialFailureKeepsFraming(t *testing.T) {
	dir := t.TempDir()
	mt := time.Date(2024, 5, 6, 7, 8, 9, 123456789, time.UTC).UnixNano()
	sparse := make([]byte, 3*4096)
	copy(sparse[4096*2:], "tail")
	files := []stagedCopy{
		{Path: dir + "/.pt-repl.a.tmp", Size: 5, Mode: 0o640, MtimeNs: mt},
		{Path: dir + "/missing/.pt-repl.b.tmp", Size: 6}, // no parent: fails
		{Path: dir + "/.pt-repl.c.tmp", Size: 0, Mode: 0o4755},
		{Path: dir + "/.pt-repl.d.tmp", Size: int64(len(sparse)), Sparse: true},
	}
	bodies := [][]byte{[]byte("alpha"), []byte("doomed"), nil, sparse}
	c := newReplaceClient(t)
	c.header(map[string]any{"op": "stage_files", "files": files})
	for _, b := range bodies {
		c.payload(b)
	}
	_ = c.conn.SetDeadline(time.Now().Add(10 * time.Second))
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(c.conn, hdr); err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, binary.BigEndian.Uint32(hdr))
	if _, err := io.ReadFull(c.conn, raw); err != nil {
		t.Fatal(err)
	}
	var r resp
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatal(err)
	}
	if !r.OK || len(r.Results) != 4 || r.Results[0] != "" || r.Results[1] == "" || r.Results[2] != "" || r.Results[3] != "" {
		t.Fatalf("reply %s", raw)
	}
	if b, _ := os.ReadFile(files[0].Path); string(b) != "alpha" {
		t.Errorf("a = %q", b)
	}
	st, err := os.Stat(files[0].Path)
	if err != nil || st.Mode().Perm() != 0o640 || st.ModTime().UnixNano() != mt {
		t.Errorf("a: %v mode %v mtime %v", err, st.Mode(), st.ModTime())
	}
	if st, err := os.Stat(files[2].Path); err != nil || st.Mode()&os.ModeSetuid == 0 || st.Size() != 0 {
		t.Errorf("c: %v %v", err, st.Mode())
	}
	if b, _ := os.ReadFile(files[3].Path); !bytes.Equal(b, sparse) {
		t.Errorf("d's bytes differ")
	}
	var sst syscall.Stat_t
	if err := syscall.Stat(files[3].Path, &sst); err == nil && sst.Blocks*512 >= int64(len(sparse)) {
		t.Logf("d not sparse here (%d blocks): the filesystem may not punch", sst.Blocks)
	}
	if m, _ := filepath.Glob(dir + "/missing*"); len(m) != 0 {
		t.Errorf("created %v", m)
	}
}

// Only temp names are accepted: the verb can never write over a real file.
func TestStageFilesRefusesNonTempPaths(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/real", []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{dir + "/real", "relative/.pt-repl.x.tmp", dir + "/../x/.pt-repl.y.tmp"} {
		if err := stageFilesCheck([]stagedCopy{{Path: p, Size: 1}}); err == nil {
			t.Errorf("%q accepted", p)
		}
	}
	// An existing temp name (or a symlink at it) is never opened.
	if err := os.Symlink(dir+"/real", dir+"/.pt-repl.l.tmp"); err != nil {
		t.Fatal(err)
	}
	if _, err := stageOpen(stagedCopy{Path: dir + "/.pt-repl.l.tmp"}, ""); err == nil {
		t.Error("opened through a symlink")
	}
	if b, _ := os.ReadFile(dir + "/real"); string(b) != "keep" {
		t.Errorf("real = %q", b)
	}
}

// A directory on the way that a guest process swapped for a symlink never
// carries a volume write out of the mount, with or without openat2.
func TestBeneathRefusesParentSymlink(t *testing.T) {
	for _, fallback := range []bool{false, true} {
		root, out := t.TempDir(), t.TempDir()
		if err := os.Symlink(out, root+"/lnk"); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(root+"/a/b", 0o755); err != nil {
			t.Fatal(err)
		}
		forceOpenat2Fallback = fallback
		if f, err := stageOpen(stagedCopy{Path: root + "/lnk/.pt-repl.x.tmp"}, root); err == nil {
			f.Close()
			t.Errorf("fallback=%v: staged through a symlink", fallback)
		}
		if _, err := beneathDir(root, root+"/lnk/sub/f", true); err == nil {
			t.Errorf("fallback=%v: mkdir through a symlink", fallback)
		}
		if ents, _ := os.ReadDir(out); len(ents) != 0 {
			t.Errorf("fallback=%v: wrote outside the mount: %v", fallback, ents)
		}
		f, err := stageOpen(stagedCopy{Path: root + "/a/b/.pt-repl.y.tmp"}, root)
		if err != nil {
			t.Fatalf("fallback=%v: a real path: %v", fallback, err)
		}
		f.Close()
		if d, err := beneathDir(root, root+"/a/new/deeper/f", true); err != nil {
			t.Errorf("fallback=%v: mkdir beneath: %v", fallback, err)
		} else {
			d.close()
		}
	}
	forceOpenat2Fallback = false
}

// A host that gave up on a stage_files call (its timeout) has already
// removed the temp files it knew of; the bytes it sent are still buffered
// here, so the guest creates every temp file afterwards. Nobody would ever
// rename or remove those: the call removes them itself once it sees nobody
// is there for the answer.
func TestStageFilesHostGoneRemovesTemps(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(t.TempDir(), "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var files []stagedCopy
	var body []byte
	for i := 0; i < 20; i++ {
		files = append(files, stagedCopy{Path: fmt.Sprintf("%s/.pt-repl.sync%04x.tmp", dir, i), Size: 3})
		body = append(body, "abc"...)
	}
	files = append(files, stagedCopy{Path: dir + "/.pt-repl.syncz.tmp"}) // empty: no bytes at all
	b, _ := json.Marshal(map[string]any{"op": "stage_files", "files": files})
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(b)))
	if _, err := c.Write(append(append(hdr, b...), body...)); err != nil {
		t.Fatal(err)
	}
	c.Close() // the host's timeout: everything sent, nobody left to answer
	server, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { defer close(done); handle(server) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("handle did not return")
	}
	if m, _ := filepath.Glob(dir + "/.pt-repl.*"); len(m) != 0 {
		t.Fatalf("%d temp files left behind: %v", len(m), m[:min(3, len(m))])
	}
}
