package main

// replace_file — the atomic whole-file replace.
//
// The guarantee under test is not "the bytes arrived": write_file already does
// that. It is that no reader ever observes anything except the whole old file
// or the whole new one, and that EVERY failure leaves the destination exactly
// as it was, with no temp file left behind for the next `ls` to trip over.
// So these cases drive handle() over a real stream socket (the wire the vsock
// transport actually is) and then assert on the filesystem, not on the reply.

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"
)

// replaceClient is one connection into handle(), with the framing the agent
// uses. Unlike net.Pipe it can half-close, which is how a caller that dies
// mid-payload looks to the guest.
type replaceClient struct {
	t    *testing.T
	conn *net.UnixConn
	done chan struct{}
}

func newReplaceClient(t *testing.T) *replaceClient {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	done := make(chan struct{})
	go func() {
		defer close(done)
		// The listener stays open until the test ends: closing it before
		// Accept() drops the dialled-but-unaccepted connection on the floor.
		server, err := ln.Accept()
		if err != nil {
			return
		}
		handle(server)
	}()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	conn := c.(*net.UnixConn)
	rc := &replaceClient{t: t, conn: conn, done: done}
	t.Cleanup(func() {
		_ = conn.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("handle() did not return after the connection closed")
		}
	})
	return rc
}

func (r *replaceClient) header(v any) {
	r.t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		r.t.Fatalf("marshal: %v", err)
	}
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(b)))
	_ = r.conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := r.conn.Write(append(hdr, b...)); err != nil {
		r.t.Fatalf("write header: %v", err)
	}
}

func (r *replaceClient) payload(b []byte) {
	r.t.Helper()
	if len(b) == 0 {
		return
	}
	if _, err := r.conn.Write(b); err != nil {
		// The agent refuses some requests (a directory target, no free temp
		// name) straight after the header: it answers and closes without
		// reading the payload. Whether this write lands before that close is
		// scheduling, so a closed peer here is not a failure; the ack decides.
		if errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET) {
			return
		}
		r.t.Fatalf("write payload: %v", err)
	}
}

// halfClose ends the payload without ending the connection: the agent's CopyN
// sees EOF and must still be able to answer on the same socket.
func (r *replaceClient) halfClose() {
	r.t.Helper()
	if err := r.conn.CloseWrite(); err != nil {
		r.t.Fatalf("close write: %v", err)
	}
}

type replaceAck struct {
	OK     bool   `json:"ok"`
	Error  string `json:"error"`
	Size   int64  `json:"size"`
	Mode   uint32 `json:"mode"`
	Atomic bool   `json:"atomic"`
}

func (r *replaceClient) ack() replaceAck {
	r.t.Helper()
	_ = r.conn.SetDeadline(time.Now().Add(10 * time.Second))
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(r.conn, hdr); err != nil {
		r.t.Fatalf("read ack header: %v", err)
	}
	body := make([]byte, binary.BigEndian.Uint32(hdr))
	if _, err := io.ReadFull(r.conn, body); err != nil {
		r.t.Fatalf("read ack body: %v", err)
	}
	var a replaceAck
	if err := json.Unmarshal(body, &a); err != nil {
		r.t.Fatalf("decode ack %q: %v", string(body), err)
	}
	return a
}

// replaceOnce: one full request/reply on a fresh connection.
func replaceOnce(t *testing.T, path string, mode uint32, declared int64, payload []byte, half bool) replaceAck {
	t.Helper()
	c := newReplaceClient(t)
	c.header(map[string]any{"op": "replace_file", "path": path, "size": declared, "mode": mode})
	c.payload(payload)
	if half {
		c.halfClose()
	}
	return c.ack()
}

// orphans lists the temp files replace_file may have left in a directory.
func orphans(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dir, err)
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".pt-repl.") {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

func TestReplaceFileSwapsANewInodeInAndNeverTruncatesTheOldOne(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte("OLD-CONTENT"), 0644); err != nil {
		t.Fatal(err)
	}
	// A reader that opened the file BEFORE the replace. With write_file's
	// O_TRUNC it would go on to read zero bytes; here it must keep seeing the
	// whole old file, because the old inode was never touched.
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	ack := replaceOnce(t, path, 0640, 11, []byte("NEW-CONTENT"), false)
	if !ack.OK || ack.Error != "" {
		t.Fatalf("replace failed: %+v", ack)
	}
	if !ack.Atomic {
		t.Error("ack must say atomic:true — that is how a caller knows it did not get an in-place write")
	}
	if ack.Size != 11 || ack.Mode != 0640 {
		t.Errorf("ack size/mode = %d/%o, want 11/0640", ack.Size, ack.Mode)
	}
	if got, _ := os.ReadFile(path); string(got) != "NEW-CONTENT" {
		t.Errorf("file = %q, want NEW-CONTENT", string(got))
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0640 {
		t.Errorf("mode = %o, want 0640", st.Mode().Perm())
	}
	held, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if string(held) != "OLD-CONTENT" {
		t.Errorf("a reader holding the old fd saw %q — the old inode was modified in place", string(held))
	}
	if left := orphans(t, dir); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

func TestReplaceFileCreatesTheFileAndItsParentWhenAbsent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "deeper", "new.txt")
	ack := replaceOnce(t, path, 0, 5, []byte("hello"), false)
	if !ack.OK || ack.Error != "" {
		t.Fatalf("replace failed: %+v", ack)
	}
	if ack.Mode != 0644 {
		t.Errorf("mode = %o, want the 0644 default", ack.Mode)
	}
	if got, _ := os.ReadFile(path); string(got) != "hello" {
		t.Errorf("file = %q, want hello", string(got))
	}
	if left := orphans(t, filepath.Dir(path)); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

func TestReplaceFileLeavesTheTargetUntouchedWhenThePayloadStopsEarly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte("OLD-CONTENT"), 0644); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	// Declare 4096 bytes, send 7, then half-close: the caller died mid-upload.
	ack := replaceOnce(t, path, 0644, 4096, []byte("partial"), true)
	if ack.OK {
		t.Fatalf("a truncated payload must fail the write, got %+v", ack)
	}
	if ack.Error == "" {
		t.Error("a failed replace must carry an error")
	}
	if got, _ := os.ReadFile(path); string(got) != "OLD-CONTENT" {
		t.Errorf("file = %q — a failed replace must not touch the destination", string(got))
	}
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !after.ModTime().Equal(before.ModTime()) {
		t.Error("destination mtime moved — something wrote to it")
	}
	if left := orphans(t, dir); len(left) != 0 {
		t.Errorf("a failed replace left temp files behind: %v", left)
	}
}

func TestReplaceFileRefusesADirectoryTargetWithoutCreatingAnything(t *testing.T) {
	dir := t.TempDir()
	existing := filepath.Join(dir, "adir")
	if err := os.Mkdir(existing, 0755); err != nil {
		t.Fatal(err)
	}
	ack := replaceOnce(t, existing, 0644, 3, []byte("abc"), false)
	if ack.OK {
		t.Fatalf("replacing a directory must fail, got %+v", ack)
	}
	if !strings.Contains(ack.Error, "is a directory") {
		t.Errorf("error = %q, want an EISDIR", ack.Error)
	}
	if left := orphans(t, existing); len(left) != 0 {
		t.Errorf("temp files created inside the directory: %v", left)
	}

	// A trailing slash is the same claim, made about a path that does not exist
	// yet. It must NOT be answered by creating the directory it names.
	missing := filepath.Join(dir, "nope") + "/"
	ack = replaceOnce(t, missing, 0644, 3, []byte("abc"), false)
	if ack.OK {
		t.Fatalf("a path ending in / must fail, got %+v", ack)
	}
	if !strings.Contains(ack.Error, "is a directory") {
		t.Errorf("error = %q, want an EISDIR", ack.Error)
	}
	if _, err := os.Stat(filepath.Join(dir, "nope")); !os.IsNotExist(err) {
		t.Errorf("the refused path was created anyway (stat err = %v)", err)
	}
}

func TestReplaceFileRetriesACollidingTempNameAndGivesUpIfEveryNameIsTaken(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte("OLD-CONTENT"), 0644); err != nil {
		t.Fatal(err)
	}
	taken := replaceTempName(dir, "config.json", "aaaaaaaaaaaaaaaa")
	if err := os.WriteFile(taken, []byte("SOMEONE-ELSES-UPLOAD"), 0600); err != nil {
		t.Fatal(err)
	}
	real := replaceTempNonce
	t.Cleanup(func() { replaceTempNonce = real })

	// First name collides, the second is free: O_EXCL must cost a retry, not
	// the write — and must never open the name somebody else is uploading into.
	calls := 0
	replaceTempNonce = func() (string, error) {
		calls++
		if calls == 1 {
			return "aaaaaaaaaaaaaaaa", nil
		}
		return real()
	}
	ack := replaceOnce(t, path, 0644, 11, []byte("NEW-CONTENT"), false)
	if !ack.OK || ack.Error != "" {
		t.Fatalf("a single name collision must be retried, got %+v", ack)
	}
	if calls < 2 {
		t.Errorf("nonce asked for %d times, want a retry", calls)
	}
	if got, _ := os.ReadFile(path); string(got) != "NEW-CONTENT" {
		t.Errorf("file = %q, want NEW-CONTENT", string(got))
	}
	if got, _ := os.ReadFile(taken); string(got) != "SOMEONE-ELSES-UPLOAD" {
		t.Errorf("the colliding temp file was clobbered: %q", string(got))
	}

	// Every name collides: the write fails, and the destination — plus the file
	// that owns the name — survive untouched.
	replaceTempNonce = func() (string, error) { return "aaaaaaaaaaaaaaaa", nil }
	ack = replaceOnce(t, path, 0644, 6, []byte("LATEST"), false)
	if ack.OK {
		t.Fatalf("an unbreakable collision must fail the write, got %+v", ack)
	}
	if got, _ := os.ReadFile(path); string(got) != "NEW-CONTENT" {
		t.Errorf("file = %q — a failed replace must not touch the destination", string(got))
	}
	if got, _ := os.ReadFile(taken); string(got) != "SOMEONE-ELSES-UPLOAD" {
		t.Errorf("the colliding temp file was clobbered: %q", string(got))
	}
	if left := orphans(t, dir); len(left) != 1 || left[0] != filepath.Base(taken) {
		t.Errorf("temp files = %v, want only the pre-existing one", left)
	}
}

func TestReplaceFileRejectsABadRequestBeforeOpeningAnything(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		name string
		path string
		size int64
		want string
	}{
		{"no path", "", 3, "path required"},
		{"negative size", filepath.Join(dir, "x"), -1, "negative size"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ack := replaceOnce(t, tc.path, 0644, tc.size, nil, false)
			if ack.OK || ack.Error != tc.want {
				t.Fatalf("ack = %+v, want error %q", ack, tc.want)
			}
		})
	}
	if left := orphans(t, dir); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

func TestReplaceFileHandlesADestinationThatNearlyFillsNAMEMAX(t *testing.T) {
	// The temp name used to carry the destination's own name plus ~32 bytes, so
	// a legal 230-character filename overran NAME_MAX and replace_file answered
	// ENAMETOOLONG on a file write_file handles without complaint.
	dir := t.TempDir()
	long := strings.Repeat("l", 230) + ".json"
	path := filepath.Join(dir, long)
	if err := os.WriteFile(path, []byte("OLD"), 0644); err != nil {
		t.Fatal(err)
	}
	ack := replaceOnce(t, path, 0644, 3, []byte("NEW"), false)
	if !ack.OK || ack.Error != "" {
		t.Fatalf("a %d-character filename must replace like any other: %+v", len(long), ack)
	}
	if got, _ := os.ReadFile(path); string(got) != "NEW" {
		t.Errorf("file = %q, want NEW", string(got))
	}
	if left := orphans(t, dir); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

func TestReplaceTempNameIsFixedWidthAndFitsNAMEMAX(t *testing.T) {
	const nameMax = 255
	nonce := "0123456789abcdef"
	short := filepath.Base(replaceTempName("/d", "a", nonce))
	long := filepath.Base(replaceTempName("/d", strings.Repeat("l", 230)+".json", nonce))
	if len(short) != len(long) {
		t.Errorf("temp name width tracks the destination: %d vs %d", len(short), len(long))
	}
	if len(short) > nameMax {
		t.Errorf("temp name is %d bytes, over NAME_MAX", len(short))
	}
	for _, name := range []string{short, long} {
		if !strings.HasPrefix(name, ".pt-repl.") || !strings.HasSuffix(name, ".tmp") {
			t.Errorf("temp name %q lost the prefix/suffix a sweep recognises", name)
		}
	}
	// Same destination, same hint: an orphan can still be tied to its target.
	if a, b := replaceTempName("/d", "x", "1111111111111111"), replaceTempName("/d", "x", "2222222222222222"); a[:len(a)-21] != b[:len(b)-21] {
		t.Errorf("the hashed hint is not stable: %q vs %q", a, b)
	}
}
