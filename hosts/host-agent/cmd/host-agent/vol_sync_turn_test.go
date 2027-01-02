package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A path that is something else at head by now becomes that here, and what a
// program does with it meanwhile stays: the file is its own then, or it goes
// on writing to a conflict copy. What head has below a folder that cannot be
// made waits, and the rest of the sync does not.
func TestVolSyncPathThatBecameSomethingElse(t *testing.T) {
	const sbx, mount = "sbx_turn", "vm_turn"
	const folder = "x/ x/kid.db=SQL x/more/ x/more/link->to"
	mine := func(x string) error { return os.WriteFile(x, []byte("mine"), 0o644) }
	saved := func(x string) error { // by a rename, as an editor does
		if err := os.WriteFile(x+".new", []byte("mine"), 0o644); err != nil {
			return err
		}
		return os.Rename(x+".new", x)
	}
	never := func(string) error { return errors.New("asked to make it all the same") }
	copied := func(x string) error { return os.WriteFile(x+" ("+volSwapLabel()+")", []byte("mine"), 0o644) }
	database := func(x string) error { return os.WriteFile(x+"-wal", []byte("log"), 0o644) }
	allCopied := func(x string) error {
		for n := 2; n <= volAsideNames; n++ {
			if err := os.WriteFile(fmt.Sprintf("%s (%s %d)", x, volSwapLabel(), n), []byte("mine"), 0o644); err != nil {
				return err
			}
		}
		return copied(x)
	}
	for _, tc := range []struct {
		name     string
		was, now string // what x is in this mount's commit, and at head: a folder, a link, a file
		answers  string // the agent's. Empty: an older one
		when     string // the program comes before this step
		program  func(x string) error
		want     string
		result   [2]int // applied, and behind: it is synced again
	}{
		{"file to folder", "old", "/", "DEL", "", nil, folder, [2]int{4, 0}},
		{"file to link", "old", "->to", "DEL", "", nil, "x->to", [2]int{1, 0}},
		{"link to folder", "->me", "/", "DEL", "", nil, folder, [2]int{4, 0}},
		{"link to link", "->me", "->to", "", "", nil, "x->to", [2]int{1, 0}},
		{"folder to link", "/", "->to", "", "", nil, "x->to", [2]int{1, 0}},
		{"folder to file", "/", "new", "OK", "", nil, "x=new", [2]int{1, 0}},
		{"new link", "", "->to", "", "", nil, "x->to", [2]int{1, 0}},
		{"an older agent, to folder", "old", "/", "", "", nil, folder, [2]int{4, 0}},
		{"an older agent, to link", "old", "->to", "", "", nil, "x->to", [2]int{1, 0}},

		{"open, to folder", "old", "/", "BUSY", "mkdir x", never, "x=old", [2]int{0, 1}},
		{"open, to link", "old", "->to", "BUSY", "link", never, "x=old", [2]int{0, 1}},
		{"open for long, to folder", "old", "/", "BUSY, BUSY", "", nil, folder + " x (conflict)=old", [2]int{4, 0}},
		{"open for long, to link", "old", "->to", "BUSY, BUSY", "", nil, "x->to x (conflict)=old", [2]int{1, 0}},
		{"open for long, and there is a copy", "old", "->to", "BUSY, BUSY", "aside", copied, "x->to x (conflict)=old x (conflict)=mine", [2]int{1, 0}},
		{"open for long, and no name is free", "old", "/", "BUSY, BUSY", "aside", allCopied, "x=old" + strings.Repeat(" x (conflict)=mine", volAsideNames), [2]int{0, 1}},
		{"open for long, and changed since", "old", "/", "BUSY, KEPT", "", nil, folder + " x (conflict)=old", [2]int{4, 0}},
		{"open for long, and saved just then", "old", "/", "BUSY, BUSY", "aside", saved, "x=mine", [2]int{0, 1}},
		{"the same, and the sync after it", "old", "/", "BUSY, BUSY, ", "aside", saved, "x=mine", [2]int{0, 0}},
		{"open, and changed before the 5 s", "old", "/", "KEPT", "aside", never, "x=old", [2]int{0, 0}},
		{"a database open for long", "old", "/", "BUSY, BUSY", "aside", database, "x=old x-wal=log", [2]int{0, 1}},
		{"changed before it is removed", "old", "/", "KEPT", "", nil, "x=old", [2]int{0, 0}},
		{"changed before it is removed, an older agent", "old", "->to", "", "take", mine, "x=mine", [2]int{0, 0}},
		{"changed before the sync", "old", "/", "", "commit", mine, "x=mine", [2]int{0, 0}},

		{"made again before the folder", "old", "/", "DEL", "mkdir x", mine, "x=mine", [2]int{0, 0}},
		{"made again before the link", "old", "->to", "DEL", "link", mine, "x=mine", [2]int{0, 0}},
		{"made again before the file", "/", "new", "KEPT", "swap", mine, "x=mine", [2]int{0, 0}},
		{"made before the new link", "", "->to", "", "link", mine, "x=mine", [2]int{0, 0}},
		{"another link before the new one", "", "->to", "", "link", func(x string) error { return os.Symlink("me", x) }, "x->me", [2]int{0, 0}},
		{"a folder before the new link", "", "->to", "", "link", func(x string) error { return os.Mkdir(x, 0o755) }, "x/", [2]int{0, 0}},
		{"a file in the place of the link", "->me", "->to", "", "link", saved, "x=mine", [2]int{0, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			x := filepath.Join(d.root, "x")
			entries := func(what string, vid byte) []*volimg.Entry {
				v := [16]byte{vid}
				link := func(p, to string) *volimg.Entry {
					return &volimg.Entry{Path: p, Type: volimg.TypeSymlink, Mode: 0o120777, Size: uint64(len(to)), Target: to, Vid: v}
				}
				to, isLink := strings.CutPrefix(what, "->")
				switch {
				case what == "":
					return nil
				case isLink:
					return []*volimg.Entry{link("x", to)}
				case what == "/" && vid == 1:
					return []*volimg.Entry{{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: v}}
				case what == "/":
					es := []*volimg.Entry{{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: v}, d.with("x/kid.db", vid, []byte("SQL")),
						{Path: "x/more", Type: volimg.TypeDir, Mode: 0o40755, Vid: v}, link("x/more/link", "to")}
					if tc.result[0] == 0 { // a database, which goes its own way
						es = append(es, d.with("x/kid.db-wal", vid, []byte("log")))
					}
					return es
				}
				return []*volimg.Entry{d.with("x", vid, []byte(what))}
			}
			base := entries(tc.was, 1)
			switch {
			case tc.was == "/":
				_ = os.Mkdir(x, 0o755)
			case strings.HasPrefix(tc.was, "->"):
				_ = os.Symlink(tc.was[2:], x)
			case tc.was != "":
				d.here(base[0], []byte(tc.was))
			}
			d.base, d.head = d.commit("vc_base", base...), d.commit("vc_head", entries(tc.now, 2)...)

			var mu sync.Mutex
			records := map[string]vold.AdoptEntry{}
			d.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				defer mu.Unlock()
				for _, a := range b.Adopt {
					records[a.Path] = a
				}
			}
			before := func(step string) string {
				if tc.program != nil && step == tc.when {
					if err := tc.program(x); err != nil {
						t.Error(err)
					}
				}
				return ""
			}
			d.rig.commit = func(w http.ResponseWriter, _ *http.Request) {
				before("commit")
				_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_base", Outcome: "noop", HeadCommitID: "vc_base"})
			}
			rounds := strings.Split(tc.answers, ", ")
			var answers []string
			turnGuest(t, sbx, tc.answers != "", nil, before, func(f volSwapReq) string {
				if len(answers) == 0 || filepath.Dir(f.Path) != d.root {
					return "OK"
				}
				said := answers[0]
				answers = answers[1:]
				if f.Expect != nil && (swapStamp(t, f.Path).Ino != f.Expect.Ino || swapStamp(t, f.Path).Size != f.Expect.Size) {
					t.Errorf("%+v expects %+v, there is %+v", f, f.Expect, swapStamp(t, f.Path))
				}
				return said
			})
			var r map[string]any
			for i, round := range rounds {
				if answers = strings.Fields(round); i > 0 {
					defer func(d time.Duration) { volSwapBusyFor = d }(volSwapBusyFor)
					volSwapBusyFor = 0
				}
				r = d.rig.sync(t)
			}
			behind, _ := r["behind"].(int)
			if got := [2]int{r["applied"].(int), behind}; got != tc.result || (r["mountedCommitId"] == nil) != (behind > 0) {
				t.Errorf("result %v, want %v applied and behind", r, tc.result)
			}
			if waits := !volSwapStateOf(mount, x).busySince.IsZero(); waits != (behind > 0) && rounds[len(rounds)-1] != "" {
				t.Errorf("it is known since when the file is open: %v", waits)
			}
			volSwapNote(mount, x, volSwapState{})
			if got := turnTree(d.root); got != tc.want {
				t.Errorf("there is %q, want %q", got, tc.want)
			}
			// What the next commit takes for head's.
			mu.Lock()
			defer mu.Unlock()
			if st, err := os.Lstat(x); err == nil {
				e := &volimg.Entry{Path: "x", Type: volimg.TypeFile, Size: uint64(st.Size()), Ino: swapStamp(t, x).Ino, MtimeNs: st.ModTime().UnixNano()}
				if st.IsDir() {
					e.Type = volimg.TypeDir
				} else if st.Mode()&fs.ModeSymlink != 0 {
					e.Type = volimg.TypeSymlink
				}
				a, ok := records["x"]
				if heads := tc.result[0] > 0; (ok && volAdoptMatches(e, a)) != heads {
					t.Errorf("recorded as head's: %v, want %v (%+v)", !heads, heads, a)
				}
			}
			turnNothingAhead(t, d.root, records)
		})
	}
}

// turnNothingAhead checks that no record is left of what was not made: it
// would take what a program makes there later for head's.
func turnNothingAhead(t *testing.T, root string, records map[string]vold.AdoptEntry) {
	t.Helper()
	for p, a := range records {
		if _, err := os.Lstat(filepath.Join(root, p)); err == nil {
			continue
		}
		for _, e := range []*volimg.Entry{{Type: volimg.TypeDir, Ino: 1}, {Type: volimg.TypeSymlink, Target: "to", Size: 2, Ino: 1}} {
			if volAdoptMatches(e, a) {
				t.Errorf("%s was not made, and a program's own would pass as head's: %+v", p, a)
			}
		}
	}
}

// A folder that cannot be made fails the sync. What it did make is recorded,
// and nothing is left of what it did not.
func TestVolSyncFolderThatCannotBeMade(t *testing.T) {
	const sbx, mount = "sbx_full", "vm_full"
	d := newSwapDrive(t, sbx, mount)
	dir := func(p string) *volimg.Entry {
		return &volimg.Entry{Path: p, Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{2}}
	}
	d.base = d.commit("vc_base")
	d.head = d.commit("vc_head", dir("x"), dir("x/more"), &volimg.Entry{Path: "x/more/link", Type: volimg.TypeSymlink, Mode: 0o120777, Size: 2, Target: "to", Vid: [16]byte{2}})
	var mu sync.Mutex
	records := map[string]vold.AdoptEntry{}
	d.rig.adopt = func(r *http.Request) {
		var b struct{ Adopt []vold.AdoptEntry }
		_ = json.NewDecoder(r.Body).Decode(&b)
		mu.Lock()
		defer mu.Unlock()
		for _, a := range b.Adopt {
			records[a.Path] = a
		}
	}
	turnGuest(t, sbx, true, nil, func(step string) string {
		if step == "mkdir more" {
			return "no space left on device"
		}
		return ""
	}, nil)
	if r, failed := d.rig.run(); !strings.Contains(failed, "no space left") {
		t.Errorf("it did not fail: %v %q", r, failed)
	}
	mu.Lock()
	defer mu.Unlock()
	if got := turnTree(d.root); got != "x/" {
		t.Errorf("there is %q", got)
	}
	if a := records["x"]; a.Ino == 0 || a.Ino != swapStamp(t, d.root+"/x").Ino {
		t.Errorf("the folder is recorded as %+v", a)
	}
	turnNothingAhead(t, d.root, records)
}

// The host agent can end at any point of a sync that sets a file aside. What
// is there then goes to the volume with the next commit, so at no time is
// there anything but the program's file, whole and once, and what head has.
// cut counts the requests the guest gets, and the pieces of its answers.
func TestVolSyncEndsWhileItSetsAFileAside(t *testing.T) {
	const sbx, mount = "sbx_aside", "vm_aside"
	defer func(d time.Duration) { volSwapBusyFor = d }(volSwapBusyFor)
	volSwapBusyFor = 0
	want := []string{"x=old", "x (conflict)=old", "x/ x (conflict)=old"}
	seen := map[string]bool{}
	for cut, over := 1, false; !over && cut < 200; cut++ {
		t.Run(strconv.Itoa(cut), func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			d.base = d.commit("vc_base", d.has("x"))
			d.head = d.commit("vc_head", &volimg.Entry{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{2}})
			volSwapNote(mount, d.root+"/x", volSwapState{busySince: time.Now()})
			defer volSwapNote(mount, d.root+"/x", volSwapState{})
			var n atomic.Int32
			turnGuest(t, sbx, true, func() bool { return int(n.Add(1)) >= cut }, func(string) string { return "" }, func(f volSwapReq) string {
				return "BUSY"
			})
			r, failed := d.rig.run()
			over = r["applied"] == 1
			got := turnTree(d.root)
			if !slices.Contains(want, got) || over && got != want[2] {
				t.Errorf("%v %s: there is %q", r, failed, got)
			}
			seen[got] = true
		})
	}
	if len(seen) != len(want) {
		t.Errorf("not all of it was seen: %v", seen)
	}
}

// A file that was open for long and cannot be set aside is still in the way, and
// the mount is behind until it is gone. Nothing may touch it meanwhile: the
// agent, asked to take an open file by force, renames it and puts it back. Its
// ctime is another one then, so the sync after that took it for the guest's own
// change and called the mount current.
func TestVolSyncStaysBehindUntilTheFileIsAside(t *testing.T) {
	const sbx, mount = "sbx_stays", "vm_stays"
	defer func(d time.Duration) { volSwapBusyFor = d }(volSwapBusyFor)
	d := newSwapDrive(t, sbx, mount)
	x := filepath.Join(d.root, "x")
	d.base = d.commit("vc_base", d.has("x"))
	d.head = d.commit("vc_head", &volimg.Entry{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{2}})
	turnGuest(t, sbx, true, nil, func(string) string { return "" }, func(f volSwapReq) string {
		if got := swapStamp(t, x); *got != *f.Expect {
			return "KEPT"
		} else if !f.Force {
			return "BUSY"
		}
		if err := errors.Join(os.Rename(x, x+".kept"), os.Rename(x+".kept", x)); err != nil {
			t.Error(err)
		}
		return "KEPT"
	})
	path, bin := os.Getenv("PATH"), t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "mv"), []byte("#!/bin/sh\n[ \"$1\" = --help ] && echo ' -T'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+path) // mv does nothing
	for pass := 1; pass <= 4; pass++ {
		if r := d.rig.sync(t); r["behind"] != 1 || r["mountedCommitId"] != nil || turnTree(d.root) != "x=old" {
			t.Fatalf("pass %d: result %v, there is %q", pass, r, turnTree(d.root))
		}
		volSwapBusyFor = 0
	}
	t.Setenv("PATH", path)
	if r := d.rig.sync(t); r["applied"] != 1 || r["behind"] != nil || r["mountedCommitId"] != "vc_head" || turnTree(d.root) != "x/ x (conflict)=old" {
		t.Errorf("result %v, there is %q", r, turnTree(d.root))
	}
	if st := volSwapStateOf(mount, x); st != (volSwapState{}) {
		t.Errorf("it still counts as open: %+v", st)
	}
}

// The agent may say of a database that a program has open that it has changed,
// as it looks at that first. It stays with that program all the same, which
// goes on with it: SQLite refuses to write to a database that was moved, and
// without its -wal the last commits are gone.
func TestVolSyncLeavesADatabaseToItsProgram(t *testing.T) {
	needPython3SQLite(t)
	const sbx, mount = "sbx_db", "vm_db"
	defer func(d time.Duration) { volSwapBusyFor = d }(volSwapBusyFor)
	volSwapBusyFor = 0
	const program = `import sqlite3,sys
c=sqlite3.connect(sys.argv[1],isolation_level=None); mode=sys.argv[2]; c.execute('pragma synchronous=off')
if mode!='new':
    c.execute('pragma journal_mode='+mode); c.execute('create table t(a)'); c.execute('pragma wal_checkpoint(truncate)')
else:
    c.execute('begin'); c.execute('create table t(a)')
for l in sys.stdin:
    try: c.execute('insert into t values(1)'); mode!='new' or c.in_transaction and l=='end\n' and c.execute('commit'); print('ok',flush=True)
    except Exception as e: print(e,flush=True)
c.close(); c=sqlite3.connect(sys.argv[1]); print(c.execute('select count(*) from t').fetchone()[0],c.execute('pragma integrity_check').fetchone()[0])
`
	for _, mode := range []string{"wal", "delete", "new"} { // new: its first transaction, so it is empty yet
		t.Run(mode, func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			x := filepath.Join(d.root, "x")
			py := exec.Command("python3", "-c", program, x, mode)
			in, _ := py.StdinPipe()
			out, _ := py.StdoutPipe()
			if err := py.Start(); err != nil {
				t.Fatal(err)
			}
			defer py.Wait()
			defer in.Close()
			said := bufio.NewScanner(out)
			insert := func(l string) {
				t.Helper()
				if _, err := io.WriteString(in, l+"\n"); err != nil || !said.Scan() || said.Text() != "ok" {
					t.Errorf("the program cannot write: %v %q", err, said.Text())
				}
			}
			insert("")
			var e *volimg.Entry
			if b, err := os.ReadFile(x); err != nil {
				t.Fatal(err)
			} else {
				st := swapStamp(t, x)
				e = d.file("x", 1, uint64(len(b)))
				e.Ino, e.MtimeNs, e.CtimeNs = st.Ino, st.MtimeNs, st.CtimeNs
			}
			d.base = d.commit("vc_base", e)
			d.head = d.commit("vc_head", &volimg.Entry{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{2}})
			volSwapNote(mount, x, volSwapState{busySince: time.Now()})
			defer volSwapNote(mount, x, volSwapState{})
			turnGuest(t, sbx, true, nil, func(string) string { return "" }, func(f volSwapReq) string {
				insert("")
				return "KEPT"
			})
			if r := d.rig.sync(t); r["behind"] != 1 || r["mountedCommitId"] != nil {
				t.Errorf("result %v, want it synced again", r)
			}
			if got := swapStamp(t, x).Ino; got != e.Ino {
				t.Errorf("another file is there: %d, was %d", got, e.Ino)
			}
			insert("end")
			in.Close()
			if said.Scan(); said.Text() != "3 ok" {
				t.Errorf("the database has %q", said.Text())
			}
			if m, _ := filepath.Glob(d.root + "/*conflict*"); len(m) > 0 {
				t.Errorf("there is %q", m)
			}
		})
	}
}

// An agent without swap_files: what a program goes on writing to becomes a
// conflict copy, or stays if it is a database. A file nobody uses goes, and
// leaves no copy.
func TestVolSyncTakesAnOpenFileFromAnOlderAgent(t *testing.T) {
	const sbx, mount = "sbx_older", "vm_older"
	open := func(t *testing.T, x string) *os.File {
		f, err := os.OpenFile(x, os.O_RDWR|os.O_APPEND, 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { f.Close() })
		return f
	}
	writes := func(t *testing.T, x string) func() {
		f := open(t, x)
		return func() {
			if _, err := f.WriteString(", and more"); err != nil {
				t.Error(err)
			}
		}
	}
	maps := func(t *testing.T, x string) func() {
		f := open(t, x)
		m, err := syscall.Mmap(int(f.Fd()), 0, 3, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
		if err != nil {
			t.Fatal(err)
		}
		f.Close()
		return func() { copy(m, "new"); _ = syscall.Munmap(m) }
	}
	for _, tc := range []struct {
		name, has string
		program   func(t *testing.T, x string) func() // what it does after the sync
		mv        string                              // runs before the guest's mv
		want      string
		behind    any
	}{
		{"nobody uses it", "old", nil, "", "x/", nil},
		{"open for writing", "old", writes, "", "x/ x (conflict)=old, and more", nil},
		{"mapped, and closed", "old", maps, "", "x/ x (conflict)=new", nil},
		{"written right before the rename", "old", nil, "printf mine > x", "x/ x (conflict)=mine", nil},
		{"it cannot be renamed", "old", nil, "exit 1", "x=old", 1},
		{"a database nobody uses", "SQLite format 3", nil, "", "x/", nil},
		{"an open database", "SQLite format 3", writes, "", "x=SQLite format 3, and more", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			x := filepath.Join(d.root, "x")
			d.base = d.commit("vc_base", d.here(d.with("x", 1, []byte(tc.has)), []byte(tc.has)))
			d.head = d.commit("vc_head", &volimg.Entry{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{2}})
			then := func() {}
			if tc.program != nil {
				then = tc.program(t, x)
			}
			if tc.mv != "" {
				mv, err := exec.LookPath("mv")
				if err != nil {
					t.Fatal(err)
				}
				bin := t.TempDir()
				if err := os.WriteFile(filepath.Join(bin, "mv"), []byte("#!/bin/sh\nif [ \"$1\" != --help ]; then cd "+d.root+"; "+tc.mv+"; fi\nexec "+mv+" \"$@\"\n"), 0o755); err != nil {
					t.Fatal(err)
				}
				t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			}
			turnGuest(t, sbx, false, nil, func(string) string { return "" }, nil)
			r := d.rig.sync(t)
			if then(); r["behind"] != tc.behind || turnTree(d.root) != tc.want {
				t.Errorf("result %v, want it behind: %v; there is %q, want %q", r, tc.behind, turnTree(d.root), tc.want)
			}
		})
	}
}

// Setting a file aside is one mv, and a program may come right before it. mv is
// what the guest has as one: at runs first, unless it is only asked for help.
// One of busybox has no -T, and its stat does not say when a file was made. With
// "same", every file has the same inode number.
func TestVolSetAside(t *testing.T) {
	const sbx = "sbx_mv"
	mv, err := exec.LookPath("mv")
	stat, serr := exec.LookPath("stat")
	if err := errors.Join(err, serr); err != nil {
		t.Fatal(err)
	}
	long := strings.Repeat("\u00e9", 125) + ".md" // 253 bytes
	for _, tc := range []struct {
		name, file, has, at string
		logged, want        string // logged unless it is set aside, or belongs to a database
	}{
		{"nobody comes", "x", "-T", "", "", "x (conflict)=old"},
		{"mv fails", "x", "-T", "exit 1", "STAYS\\n", "x=old"},
		{"another file is there by then", "x", "-T", `printf mine > new; "$MV" new x`, "STAYS\\n", "x=mine"},
		{"another file is there by then, the same inode number", "x", "-T, same", `rm x; printf mine > x`, "STAYS\\n", "x=mine"},
		{"a database is there by then", "x", "-T", `printf 'SQLite format 3' > new; "$MV" new x; printf log > x-wal`, "STAYS\\n", "x=SQLite format 3 x-wal=log"},
		{"a link is there by then", "x", "same", `rm x; ln -s to x`, "STAYS\\n", "x->to"},
		{"a link to a file is there by then", "x", "same", `rm x; printf mine > to; ln -s to x`, "STAYS\\n", "to=mine x->to"},
		{"a folder is there by then", "x", "same", `rm x; mkdir x; printf mine > x/kid`, "STAYS\\n", "x/ x/kid=mine"},
		{"a folder was there all the time", "x/", "-T", "printf called > called", "STAYS\\n", "x/"},
		{"another file is there by then, and one more after the mv", "x", "-T", `printf mine > new; "$MV" new x; "$MV" "$@"; printf more > x; exit`, "STAYS, and there is another ", "x=more x (conflict)=mine"},
		{"another file is there by then, and a folder has the name, busybox", "x", "", `printf mine > new; "$MV" new x; mkdir "$to"`, "STAYS, and there is another ", "x=mine x (conflict)/"},
		{"it is gone by then", "x", "-T", "rm x", "STAYS\\n", ""},
		{"a folder has the name by then", "x", "-T", `mkdir "$to"`, "STAYS, and there is another ", "x=old x (conflict)/"},
		{"the same, and the guest ends there", "x", "-T", `mkdir "$to"; "$MV" "$@"; kill -9 $PPID; exit`, "exit -1", "x=old x (conflict)/"},
		{"a folder has the name by then, busybox", "x", "", `mkdir "$to"`, "STAYS, and there is another ", "x=old x (conflict)/"},
		{"a file has the name by then", "x", "-T", `printf mine > "$to"`, "STAYS, and there is another ", "x=old x (conflict)=mine"},
		{"the -wal of a database", "x-wal", "-T", "", "", "x=db x-wal=old"},
		{"a long name", long, "-T", "", "", strings.Repeat("\u00e9", 112) + " (conflict).md=old"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, bin := t.TempDir(), t.TempDir()
			script := "#!/bin/sh\nif [ \"$1\" = --help ]; then echo 'mv " + tc.has + "'; exit 0; fi\nfor to; do :; done\nif [ ! -e " + bin + "/came ]; then touch " + bin + "/came; cd " + root + " || exit 1\n" + tc.at + "\nfi\nexec \"$MV\" \"$@\"\n"
			if err := os.WriteFile(filepath.Join(bin, "mv"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			format := "f=$2; "
			if !strings.Contains(tc.has, "-T") {
				format += "f=${f% %w}; "
			}
			if strings.Contains(tc.has, "same") {
				format += "f=7${f#%i}; "
			}
			if err := os.WriteFile(filepath.Join(bin, "stat"), []byte("#!/bin/sh\n"+format+"shift 2; exec "+stat+" -c \"$f\" \"$@\"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			file, isDir := strings.CutSuffix(tc.file, "/")
			if isDir {
				err = os.Mkdir(filepath.Join(root, file), 0o755)
			} else {
				err = os.WriteFile(filepath.Join(root, file), []byte("old"), 0o644)
			}
			if err != nil {
				t.Fatal(err)
			}
			if db, ok := strings.CutSuffix(tc.file, "-wal"); ok {
				_ = os.WriteFile(filepath.Join(root, db), []byte("db"), 0o644)
			}
			t.Setenv("MV", mv)
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			fakeGuest(t, sbx, volGuestExec)
			var logged strings.Builder
			log.SetOutput(&logged)
			defer log.SetOutput(os.Stderr)
			ino := swapStamp(t, filepath.Join(root, file)).Ino
			if strings.Contains(tc.has, "same") {
				ino = 7
			}
			aside, err := volGuestFS{sandboxID: sbx, root: root}.setAside(t.Context(), file, ino)
			if err != nil || aside != (tc.logged == "" && !strings.HasSuffix(tc.file, "-wal")) || !strings.Contains(logged.String(), tc.logged) || tc.logged == "" && logged.Len() > 0 {
				t.Errorf("aside: %v, %v; logged %q", aside, err, logged.String())
			}
			if got := turnTree(root); got != tc.want {
				t.Errorf("there is %q, want %q", got, tc.want)
			}
		})
	}
}

// Only the script's own answer, for the file and a name it was given, says that
// the file is gone from its path.
func TestVolSetAsideNoAnswer(t *testing.T) {
	const sbx = "sbx_mute"
	fakeGuest(t, sbx, func(map[string]json.RawMessage, net.Conn) {}) // it ends the call, and may be at work still
	for name, ask := range map[string]func(volGuestFS) error{
		"a file to a folder": func(g volGuestFS) error { _, err := g.setAside(t.Context(), "x", 7); return err },
		"a delete": func(g volGuestFS) error {
			_, err := g.takeAway(t.Context(), []volGuardOp{{path: "x"}}, map[string]volLocal{"x": {exists: true, ino: 7}})
			return err
		},
	} {
		held := &volHeld{}
		if err := ask(volGuestFS{sandboxID: sbx, root: "/data", held: held}); err == nil || !held.unsure.Load() {
			t.Errorf("%s: %v, and the hold on commits is given back at once: %v", name, err, !held.unsure.Load())
		}
	}
}

func TestVolSetAsideAnswer(t *testing.T) {
	const sbx = "sbx_says"
	for _, tc := range []struct {
		name, says string // %s: the first name
		exit       int
		aside      bool
	}{
		{"as asked", "ASIDE 7 %s\n", 0, true},
		{"and then it fails", "ASIDE 7 %s\n", 1, false},
		{"another file", "ASIDE 8 %s\n", 0, false},
		{"another name", "ASIDE 7 %s 3\n", 0, false},
		{"cut off", "ASIDE 7 %.9s", 0, false},
		{"no name", "ASIDE 7 \n", 0, false},
		{"and more", "ASIDE 7 %s\nSTAYS\n", 0, false},
		{"nothing", "", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
				var cmd []string
				_ = json.Unmarshal(req["cmd"], &cmd)
				says := tc.says
				if strings.Contains(says, "%") {
					says = fmt.Sprintf(says, cmd[6])
				}
				_ = writeJSON(c, volGuestFileResp{OK: tc.exit == 0, ExitCode: tc.exit, Stdout: says})
			})
			if aside, err := (volGuestFS{sandboxID: sbx, root: "/data"}).setAside(t.Context(), "x", 7); err != nil || aside != tc.aside {
				t.Errorf("aside: %v, %v", aside, err)
			}
		})
	}
}

var turnLabel = regexp.MustCompile(` \(conflict [^)]*\)`)

// turnTree is what is below root: x/, x->to, x=content.
func turnTree(root string) string {
	var tree []string
	_ = filepath.WalkDir(root, func(p string, e fs.DirEntry, _ error) error {
		name, _ := filepath.Rel(root, p)
		name = turnLabel.ReplaceAllString(name, " (conflict)")
		if to, err := os.Readlink(p); err == nil {
			tree = append(tree, name+"->"+to)
		} else if e.IsDir() && name != "." {
			tree = append(tree, name+"/")
		} else if b, err := os.ReadFile(p); err == nil {
			tree = append(tree, name+"="+string(b))
		}
		return nil
	})
	return strings.Join(tree, " ")
}

// turnGuest is a guest whose agent says swap to each file of a swap_files,
// and does it. before runs ahead of each step, and may say why a folder is not
// made. Once gone says so, the agent does and says nothing more.
func turnGuest(t *testing.T, sbx string, native bool, gone func() bool, before func(step string) string, swap func(f volSwapReq) string) {
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		if gone != nil && gone() {
			return
		}
		if gone != nil {
			c = &turnConn{c, gone}
		}
		var r volGuestFileReq
		b, _ := json.Marshal(req)
		_ = json.Unmarshal(b, &r)
		out := volGuestFileResp{OK: true}
		switch r.Op {
		case "agent_info":
			caps := []string{vold.GuestCap, volGuestStageCap}
			if native {
				caps = append(caps, volGuestSwapCap)
			}
			_ = writeJSON(c, volGuestResp{OK: true, Caps: caps})
			return
		case "exec":
			switch {
			case len(r.Cmd) > 2 && r.Cmd[2] == volLinkScript:
				before("link")
			case len(r.Cmd) > 4 && r.Cmd[2] == volGuardScript:
				before(r.Cmd[4])
			case len(r.Cmd) > 2 && r.Cmd[2] == volTakeAwayScript:
				before("take")
			case len(r.Cmd) > 2 && r.Cmd[2] == volAsideScript:
				before("aside")
			}
			volGuestExec(req, c)
			return
		case "mkdir":
			if why := before("mkdir " + filepath.Base(r.Path)); why != "" {
				out = volGuestFileResp{Error: why}
			} else if err := os.MkdirAll(r.Path, 0o755); err != nil {
				out = volGuestFileResp{Error: err.Error()}
			}
		case "delete_path":
			if err := os.Remove(r.Path); err != nil {
				out = volGuestFileResp{Error: err.Error()}
			}
		case "stage_files", "replace_file":
			if r.Op == "replace_file" {
				r.Files = []volStageFileReq{{Path: r.Path, Size: r.Size}}
			}
			for _, f := range r.Files {
				b := make([]byte, f.Size)
				_, _ = io.ReadFull(c, b)
				said := ""
				if err := os.WriteFile(f.Path, b, 0o644); err != nil {
					said = err.Error()
				} else if f.MtimeNs != 0 {
					_ = os.Chtimes(f.Path, time.Unix(0, f.MtimeNs), time.Unix(0, f.MtimeNs))
				}
				out.Results = append(out.Results, said)
			}
		case "swap_files":
			before("swap")
			for _, f := range r.Swaps {
				said := swap(f)
				switch said {
				case "DEL":
					_ = os.Remove(f.Path)
				case "OK":
					_ = os.Rename(f.Tmp, f.Path)
					said = "OK 7"
				default:
					_ = os.Remove(f.Tmp)
				}
				out.Results = append(out.Results, said)
			}
		default:
			t.Errorf("asked %s", r.Op)
		}
		_ = writeJSON(c, out)
	})
}

// turnConn is a guest's connection that no answer goes over once gone.
type turnConn struct {
	net.Conn
	gone func() bool
}

func (c *turnConn) Write(b []byte) (int, error) {
	if c.gone() {
		_ = c.Close()
		return 0, net.ErrClosed
	}
	return c.Conn.Write(b)
}
