package client2

import (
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
		d     uint64
		stamp string // of a's last change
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
	for name, c := range map[string]struct {
		fresh  bool             // the directory itself is made just before, too
		first  func(*env)       // the other mount's, seen by both
		before func(*env)       // the other mount's, just before the lease
		under  func(*env)       // this mount's, under the lease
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
