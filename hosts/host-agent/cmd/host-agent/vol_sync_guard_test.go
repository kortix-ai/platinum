package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func volGuardSh(t *testing.T, script string, args ...string) string {
	t.Helper()
	out, err := exec.Command("sh", append([]string{"-c", script, "sh"}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("sh: %v: %s", err, out)
	}
	return strings.TrimRight(string(out), "\n\x00")
}

// The guarded steps on a real filesystem, with the batched stat they decide
// by. A write in place that keeps the size and sets the mtime back (rsync -t
// --inplace, tar into an existing file, touch -r) keeps the inode and the
// mtime the guard compared, never the ctime: without the ctime it was
// removed or written over as if untouched.
func TestVolGuardSeesAWriteInPlaceWithTheMtimeSetBack(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "f")
	write := func(s string) {
		t.Helper()
		if err := os.WriteFile(f, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	stat := func() volLocal { return volParseLocal(volGuardSh(t, volStatAllScript, f)) }

	write("committed-AAAA")
	time.Sleep(20 * time.Millisecond)
	l := stat()
	if l.ctimeNs == 0 || !strings.HasPrefix(l.guard(), l.raw+"|") {
		t.Fatalf("batched stat %+v: no ctime", l)
	}
	st, err := os.Stat(f)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	write("guest-wrote-CC") // same size, in place
	if err := os.Chtimes(f, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	if now := stat(); now.raw != l.raw {
		t.Fatalf("the plain stat line moved (%q -> %q): the case this guards is not reproduced", l.raw, now.raw)
	}
	// The removal and the rename over it both leave the guest's write.
	if r := volGuardSh(t, volGuardScript, "D", f, l.guard()); r != "KEPT" {
		t.Fatalf("removal of the rewritten file: %s, want KEPT", r)
	}
	tmp := filepath.Join(dir, ".pt-repl.sync1.tmp")
	if err := os.WriteFile(tmp, []byte("head's-version"), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := volGuardSh(t, volGuardScript, "W", f, tmp, l.guard()); r != "KEPT" {
		t.Fatalf("rename over the rewritten file: %s, want KEPT", r)
	}
	if b, _ := os.ReadFile(f); string(b) != "guest-wrote-CC" {
		t.Fatalf("file holds %q", b)
	}
	// The chunk rename compares the same way.
	if err := os.WriteFile(tmp, []byte("head's-version"), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := strings.Split(volGuardSh(t, volChunkScript, f, tmp, "-", l.guard()), "\n")[0]; r != "KEPT" {
		t.Fatalf("chunk rename over the rewritten file: %s, want KEPT", r)
	}

	// Untouched since the stat: the steps act.
	l = stat()
	if r := volGuardSh(t, volGuardScript, "D", f, l.guard()); r != "DEL" {
		t.Fatalf("removal of the untouched file: %s, want DEL", r)
	}
	if _, err := os.Stat(f); !os.IsNotExist(err) {
		t.Fatalf("still there: %v", err)
	}

	// And the decision before the guard: the stat against the commit's
	// entry, whose ctime the rewrite moved past.
	write("committed-AAAA")
	time.Sleep(20 * time.Millisecond)
	l = stat()
	e := &volimg.Entry{Type: volimg.TypeFile, Size: uint64(l.size), Ino: l.ino, MtimeNs: l.mtimeNs, CtimeNs: l.ctimeNs}
	if !l.matches(e) {
		t.Fatalf("an untouched file does not match its entry: %+v vs %+v", l, e)
	}
	st, _ = os.Stat(f)
	time.Sleep(20 * time.Millisecond)
	write("guest-wrote-DD")
	_ = os.Chtimes(f, st.ModTime(), st.ModTime())
	if now := stat(); now.matches(e) {
		t.Fatalf("a rewrite with the mtime set back matches the committed entry")
	}
	if e.CtimeNs = 0; !stat().matches(e) {
		t.Fatal("an entry without a ctime must be matched as before")
	}
}

// A symlink's target may hold "|": the batched stat line keeps it whole
// after the ctime.
func TestVolParseLocalLinkWithCtime(t *testing.T) {
	l := volParseLocal("7|42|symbolic link|2026-11-02 10:00:00.123456789 +0000|2026-11-02 10:00:01.5 +0000|a|b")
	if !l.isLink || l.target != "a|b" || l.ctimeNs == 0 || l.raw != "7|42|symbolic link|2026-11-02 10:00:00.123456789 +0000" {
		t.Fatalf("%+v", l)
	}
	old := volParseLocal("7|42|regular file|2026-11-02 10:00:00.123456789 +0000")
	if old.ctimeNs != 0 || old.guard() != old.raw || !old.exists {
		t.Fatalf("a line without the ctime: %+v", old)
	}
}
