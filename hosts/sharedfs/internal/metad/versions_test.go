package metad

import (
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *tc) versions(p uint64, n string) []wire2.Version {
	c.t.Helper()
	r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OVersions, Parent: p, Name: n}})
	if r.Errno != 0 {
		c.t.Fatalf("versions: %d %s", r.Errno, r.Detail)
	}
	return r.Versions
}

// readAt: the inline content of root/name in a time-travel session at at.
func (e *tenv) readAt(vol, at, name string) (string, bool) {
	s := e.dialAt(vol, at, "")
	defer s.nc.Close()
	in := s.look(root, name)
	if in == nil {
		return "", false
	}
	return string(in.Inline), true
}

// Two writers save one file alternately, in place and by rename-over:
// every version is listed once, in order, and reads back at its At; a
// delete is a Gone entry; history GC drops what it collected but keeps the
// version current at its cutoff readable; a fork lists its parent's
// history up to the fork and its own after.
func TestVersionsListAndRestore(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("vv", "A", false, "")
	b := e.dial("vv", "B", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	var want []string
	var stamps []string
	for i := 0; i < 40; i++ {
		w := a
		if i%2 == 1 {
			w = b
		}
		s := fmt.Sprintf("save %d by %s", i, w.cid)
		var st string
		if i%3 == 2 { // rename-over (editor-style atomic save)
			tmp := w.ok(create(root, fmt.Sprintf(".f.tmp%d", i))).Inode.Ino
			pub(w, tmp, s)
			st = w.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: fmt.Sprintf(".f.tmp%d", i), Parent2: root, Name2: "f"}).Stamp
		} else {
			cur := w.look(root, "f").Ino
			st = pub(w, cur, s).Stamp
		}
		want = append(want, s)
		stamps = append(stamps, st)
	}
	_ = f
	vs := a.versions(root, "f")
	var got []string
	for _, v := range vs {
		if v.Gone || v.Inode.Size == 0 {
			continue // the empty file before its first save
		}
		if v.At == "" {
			t.Fatalf("version %+v has no read point", v)
		}
		c, ok := e.readAt("vv", v.At, "f")
		if !ok {
			t.Fatalf("version at %s unreadable", v.At)
		}
		got = append(got, c)
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("versions\n got %q\nwant %q", got, want)
	}
	// delete and recreate: a Gone entry between
	a.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f"})
	g := a.ok(create(root, "f")).Inode.Ino
	pub(a, g, "reborn")
	vs = a.versions(root, "f")
	n := len(vs)
	if !vs[n-3].Gone || vs[n-1].Gone || vs[n-1].Inode.Ino != g {
		t.Fatalf("delete not listed: %+v", vs[n-3:])
	}
	// GC with the cutoff at save 20: saves < 20 are gone, save 20 stays
	// readable (the version current at the cutoff), later ones intact
	if _, err := GC(e.kv, e.prefix, "vv", mustStamp(stamps[20]), false); err != nil {
		t.Fatal(err)
	}
	vs = a.versions(root, "f")
	got = got[:0]
	for _, v := range vs {
		if v.Gone || v.Inode.Size == 0 || v.At == "" {
			continue
		}
		c, ok := e.readAt("vv", v.At, "f")
		if !ok {
			t.Fatalf("after GC: version at %s unreadable", v.At)
		}
		got = append(got, c)
	}
	if fmt.Sprint(got) != fmt.Sprint(append(append([]string(nil), want[20:]...), "reborn")) {
		t.Fatalf("after GC got %q", got)
	}
	// a fork: parent's history up to the fork, then the child's own
	a.fork("vv-kid", "")
	k := e.dial("vv-kid", "K", false, "")
	pub(k, g, "kid save")
	kv := k.versions(root, "f")
	if last := kv[len(kv)-1]; last.Gone || last.At == "" {
		t.Fatalf("child last %+v", last)
	} else if c, _ := e.readAt("vv-kid", last.At, "f"); c != "kid save" {
		t.Fatalf("child read %q", c)
	}
	if c, _ := e.readAt("vv-kid", kv[len(kv)-2].At, "f"); c != "reborn" {
		t.Fatalf("child sees parent's version as %q", c)
	}
}
