package main

// The mode a PUT /files asks for, and the mode its reply reports.
//
// Prod 2026-11-16 (docs verification, published clients): PUT mode=0755 onto
// an existing 0644 file answered "mode":"755" and the file stayed 644; a PUT
// with no mode onto a 0755 file answered "644" and the file stayed 755. The
// O_CREATE mode only reaches a file the open creates, and the reply echoed the
// request. Now `set_mode` applies the mode to new and existing files alike, and
// every write reply carries `file_mode`: the bits read back from the file.
// Driven over a real socket into handle(), asserted on the filesystem.

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type writeModeAck struct {
	OK       bool    `json:"ok"`
	Error    string  `json:"error"`
	Mode     uint32  `json:"mode"`
	FileMode *uint32 `json:"file_mode"`
}

func writeWithMode(t *testing.T, op, path string, mode uint32, setMode bool, payload []byte) writeModeAck {
	t.Helper()
	c := newReplaceClient(t)
	h := map[string]any{"op": op, "path": path, "size": len(payload), "mode": mode}
	if setMode {
		h["set_mode"] = true
	}
	c.header(h)
	c.payload(payload)
	_ = c.conn.SetDeadline(time.Now().Add(10 * time.Second))
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(c.conn, hdr); err != nil {
		t.Fatalf("read ack header: %v", err)
	}
	body := make([]byte, binary.BigEndian.Uint32(hdr))
	if _, err := io.ReadFull(c.conn, body); err != nil {
		t.Fatalf("read ack body: %v", err)
	}
	var a writeModeAck
	if err := json.Unmarshal(body, &a); err != nil {
		t.Fatalf("decode ack %q: %v", body, err)
	}
	if !a.OK {
		t.Fatalf("%s %s: %s", op, path, a.Error)
	}
	return a
}

func modeOf(t *testing.T, path string) uint32 {
	t.Helper()
	st, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	m := uint32(st.Mode().Perm())
	if st.Mode()&os.ModeSetuid != 0 {
		m |= 0o4000
	}
	return m
}

func fileWithMode(t *testing.T, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "f")
	if err := os.WriteFile(p, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestWriteFileSetModeAppliesToAnExistingFile(t *testing.T) {
	for _, op := range []string{"write_file", "replace_file"} {
		p := fileWithMode(t, 0o644)
		a := writeWithMode(t, op, p, 0o755, true, []byte("#!/bin/sh\n"))
		if got := modeOf(t, p); got != 0o755 {
			t.Errorf("%s set_mode 0755 onto 0644: file is %o, want 755", op, got)
		}
		if a.FileMode == nil || *a.FileMode != 0o755 {
			t.Errorf("%s: ack file_mode = %v, want 0755", op, a.FileMode)
		}
	}
}

func TestWriteFileWithoutSetModeKeepsAnExistingFilesModeAndSaysSo(t *testing.T) {
	// What the CP sends for a PUT with no mode: the 0644 create default.
	p := fileWithMode(t, 0o755)
	a := writeWithMode(t, "write_file", p, 0o644, false, []byte("new"))
	if got := modeOf(t, p); got != 0o755 {
		t.Fatalf("overwrite without set_mode changed the mode to %o; it keeps 755", got)
	}
	if a.FileMode == nil || *a.FileMode != 0o755 {
		t.Errorf("ack file_mode = %v, want the file's real 0755 (mode %o is only what was asked)", a.FileMode, a.Mode)
	}
	if b, _ := os.ReadFile(p); string(b) != "new" {
		t.Errorf("content = %q", b)
	}
}

func TestWriteFileSetModeIsExactOnANewFile(t *testing.T) {
	// fchmod, not the umask-trimmed O_CREATE mode: 0777 stays 0777.
	for _, tc := range []struct {
		op   string
		mode uint32
	}{{"write_file", 0o777}, {"write_file", 0o640}, {"write_file", 0o4755}, {"replace_file", 0o777}, {"write_file", 0}} {
		p := filepath.Join(t.TempDir(), "sub", "new")
		a := writeWithMode(t, tc.op, p, tc.mode, true, []byte("x"))
		if got := modeOf(t, p); got != tc.mode {
			t.Errorf("%s new file set_mode %o: file is %o", tc.op, tc.mode, got)
		}
		if a.FileMode == nil || *a.FileMode != tc.mode {
			t.Errorf("%s new file set_mode %o: ack file_mode = %v", tc.op, tc.mode, a.FileMode)
		}
	}
}

func TestWriteFileReportsTheModeANewFileReallyGot(t *testing.T) {
	// No set_mode: a new file is created with the default, less the umask, and
	// the ack reports what the inode has, whatever the umask is.
	p := filepath.Join(t.TempDir(), "new")
	a := writeWithMode(t, "write_file", p, 0o644, false, []byte("x"))
	if a.FileMode == nil || *a.FileMode != modeOf(t, p) {
		t.Errorf("ack file_mode = %v, file is %o", a.FileMode, modeOf(t, p))
	}
}
