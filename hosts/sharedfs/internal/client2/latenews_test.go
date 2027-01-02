package client2

import (
	"fmt"
	"maps"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Another mount changes a directory, and this one gets the lease of it before it has
// heard of that. The listing that it starts from has the change already. The event comes
// after this mount has gone on from there, and must not undo what it did.
func TestEventFromBeforeTheLeaseUndoesNothing(t *testing.T) {
	type env struct {
		t     *testing.T
		a, b  *Client // a: the other mount
		d, e  uint64
		stamp string // of a's last change
		open  *File  // b's
		ino   uint64
	}
	ok := func(v *env, errno syscall.Errno) {
		v.t.Helper()
		if errno != 0 {
			v.t.Fatal(errno)
		}
	}
	other := func(v *env, op wire2.Req) {
		v.t.Helper()
		if op.Op == wire2.OCreate || op.Op == wire2.OMkdir {
			op.NewIno, _ = v.a.allocIno()
		}
		r, errno := v.a.call(op)
		ok(v, errno)
		v.stamp = r.Stamp
	}
	put := func(v *env, dir uint64, name, s string) {
		v.t.Helper()
		f, _, errno := v.b.Create(dir, name, 0o644, false, true)
		ok(v, errno)
		ok(v, f.WriteAt([]byte(s), 0))
		ok(v, f.Close())
	}
	make := func(name string) func(*env) {
		return func(v *env) { other(v, wire2.Req{Op: wire2.OCreate, Parent: v.d, Name: name, Mode: 0o644}) }
	}
	// g in the directory is h in the other one, and dir the one it counts as one of.
	twoNames := func(v *env, dir uint64) {
		v.t.Helper()
		make("g0")(v)
		in, errno := v.a.lookup(v.d, "g0")
		ok(v, errno)
		v.ino = in.Ino
		link := func() { other(v, wire2.Req{Op: wire2.OLink, Ino: v.ino, Parent: v.e, Name: "h"}) }
		if dir == v.d {
			link()
		}
		other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "g0", Parent2: v.d, Name2: "g"})
		if dir == v.e {
			link()
		}
		if !v.b.settle(v.stamp) {
			v.t.Fatal("the second mount does not hear of the names")
		}
		if in, errno = v.b.getattr(v.ino, true); errno != 0 || in.Nlink != 2 || v.b.parentOf(v.ino) != dir {
			v.t.Fatalf("%+v, %v, of %d", in, errno, v.b.parentOf(v.ino))
		}
	}
	oneName := func(v *env) {
		v.t.Helper()
		in, errno := v.b.getattr(v.ino, false)
		if ok(v, errno); in.Nlink != 1 {
			v.t.Errorf("the file with one name left has %d", in.Nlink)
		}
	}
	for name, c := range map[string]struct {
		fresh  bool             // the directory itself is made just before, too
		first  func(*env)       // the other mount's, seen by both
		before func(*env)       // the other mount's, just before the lease
		under  func(*env)       // this mount's, under the lease
		after  func(*env)       // what else is to be seen after the event
		want   map[string]int64 // files and their sizes
	}{
		"made, then written": {
			before: make("f"),
			under:  func(v *env) { put(v, v.d, "f", "hello") },
			want:   map[string]int64{"f": 5},
		},
		"made, then deleted": {
			before: make("f"),
			under:  func(v *env) { ok(v, v.b.Unlink(v.d, "f")) },
			want:   map[string]int64{},
		},
		"deleted, then made anew": {
			first:  make("f"),
			before: func(v *env) { other(v, wire2.Req{Op: wire2.OUnlink, Parent: v.d, Name: "f"}) },
			under:  func(v *env) { put(v, v.d, "f", "new") },
			want:   map[string]int64{"f": 3},
		},
		"renamed, then renamed back": {
			first: make("f"),
			before: func(v *env) {
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "f", Parent2: v.d, Name2: "g"})
			},
			under: func(v *env) { ok(v, v.b.Rename(v.d, "g", v.d, "f", 0)) },
			want:  map[string]int64{"f": 0},
		},
		"renamed over another, then both made anew": {
			first: func(v *env) { make("f")(v); make("g")(v) },
			before: func(v *env) {
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "f", Parent2: v.d, Name2: "g"})
			},
			under: func(v *env) {
				ok(v, v.b.Unlink(v.d, "g"))
				put(v, v.d, "g", "new")
				put(v, v.d, "f", "newer")
			},
			want: map[string]int64{"f": 5, "g": 3},
		},
		"given a second name, then the first one deleted": {
			first: make("f"),
			before: func(v *env) {
				in, errno := v.a.lookup(v.d, "f")
				ok(v, errno)
				other(v, wire2.Req{Op: wire2.OLink, Ino: in.Ino, Parent: v.d, Name: "g"})
			},
			under: func(v *env) { ok(v, v.b.Unlink(v.d, "f")) },
			want:  map[string]int64{"g": 0},
		},
		"made in a directory that is just as new, then written": {
			fresh:  true,
			before: make("f"),
			under:  func(v *env) { put(v, v.d, "f", "hello") },
			want:   map[string]int64{"f": 5},
		},
		"moved away, changed and moved back, then written": {
			first: make("f"),
			before: func(v *env) {
				in, errno := v.a.lookup(v.d, "f")
				ok(v, errno)
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "f", Parent2: v.e, Name2: "f"})
				other(v, wire2.Req{Op: wire2.OSetattr, Ino: in.Ino, Set: wire2.SetMode, Mode: 0o600})
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.e, Name: "f", Parent2: v.d, Name2: "f"})
			},
			under: func(v *env) { put(v, v.d, "f", "hello") },
			want:  map[string]int64{"f": 5},
		},
		"given a name elsewhere, changed and that one deleted, then written": {
			first: make("f"),
			before: func(v *env) {
				in, errno := v.a.lookup(v.d, "f")
				ok(v, errno)
				other(v, wire2.Req{Op: wire2.OLink, Ino: in.Ino, Parent: v.e, Name: "g"})
				other(v, wire2.Req{Op: wire2.OSetattr, Ino: in.Ino, Set: wire2.SetMode, Mode: 0o600})
				other(v, wire2.Req{Op: wire2.OUnlink, Parent: v.e, Name: "g"})
			},
			under: func(v *env) { put(v, v.d, "f", "hello") },
			want:  map[string]int64{"f": 5},
		},
		"renamed over a file with one more name": {
			first: func(v *env) { make("f")(v); twoNames(v, v.e) },
			before: func(v *env) {
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "f", Parent2: v.d, Name2: "g"})
			},
			under: func(v *env) { put(v, v.d, "g", "hello") },
			after: oneName,
			want:  map[string]int64{"g": 5},
		},
		"renamed over a file with one more name, and known by this one": {
			first: func(v *env) { make("f")(v); twoNames(v, v.d) },
			before: func(v *env) {
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "f", Parent2: v.d, Name2: "g"})
			},
			under: func(v *env) { put(v, v.d, "g", "hello") },
			after: oneName,
			want:  map[string]int64{"g": 5},
		},
		"a file with one more name deleted": {
			first:  func(v *env) { twoNames(v, v.d) },
			before: func(v *env) { other(v, wire2.Req{Op: wire2.OUnlink, Parent: v.d, Name: "g"}) },
			under:  func(v *env) { put(v, v.d, "g", "hello") },
			after:  oneName,
			want:   map[string]int64{"g": 5},
		},
		"renamed over a file that is open and not saved": {
			first: func(v *env) { make("f")(v); make("g")(v) },
			before: func(v *env) {
				in, errno := v.b.lookup(v.d, "g")
				ok(v, errno)
				f, errno := v.b.OpenIno(in.Ino, true)
				ok(v, errno)
				ok(v, f.WriteAt([]byte("unsaved"), 0))
				v.open, v.ino = f, in.Ino
				other(v, wire2.Req{Op: wire2.ORename, Parent: v.d, Name: "f", Parent2: v.d, Name2: "g"})
			},
			under: func(v *env) { put(v, v.d, "h", "hello") },
			after: func(v *env) {
				time.Sleep(100 * time.Millisecond) // what the event began
				if in := v.b.goneAttr(v.ino); in == nil || in.Nlink != 0 {
					v.t.Errorf("the deleted file, still open: %+v", in)
				}
				ok(v, v.open.Close())
			},
			want: map[string]int64{"g": 0, "h": 5},
		},
		"a directory made, then files in it": {
			before: func(v *env) { other(v, wire2.Req{Op: wire2.OMkdir, Parent: v.d, Name: "s", Mode: 0o755}) },
			under: func(v *env) {
				in, errno := v.b.Lookup(v.d, "s")
				ok(v, errno)
				put(v, in.Ino, "x", "hello")
				put(v, in.Ino, "y", "hello")
				ok(v, v.b.Rename(in.Ino, "x", v.d, "x", 0))
			},
			want: map[string]int64{"s/y": 5, "x": 5},
		},
	} {
		t.Run(name, func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			v := &env{t: t, a: a, b: b}
			if !c.fresh {
				v.d = sharedMkdir(t, a, 1, "d")
			}
			if c.first != nil {
				v.e = sharedMkdir(t, a, 1, "e")
				c.first(v)
			}
			other(v, wire2.Req{Op: wire2.OCreate, Parent: 1, Name: "known", Mode: 0o644})
			if !b.settle(v.stamp) {
				t.Fatal("the second mount does not hear of the first one's files")
			}
			b.testHold.Store(true)
			defer b.testHold.Store(false)
			if c.fresh {
				v.d = sharedMkdir(t, a, 1, "d")
			}
			c.before(v)
			b.requestLease(v.d, "test")
			l := waitLease(t, b, v.d)
			c.under(v)
			var sizes func(list func(dir uint64) []wire2.Dirent, size func(dir uint64, e wire2.Dirent) int64, dir uint64, pre string) map[string]int64
			sizes = func(list func(uint64) []wire2.Dirent, size func(uint64, wire2.Dirent) int64, dir uint64, pre string) map[string]int64 {
				got := map[string]int64{}
				for _, e := range list(dir) {
					if e.Type == "d" {
						maps.Copy(got, sizes(list, size, e.Ino, pre+e.Name+"/"))
					} else {
						got[pre+e.Name] = size(dir, e)
					}
				}
				return got
			}
			look := func(when string) {
				t.Helper()
				got := sizes(func(dir uint64) []wire2.Dirent {
					ents, _, _, errno := b.readdirC1(dir, 0)
					ok(v, errno)
					return ents
				}, func(dir uint64, e wire2.Dirent) int64 {
					if p := b.parentOf(e.Ino); p != dir { // (a lookup puts it right)
						t.Errorf("%s: %s is in directory %d, and counts as one of %d", when, e.Name, dir, p)
					}
					in, errno := b.lookup(dir, e.Name)
					if errno != 0 {
						t.Errorf("%s: %s: %v", when, e.Name, errno)
						return -1
					}
					return in.Size
				}, v.d, "")
				if !maps.Equal(got, c.want) {
					t.Errorf("%s: the mount shows %v, want %v", when, got, c.want)
				}
			}
			look("before the event")
			b.testHold.Store(false)
			if !b.settle(v.stamp) {
				t.Fatal("the event does not come")
			}
			look("after the event")
			if c.after != nil {
				c.after(v)
			}
			ok(v, b.release(l, "test", time.Now().Add(5*time.Second)))
			look("after the lease")
			got := sizes(func(dir uint64) []wire2.Dirent {
				ents, _, _, errno := a.readdirPlus(dir)
				ok(v, errno)
				return ents
			}, func(_ uint64, e wire2.Dirent) int64 {
				r, errno := a.call(wire2.Req{Op: wire2.OGetattr, Ino: e.Ino})
				ok(v, errno)
				return r.Inode.Size
			}, v.d, "")
			if !maps.Equal(got, c.want) {
				t.Errorf("the volume has %v, want %v", got, c.want)
			}
		})
	}
}

// A file loses one of its names to another one that is renamed over it. The mount that
// has it open and has not saved it yet may hear of that late, or know its record no
// more. As long as the file has a name, what the program wrote is saved.
func TestAFileThatHasANameLeftIsSaved(t *testing.T) {
	for name, c := range map[string]struct {
		names int  // that go to other files
		look  bool // the mount asks for the record before the event comes
		left  bool // the file has one more name
	}{
		"one of two":                     {names: 1, left: true},
		"one of two, and looked at":      {names: 1, look: true, left: true},
		"two of three":                   {names: 2, left: true},
		"two of three, and looked at":    {names: 2, look: true, left: true},
		"the only one":                   {names: 1},
		"the only one, and looked at":    {names: 1, look: true},
		"the two it had":                 {names: 2},
		"the two it had, and looked at ": {names: 2, look: true},
	} {
		t.Run(name, func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			d := sharedMkdir(t, a, 1, "d")
			must := func(r *wire2.Resp, errno syscall.Errno) *wire2.Resp {
				t.Helper()
				if errno != 0 {
					t.Fatal(errno)
				}
				return r
			}
			create := func(name string) *wire2.Resp {
				ino, _ := a.allocIno()
				return must(a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: name, Mode: 0o644, NewIno: ino}))
			}
			ino := create("n0").Inode.Ino
			n := c.names
			if c.left {
				n++
			}
			for i := 1; i < n; i++ {
				must(a.call(wire2.Req{Op: wire2.OLink, Ino: ino, Parent: d, Name: fmt.Sprint("n", i)}))
			}
			stamp := ""
			for i := range c.names {
				stamp = create(fmt.Sprint("new", i)).Stamp
			}
			if !b.settle(stamp) {
				t.Fatal("the second mount does not hear of the files")
			}
			f, errno := b.OpenIno(ino, true)
			if errno != 0 {
				t.Fatal(errno)
			}
			if errno := f.WriteAt([]byte("unsaved"), 0); errno != 0 {
				t.Fatal(errno)
			}
			b.testHold.Store(true)
			defer b.testHold.Store(false)
			for i := range c.names {
				stamp = must(a.call(wire2.Req{Op: wire2.ORename, Parent: d, Name: fmt.Sprint("new", i), Parent2: d, Name2: fmt.Sprint("n", n-1-i)})).Stamp
			}
			if c.look {
				if _, errno := b.getattr(ino, true); errno != 0 && c.left {
					t.Fatal(errno)
				}
			}
			b.testHold.Store(false)
			if !b.settle(stamp) {
				t.Fatal("the events do not come")
			}
			time.Sleep(100 * time.Millisecond) // what the events began
			in := b.goneAttr(ino)
			if c.left && in != nil {
				t.Error("the file counts as deleted")
			}
			if !c.left && (in == nil || in.Nlink != 0) {
				t.Errorf("the deleted file, still open: %+v", in)
			}
			if errno := f.Close(); errno != 0 {
				t.Errorf("close: %v", errno)
			}
			r, errno := a.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
			if c.left && (errno != 0 || r.Inode.Size != 7 || r.Inode.Nlink != 1) {
				t.Errorf("the file on the volume: %+v, %v", r.Inode, errno)
			}
			if !c.left && errno != syscall.ENOENT {
				t.Errorf("the file without a name on the volume: %v, want ENOENT", errno)
			}
		})
	}
}
