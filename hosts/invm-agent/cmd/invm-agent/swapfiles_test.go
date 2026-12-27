package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

const (
	swapLabel    = "conflict 2026-12-27 1816"
	swapConflict = "f (" + swapLabel + ").txt"
)

// What a program does at each point of a swap, on real files. want is every
// file left, by name: what the program wrote is there in every case.
func TestSwapFilesKeepsAWriteMadeInTheGap(t *testing.T) {
	type step = map[string]func(g *gapGuest)
	first := func(g *gapGuest) { g.write("first") }
	second := func(g *gapGuest) { g.write("second") }
	// A program that had looked the path up before the exchange opens the
	// file only now, under whatever name it has.
	late := func(f func(g *gapGuest)) func(g *gapGuest) {
		return func(g *gapGuest) {
			path := g.f
			g.f = g.kept
			f(g)
			g.f = path
		}
	}
	for _, tc := range []struct {
		name  string
		was   string // f.txt before, "" none
		del   bool
		steps step
		said  string
		want  map[string]string
	}{
		{"untouched", "old", false, nil, "OK", map[string]string{"f.txt": "head"}},
		{"untouched, removed", "old", true, nil, "DEL", nil},
		{"free path", "", false, nil, "OK", map[string]string{"f.txt": "head"}},

		{"new file", "", false, step{"compared": first}, "KEPT", map[string]string{"f.txt": "first"}},
		{"write in place", "old", false, step{"compared": first}, "KEPT", map[string]string{"f.txt": "first"}},
		{"write that does not wait", "old", false, step{"compared": (*gapGuest).writeNonblock}, "KEPT", map[string]string{"f.txt": "nonblock"}},
		{"write by rename", "old", false, step{"compared": (*gapGuest).replace}, "KEPT", map[string]string{"f.txt": "renamed"}},
		{"removed", "old", false, step{"compared": (*gapGuest).remove}, "KEPT", nil},
		{"opened, written after the call", "old", false, step{"compared": (*gapGuest).open}, "KEPT", map[string]string{"f.txt": "old+more"}},

		{"write to the copy in place", "old", false, step{"exchanged": second}, "OK", map[string]string{"f.txt": "second"}},
		{"the same, does not wait", "old", false, step{"exchanged": (*gapGuest).writeNonblock}, "OK", map[string]string{"f.txt": "nonblock"}},
		{"rename over the copy in place", "old", false, step{"exchanged": (*gapGuest).replace}, "OK", map[string]string{"f.txt": "renamed"}},
		{"copy in place removed", "old", false, step{"exchanged": (*gapGuest).remove}, "OK", nil},

		{"write to both", "old", false, step{"compared": first, "exchanged": second}, "OK", map[string]string{"f.txt": "second", swapConflict: "first"}},
		{"write, and removed", "old", false, step{"compared": first, "exchanged": (*gapGuest).remove}, "OK", map[string]string{swapConflict: "first"}},
		{"write, and the copy written after the call", "old", false, step{"compared": first, "exchanged": (*gapGuest).open},
			"KEPT", map[string]string{"f.txt": "first", swapConflict: "head+more"}},
		{"write, and the copy written late, once it is back", "old", false, step{"compared": first, "last": late(second)},
			"KEPT", map[string]string{"f.txt": "first", swapConflict: "second"}},
		{"write, and a rename as it goes back", "old", false, step{"compared": first, "back": (*gapGuest).replace}, "KEPT", map[string]string{"f.txt": "renamed"}},

		{"late write", "old", false, step{"last": late(first)}, "KEPT", map[string]string{"f.txt": "first"}},
		{"late open, written after the call", "old", false, step{"last": late((*gapGuest).open)}, "KEPT", map[string]string{"f.txt": "old+more"}},
		{"late write, and one to the copy in place", "old", false, step{"exchanged": second, "last": late(first)},
			"OK", map[string]string{"f.txt": "second", swapConflict: "first"}},

		{"removal, late write", "old", true, step{"last": late(first)}, "KEPT", map[string]string{"f.txt": "first"}},
		{"removal, write in place", "old", true, step{"compared": first}, "KEPT", map[string]string{"f.txt": "first"}},
		{"removal, write by rename", "old", true, step{"compared": (*gapGuest).replace}, "KEPT", map[string]string{"f.txt": "renamed"}},
		{"removal, removed", "old", true, step{"compared": (*gapGuest).remove}, "KEPT", nil},
		{"removal, opened, written after the call", "old", true, step{"compared": (*gapGuest).open}, "KEPT", map[string]string{"f.txt": "old+more"}},
		{"removal, made again", "old", true, step{"exchanged": second}, "DEL", map[string]string{"f.txt": "second"}},
		{"removal, write and made again", "old", true, step{"compared": first, "exchanged": second}, "DEL", map[string]string{"f.txt": "second", swapConflict: "first"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change(tc.was, tc.del)
			at(t, func(step, kept string) {
				g.kept = kept
				if f := tc.steps[step]; f != nil {
					delete(tc.steps, step) // a program does it once
					f(g)
				}
			})
			said := g.swap(s)
			g.finish()
			if tag, _, _ := strings.Cut(said, " "); tag != tc.said {
				t.Errorf("answer %q, want %s", said, tc.said)
			}
			if _, copied := tc.want[swapConflict]; copied != strings.HasSuffix(said, "COPY "+filepath.Join(g.dir, swapConflict)) {
				t.Errorf("answer %q names no conflict copy, or one that is not there", said)
			}
			g.holds(tc.want)
		})
	}
}

// The agent ends, or its caller gives up on it, at each point of a swap a
// program writes into. What the host then does is run: it removes the staged
// names and searches the mount (vol_sync_chunk.go's own scripts). The
// program's file is still there, under a name it is found by.
func TestSwapFilesThatEndsHalfWay(t *testing.T) {
	const child = "PT_SWAP_CHILD"
	if c := os.Getenv(child); c != "" {
		var s struct {
			Swap fileSwap
			Dir  string
			At   string
		}
		if err := json.Unmarshal([]byte(c), &s); err != nil {
			t.Fatal(err)
		}
		g := &gapGuest{t: t, dir: s.Dir, f: s.Dir + "/f.txt"}
		between = func(step, kept string) {
			g.comes(step, s.At, kept)
			if step == s.At {
				_ = unix.Kill(os.Getpid(), unix.SIGKILL)
				select {}
			}
		}
		g.swap(s.Swap)
		t.Fatal("the call ended before " + s.At)
	}
	host := func(t *testing.T, g *gapGuest, tmp string) {
		t.Helper()
		if tmp != "" {
			_ = os.Remove(tmp)
		}
		for _, name := range []string{"volTempSweepScript", "volKeptScript"} {
			if out, err := exec.Command("sh", "-c", hostScript(t, name), "sh", g.dir).CombinedOutput(); err != nil {
				t.Fatalf("%s: %v %s", name, err, out)
			}
		}
	}
	for _, tc := range []struct {
		at   string
		del  bool
		want map[string]string
	}{
		{"compared", false, map[string]string{"f.txt": "guest", swapConflict: "head"}},
		{"exchanged", false, map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"back", false, map[string]string{"f.txt": "guest", swapConflict: "head"}},
		{"last", false, map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"exchanged", true, map[string]string{swapConflict: "guest"}},
		{"last", true, map[string]string{swapConflict: "guest"}},
	} {
		name := tc.at
		if tc.del {
			name += ", removal"
		}
		t.Run("killed/"+name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change("old", tc.del)
			b, _ := json.Marshal(map[string]any{"Swap": s, "Dir": g.dir, "At": tc.at})
			c := exec.Command(os.Args[0], "-test.run=^TestSwapFilesThatEndsHalfWay$")
			c.Env = append(os.Environ(), child+"="+string(b))
			if out, err := c.CombinedOutput(); err == nil || !strings.Contains(err.Error(), "killed") {
				t.Fatalf("the agent was not killed: %v %s", err, out)
			}
			host(t, g, s.Tmp)
			g.holds(tc.want)
		})
		t.Run("given up on/"+name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change("old", tc.del)
			at(t, func(step, kept string) {
				g.comes(step, tc.at, kept)
				if step == tc.at {
					host(t, g, s.Tmp)
				}
			})
			g.swap(s)
			g.holds(tc.want)
		})
	}
	t.Run("search again", func(t *testing.T) { // the name is taken: nothing is written over
		g := newGapGuest(t)
		g.put(g.dir+"/"+keptPrefix+swapConflict, "guest")
		g.put(g.dir+"/"+swapConflict, "other")
		g.put(g.dir+"/.pt-keep.notes", "a program's own")
		host(t, g, "")
		g.holds(map[string]string{keptPrefix + swapConflict: "guest", swapConflict: "other", ".pt-keep.notes": "a program's own"})
	})
}

// Every name for a conflict copy is taken when one is needed: the program's
// file stays under the name nothing deletes, and the answer says so.
func TestSwapFilesWithNoNameLeft(t *testing.T) {
	for _, del := range []bool{false, true} {
		g := newGapGuest(t)
		s := g.change("old", del)
		var taken []string
		at(t, func(step, _ string) {
			switch step {
			case "compared":
				g.write("first")
			case "exchanged":
				g.write("second")
				for n := 1; n <= 1000; n++ {
					p := g.dir + "/" + swapConflict
					if n > 1 {
						p = fmt.Sprintf("%s/f (%s %d).txt", g.dir, swapLabel, n)
					}
					g.put(p, "taken")
					taken = append(taken, p)
				}
			}
		})
		if said := g.swap(s); !strings.Contains(said, "COPY "+g.dir+"/"+keptPrefix+swapConflict+": no free name") {
			t.Errorf("answer %q", said)
		}
		for _, p := range taken {
			if b, _ := os.ReadFile(p); string(b) != "taken" {
				t.Fatalf("%s was written over: %q", p, b)
			}
			_ = os.Remove(p)
		}
		g.holds(map[string]string{"f.txt": "second", keptPrefix + swapConflict: "first"})
	}
}

// A file a program has open for writing is not touched, and the other files
// of the call do not wait for it: the program that closes it while they are
// done has its answer in the same call. Forced, the copy goes in place and
// what the program writes from then on is kept beside it.
func TestSwapFilesAndAnOpenFile(t *testing.T) {
	for _, del := range []bool{false, true} {
		g := newGapGuest(t)
		s := g.change("old", del)
		other := fileSwap{Path: g.dir + "/new", Tmp: g.dir + "/.pt-repl.sync2.tmp"}
		stage := func(s *fileSwap) {
			if !s.Del {
				g.put(s.Tmp, "head")
				s.Staged = stagedStamp(t, s.Tmp)
			}
		}
		stage(&other)
		run := func(ss ...fileSwap) []string {
			r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: ss})
			if !r.OK || len(r.Results) != len(ss) {
				t.Fatalf("%+v", r)
			}
			return r.Results
		}

		g.open()
		was := stampOf(t, g.f)
		var order []string
		at(t, func(step, _ string) { order = append(order, step) })
		if r := run(s, other); r[0] != "BUSY" || !strings.HasPrefix(r[1], "OK ") {
			t.Errorf("open: %q", r)
		}
		if now := stampOf(t, g.f); *now != *was || len(order) != 1 {
			t.Errorf("the open file was touched: %+v, was %+v, steps %q", now, was, order)
		}
		g.holds(map[string]string{"f.txt": "old", "new": "head"})

		// Done with it, unwritten, while the next file is put in place.
		_ = os.Remove(other.Path)
		stage(&s)
		stage(&other)
		at(t, func(step, _ string) {
			if g.held != nil {
				g.held.Close()
				g.held = nil
			}
		})
		said, want := "OK ", map[string]string{"f.txt": "head", "new": "head"}
		if del {
			said, want = "DEL", map[string]string{"new": "head"}
		}
		if r := run(s, other); !strings.HasPrefix(r[0], said) {
			t.Errorf("closed: %q", r)
		}
		g.holds(want)
		_ = os.Remove(other.Path)
		_ = os.Remove(g.f)

		s = g.change("old", del)
		s.Force = true
		g.open()
		at(t, func(string, string) {})
		if r := run(s); !strings.HasPrefix(r[0], said) || !strings.HasSuffix(r[0], "COPY "+g.dir+"/"+swapConflict) {
			t.Errorf("forced: %q", r)
		}
		g.finish()
		want = map[string]string{"f.txt": "head", swapConflict: "old+more"}
		if del {
			delete(want, "f.txt")
		}
		g.holds(want)
	}
}

// Only the staged copy goes in place, and only over the version expected; a
// symlink is replaced itself, never the file it names; nothing outside Root,
// under another name than a staged one's or on a filesystem that cannot do
// it is touched.
func TestSwapFilesOnlyWhatWasAsked(t *testing.T) {
	g := newGapGuest(t)
	for name, put := range map[string]func(tmp string) error{
		"directory":    func(tmp string) error { return os.Mkdir(tmp, 0o755) },
		"fifo":         func(tmp string) error { return unix.Mkfifo(tmp, 0o644) },
		"symlink":      func(tmp string) error { return os.Symlink("f.txt", tmp) },
		"another file": func(tmp string) error { return os.WriteFile(tmp, []byte("evil"), 0o644) },
		"nothing":      func(string) error { return nil },
	} {
		for _, was := range []string{"old", ""} {
			s := g.change(was, false)
			if err := os.Rename(s.Tmp, g.dir+"/was"); err != nil { // keeps its inode number taken
				t.Fatal(err)
			}
			if err := put(s.Tmp); err != nil {
				t.Fatal(err)
			}
			if said := g.swap(s); !strings.HasPrefix(said, "ERR staged copy") {
				t.Fatalf("a %s for the staged copy: %q", name, said)
			}
			_ = os.Remove(s.Tmp)
			_ = os.Remove(g.dir + "/was")
			want := map[string]string{"f.txt": was}
			if was == "" {
				want = nil
			}
			g.holds(want)
		}
	}

	s := g.change("old", false)
	g.replace()
	if said := g.swap(s); said != "KEPT" {
		t.Errorf("another version: %q", said)
	}
	g.holds(map[string]string{"f.txt": "renamed"})

	link := g.dir + "/l"
	if err := os.Symlink("f.txt", link); err != nil {
		t.Fatal(err)
	}
	g.put(s.Tmp, "head")
	if said := g.swap(fileSwap{Path: link, Tmp: s.Tmp, Staged: stagedStamp(t, s.Tmp), Expect: stampOf(t, link)}); !strings.HasPrefix(said, "OK ") {
		t.Errorf("symlink: %q", said)
	}
	g.holds(map[string]string{"f.txt": "renamed", "l": "head"})

	st := &fileStamp{}
	for _, s := range []fileSwap{
		{Path: g.f, Tmp: g.dir + "/other", Staged: st},
		{Path: g.f, Tmp: g.dir + "/sub/.pt-repl.a.tmp", Staged: st},
		{Path: g.dir + "/../f.txt", Tmp: g.dir + "/../.pt-repl.a.tmp", Staged: st},
		{Path: g.f, Tmp: s.Tmp},
		{Path: g.f, Del: true},
	} {
		if r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: []fileSwap{s}}); r.OK {
			t.Errorf("%+v was accepted: %+v", s, r)
		}
	}
	if said := g.swap(fileSwap{Path: "/etc/hostname", Del: true, Expect: st}); !strings.HasPrefix(said, "ERR ") {
		t.Errorf("outside the root: %q", said)
	}
	if r := doSwapFiles(req{Root: "/proc", Label: swapLabel, Swaps: []fileSwap{{Path: "/proc/version", Del: true, Expect: stampOf(t, "/proc/version")}}}); r.Error != swapUnsupported {
		t.Errorf("a filesystem without the renames: %+v", r)
	}
	g.holds(map[string]string{"f.txt": "renamed", "l": "head"})
}

// Two mounts whose programs each hold the same file open for ever, with a
// merge that keeps the newer version at the path and the other beside it,
// under the names it gives conflict copies. The first writes; the second
// gets those versions in the end, and its program a copy of its own that
// nobody else writes to. From then on both write all the time and no more
// copies come: both mounts hold the same files, and every line written is in
// one of them.
func TestSwapFilesOfTwoMountsSettle(t *testing.T) {
	type version struct {
		id   int
		data string
	}
	type mount struct {
		*gapGuest
		has map[string]version   // what the mount holds of head
		is  map[string]fileStamp // as the guest has it
		no  int                  // times f.txt was refused
	}
	head, ids := map[string]version{}, 0
	next := func(data string) version { ids++; return version{ids, data} }
	names := func(m *mount) (out []string) {
		ents, err := os.ReadDir(m.dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range ents {
			out = append(out, e.Name())
		}
		return out
	}
	commit := func(m *mount) {
		for _, n := range names(m) {
			now := *stampOf(t, m.dir+"/"+n)
			if was, ok := m.is[n]; ok && was == now {
				continue
			}
			b, _ := os.ReadFile(m.dir + "/" + n)
			if h, ok := head[n]; ok && h.id != m.has[n].id && h.data != string(b) {
				stem := conflictLabels.ReplaceAllString(strings.TrimSuffix(n, ".txt"), "")
				for i := 1; ; i++ {
					c := fmt.Sprintf("%s (%s %d).txt", stem, swapLabel, i)
					if i == 1 {
						c = fmt.Sprintf("%s (%s).txt", stem, swapLabel)
					}
					if _, taken := head[c]; !taken && c != n {
						head[c] = h
						break
					}
				}
			}
			m.has[n], m.is[n] = next(string(b)), now
			head[n] = m.has[n]
		}
	}
	sync := func(m *mount) {
		for n, h := range head {
			p := m.dir + "/" + n
			s := fileSwap{Path: p, Tmp: m.dir + "/.pt-repl.sync1.tmp", Force: m.no >= 3}
			if m.has[n].id == h.id {
				continue
			}
			if was, ok := m.is[n]; ok {
				s.Expect = &was
			}
			m.put(s.Tmp, h.data)
			s.Staged = stagedStamp(t, s.Tmp)
			switch said := m.swap(s); {
			case strings.HasPrefix(said, "OK "):
				m.has[n], m.is[n] = h, *stampOf(t, p)
			case said == "BUSY" && n == "f.txt":
				m.no++
			case said != "KEPT":
				t.Fatalf("%s: %s", n, said)
			}
		}
	}

	head["f.txt"] = next("")
	var ms []*mount
	for i := 0; i < 2; i++ {
		m := &mount{gapGuest: newGapGuest(t), has: map[string]version{}, is: map[string]fileStamp{}}
		sync(m)
		m.open()
		ms = append(ms, m)
	}
	var lines []string
	files := 0
	for round := 0; round < 30; round++ {
		for i, m := range ms {
			if round < 25 && (i == 0 || round >= 5) {
				line := fmt.Sprintf("<%d.%d>", i, round)
				lines = append(lines, line)
				if _, err := m.held.WriteString(line); err != nil {
					t.Fatal(err)
				}
			}
			commit(m)
			sync(m)
		}
		if round == 5 {
			files = len(head)
		}
	}
	if len(head) != 2 || files != 2 {
		t.Errorf("%d files once the second program had its own, %d in the end, want 2", files, len(head))
	}
	all := ""
	for n, h := range head {
		all += h.data
		if strings.Count(n, "(conflict") > 1 {
			t.Errorf("a copy named after a copy: %s", n)
		}
	}
	for _, l := range lines {
		if !strings.Contains(all, l) {
			t.Errorf("%s is in no file", l)
		}
	}
	want := map[string]string{}
	for n, h := range head {
		want[n] = h.data
	}
	if ms[0].no != 0 || ms[1].no != 3 {
		t.Errorf("the open files were refused %d and %d times, want 0 and 3", ms[0].no, ms[1].no)
	}
	for _, m := range ms {
		m.held.Close()
		m.holds(want)
	}
}

// A copy's own conflict copy is named after the file, and a long name is cut
// so that the kept name fits as well.
func TestSwapFilesNames(t *testing.T) {
	g := newGapGuest(t)
	for name, want := range map[string]string{
		"f (conflict 2026-12-01 0900).txt":                         swapConflict,
		"f (conflict 2026-12-01 0900) (conflict 2026-12-02 1).txt": swapConflict,
		strings.Repeat("a", 255):                                   strings.Repeat("a", 255-len(keptPrefix)-len(" ("+swapLabel+")")) + " (" + swapLabel + ")",
	} {
		g.f = g.dir + "/" + name
		s := g.change("old", false)
		at(t, func(step, kept string) {
			switch step {
			case "compared":
				g.write("first")
			case "exchanged":
				g.write("second")
				if n := len(filepath.Base(kept)); n > 255 {
					t.Errorf("a name of %d bytes", n)
				}
			}
		})
		g.swap(s)
		g.holds(map[string]string{name: "second", want: "first"})
		_ = os.Remove(g.f)
		_ = os.Remove(g.dir + "/" + want)
	}
}

// The last a program that watches the directory hears of a file put in place
// is that it came.
func TestSwapFilesTellsAWatcherTheFileCame(t *testing.T) {
	g := newGapGuest(t)
	s := g.change("old", false)
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK)
	if err != nil {
		t.Skip(err)
	}
	defer unix.Close(fd)
	if _, err := unix.InotifyAddWatch(fd, g.dir, unix.IN_MOVE|unix.IN_CREATE|unix.IN_DELETE); err != nil {
		t.Fatal(err)
	}
	if said := g.swap(s); !strings.HasPrefix(said, "OK ") {
		t.Fatal(said)
	}
	buf := make([]byte, 4096)
	n, err := unix.Read(fd, buf)
	if err != nil {
		t.Fatal(err)
	}
	var last uint32
	for b := buf[:n]; len(b) >= unix.SizeofInotifyEvent; {
		mask, size := binary.NativeEndian.Uint32(b[4:]), unix.SizeofInotifyEvent+int(binary.NativeEndian.Uint32(b[12:]))
		if strings.TrimRight(string(b[unix.SizeofInotifyEvent:size]), "\x00") == "f.txt" {
			last = mask
		}
		b = b[size:]
	}
	if last != unix.IN_MOVED_TO {
		t.Errorf("last event of the file is %#x, want IN_MOVED_TO", last)
	}
}

// gapGuest is a program in the guest that writes f.txt.
type gapGuest struct {
	t      *testing.T
	dir, f string
	kept   string // where the file the path had is now
	held   *os.File
}

// comes writes the file as it is taken out of its path, or, for a swap that
// is to end at its last look, as a program that comes late does.
func (g *gapGuest) comes(step, end, kept string) {
	switch {
	case end != "last" && step == "compared":
		g.write("guest")
	case end == "last" && step == "last":
		g.put(kept, "guest")
	}
}

func newGapGuest(t *testing.T) *gapGuest {
	dir := t.TempDir()
	return &gapGuest{t: t, dir: dir, f: dir + "/f.txt"}
}

// change makes the file hold was ("" none) and is another mount's change of
// it: its version staged beside it, or its removal.
func (g *gapGuest) change(was string, del bool) fileSwap {
	s := fileSwap{Path: g.f, Del: del}
	_ = os.Remove(g.f)
	if was != "" {
		g.write(was)
		s.Expect = stampOf(g.t, g.f)
	}
	if !del {
		s.Tmp = g.dir + "/.pt-repl.sync1.tmp"
		g.put(s.Tmp, "head")
		s.Staged = stagedStamp(g.t, s.Tmp)
	}
	return s
}

func (g *gapGuest) swap(s fileSwap) string {
	g.t.Helper()
	r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: []fileSwap{s}})
	if !r.OK || len(r.Results) != 1 {
		g.t.Fatalf("%+v", r)
	}
	return r.Results[0]
}

func (g *gapGuest) put(p, s string) {
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		g.t.Error(err)
	}
}

func (g *gapGuest) write(s string) { g.put(g.f, s) }

// writeNonblock is a program that would fail rather than wait for a lease.
func (g *gapGuest) writeNonblock() {
	fd, err := unix.Open(g.f, unix.O_WRONLY|unix.O_TRUNC|unix.O_NONBLOCK, 0)
	if err != nil {
		g.t.Errorf("open with O_NONBLOCK: %v", err)
		return
	}
	_, _ = unix.Write(fd, []byte("nonblock"))
	unix.Close(fd)
}

// open opens the file to add to it; finish does, and closes it.
func (g *gapGuest) open() {
	f, err := os.OpenFile(g.f, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		g.t.Fatal(err)
	}
	g.held = f
}

func (g *gapGuest) finish() {
	if g.held != nil {
		_, _ = g.held.WriteString("+more")
		g.held.Close()
		g.held = nil
	}
}

func (g *gapGuest) replace() {
	g.put(g.dir+"/mine", "renamed")
	if err := os.Rename(g.dir+"/mine", g.f); err != nil {
		g.t.Error(err)
	}
}

func (g *gapGuest) remove() {
	if err := os.Remove(g.f); err != nil {
		g.t.Error(err)
	}
}

func (g *gapGuest) holds(want map[string]string) {
	g.t.Helper()
	ents, err := os.ReadDir(g.dir)
	if err != nil {
		g.t.Fatal(err)
	}
	var names []string
	for _, e := range ents {
		names = append(names, e.Name())
		if b, _ := os.ReadFile(filepath.Join(g.dir, e.Name())); string(b) != want[e.Name()] {
			g.t.Errorf("%s holds %q, want %q", e.Name(), b, want[e.Name()])
		}
	}
	if sort.Strings(names); len(names) != len(want) {
		g.t.Errorf("files %q, want %v", names, want)
	}
}

// at runs f at the points of the swaps this test makes.
func at(t *testing.T, f func(step, kept string)) {
	between = f
	t.Cleanup(func() { between = func(string, string) {} })
}

// hostScript is a script of the host agent's, from its source.
func hostScript(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("../../../host-agent/cmd/host-agent/vol_sync_chunk.go")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile("(?s)\nconst " + name + " = `([^`]*)`\n").FindSubmatch(b)
	if m == nil {
		t.Fatalf("the host agent has no %s", name)
	}
	return string(m[1])
}

// stagedStamp is the stat the host takes of a staged copy: without the ctime.
func stagedStamp(t *testing.T, p string) *fileStamp {
	t.Helper()
	st := stampOf(t, p)
	st.CtimeNs = 0
	return st
}

func stampOf(t *testing.T, p string) *fileStamp {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Lstat(p, &st); err != nil {
		t.Fatal(err)
	}
	return &fileStamp{Size: st.Size, Ino: st.Ino, MtimeNs: st.Mtim.Nano(), CtimeNs: st.Ctim.Nano()}
}
