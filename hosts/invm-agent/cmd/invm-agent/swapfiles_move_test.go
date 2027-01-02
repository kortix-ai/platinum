package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// move is another mount's move of from/a.txt to f.txt, which holds was here
// ("": no file is there).
func (g *gapGuest) move(was string) fileSwap {
	g.t.Helper()
	src := g.dir + "/from/a.txt"
	if err := os.MkdirAll(filepath.Dir(src), 0o755); err != nil {
		g.t.Fatal(err)
	}
	g.put(src, "moved file")
	s := fileSwap{Path: g.f, Tmp: src, Move: true, Staged: stampOf(g.t, src)}
	if was != "" {
		g.write(was)
		s.Expect = stampOf(g.t, g.f)
	}
	return s
}

// tree is every file below the guest's folder, and what it holds.
func (g *gapGuest) tree() map[string]string {
	g.t.Helper()
	got := map[string]string{}
	if err := filepath.WalkDir(g.dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		got[strings.TrimPrefix(p, g.dir+"/")] = string(b)
		return err
	}); err != nil {
		g.t.Fatal(err)
	}
	return got
}

// Whatever a program does to either path while another mount's move is made,
// each of its writes is there in the end, and so is the file that was moved.
func TestMoveKeepsWhatAProgramDoes(t *testing.T) {
	const a, f = "from/a.txt", "f.txt"
	replace := func(g *gapGuest, p, s string) {
		g.put(g.dir+"/mine", s)
		if err := os.Rename(g.dir+"/mine", g.dir+"/"+p); err != nil {
			g.t.Error(err)
		}
	}
	edit := func(p string) func(g *gapGuest) { return func(g *gapGuest) { g.put(g.dir+"/"+p, "guest") } }
	saved := func(p string) func(g *gapGuest) { return func(g *gapGuest) { replace(g, p, "guest") } }
	gone := func(p string) func(g *gapGuest) {
		return func(g *gapGuest) {
			if err := os.Remove(g.dir + "/" + p); err != nil {
				g.t.Error(err)
			}
		}
	}
	type files map[string]string
	for _, tc := range []struct {
		name   string
		was    string // at the new name
		at     string // "": before the call
		do     func(g *gapGuest)
		answer string // "OK": and nobody has touched it since
		want   files
	}{
		{"to a new name", "", "", nil, "OK", files{f: "moved file"}},
		{"over a file", "old", "", nil, "OK", files{f: "moved file"}},

		{"the new name is taken", "", "compared", edit(f), "KEPT", files{a: "moved file", f: "guest"}},
		{"by a link", "", "compared", func(g *gapGuest) { _ = os.Symlink(a, g.f) }, "KEPT", files{a: "moved file", f: "moved file"}},
		{"taken before", "", "", edit(f), "KEPT", files{a: "moved file", f: "guest"}},
		{"used once it is there", "", "last", edit(f), "OK 0", files{f: "guest"}},

		{"over a file that is edited", "old", "", edit(f), "KEPT", files{a: "moved file", f: "guest"}},
		{"right before", "old", "compared", edit(f), "OK", files{f: "moved file", swapConflict: "guest"}},
		{"right before the exchange", "old", "named", edit(f), "OK", files{f: "moved file", swapConflict: "guest"}},
		{"right after", "old", "displaced", edit(f), "OK 0", files{f: "guest"}},
		{"over a file that is saved by a rename", "old", "compared", saved(f), "OK", files{f: "moved file", swapConflict: "guest"}},
		{"right before the exchange", "old", "named", saved(f), "OK", files{f: "moved file", swapConflict: "guest"}},
		{"right after", "old", "displaced", saved(f), "OK 0", files{f: "guest"}},
		{"over a file that goes", "old", "compared", gone(f), "KEPT", files{a: "moved file"}},
		{"right before the exchange", "old", "named", gone(f), "KEPT", files{a: "moved file"}},
		{"and the old name is taken again", "old", "named", func(g *gapGuest) { gone(f)(g); edit(a)(g) }, "KEPT COPY", files{a: "guest", swapConflict: "moved file"}},

		{"a file that is edited", "", "", edit(a), "KEPT", files{a: "guest"}},
		{"right before", "", "compared", edit(a), "OK 0", files{f: "guest"}},
		{"the same, over a file", "old", "compared", edit(a), "OK 0", files{f: "guest"}},
		{"a file that is saved by a rename", "old", "", saved(a), "KEPT", files{a: "guest", f: "old"}},
		{"right before", "", "compared", saved(a), "OK 0", files{f: "guest"}},
		{"the same, over a file", "old", "compared", saved(a), "OK 0", files{f: "guest"}},
		{"a file that goes", "old", "", gone(a), "KEPT", files{f: "old"}},
		{"right before", "", "compared", gone(a), "KEPT", files{}},
		{"the same, over a file", "old", "compared", gone(a), "KEPT", files{f: "old"}},
		{"made again at the old name", "old", "displaced", edit(a), "OK", files{a: "guest", f: "moved file"}},

		{"the old name's folder goes", "", "", func(g *gapGuest) { gone(a)(g); gone("from")(g) }, "KEPT", files{}},
	} {
		t.Run(strings.TrimSpace(tc.name+" "+tc.at+" "+tc.was), func(t *testing.T) {
			g := newGapGuest(t)
			s := g.move(tc.was)
			if tc.do != nil && tc.at == "" {
				tc.do(g)
			}
			did := false
			at(t, func(step, _ string) {
				if step == tc.at && tc.do != nil && !did {
					did = true
					tc.do(g)
				}
			})
			said := g.swap(s)
			if ok := strings.HasPrefix(said, tc.answer); !ok || tc.answer == "OK" && strings.HasPrefix(said, "OK 0") || tc.answer == "KEPT" && said != "KEPT" {
				t.Errorf("said %q, want %q", said, tc.answer)
			}
			if got := g.tree(); !reflect.DeepEqual(got, map[string]string(tc.want)) {
				t.Errorf("%q, want %q", got, tc.want)
			}
		})
	}
}

// A file that a program has open for writing is not moved over, until the host
// insists. Then the program's file is the conflict copy, with all it wrote.
// One that is open itself goes along, and does not count as the other mount's:
// what is written through a mapping need not show in its times.
func TestMoveAndFilesThatAreOpen(t *testing.T) {
	g := newGapGuest(t)
	s := g.move("old")
	g.open()
	if said := g.swap(s); said != "BUSY" {
		t.Errorf("open for writing: %q", said)
	}
	if got := g.tree(); !reflect.DeepEqual(got, map[string]string{"from/a.txt": "moved file", "f.txt": "old"}) {
		t.Errorf("open for writing: %q", got)
	}
	s.Force = true
	if said := g.swap(s); !strings.HasPrefix(said, "OK ") || !strings.HasSuffix(said, " COPY "+g.dir+"/"+swapConflict) {
		t.Errorf("insisted on: %q", said)
	}
	g.finish()
	if got := g.tree(); !reflect.DeepEqual(got, map[string]string{"f.txt": "moved file", swapConflict: "old+more"}) {
		t.Errorf("insisted on: %q", got)
	}

	for _, was := range []string{"", "old"} {
		g = newGapGuest(t)
		s = g.move(was)
		src, err := os.OpenFile(s.Tmp, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		if said := g.swap(s); said != "OK 0" {
			t.Errorf("a file that is open: %q", said)
		}
		_, _ = src.WriteString("guest")
		src.Close()
		if got := g.tree(); !reflect.DeepEqual(got, map[string]string{"f.txt": "guest file"}) {
			t.Errorf("a file that is open: %q", got)
		}
	}
}

// Moves of one call are made in order: each finds what the ones before it left,
// and none is made on top of one that was not.
func TestMovesInOrder(t *testing.T) {
	g := newGapGuest(t)
	mv := func(from, to string, over string) fileSwap {
		s := fileSwap{Path: g.dir + "/" + to, Tmp: g.dir + "/" + from, Move: true, Staged: stagedStamp(t, g.dir+"/"+from)}
		if over != "" {
			s.Expect = stagedStamp(t, g.dir+"/"+over)
		}
		return s
	}
	for _, n := range []string{"a", "b", "c", "x", "y"} {
		g.put(g.dir+"/"+n, n)
	}
	moves := []fileSwap{mv("a", "t", ""), mv("b", "a", ""), mv("a", "b", "")} // the last two: a and b change places
	moves[2].Tmp = g.dir + "/t"
	moves = append(moves, mv("c", "b", "a"), mv("x", "z", ""), mv("y", "x", ""))
	moves[4].Staged.Size++ // the guest has another version: x stays, so y does
	r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: moves})
	var tags []string
	for _, l := range r.Results {
		tag, _, _ := strings.Cut(l, " ")
		tags = append(tags, tag)
	}
	if got := strings.Join(tags, " "); got != "OK OK OK OK KEPT KEPT" {
		t.Errorf("%s (%q)", got, r.Results)
	}
	g.holds(map[string]string{"a": "b", "b": "c", "x": "x", "y": "y"})
}

// An agent that is killed at any point of a move, with or without a program
// that writes to either path, leaves the file that is moved in one place, and
// what the program wrote.
func TestMoveThatEndsHalfWay(t *testing.T) {
	const child = "PT_MOVE_CHILD"
	type call struct {
		Swap  fileSwap
		Dir   string
		Point int
		Write string // to that file, right before
	}
	if c := os.Getenv(child); c != "" {
		var s call
		if err := json.Unmarshal([]byte(c), &s); err != nil {
			t.Fatal(err)
		}
		g := &gapGuest{t: t, dir: s.Dir, f: s.Dir + "/f.txt"}
		n := 0
		between = func(string, string) {
			if n++; n != s.Point {
				return
			}
			if f, err := os.OpenFile(g.dir+"/"+s.Write, os.O_WRONLY, 0); err == nil && s.Write != "" {
				_, _ = f.WriteString("guest")
				fmt.Println("wrote")
			}
			_ = unix.Kill(os.Getpid(), unix.SIGKILL)
			select {}
		}
		g.swap(s.Swap)
		return
	}
	for _, was := range []string{"", "old"} {
		for _, write := range []string{"", "f.txt", "from/a.txt"} {
			for n, end := 1, false; !end; n++ {
				g := newGapGuest(t)
				s := g.move(was)
				b, _ := json.Marshal(call{s, g.dir, n, write})
				c := exec.Command(os.Args[0], "-test.run=^TestMoveThatEndsHalfWay$")
				c.Env = append(os.Environ(), child+"="+string(b))
				out, err := c.CombinedOutput()
				if end = err == nil; !end && !strings.Contains(err.Error(), "killed") {
					t.Fatalf("%v %s", err, out)
				}
				g.cleaned()
				// Found by their inodes, wherever they are now.
				at, holds := map[uint64]string{}, ""
				for p, b := range g.tree() {
					st := stampOf(t, g.dir+"/"+p)
					at[st.Ino], holds = p, holds+b+" "
				}
				moved := at[s.Staged.Ino]
				ok := moved == "from/a.txt" || moved == "f.txt" || moved == swapConflict && !end
				if s.Expect != nil {
					ok = ok && (at[s.Expect.Ino] != "" || moved == "f.txt")
				}
				if strings.Contains(string(out), "wrote") {
					ok = ok && strings.Contains(holds, "guest")
				}
				if !ok || end && moved != "f.txt" {
					t.Errorf("over %q, %q written to, killed at point %d: %q", was, write, n, g.tree())
				}
			}
		}
	}
}

// Nothing but what the host may ask for.
func TestMoveOnlyWhatWasAsked(t *testing.T) {
	g := newGapGuest(t)
	ok := g.move("old")
	for name, change := range map[string]func(s *fileSwap){
		"no version":            func(s *fileSwap) { s.Staged = nil },
		"a removal":             func(s *fileSwap) { s.Del = true },
		"to itself":             func(s *fileSwap) { s.Tmp = s.Path },
		"from a staged copy":    func(s *fileSwap) { s.Tmp = g.dir + "/.pt-repl.a.tmp" },
		"to a staged copy":      func(s *fileSwap) { s.Path = g.dir + "/.pt-repl.a.tmp" },
		"a path that is not so": func(s *fileSwap) { s.Tmp = g.dir + "/from/../from/a.txt" },
	} {
		s := ok
		change(&s)
		if r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: []fileSwap{s}}); r.OK {
			t.Errorf("%s was accepted: %+v", name, r)
		}
	}
	out := t.TempDir() + "/a.txt"
	g.put(out, "moved file")
	s := ok
	s.Tmp, s.Staged = out, stampOf(t, out)
	if said := g.swap(s); !strings.HasPrefix(said, "ERR ") {
		t.Errorf("from outside the root: %q", said)
	}
	if err := os.Symlink(filepath.Dir(out), g.dir+"/link"); err != nil {
		t.Fatal(err)
	}
	if s.Tmp = g.dir + "/link/a.txt"; !strings.HasPrefix(g.swap(s), "ERR ") {
		t.Error("through a link")
	}
	if b, _ := os.ReadFile(out); string(b) != "moved file" {
		t.Error("the file outside is gone")
	}
	_ = os.Remove(g.dir + "/link")
	if got := g.tree(); !reflect.DeepEqual(got, map[string]string{"from/a.txt": "moved file", "f.txt": "old"}) {
		t.Errorf("%q", got)
	}
}
