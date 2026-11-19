package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A copy the guest wrote over in place and dated back (cp -p, rsync
// --inplace -t, shutil.copy2) keeps its size, mtime and inode, but not its
// ctime: it is the guest's own write, never adopted as head's copy.
func TestVolAdoptMatchesTheCopysCtime(t *testing.T) {
	head := "01J0000000000000000000000A"
	const ct = 1_700_000_000_123_456_789
	rec := vold.AdoptEntry{Path: "f", Vid: head, Size: 3, MtimeMs: 5, Ino: 12, CtimeNs: ct}
	for _, c := range []struct {
		name  string
		ctime int64
		rec   vold.AdoptEntry
		adopt bool
	}{
		{"the copy as placed", ct, rec, true},
		{"written over in place, mtime restored", ct + 1_000, rec, false},
		{"a record without a ctime", ct + 1_000, func() vold.AdoptEntry { r := rec; r.CtimeNs = 0; return r }(), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := &volimg.Entry{Path: "f", Type: volimg.TypeFile, Size: 3, MtimeNs: 5_000_000, CtimeNs: c.ctime, Ino: 12}
			volAdoptOps([]volimg.EntryOp{{Path: "f", Entry: e}}, []vold.AdoptEntry{c.rec}, nil)
			if got := volimg.VidString(e.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// The rename script reports each copy it put in place with the ctime it has
// there (the rename moved it), and none for a copy it kept out.
func TestVolChunkScriptReportsTheCtimeInPlace(t *testing.T) {
	d := t.TempDir()
	stat := func(p string) string {
		out, err := exec.Command("stat", "-c", "%s|%i|%F|%y", "--", p).Output()
		if err != nil {
			t.Fatal(err)
		}
		return string(out[:len(out)-1])
	}
	var ops []volChunkOp
	for _, n := range []string{"a b", "kept", "c"} {
		tmp := filepath.Join(d, ".pt-repl.sync"+n+".tmp")
		if err := os.WriteFile(tmp, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		ops = append(ops, volChunkOp{path: filepath.Join(d, n), tmp: tmp, id: stat(tmp), expect: "MISSING"})
	}
	if err := os.WriteFile(ops[1].path, []byte("guest's"), 0o644); err != nil {
		t.Fatal(err) // the guest wrote the path meanwhile: that copy is kept out
	}
	args := []string{"-c", volChunkScript, "sh"}
	for _, o := range ops {
		args = append(args, o.path, o.tmp, o.id, o.expect)
	}
	out, err := exec.Command("sh", args...).Output()
	if err != nil {
		t.Fatal(err)
	}
	ok, ctimes, parsed := volChunkAnswers(string(out), ops)
	if !parsed || !ok[0] || ok[1] || !ok[2] {
		t.Fatalf("answers %q: ok %v", out, ok)
	}
	for k, o := range ops {
		var want int64
		if ok[k] {
			var st syscall.Stat_t
			if err := syscall.Stat(o.path, &st); err != nil {
				t.Fatal(err)
			}
			want = st.Ctim.Nano()
		}
		if ctimes[k] != want {
			t.Fatalf("%s: ctime %d, want %d", o.path, ctimes[k], want)
		}
	}
}
