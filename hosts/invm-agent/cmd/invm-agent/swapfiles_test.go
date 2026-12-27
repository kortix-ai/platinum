package main

import (
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A program's write that falls between the compare and the replacement, or
// between the replacement and the look at what was replaced, on real files.
// want is every file left, by name.
func TestSwapFilesKeepsAWriteMadeInTheGap(t *testing.T) {
	const conflict = "f (conflict 2026-12-27 1816).txt"
	type step = map[string]func(g *gapGuest)
	for _, tc := range []struct {
		name  string
		was   string // f.txt before, "" none
		del   bool
		steps step
		said  string
		want  map[string]string
	}{
		{"untouched", "old", false, nil, "OK", map[string]string{"f.txt": "head"}},
		{"untouched, removed", "old", true, nil, "DEL", map[string]string{}},
		{"free path", "", false, nil, "OK", map[string]string{"f.txt": "head"}},

		{"new file", "", false, step{"compared": func(g *gapGuest) { g.write("guest") }}, "KEPT", map[string]string{"f.txt": "guest"}},
		{"write in place", "old", false, step{"compared": func(g *gapGuest) { g.writeLater("guest") }}, "KEPT", map[string]string{"f.txt": "guest"}},
		{"write by rename", "old", false, step{"compared": func(g *gapGuest) { g.replace("guest") }}, "KEPT", map[string]string{"f.txt": "guest"}},
		{"removed", "old", false, step{"compared": func(g *gapGuest) { g.remove() }}, "KEPT", map[string]string{}},
		{"write to the copy in place", "old", false, step{"exchanged": func(g *gapGuest) { g.writeLater("guest") }}, "OK", map[string]string{"f.txt": "guest"}},
		{"rename over the copy in place", "old", false, step{"exchanged": func(g *gapGuest) { g.replace("guest") }}, "OK", map[string]string{"f.txt": "guest"}},
		{"write to both", "old", false, step{"compared": func(g *gapGuest) { g.writeLater("first") }, "exchanged": func(g *gapGuest) { g.writeLater("second") }},
			"COPY", map[string]string{"f.txt": "second", conflict: "first"}},

		{"removal, write in place", "old", true, step{"compared": func(g *gapGuest) { g.writeLater("guest") }}, "KEPT", map[string]string{"f.txt": "guest"}},
		{"removal, write by rename", "old", true, step{"compared": func(g *gapGuest) { g.replace("guest") }}, "KEPT", map[string]string{"f.txt": "guest"}},
		{"removal, made again", "old", true, step{"exchanged": func(g *gapGuest) { g.write("guest") }}, "DEL", map[string]string{"f.txt": "guest"}},
		{"removal, write and made again", "old", true, step{"compared": func(g *gapGuest) { g.writeLater("first") }, "exchanged": func(g *gapGuest) { g.write("second") }},
			"COPY", map[string]string{"f.txt": "second", conflict: "first"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGapGuest(t)
			s := fileSwap{Path: g.f, Tmp: g.dir + "/.pt-repl.sync1.tmp", Del: tc.del}
			if tc.was != "" {
				g.write(tc.was)
				s.Expect = g.stamp()
			}
			if !tc.del {
				g.put(s.Tmp, "head")
			}
			between = func(at string) {
				if f := tc.steps[at]; f != nil {
					f(g)
				}
			}
			defer func() { between = func(string) {} }()
			r := doSwapFiles(req{Root: g.dir, Label: "conflict 2026-12-27 1816", Swaps: []fileSwap{s}})
			g.wg.Wait()
			if !r.OK || len(r.Results) != 1 || !strings.HasPrefix(r.Results[0], tc.said) {
				t.Errorf("answer %+v, want %s", r, tc.said)
			}
			g.holds(tc.want)
		})
	}
}

// A program that has the file open for writing: one that is done within the
// wait has its write kept; one that stays gets head's version beside its open
// file, as with the script.
func TestSwapFilesAndAnOpenFile(t *testing.T) {
	for _, tc := range []struct {
		name       string
		done       time.Duration
		said, want string
	}{{"done soon", 10 * time.Millisecond, "KEPT", "old+more"}, {"stays open", time.Second, "OK", "head"}} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGapGuest(t)
			g.write("old")
			s := fileSwap{Path: g.f, Tmp: g.dir + "/.pt-repl.sync1.tmp", Expect: g.stamp()}
			g.put(s.Tmp, "head")
			f, err := os.OpenFile(g.f, os.O_WRONLY|os.O_APPEND, 0)
			if err != nil {
				t.Fatal(err)
			}
			g.wg.Add(1)
			go func() {
				defer g.wg.Done()
				time.Sleep(tc.done)
				_, _ = f.WriteString("+more")
				f.Close()
			}()
			t0 := time.Now()
			r := doSwapFiles(req{Root: g.dir, Label: "conflict", Swaps: []fileSwap{s}})
			if took := time.Since(t0); took > 10*swapWait {
				t.Errorf("waited %s for the program", took)
			}
			g.wg.Wait()
			if !r.OK || !strings.HasPrefix(r.Results[0], tc.said) {
				t.Errorf("answer %+v, want %s", r, tc.said)
			}
			g.holds(map[string]string{"f.txt": tc.want})
		})
	}
}

// Another version than expected stays and its copy goes; a symlink is
// replaced itself, never the file it names; nothing outside Root or under a
// name that is not a temp name's is touched.
func TestSwapFilesOnlyWhatWasAsked(t *testing.T) {
	g := newGapGuest(t)
	g.write("old")
	tmp := g.dir + "/.pt-repl.sync1.tmp"
	old := g.stamp()
	g.replace("newer")
	g.put(tmp, "head")
	run := func(s fileSwap) resp {
		return doSwapFiles(req{Root: g.dir, Label: "conflict", Swaps: []fileSwap{s}})
	}
	if r := run(fileSwap{Path: g.f, Tmp: tmp, Expect: old}); !r.OK || r.Results[0] != "KEPT" {
		t.Errorf("another version: %+v", r)
	}
	g.holds(map[string]string{"f.txt": "newer"})

	link := g.dir + "/l"
	if err := os.Symlink("f.txt", link); err != nil {
		t.Fatal(err)
	}
	g.put(tmp, "head")
	if r := run(fileSwap{Path: link, Tmp: tmp, Expect: stampOf(t, link)}); !r.OK || !strings.HasPrefix(r.Results[0], "OK ") {
		t.Errorf("symlink: %+v", r)
	}
	g.holds(map[string]string{"f.txt": "newer", "l": "head"})

	for _, s := range []fileSwap{
		{Path: g.f, Tmp: g.dir + "/other"},
		{Path: g.f, Tmp: g.dir + "/sub/.pt-repl.a.tmp"},
		{Path: g.dir + "/../f.txt", Tmp: g.dir + "/../.pt-repl.a.tmp"},
		{Path: g.f, Tmp: tmp, Del: true},
	} {
		if r := run(s); r.OK {
			t.Errorf("%+v was accepted: %+v", s, r)
		}
	}
	if r := run(fileSwap{Path: "/etc/hostname", Tmp: "/etc/.pt-repl.a.tmp"}); !r.OK || !strings.HasPrefix(r.Results[0], "ERR ") {
		t.Errorf("outside the root: %+v", r)
	}
	g.holds(map[string]string{"f.txt": "newer", "l": "head"})
}

// The last a program that watches the directory hears of a file put in place
// is that it came.
func TestSwapFilesTellsAWatcherTheFileCame(t *testing.T) {
	g := newGapGuest(t)
	g.write("old")
	s := fileSwap{Path: g.f, Tmp: g.dir + "/.pt-repl.sync1.tmp", Expect: g.stamp()}
	g.put(s.Tmp, "head")
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK)
	if err != nil {
		t.Skip(err)
	}
	defer unix.Close(fd)
	if _, err := unix.InotifyAddWatch(fd, g.dir, unix.IN_MOVE|unix.IN_CREATE|unix.IN_DELETE); err != nil {
		t.Fatal(err)
	}
	if r := doSwapFiles(req{Root: g.dir, Label: "conflict", Swaps: []fileSwap{s}}); !r.OK || !strings.HasPrefix(r.Results[0], "OK ") {
		t.Fatalf("%+v", r)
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
	wg     sync.WaitGroup
}

func newGapGuest(t *testing.T) *gapGuest {
	dir := t.TempDir()
	return &gapGuest{t: t, dir: dir, f: dir + "/f.txt"}
}

func (g *gapGuest) put(p, s string) {
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		g.t.Error(err)
	}
}

func (g *gapGuest) write(s string) { g.put(g.f, s) }

// writeLater has another process write f.txt in place, and returns while its
// open waits on the lease.
func (g *gapGuest) writeLater(s string) {
	c := exec.Command("sh", "-c", `printf %s "$1" > "$2"`, "sh", s, g.f)
	if err := c.Start(); err != nil {
		g.t.Fatal(err)
	}
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		if err := c.Wait(); err != nil {
			g.t.Error(err)
		}
	}()
	time.Sleep(50 * time.Millisecond)
}

func (g *gapGuest) replace(s string) {
	g.put(g.dir+"/mine", s)
	if err := os.Rename(g.dir+"/mine", g.f); err != nil {
		g.t.Error(err)
	}
}

func (g *gapGuest) remove() {
	if err := os.Remove(g.f); err != nil {
		g.t.Error(err)
	}
}

func (g *gapGuest) stamp() *fileStamp { return stampOf(g.t, g.f) }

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

func stampOf(t *testing.T, p string) *fileStamp {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Lstat(p, &st); err != nil {
		t.Fatal(err)
	}
	return &fileStamp{Size: st.Size, Ino: st.Ino, MtimeNs: st.Mtim.Nano(), CtimeNs: st.Ctim.Nano()}
}
