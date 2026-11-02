package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The drive sync's SQLite sets, run the way the guest runs them (sh and
// coreutils over a directory standing in for the mount) and read back by
// real SQLite (python3's module): a reader that opens the database between
// any two steps, or after a crash at any point, finds either the guest's
// committed version or head's, whole.

const sqliteFixtures = "../../internal/volimg/testdata/sqlite/"

func sqliteFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(sqliteFixtures + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// sqliteRows opens a copy of dir's database x.db (with its -wal and
// -journal, as a reader in the guest would find them) and returns its row
// count, or "none" when there is no database file.
func sqliteRows(t *testing.T, dir string) string {
	t.Helper()
	if _, err := os.Stat(filepath.Join(dir, "x.db")); err != nil {
		return "none"
	}
	cp := t.TempDir()
	for _, s := range []string{"", "-wal", "-journal"} {
		if b, err := os.ReadFile(filepath.Join(dir, "x.db"+s)); err == nil {
			if err := os.WriteFile(filepath.Join(cp, "x.db"+s), b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	out, err := exec.Command("python3", "-c", `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
ok=c.execute("pragma integrity_check").fetchone()[0]
print(c.execute("select count(*) from t").fetchone()[0] if ok=="ok" else "corrupt: "+ok)`, filepath.Join(cp, "x.db")).CombinedOutput()
	if err != nil {
		return "error: " + strings.TrimSpace(string(out))
	}
	return strings.TrimSpace(string(out))
}

func needPython3SQLite(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
}

// sqliteRig is a guest mount in a directory, and the M and head versions of
// its database x.db.
type sqliteRig struct {
	t    *testing.T
	dir  string
	g    volGuestFS
	body map[*volimg.Entry][]byte
	n    int
}

func newSQLiteRig(t *testing.T) *sqliteRig {
	d := t.TempDir()
	return &sqliteRig{t: t, dir: d, g: volGuestFS{root: d}, body: map[*volimg.Entry][]byte{}}
}

// local writes a guest file and returns M's entry for it (what the guest's
// last commit recorded: exactly this file).
func (r *sqliteRig) local(name string, b []byte, vid string) *volimg.Entry {
	p := filepath.Join(r.dir, name)
	if err := os.WriteFile(p, b, 0o644); err != nil {
		r.t.Fatal(err)
	}
	l := r.stat(name)
	e := &volimg.Entry{Path: name, Type: volimg.TypeFile, Mode: 0o100644, Size: uint64(len(b)), MtimeNs: l.mtimeNs, Ino: l.ino, Vid: sqliteVid(vid)}
	r.body[e] = b
	return e
}

// head is head's entry for a file with content b.
func (r *sqliteRig) head(name string, b []byte, vid string) *volimg.Entry {
	e := &volimg.Entry{Path: name, Type: volimg.TypeFile, Mode: 0o100644, Size: uint64(len(b)), MtimeNs: time.Now().UnixNano(), Vid: sqliteVid(vid)}
	r.body[e] = b
	return e
}

func sqliteVid(s string) (v [16]byte) {
	copy(v[:], s)
	return v
}

func (r *sqliteRig) stat(name string) volLocal {
	out, err := exec.Command("sh", "-c", `stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING`, "sh", filepath.Join(r.dir, name)).Output()
	if err != nil {
		r.t.Fatal(err)
	}
	return volParseLocal(strings.TrimSpace(string(out)))
}

func (r *sqliteRig) locals() map[string]volLocal {
	out := map[string]volLocal{}
	for _, p := range volimg.SQLiteMembers("x.db") {
		out[p] = r.stat(p)
	}
	return out
}

func (r *sqliteRig) src() volSQLiteSrc {
	read := func(e *volimg.Entry) (volimg.SQLiteFile, error) {
		b, ok := r.body[e]
		if !ok {
			return nil, fmt.Errorf("no content for %s", e.Path)
		}
		return &volimg.BytesFile{Data: b}, nil
	}
	return volSQLiteSrc{m: read, h: read,
		stage: func(ctx context.Context, p string, e *volimg.Entry, mtimeNs int64, body func(io.Writer) error) (string, error) {
			r.n++
			tmp := fmt.Sprintf(".pt-repl.sync%d.tmp", r.n)
			f, err := os.Create(filepath.Join(r.dir, tmp))
			if err != nil {
				return "", err
			}
			defer f.Close()
			if err := body(f); err != nil {
				return "", err
			}
			if mtimeNs > 0 {
				mt := time.Unix(0, mtimeNs)
				_ = os.Chtimes(f.Name(), mt, mt)
			}
			return tmp, nil
		},
		drop: func(ctx context.Context, tmps []string) error {
			for _, p := range tmps {
				_ = os.Remove(filepath.Join(r.dir, p))
			}
			return nil
		},
	}
}

// run runs sets through volSQLiteScript in the directory.
func (r *sqliteRig) run(sets []*volSQLiteSet, env ...string) [][]volGuardResult {
	// Match the production guest's existing execution budget, and kill the
	// shell's descendants too if a regression leaves an inventory reader stuck.
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	args, _ := volSQLiteArgs(sets, r.g.abs)
	cmd := exec.CommandContext(ctx, "sh", append([]string{"-c", volSQLiteScript, "sh"}, args...)...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	cmd.Env = append(os.Environ(), env...)
	out, err := cmd.Output()
	if err != nil {
		r.t.Fatal(err)
	}
	res, err := volSQLiteResults(sets, string(out))
	if err != nil {
		r.t.Fatalf("%v: %q", err, out)
	}
	return res
}

func TestVolSQLiteSetKeepsAWholeDatabaseAtEveryStep(t *testing.T) {
	needPython3SQLite(t)
	type ver map[string]string // member suffix -> fixture ("" absent)
	for _, tc := range []struct {
		name          string
		guest, head   ver
		before, after string // committed rows
	}{
		{"a hot journal to a WAL", ver{"": "rb.db", "-journal": "rb.db-journal"}, ver{"": "wal.db", "-wal": "wal.db-wal"}, "20", "12"},
		{"a WAL to a hot journal", ver{"": "wal.db", "-wal": "wal.db-wal"}, ver{"": "rb.db", "-journal": "rb.db-journal"}, "12", "20"},
		{"a WAL to a checkpointed database", ver{"": "wal.db", "-wal": "wal.db-wal"}, ver{"": "wal-more.db"}, "12", "13"},
		{"a database to a WAL", ver{"": "wal-more.db"}, ver{"": "wal.db", "-wal": "wal.db-wal"}, "13", "12"},
		{"a hot journal to no database", ver{"": "rb.db", "-journal": "rb.db-journal"}, ver{}, "20", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Every crash point: the first k acts ran, the rest never did.
			for k := 0; ; k++ {
				r := newSQLiteRig(t)
				f := &volSQLiteFam{key: "x.db"}
				for i, s := range []string{"", "-wal", "-journal"} {
					if fx := tc.guest[s]; fx != "" {
						f.m[i] = r.local("x.db"+s, sqliteFixture(t, fx), "vc-guest")
					}
					if fx := tc.head[s]; fx != "" {
						f.h[i] = r.head("x.db"+s, sqliteFixture(t, fx), "vc-head")
					}
				}
				if got := sqliteRows(t, r.dir); got != tc.before {
					t.Fatalf("the guest's database reads %s rows, want %s", got, tc.before)
				}
				set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, r.src())
				if err != nil || kept || set == nil {
					t.Fatalf("plan: %v kept=%v set=%v", err, kept, set)
				}
				if k > len(set.acts) {
					break
				}
				cut := *set
				cut.acts = set.acts[:k]
				res := r.run([]*volSQLiteSet{&cut})
				for j, x := range res[0] {
					if !x.done {
						t.Fatalf("act %d of %d: %s", j, k, x.tag)
					}
				}
				got := sqliteRows(t, r.dir)
				if k < len(set.acts) && got != tc.before && got != tc.after {
					t.Fatalf("after %d of %d steps a reader finds %s rows; the versions have %s and %s", k, len(set.acts), got, tc.before, tc.after)
				}
				if k == len(set.acts) {
					if got != tc.after {
						t.Fatalf("applied: %s rows, want %s", got, tc.after)
					}
					for _, s := range []string{"-wal", "-journal"} {
						if r.stat("x.db" + s).exists {
							t.Fatalf("applied: x.db%s left beside head's database", s)
						}
					}
					if last := set.acts[len(set.acts)-1]; tc.after != "none" && last.vid != volimg.SQLiteCanonVid(f.h) {
						t.Fatalf("head's content is recorded as %x, want %x", last.vid, volimg.SQLiteCanonVid(f.h))
					}
				}
			}
		})
	}
}

func TestVolSQLiteSetPreservesDatabaseWhenHolderInventoryStalls(t *testing.T) {
	needPython3SQLite(t)
	for _, mode := range []string{"ino", "path"} {
		t.Run(mode, func(t *testing.T) {
			r := newSQLiteRig(t)
			f := &volSQLiteFam{key: "x.db"}
			before := map[string][]byte{
				"x.db":         sqliteFixture(t, "rb.db"),
				"x.db-journal": sqliteFixture(t, "rb.db-journal"),
			}
			f.m[0] = r.local("x.db", before["x.db"], "vc-guest")
			f.m[2] = r.local("x.db-journal", before["x.db-journal"], "vc-guest")
			f.h[0] = r.head("x.db", sqliteFixture(t, "wal.db"), "vc-head")
			f.h[1] = r.head("x.db-wal", sqliteFixture(t, "wal.db-wal"), "vc-head")
			plan := func() *volSQLiteSet {
				t.Helper()
				set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, r.src())
				if err != nil || kept || set == nil {
					t.Fatalf("plan: %v kept=%v set=%v", err, kept, set)
				}
				return set
			}
			set := plan()
			tool := "cat"
			pathScan := ""
			if mode == "path" {
				tool, pathScan = "ls", "1"
			}
			realTool, err := exec.LookPath(tool)
			if err != nil {
				t.Fatal(err)
			}
			shim, inventoryDir := t.TempDir(), t.TempDir()
			visited := filepath.Join(shim, "visited")
			// Publish a partial inventory that contains no database holder,
			// then stop answering and ignore TERM, as a blocked /proc reader
			// does. Partial output must never authorize a database replacement.
			if err := os.WriteFile(filepath.Join(shim, tool), []byte(`#!/bin/sh
case "$*" in
  *"/proc/"*)
    printf visited >"$SQLITE_SCAN_VISITED"
    printf '0:0:0\n'
    trap '' TERM
    exec sleep 300
    ;;
esac
exec "$SQLITE_REAL_SCAN_TOOL" "$@"
`), 0o755); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			args, _ := volSQLiteArgs([]*volSQLiteSet{set}, r.g.abs)
			cmd := exec.CommandContext(ctx, "sh", append([]string{"-c", volSQLiteScript, "sh"}, args...)...)
			cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
			cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
			cmd.WaitDelay = time.Second
			cmd.Env = append(os.Environ(),
				"PATH="+shim+string(os.PathListSeparator)+os.Getenv("PATH"),
				"TMPDIR="+inventoryDir, "PT_SQLITE_PATHSCAN="+pathScan,
				"SQLITE_REAL_SCAN_TOOL="+realTool, "SQLITE_SCAN_VISITED="+visited)
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			out, err := cmd.Output()
			if err != nil {
				t.Fatalf("stalled holder inventory did not return safely: %v: %s", err, stderr.String())
			}
			if _, err := os.Stat(visited); err != nil {
				t.Fatalf("holder inventory was not exercised: %v", err)
			}
			res, err := volSQLiteResults([]*volSQLiteSet{set}, string(out))
			if err != nil {
				t.Fatal(err)
			}
			for _, result := range res[0] {
				if result.done || result.tag != "HELD" {
					t.Fatalf("incomplete inventory acknowledged a change: %+v", res)
				}
			}
			for _, name := range volimg.SQLiteMembers("x.db") {
				got, err := os.ReadFile(filepath.Join(r.dir, name))
				if want, exists := before[name]; exists {
					if err != nil || !bytes.Equal(got, want) {
						t.Fatalf("incomplete inventory changed %s: %v", name, err)
					}
				} else if !os.IsNotExist(err) {
					t.Fatalf("incomplete inventory created %s: %v", name, err)
				}
			}
			if got := sqliteRows(t, r.dir); got != "20" {
				t.Fatalf("held database reads %s rows, want 20", got)
			}
			if tmps, err := filepath.Glob(filepath.Join(r.dir, ".pt-repl.*")); err != nil || len(tmps) != 0 {
				t.Fatalf("staged files remain after held inventory: %v (%v)", tmps, err)
			}
			if entries, err := os.ReadDir(inventoryDir); err != nil || len(entries) != 0 {
				t.Fatalf("holder inventory files remain: %v (%v)", entries, err)
			}
			// A healthy retry must really replace the database, not merely
			// report that a timeout was handled.
			for _, result := range r.run([]*volSQLiteSet{plan()})[0] {
				if !result.done {
					t.Fatalf("healthy retry did not apply: %+v", result)
				}
			}
			image, err := volSQLiteImage(r.src().h, f.h)
			if err != nil {
				t.Fatal(err)
			}
			var want bytes.Buffer
			if err := image.Write(&want, false); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(filepath.Join(r.dir, "x.db"))
			if err != nil || !bytes.Equal(got, want.Bytes()) {
				t.Fatalf("healthy retry did not install head's complete bytes: %v", err)
			}
			if rows := sqliteRows(t, r.dir); rows != "12" {
				t.Fatalf("healthy retry reads %s rows, want head's 12", rows)
			}
			for _, suffix := range []string{"-wal", "-journal", "-shm"} {
				if r.stat("x.db" + suffix).exists {
					t.Fatalf("healthy retry left x.db%s behind", suffix)
				}
			}
		})
	}
}

func TestVolSQLiteSetIgnoresAnonymousDescriptorsButHoldsOpenFileInodes(t *testing.T) {
	needPython3SQLite(t)
	epoll, err := syscall.EpollCreate1(syscall.EPOLL_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(epoll)
	if target, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", epoll)); err != nil || !strings.HasPrefix(target, "anon_inode:") {
		t.Fatalf("anonymous descriptor fixture: %q (%v)", target, err)
	}
	realCat, err := exec.LookPath("cat")
	if err != nil {
		t.Fatal(err)
	}
	shim := t.TempDir()
	visited := filepath.Join(shim, "anonymous-fdinfo-read")
	if err := os.WriteFile(filepath.Join(shim, "cat"), []byte(`#!/bin/sh
for p in "$@"; do
  case "$p" in
    /proc/*/fdinfo/*)
      fd="${p%/fdinfo/*}/fd/${p##*/}"
      case "$(readlink "$fd")" in
        anon_inode:*|pipe:*|socket:*)
          printf visited >"$SQLITE_SCAN_VISITED"
          trap '' TERM
          exec sleep 300
          ;;
      esac
      ;;
  esac
done
exec "$SQLITE_REAL_SCAN_TOOL" "$@"
`), 0o755); err != nil {
		t.Fatal(err)
	}
	env := []string{"PATH=" + shim + string(os.PathListSeparator) + os.Getenv("PATH"),
		"SQLITE_REAL_SCAN_TOOL=" + realCat, "SQLITE_SCAN_VISITED=" + visited, "PT_SQLITE_PATHSCAN="}
	for _, held := range []bool{false, true} {
		t.Run(fmt.Sprintf("open_hardlink=%v", held), func(t *testing.T) {
			r := newSQLiteRig(t)
			f := &volSQLiteFam{key: "x.db"}
			before := sqliteFixture(t, "wal-more.db")
			f.m[0] = r.local("x.db", before, "vc-guest")
			f.h[0] = r.head("x.db", sqliteFixture(t, "wal.db"), "vc-head")
			f.h[1] = r.head("x.db-wal", sqliteFixture(t, "wal.db-wal"), "vc-head")
			plan := func() *volSQLiteSet {
				t.Helper()
				set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, r.src())
				if err != nil || kept || set == nil {
					t.Fatalf("plan: %v kept=%v set=%v", err, kept, set)
				}
				return set
			}
			var file *os.File
			if held {
				alias := filepath.Join(t.TempDir(), "another-name.db")
				if err := os.Link(filepath.Join(r.dir, "x.db"), alias); err != nil {
					t.Fatal(err)
				}
				file, err = os.Open(alias)
				if err != nil {
					t.Fatal(err)
				}
				defer file.Close()
			}
			res := r.run([]*volSQLiteSet{plan()}, env...)[0]
			if held {
				for _, result := range res {
					if result.done || result.tag != "HELD" {
						t.Fatalf("an open hardlink was not held by inode: %+v", res)
					}
				}
				if got, err := os.ReadFile(filepath.Join(r.dir, "x.db")); err != nil || !bytes.Equal(got, before) {
					t.Fatalf("held database changed: %v", err)
				}
				if tmps, err := filepath.Glob(filepath.Join(r.dir, ".pt-repl.*")); err != nil || len(tmps) != 0 {
					t.Fatalf("held hardlink left staged files: %v (%v)", tmps, err)
				}
				if err := file.Close(); err != nil {
					t.Fatal(err)
				}
				res = r.run([]*volSQLiteSet{plan()}, env...)[0]
			}
			for _, result := range res {
				if !result.done {
					t.Fatalf("irrelevant anonymous descriptor prevented replacement: %+v", res)
				}
			}
			if rows := sqliteRows(t, r.dir); rows != "12" {
				t.Fatalf("replacement reads %s rows, want head's 12", rows)
			}
			if _, err := os.Stat(visited); !os.IsNotExist(err) {
				t.Fatalf("read an irrelevant descriptor's blocking fdinfo: %v", err)
			}
		})
	}
}

// A database a process in the guest holds open, or a member the guest
// changed after its commit, keeps the guest's version: nothing moves and
// the staged files go. The guest's commit of head's content is at head.
func TestVolSQLiteSetLeavesADatabaseInUse(t *testing.T) {
	needPython3SQLite(t)
	r := newSQLiteRig(t)
	f := &volSQLiteFam{key: "x.db"}
	f.m[0] = r.local("x.db", sqliteFixture(t, "wal-more.db"), "vc-guest")
	f.h[0] = r.head("x.db", sqliteFixture(t, "wal.db"), "vc-head")
	f.h[1] = r.head("x.db-wal", sqliteFixture(t, "wal.db-wal"), "vc-head")
	plan := func() *volSQLiteSet {
		set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, r.src())
		if err != nil || kept || set == nil {
			t.Fatalf("plan: %v kept=%v", err, kept)
		}
		return set
	}
	tmps := func() []string {
		m, _ := filepath.Glob(filepath.Join(r.dir, ".pt-repl.*"))
		return m
	}

	// A reader with the database open (a connection keeps its file open),
	// found by inode from fdinfo, by path without awk, and (as root) by
	// inode from a process in another mount namespace that sees the
	// database at another path.
	reader := func(prefix []string, path string) (stop func()) {
		py := exec.Command(prefix[0], append(prefix[1:], "python3", "-c", `import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); c.execute("select count(*) from t").fetchone()
print("open", flush=True); sys.stdin.read()`, path)...)
		in, _ := py.StdinPipe()
		out, _ := py.StdoutPipe()
		py.Stderr = os.Stderr
		if err := py.Start(); err != nil {
			t.Fatal(err)
		}
		if l, _ := bufio.NewReader(out).ReadString('\n'); l != "open\n" {
			t.Fatalf("reader: %q", l)
		}
		return func() { in.Close(); _ = py.Wait() }
	}
	holders := []struct {
		name   string
		prefix []string
		path   string
		env    []string
	}{
		{"fdinfo", []string{"env"}, filepath.Join(r.dir, "x.db"), nil},
		{"paths", []string{"env"}, filepath.Join(r.dir, "x.db"), []string{"PT_SQLITE_PATHSCAN=1"}},
	}
	if os.Getuid() == 0 {
		if _, err := exec.LookPath("unshare"); err == nil {
			bind := t.TempDir()
			holders = append(holders, struct {
				name   string
				prefix []string
				path   string
				env    []string
			}{"another mount namespace", []string{"unshare", "-m", "sh", "-c", `mount --bind "$0" "$1" && shift && exec "$@"`, r.dir, bind}, filepath.Join(bind, "x.db"), nil})
		}
	}
	for _, hd := range holders {
		set := plan()
		stop := reader(hd.prefix, hd.path)
		res := r.run([]*volSQLiteSet{set}, hd.env...)
		stop()
		if res[0][0].tag != "HELD" || sqliteRows(t, r.dir) != "13" || len(tmps()) != 0 {
			t.Fatalf("held (%s): %+v rows=%s tmps=%v", hd.name, res, sqliteRows(t, r.dir), tmps())
		}
	}

	// The guest wrote the database after the plan.
	set := plan()
	if err := os.WriteFile(filepath.Join(r.dir, "x.db-journal"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	res := r.run([]*volSQLiteSet{set})
	if res[0][0].tag != "KEPT" || sqliteRows(t, r.dir) != "13" || len(tmps()) != 0 {
		t.Fatalf("changed: %+v rows=%s tmps=%v", res, sqliteRows(t, r.dir), tmps())
	}
	_ = os.Remove(filepath.Join(r.dir, "x.db-journal"))

	// Unheld and unchanged: head's content lands.
	res = r.run([]*volSQLiteSet{plan()})
	if !res[0][0].done || sqliteRows(t, r.dir) != "12" || len(tmps()) != 0 {
		t.Fatalf("applied: %+v rows=%s tmps=%v", res, sqliteRows(t, r.dir), tmps())
	}

	// The mount's next commit records it with head's content vid: nothing
	// left to do, with no content read.
	var kept bool
	var err error
	l := r.stat("x.db")
	f.m[0] = &volimg.Entry{Path: "x.db", Type: volimg.TypeFile, Size: uint64(l.size), MtimeNs: l.mtimeNs, Ino: l.ino, Vid: volimg.SQLiteCanonVid(f.h)}
	if r.body[f.m[0]], err = os.ReadFile(filepath.Join(r.dir, "x.db")); err != nil {
		t.Fatal(err)
	}
	src := r.src()
	src.h = func(*volimg.Entry) (volimg.SQLiteFile, error) { return nil, fmt.Errorf("read") }
	if set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, src); set != nil || kept || err != nil {
		t.Fatalf("at head already: %+v %v %v", set, kept, err)
	}

	// Beside it, an empty journal a writer left (journal_mode=TRUNCATE): it
	// only goes, the database is not written again.
	f.m[2] = r.local("x.db-journal", nil, "vc-guest2")
	src.m = r.src().m
	set, kept, err = planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, src)
	if err != nil || kept || set == nil || len(set.acts) != 1 || !set.acts[0].rm || set.acts[0].path != "x.db-journal" {
		t.Fatalf("empty journal: %+v %v %v", set, kept, err)
	}
}

// sqliteLeaveSidecars opens dir's x.db and closes it the way a connection
// that cannot clean up does: its database renamed over while it was open
// (SQLite then skips the close's checkpoint and leaves -wal and -shm), as a
// process killed with the database open would.
func sqliteLeaveSidecars(t *testing.T, dir string) {
	t.Helper()
	out, err := exec.Command("python3", "-c", `import os,shutil,sqlite3,sys
p=os.path.join(sys.argv[1],"x.db"); shutil.copy(p,p+".cp")
c=sqlite3.connect(p); c.execute("select count(*) from t").fetchone()
os.rename(p+".cp",p); c.close()`, dir).CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
}

// A database's -wal and -shm that no connection holds any more (left by a
// process killed with it open, or a connection whose database was renamed
// over) go together: the set that removes the -wal removes the -shm, and an
// -shm alone beside a database no connection has open goes too. Kept, it
// would stay in that mount's tree for good (no other mount and no head has
// it), until something opened the database again.
func TestVolSQLiteSetLeavesNoStaleShm(t *testing.T) {
	needPython3SQLite(t)
	setup := func(t *testing.T, head bool) (*sqliteRig, *volSQLiteFam) {
		r := newSQLiteRig(t)
		if err := os.WriteFile(filepath.Join(r.dir, "x.db"), sqliteFixture(t, "wal-more.db"), 0o644); err != nil {
			t.Fatal(err)
		}
		sqliteLeaveSidecars(t, r.dir)
		if !r.stat("x.db-wal").exists || !r.stat("x.db-shm").exists {
			t.Fatal("SQLite cleaned up after itself: no stale sidecars to test")
		}
		f := &volSQLiteFam{key: "x.db"}
		for i, s := range []string{"", "-wal"} {
			b, err := os.ReadFile(filepath.Join(r.dir, "x.db"+s))
			if err != nil {
				t.Fatal(err)
			}
			f.m[i] = r.local("x.db"+s, b, "vc-guest")
		}
		if head {
			f.h[0] = r.head("x.db", sqliteFixture(t, "wal.db"), "vc-head")
			f.h[1] = r.head("x.db-wal", sqliteFixture(t, "wal.db-wal"), "vc-head")
		}
		return r, f
	}
	apply := func(t *testing.T, r *sqliteRig, f *volSQLiteFam) {
		t.Helper()
		set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, r.src())
		if err != nil || kept || set == nil {
			t.Fatalf("plan: %v kept=%v set=%+v", err, kept, set)
		}
		for j, x := range r.run([]*volSQLiteSet{set})[0] {
			if !x.done {
				t.Fatalf("act %d: %s", j, x.tag)
			}
		}
	}
	noSidecars := func(t *testing.T, r *sqliteRig) {
		t.Helper()
		for _, s := range []string{"-wal", "-journal", "-shm"} {
			if r.stat("x.db" + s).exists {
				t.Fatalf("x.db%s left behind", s)
			}
		}
	}

	t.Run("head's version replaces the guest's", func(t *testing.T) {
		r, f := setup(t, true)
		apply(t, r, f)
		if got := sqliteRows(t, r.dir); got != "12" {
			t.Fatalf("rows %s, want head's 12", got)
		}
		noSidecars(t, r)
	})
	t.Run("head removed the database", func(t *testing.T) {
		r, f := setup(t, false)
		apply(t, r, f)
		if got := sqliteRows(t, r.dir); got != "none" {
			t.Fatalf("rows %s, want none", got)
		}
		noSidecars(t, r)
	})
	t.Run("an -shm alone beside the guest's older database", func(t *testing.T) {
		r := newSQLiteRig(t)
		f := &volSQLiteFam{key: "x.db"}
		f.m[0] = r.local("x.db", sqliteFixture(t, "wal-more.db"), "vc-guest")
		f.h[0] = r.head("x.db", sqliteFixture(t, "wal.db"), "vc-head")
		f.h[1] = r.head("x.db-wal", sqliteFixture(t, "wal.db-wal"), "vc-head")
		if err := os.WriteFile(filepath.Join(r.dir, "x.db-shm"), make([]byte, 32768), 0o644); err != nil {
			t.Fatal(err)
		}
		apply(t, r, f)
		if got := sqliteRows(t, r.dir); got != "12" {
			t.Fatalf("rows %s, want head's 12", got)
		}
		noSidecars(t, r)
	})
	t.Run("an -shm alone beside head's database", func(t *testing.T) {
		r := newSQLiteRig(t)
		f := &volSQLiteFam{key: "x.db"}
		f.h[0] = r.head("x.db", sqliteFixture(t, "wal-more.db"), "vc-head")
		f.m[0] = r.local("x.db", sqliteFixture(t, "wal-more.db"), "vc-guest")
		f.m[0].Vid = volimg.SQLiteCanonVid(f.h)
		if err := os.WriteFile(filepath.Join(r.dir, "x.db-shm"), make([]byte, 32768), 0o644); err != nil {
			t.Fatal(err)
		}
		apply(t, r, f)
		if got := sqliteRows(t, r.dir); got != "13" {
			t.Fatalf("rows %s, want 13", got)
		}
		noSidecars(t, r)
		// Nothing left to do after.
		if set, kept, err := planSQLite(context.Background(), f, r.locals(), map[string]volSyncedFile{}, r.src()); set != nil || kept || err != nil {
			t.Fatalf("after: %+v %v %v", set, kept, err)
		}
	})
}
