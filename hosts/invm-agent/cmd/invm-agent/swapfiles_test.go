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
	"time"

	"golang.org/x/sys/unix"
)

const (
	swapLabel    = "conflict 2026-12-27 1816"
	swapConflict = "f (" + swapLabel + ").txt"
	swapID       = ".pt-keep.0123456789abcdef."
)

// What a program does at each point of a swap, on real files. want is every
// file left, by name: what the program wrote is there in every case. "OK 0"
// tells the host that the file in place is the program's by now.
func TestSwapFilesKeepsAWriteMadeInTheGap(t *testing.T) {
	type step = map[string]func(g *gapGuest)
	first := func(g *gapGuest) { g.write("first") }
	second := func(g *gapGuest) { g.write("second") }
	open, nonblock := (*gapGuest).open, (*gapGuest).writeNonblock
	replace, remove := (*gapGuest).replace, (*gapGuest).remove
	// restored leaves the size and the mtime as they were.
	restored := func(s string) func(g *gapGuest) { return func(g *gapGuest) { g.restored(s) } }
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
		{"write in place", "old", false, step{"compared": first}, "OK", map[string]string{"f.txt": "head", swapConflict: "first"}},
		{"write that does not wait", "old", false, step{"compared": nonblock}, "OK", map[string]string{"f.txt": "head", swapConflict: "nonblock"}},
		{"write, mtime restored", "old", false, step{"compared": restored("new")}, "OK", map[string]string{"f.txt": "head", swapConflict: "new"}},
		{"write by rename", "old", false, step{"compared": replace}, "OK", map[string]string{"f.txt": "head", swapConflict: "renamed"}},
		{"removed", "old", false, step{"compared": remove}, "KEPT", nil},
		{"opened, written after the call", "old", false, step{"compared": open}, "OK", map[string]string{"f.txt": "head", swapConflict: "old+more"}},
		{"late write", "old", false, step{"last": late(first)}, "OK", map[string]string{"f.txt": "head", swapConflict: "first"}},
		{"late write, mtime restored", "old", false, step{"displaced": late(restored("new"))}, "OK", map[string]string{"f.txt": "head", swapConflict: "new"}},
		{"late write through a mapping", "old", false, step{"displaced": late((*gapGuest).mapped)}, "OK", map[string]string{"f.txt": "head", swapConflict: "map"}},
		{"late open, written after the call", "old", false, step{"last": late(open)}, "OK", map[string]string{"f.txt": "head", swapConflict: "old+more"}},

		{"write to the copy in place", "old", false, step{"displaced": second}, "OK 0", map[string]string{"f.txt": "second"}},
		{"the same, does not wait", "old", false, step{"displaced": nonblock}, "OK 0", map[string]string{"f.txt": "nonblock"}},
		{"the same, mtime restored", "old", false, step{"displaced": restored("HEAD")}, "OK 0", map[string]string{"f.txt": "HEAD"}},
		{"rename over the copy in place", "old", false, step{"displaced": replace}, "OK 0", map[string]string{"f.txt": "renamed"}},
		{"copy in place removed", "old", false, step{"displaced": remove}, "OK 0", nil},
		{"write to both", "old", false, step{"compared": first, "displaced": second}, "OK 0", map[string]string{"f.txt": "second", swapConflict: "first"}},
		{"write to both, mtimes restored", "old", false, step{"compared": restored("new"), "displaced": restored("HEAD")}, "OK 0", map[string]string{"f.txt": "HEAD", swapConflict: "new"}},
		{"write, and removed", "old", false, step{"compared": first, "displaced": remove}, "OK 0", map[string]string{swapConflict: "first"}},

		{"free path", "", false, nil, "OK", map[string]string{"f.txt": "head"}},
		{"free path taken", "", false, step{"compared": first}, "KEPT", map[string]string{"f.txt": "first"}},
		{"free path, written to, mtime restored", "", false, step{"last": restored("HEAD")}, "OK 0", map[string]string{"f.txt": "HEAD"}},

		{"removal", "old", true, nil, "DEL", nil},
		{"removal, late write", "old", true, step{"last": late(first)}, "KEPT", map[string]string{"f.txt": "first"}},
		{"removal, write in place", "old", true, step{"compared": first}, "KEPT", map[string]string{"f.txt": "first"}},
		{"removal, write, mtime restored", "old", true, step{"compared": restored("new")}, "KEPT", map[string]string{"f.txt": "new"}},
		{"removal, write by rename", "old", true, step{"compared": replace}, "KEPT", map[string]string{"f.txt": "renamed"}},
		{"removal, removed", "old", true, step{"compared": remove}, "KEPT", nil},
		{"removal, opened, written after the call", "old", true, step{"compared": open}, "KEPT", map[string]string{"f.txt": "old+more"}},
		{"removal, made again", "old", true, step{"displaced": second}, "DEL", map[string]string{"f.txt": "second"}},
		{"removal, write and made again", "old", true, step{"compared": first, "displaced": second}, "DEL", map[string]string{"f.txt": "second", swapConflict: "first"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change(tc.was, tc.del)
			at(t, func(step, kept string) {
				g.kept = filepath.Join(g.dir, filepath.Base(kept))
				if f := tc.steps[step]; f != nil {
					f(g)
				}
			})
			said := g.swap(s)
			g.finish()
			tag, copied, _ := strings.Cut(said, " COPY ")
			if tag != tc.said && !(tc.said == "OK" && strings.HasPrefix(tag, "OK 1")) {
				t.Errorf("answer %q, want %s", said, tc.said)
			}
			if _, want := tc.want[swapConflict]; want != (copied == filepath.Join(g.dir, swapConflict)) {
				t.Errorf("answer %q names no conflict copy, or one that is not there", said)
			}
			g.holds(tc.want)
		})
	}
}

// A swap that stops at each of its steps. The agent is killed there; or the
// host gives up on it and cleans up while it goes on; or the disk is copied
// there, twice, and each copy is used on its own. Then the host does what it
// does at the next sync, and what a program wrote is there in every copy.
func TestSwapFilesThatEndsHalfWay(t *testing.T) {
	const child = "PT_SWAP_CHILD"
	if c := os.Getenv(child); c != "" {
		var s struct {
			Swap  fileSwap
			Dir   string
			At    string
			Write bool
		}
		if err := json.Unmarshal([]byte(c), &s); err != nil {
			t.Fatal(err)
		}
		g := &gapGuest{t: t, dir: s.Dir, f: s.Dir + "/f.txt"}
		between = func(step, kept string) {
			g.comes(step, s.At, kept, s.Write)
			if step == s.At {
				_ = unix.Kill(os.Getpid(), unix.SIGKILL)
				select {}
			}
		}
		g.swap(s.Swap)
		t.Fatal("the call ended before " + s.At)
	}
	old, head, none := map[string]string{"f.txt": "old"}, map[string]string{"f.txt": "head"}, map[string]string{}
	for _, tc := range []struct {
		at         string
		del, write bool
		killed     map[string]string // also what each copy of the disk holds
		alive      map[string]string
	}{
		{"compared", false, false, old, old}, // the host has removed the staged copy
		{"named", false, false, map[string]string{"f.txt": "old", swapConflict: "head"}, head},
		{"named", false, true, map[string]string{"f.txt": "guest", swapConflict: "head"}, map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"displaced", false, false, map[string]string{"f.txt": "head", swapConflict: "old"}, head},
		{"displaced", false, true, map[string]string{"f.txt": "head", swapConflict: "guest"}, map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"last", false, true, map[string]string{"f.txt": "head", swapConflict: "guest"}, map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"compared", true, false, old, none},
		{"displaced", true, false, map[string]string{swapConflict: "old"}, none},
		{"displaced", true, true, map[string]string{swapConflict: "guest"}, map[string]string{"f.txt": "guest"}},
		{"last", true, true, map[string]string{swapConflict: "guest"}, map[string]string{"f.txt": "guest"}},
	} {
		name := fmt.Sprintf("%s, removal %v, written to %v", tc.at, tc.del, tc.write)
		t.Run("killed/"+name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change("old", tc.del)
			b, _ := json.Marshal(map[string]any{"Swap": s, "Dir": g.dir, "At": tc.at, "Write": tc.write})
			c := exec.Command(os.Args[0], "-test.run=^TestSwapFilesThatEndsHalfWay$")
			c.Env = append(os.Environ(), child+"="+string(b))
			if out, err := c.CombinedOutput(); err == nil || !strings.Contains(err.Error(), "killed") {
				t.Fatalf("the agent was not killed: %v %s", err, out)
			}
			g.cleaned()
			g.holds(tc.killed)
		})
		t.Run("goes on/"+name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change("old", tc.del)
			var copies []*gapGuest
			settled := make(chan struct{})
			at(t, func(step, kept string) {
				g.comes(step, tc.at, kept, tc.write)
				if step != tc.at {
					return
				}
				for i := 0; i < 2; i++ {
					c := newGapGuest(t)
					if out, err := exec.Command("cp", "-a", g.dir+"/.", c.dir).CombinedOutput(); err != nil {
						t.Errorf("%v %s", err, out)
					}
					copies = append(copies, c)
				}
				files := g.sweep()
				go func() { // waits for this call
					g.settle(files)
					close(settled)
				}()
			})
			g.swap(s)
			<-settled
			g.holds(tc.alive)
			for _, c := range copies {
				c.cleaned()
				c.holds(tc.killed)
			}
		})
	}
}

// Only a file at a name a swap gave it gets another, a free one; nothing the
// guest named itself does, nor anything that would then be cleaned up.
func TestSwapFilesSettlesOnlyItsOwn(t *testing.T) {
	g := newGapGuest(t)
	g.put(g.dir+"/"+swapID+swapConflict, "guest")
	g.put(g.dir+"/"+swapConflict, "other")
	want := map[string]string{swapConflict: "other", "f (" + swapLabel + " 2).txt": "guest"}
	const label = " (" + swapLabel + ")"
	for _, n := range []string{
		".pt-keep.notes", ".pt-keep.f" + label + ".txt", ".pt-keep..pt-repl.syncX" + label + ".tmp", swapID + ".pt-repl.syncX" + label + ".tmp",
		swapID + "notes (conflict unfinished", swapID + "notes (conflict mine).txt", swapID + "notes (" + swapLabel, swapID + "notes" + label + " of mine", swapID + "notes" + label + ".unfinished",
	} {
		g.put(g.dir+"/"+n, "a program's own")
		want[n] = "a program's own"
	}
	for i := 0; i < 2; i++ {
		g.cleaned()
		g.holds(want)
	}
	dir := g.dir + "/" + swapID + "d" + label
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	g.settle([]string{dir, g.dir + "/" + swapID + "gone" + label})
	if _, err := os.Stat(dir); err != nil {
		t.Error("a folder was renamed")
	}
}

// Every name for a conflict copy is taken when one is needed: the program's
// file stays under the name nothing deletes, and the answer says so.
func TestSwapFilesWithNoNameLeft(t *testing.T) {
	g := newGapGuest(t)
	s := g.change("old", false)
	for n := 1; n <= 1000; n++ {
		g.put(g.dir+"/"+conflictName(g.f, swapLabel, n), "taken")
	}
	at(t, func(step, kept string) {
		if step == "compared" {
			g.write("first")
		}
		g.kept = kept
	})
	if said := g.swap(s); !strings.Contains(said, "COPY "+g.kept+": no free name") {
		t.Errorf("answer %q", said)
	}
	want := map[string]string{"f.txt": "head", filepath.Base(g.kept): "first"}
	for n := 1; n <= 1000; n++ {
		want[conflictName(g.f, swapLabel, n)] = "taken"
	}
	g.holds(want)
}

// More changes than the kernel keeps for a reader: what is lost could be of
// any file, so none is deleted. An unreadable watch is the same.
func TestSwapFilesWhenChangesAreLost(t *testing.T) {
	b, _ := os.ReadFile("/proc/sys/fs/inotify/max_queued_events")
	var most int
	if fmt.Sscan(string(b), &most); most == 0 || most > 100_000 {
		t.Skipf("the kernel keeps %d", most)
	}
	noisy, quiet, fresh, more := newGapGuest(t), newGapGuest(t), newGapGuest(t), newGapGuest(t)
	root := filepath.Dir(noisy.dir)
	files := append([]fileSwap{noisy.change("old", false), quiet.change("old", false), fresh.change("", false)}, more.stagedNew(swapGroup)...)
	at(t, func(step, kept string) {
		if step != "last" || filepath.Dir(kept) != noisy.dir {
			return
		}
		f, err := os.OpenFile(kept, os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < most/2+1; i++ { // two alike in a row count once
			_, _ = f.WriteAt([]byte("x"), 0)
			_ = f.Chmod(0o644)
		}
		f.Close()
		m, _ := filepath.Glob(quiet.dir + "/.pt-keep.*")
		quiet.f = m[0]
		quiet.restored("new")
		fresh.restored("HEAD")
	})
	r := doSwapFiles(req{Root: root, Label: swapLabel, Swaps: files})
	if !r.OK || !strings.HasPrefix(r.Results[2], "OK 0") || !strings.HasPrefix(r.Results[swapGroup-1], "OK 0") || !strings.HasPrefix(r.Results[swapGroup], "OK 1") {
		t.Errorf("want every file of the first group touched, and none of the next: %+v", r)
	}
	noisy.holds(map[string]string{"f.txt": "head", swapConflict: "xld"})
	quiet.holds(map[string]string{"f.txt": "head", swapConflict: "new"})
	fresh.holds(map[string]string{"f.txt": "HEAD"})

	for name, n := range map[string]int{"cannot be read": 1, "holds more than the kernel keeps": eventsMax/unix.SizeofInotifyEvent + 1} {
		from, to, err := os.Pipe() // stands in for a watch
		if err != nil {
			t.Fatal(err)
		}
		defer from.Close()
		defer to.Close()
		if _, err := unix.FcntlInt(to.Fd(), unix.F_SETPIPE_SZ, 1<<20); err != nil {
			t.Skip(err)
		}
		_, _ = to.Write(make([]byte, n*unix.SizeofInotifyEvent))
		if n == 1 {
			from = to // the end that only takes
		}
		w := &fileWatch{fd: int(from.Fd()), hit: map[int]bool{}}
		if w.read(); !w.touched(1) {
			t.Errorf("a watch that %s says a file was not touched", name)
		}
	}
}

// Programs that do not stop writing do not keep a call: it takes what had
// happened by then. A group's watches are given back before the next group.
func TestSwapFilesReadsAndDropsItsWatches(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	for i := 0; i < 8; i++ { // they fill it again at once
		go func() {
			var err error
			for b := make([]byte, 64<<10); err == nil; {
				_, err = w.Write(b)
			}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	read := make(chan bool, 1)
	go func() {
		w := &fileWatch{fd: int(r.Fd()), hit: map[int]bool{}}
		w.read()
		read <- w.touched(1)
	}()
	select {
	case touched := <-read:
		if touched {
			t.Error("a file no event names counts as touched")
		}
	case <-time.After(5 * time.Second):
		t.Error("still reading")
	}

	prev, fd := newWatch, -1
	newWatch = func() int { fd = prev(); return fd }
	t.Cleanup(func() { newWatch = prev })
	most := 0
	at(t, func(step, _ string) {
		b, err := os.ReadFile(fmt.Sprintf("/proc/self/fdinfo/%d", fd))
		if err != nil {
			t.Fatal(err)
		}
		most = max(most, strings.Count(string(b), "inotify wd:"))
	})
	g := newGapGuest(t)
	files := g.stagedNew(3 * swapGroup)
	if r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: files}); !r.OK || !strings.HasPrefix(r.Results[3*swapGroup-1], "OK 1") {
		t.Errorf("%+v", r)
	}
	if most != swapGroup {
		t.Errorf("%d watches at once, want one group's, %d", most, swapGroup)
	}
}

// A program puts a file of its own at a kept name while the staged copy is
// there, and the exchange then fails: the program's file is not deleted.
func TestSwapFilesDeletesNoFileOfAProgram(t *testing.T) {
	g := newGapGuest(t)
	s := g.change("old", false)
	at(t, func(step, kept string) {
		if step == "named" {
			g.put(g.dir+"/mine", "guest")
			_ = os.Rename(g.dir+"/mine", g.dir+"/"+filepath.Base(kept))
			g.remove()
		}
	})
	g.swap(s)
	g.cleaned()
	g.holds(map[string]string{swapConflict: "guest"})
}

// What nobody touched is deleted at once, before a name is looked for that
// the group's other files need.
func TestSwapFilesDeletesBeforeItNames(t *testing.T) {
	a, b := newGapGuest(t), newGapGuest(t)
	files := []fileSwap{a.change("old", false), b.change("old", false)}
	named := false
	at(t, func(step, kept string) {
		switch {
		case step == "compared":
			a.write("first")
			between = func(step, _ string) {
				if step == "copy" {
					named = true
					b.holds(map[string]string{"f.txt": "head"})
				}
			}
		}
	})
	if r := doSwapFiles(req{Root: filepath.Dir(a.dir), Label: swapLabel, Swaps: files}); !r.OK || !named {
		t.Errorf("%+v", r)
	}
	a.holds(map[string]string{"f.txt": "head", swapConflict: "first"})
}

// Other programs have every watch the kernel gives: no file counts as touched
// that was not, and one that a program opens to write meanwhile, which then
// waits, does.
func TestSwapFilesWithNoWatchLeft(t *testing.T) {
	prev := newWatch
	newWatch = func() int { return -1 }
	t.Cleanup(func() { newWatch = prev })
	for _, tc := range []struct {
		name, was string
		del       bool
		step      string // when the program opens the file; at its kept name for "late"
		late      bool
		said      string
		want      map[string]string
	}{
		{"untouched", "old", false, "", false, "OK 1", map[string]string{"f.txt": "head"}},
		{"new", "", false, "", false, "OK 1", map[string]string{"f.txt": "head"}},
		{"removal", "old", true, "", false, "DEL", nil},
		{"write in place", "old", false, "compared", false, "OK 1", map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"late write", "old", false, "displaced", true, "OK 1", map[string]string{"f.txt": "head", swapConflict: "guest"}},
		{"write to the copy in place", "old", false, "displaced", false, "OK 0", map[string]string{"f.txt": "guest"}},
		{"removal, write in place", "old", true, "compared", false, "KEPT", map[string]string{"f.txt": "guest"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGapGuest(t)
			s := g.change(tc.was, tc.del)
			wrote := make(chan struct{})
			if tc.step == "" {
				close(wrote)
			}
			at(t, func(step, kept string) {
				if step != tc.step {
					return
				}
				path := g.f
				if tc.late {
					path = kept
				}
				go func() {
					g.put(path, "guest")
					close(wrote)
				}()
				for end := time.Now().Add(10 * time.Second); !leaseWaitedFor(t, path); time.Sleep(time.Millisecond) {
					if time.Now().After(end) {
						t.Fatal("the program does not wait")
					}
				}
			})
			if said := g.swap(s); !strings.HasPrefix(said, tc.said) {
				t.Errorf("answer %q, want %s", said, tc.said)
			}
			select {
			case <-wrote:
			case <-time.After(time.Second):
				t.Fatal("the program still waits")
			}
			g.holds(tc.want)
		})
	}

	g := newGapGuest(t)
	s := g.change("", false)
	if err := os.Symlink("x", g.f); err != nil {
		t.Fatal(err)
	}
	s.Expect = stampOf(t, g.f)
	g.swap(s)
	g.holds(map[string]string{"f.txt": "head"})
	s = g.change("old", false)
	at(t, func(step, _ string) {
		if step == "compared" {
			g.replace()
		}
	})
	g.swap(s)
	g.holds(map[string]string{"f.txt": "head", swapConflict: "renamed"})
}

// A file a program has open for writing is not touched, and the others go
// on. Forced, the copy goes in place and what the program writes from then
// on is kept beside it, or at the path of a removal.
func TestSwapFilesAndAnOpenFile(t *testing.T) {
	for _, del := range []bool{false, true} {
		g := newGapGuest(t)
		s := g.change("old", del)
		other := fileSwap{Path: g.dir + "/new", Tmp: g.dir + "/.pt-repl.sync2.tmp"}
		g.put(other.Tmp, "head")
		other.Staged = stagedStamp(t, other.Tmp)
		g.open()
		was := *stampOf(t, g.f)
		r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: []fileSwap{s, other}})
		if !r.OK || r.Results[0] != "BUSY" || !strings.HasPrefix(r.Results[1], "OK 1") {
			t.Errorf("open: %+v", r)
		}
		if now := *stampOf(t, g.f); now != was {
			t.Errorf("the open file was touched: %+v, was %+v", now, was)
		}
		g.holds(map[string]string{"f.txt": "old", "new": "head"})

		s.Force = true
		want := map[string]string{"f.txt": "old+more", "new": "head"}
		if !del {
			g.put(s.Tmp, "head")
			s.Staged = stagedStamp(t, s.Tmp)
			want["f.txt"], want[swapConflict] = "head", "old+more"
		}
		g.swap(s)
		g.finish()
		g.holds(want)
	}

	// The kernel does not say whether a file is open: it counts as open.
	setLease = func(uintptr, int, int) (int, error) { return 0, unix.EINVAL }
	t.Cleanup(func() { setLease = unix.FcntlInt })
	for _, del := range []bool{false, true} {
		g := newGapGuest(t)
		s := g.change("old", del)
		if said := g.swap(s); said != "BUSY" {
			t.Errorf("answer %q, want BUSY", said)
		}
		g.holds(map[string]string{"f.txt": "old"})
		s = g.change("old", del)
		s.Force = true
		g.swap(s)
		if del {
			g.holds(map[string]string{"f.txt": "old"})
		} else {
			g.holds(map[string]string{"f.txt": "head", swapConflict: "old"})
		}
	}
}

// Only the staged copy goes in place, and only over the version expected; a
// symlink is replaced itself, never the file it names; nothing outside Root
// or under another name than a staged one's is touched, nor anything on a
// filesystem this is not for.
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
	if said := g.swap(fileSwap{Path: link, Tmp: s.Tmp, Staged: stagedStamp(t, s.Tmp), Expect: stampOf(t, link)}); !strings.HasPrefix(said, "OK 1") {
		t.Errorf("symlink: %q", said)
	}
	g.holds(map[string]string{"f.txt": "renamed", "l": "head"})

	st := &fileStamp{}
	for _, s := range []fileSwap{
		{Path: g.f, Tmp: g.dir + "/other", Staged: st},
		{Path: g.f, Tmp: g.dir + "/sub/.pt-repl.a.tmp", Staged: st},
		{Path: g.dir + "/../f.txt", Tmp: g.dir + "/../.pt-repl.a.tmp", Staged: st},
		{Path: g.dir + "/.pt-repl.b.tmp", Tmp: g.dir + "/.pt-repl.a.tmp", Staged: st},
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
	if r := doSwapFiles(req{Root: "/proc", Label: swapLabel, Swaps: []fileSwap{{Path: "/proc/version", Del: true, Expect: st}}}); r.Error != swapUnsupported {
		t.Errorf("/proc: %+v", r)
	}
	g.holds(map[string]string{"f.txt": "renamed", "l": "head"})
}

// A call starts no group of files after swapFor, and the next one waits for
// it; so does an agent that is to replace itself, which stays if it does not
// end.
func TestSwapFilesEndsInTime(t *testing.T) {
	g := newGapGuest(t)
	files := g.stagedNew(2 * swapGroup)
	at(t, func(step, _ string) {
		if step == "compared" {
			between = func(string, string) {}
			time.Sleep(swapFor)
		}
	})
	r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: files})
	want := map[string]string{}
	for i := 0; i < swapGroup; i++ {
		want[fmt.Sprint(i)] = "head"
	}
	if !r.OK || !strings.HasPrefix(r.Results[swapGroup-1], "OK 1") || r.Results[swapGroup] != "AGAIN" {
		t.Errorf("%+v", r)
	}
	g.holds(want)

	defer useInstallPath(t, filepath.Join(t.TempDir(), "invm-agent"))()
	staged := stageFile(t, "/bin/ls") // this test becomes it, and fails, if it goes ahead
	out, commit, _ := prepareAgentUpgrade(req{Path: staged, SHA256: sha256Of(t, staged)})
	if !out.OK {
		t.Fatal(out.Error)
	}
	swapMu.Lock()
	commit()
	if swapMu.Unlock(); !swapLock(0) {
		t.Fatal("still locked")
	}
	swapMu.Unlock()
}

// A copy's own conflict copy is named after the file, and a long name is cut
// so that the kept name fits as well.
func TestSwapFilesNames(t *testing.T) {
	g := newGapGuest(t)
	room := 255 - keptPrefix - len(" ("+swapLabel+")") // for the stem of a long name
	for name, want := range map[string]string{
		"f (conflict 2026-12-01 0900).txt":                         swapConflict,
		"f (conflict 2026-12-01 0900) (conflict 2026-12-02 1).txt": swapConflict,
		strings.Repeat("a", 255):                                   strings.Repeat("a", room) + " (" + swapLabel + ")",
		// Cut between two characters, of two to four bytes each.
		strings.Repeat("\u00e9", 126) + ".md":    strings.Repeat("\u00e9", (room-3)/2) + " (" + swapLabel + ").md",
		"a" + strings.Repeat("\u6f22", 84):       "a" + strings.Repeat("\u6f22", (room-1)/3) + " (" + swapLabel + ")",
		"abc" + strings.Repeat("\U0001f600", 63): "abc" + strings.Repeat("\U0001f600", (room-3)/4) + " (" + swapLabel + ")",
	} {
		g.f = g.dir + "/" + name
		s := g.change("old", false)
		at(t, func(step, kept string) {
			if step == "compared" {
				g.write("first")
			} else if b := filepath.Base(kept); !keptName.MatchString(b) || len(b) > 255 {
				t.Errorf("a kept name of %d bytes: %s", len(b), kept)
			}
		})
		g.swap(s)
		g.holds(map[string]string{name: "head", want: "first"})
		_ = os.Remove(g.f)
		_ = os.Remove(g.dir + "/" + want)
	}
}

// Whatever name a file has, the host finds it at the kept name an agent that
// ended half way left it at, and it gets its conflict copy name, or the next
// free one. A file of the guest's own that is only called like that stays.
func TestSwapFilesSettlesAnyName(t *testing.T) {
	const mine = ".pt-keep.0123456789abcdef.notes.txt"
	for name, want := range map[string]string{
		"f.txt":                                  "f%s.txt",
		"report.x(y)":                            "report%s.x(y)",
		"a (b) c":                                "a (b) c%s",
		"a) (conflict b.t":                       "a) (conflict b%s.t",
		"two\nlines\n.md":                        "two\nlines\n%s.md",
		" .\"'$(x)\\ ":                           " %s.\"'$(x)\\ ",
		"-rf":                                    "-rf%s",
		strings.Repeat("\U0001f600", 63) + "abc": strings.Repeat("\U0001f600", 50) + "%s", // 255 bytes, and 200
	} {
		g := newGapGuest(t)
		g.put(g.dir+"/"+mine, "mine")
		holds := map[string]string{mine: "mine"}
		for n, is := range []string{"first", "second", "third"} {
			g.put(newKeptName(g.dir+"/"+name, swapLabel), is)
			g.cleaned()
			holds[strings.Replace(want, "%s", " ("+swapLabel+[]string{"", " 2", " 3"}[n]+")", 1)] = is
		}
		g.holds(holds)
	}
}

// The last a program that watches the directory hears of a file put in place
// is that it came, and of one removed that it went.
func TestSwapFilesTellsAWatcherTheFileCame(t *testing.T) {
	g := newGapGuest(t)
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK)
	if err != nil {
		t.Skip(err)
	}
	defer unix.Close(fd)
	for _, del := range []bool{false, true} {
		s, want := g.change("old", del), uint32(unix.IN_MOVED_TO)
		if del {
			want = unix.IN_MOVED_FROM
		}
		if _, err := unix.InotifyAddWatch(fd, g.dir, unix.IN_MOVE|unix.IN_CREATE|unix.IN_DELETE); err != nil {
			t.Fatal(err)
		}
		if said := g.swap(s); said != "DEL" && !strings.HasPrefix(said, "OK ") {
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
		if last != want {
			t.Errorf("removal %v: the last event of the file is %#x, want %#x", del, last, want)
		}
	}
}

// gapGuest is a program in the guest that writes f.txt.
type gapGuest struct {
	t      *testing.T
	dir, f string
	kept   string // where the file the path had is now
	held   *os.File
}

// comes writes the file just before it is taken from its path, or, for a
// swap that is to end at its last look, as a program that comes late does.
func (g *gapGuest) comes(step, end, kept string, write bool) {
	switch {
	case !write:
	case end != "last" && step == "compared":
		g.write("guest")
	case end == "last" && step == "last":
		g.put(filepath.Join(g.dir, filepath.Base(kept)), "guest")
	}
}

// sweep is the host's search of the mount, with its own script: it removes
// the staged copies and returns the names it asks the agent to settle.
func (g *gapGuest) sweep() (kept []string) {
	g.t.Helper()
	out, err := exec.Command("sh", "-c", hostScript(g.t, "volTempSweepScript"), "sh", g.dir).Output()
	if err != nil {
		g.t.Error(err)
	}
	for _, p := range strings.Split(string(out), "\x00") {
		if strings.HasPrefix(filepath.Base(p), ".pt-keep.") {
			kept = append(kept, p)
		}
	}
	return kept
}

func (g *gapGuest) settle(kept []string) {
	r := req{Root: g.dir, Label: swapLabel}
	for _, p := range kept {
		r.Swaps = append(r.Swaps, fileSwap{Path: p, Kept: true})
	}
	if len(kept) == 0 {
		return
	}
	if out := doSwapFiles(r); !out.OK || strings.Contains(strings.Join(out.Results, " "), "ERR") {
		g.t.Errorf("settle %q: %+v", kept, out)
	}
}

func (g *gapGuest) cleaned() { g.settle(g.sweep()) }

// A SQLite database that comes here all the same is never forced: the program
// that has it open could write to it no more. Nor is one replaced beside its
// -wal or -journal.
func TestSwapFilesNeverForcesADatabase(t *testing.T) {
	db := "SQLite format 3\x00" + strings.Repeat("x", 512-16)
	for _, tc := range []struct {
		name, was, sidecar string
		open               bool
		want               string
	}{
		{"open", db, "", true, "BUSY"},
		{"closed", db, "", false, "OK"},
		{"closed, with a -wal", db, "-wal", false, "BUSY"},
		{"closed, with a -journal", db, "-journal", false, "BUSY"},
		{"no database, open", "x" + db[1:], "", true, "OK"},
		{"no database, with a -wal", "x" + db[1:], "-wal", false, "OK"},
	} {
		for _, del := range []bool{false, true} {
			g := newGapGuest(t)
			s := g.change(tc.was, del)
			s.Force = true
			if tc.sidecar != "" {
				g.put(g.f+tc.sidecar, "frames")
			}
			if tc.open {
				f, err := os.OpenFile(g.f, os.O_RDWR, 0)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { f.Close() })
			}
			want := tc.want
			if del && want == "OK" {
				want = "DEL"
				if tc.open {
					want = "KEPT" // goes back to its path
				}
			}
			if said, _, _ := strings.Cut(g.swap(s), " "); said != want {
				t.Errorf("%s, removed %v: %s, want %s", tc.name, del, said, want)
			}
		}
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

// stagedNew is n new files of another mount, staged.
func (g *gapGuest) stagedNew(n int) (files []fileSwap) {
	for i := 0; i < n; i++ {
		s := fileSwap{Path: fmt.Sprintf("%s/%d", g.dir, i), Tmp: fmt.Sprintf("%s/.pt-repl.sync%d.tmp", g.dir, i)}
		g.put(s.Tmp, "head")
		s.Staged = stagedStamp(g.t, s.Tmp)
		files = append(files, s)
	}
	return files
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

// leaseWaitedFor: a program waits for a lease on the file at path to end. That
// a lease is refused does not say so: a child that another test starts holds
// what this process has open for writing until it runs its program.
func leaseWaitedFor(t *testing.T, path string) bool {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Lstat(path, &st); err != nil {
		t.Fatal(err)
	}
	locks, err := os.ReadFile("/proc/locks")
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range strings.Split(string(locks), "\n") {
		if strings.Contains(l, " BREAKING ") && strings.Contains(l, fmt.Sprintf(":%d ", st.Ino)) {
			return true
		}
	}
	return false
}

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

// restored writes over the file and gives it back its mtime (cp -p, rsync -t).
func (g *gapGuest) restored(s string) {
	was := stampOf(g.t, g.f)
	f, err := os.OpenFile(g.f, os.O_WRONLY, 0)
	if err != nil {
		g.t.Error(err)
		return
	}
	_, _ = f.WriteString(s)
	f.Close()
	if err := os.Chtimes(g.f, time.Time{}, time.Unix(0, was.MtimeNs)); err != nil {
		g.t.Error(err)
	}
	if now := stampOf(g.t, g.f); now.Size != was.Size || now.MtimeNs != was.MtimeNs || now.Ino != was.Ino {
		g.t.Errorf("not restored: %+v, was %+v", now, was)
	}
}

// mapped writes through a mapping, which no write call shows.
func (g *gapGuest) mapped() {
	f, err := os.OpenFile(g.f, os.O_RDWR, 0)
	if err != nil {
		g.t.Error(err)
		return
	}
	defer f.Close()
	b, err := unix.Mmap(int(f.Fd()), 0, 3, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_SHARED)
	if err != nil {
		g.t.Error(err)
		return
	}
	copy(b, "map")
	_ = unix.Munmap(b)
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
