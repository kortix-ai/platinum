package metad

import (
	"bytes"
	"fmt"
	"net"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// New volumes and fork children are keyed by a short id; a volume that
// already exists under its name keeps its name keys; two names never share
// a prefix.
func TestShortVolumeIDs(t *testing.T) {
	e := newEnv(t, nil)
	// a legacy volume: created under its name before ids existed
	legacy := newKeys(e.prefix, "old")
	v := &Volume{srv: e.s, name: "old", k: legacy}
	if _, err := v.ensure(true); err != nil {
		t.Fatal(err)
	}
	a := e.dial("old", "A", false, "")
	a.ok(create(root, "f"))
	if k := existingKeys(e.kv, e.prefix, "old"); !bytes.Equal(k.p, legacy.p) {
		t.Fatalf("legacy volume re-keyed: %x", k.p)
	}

	b := e.dial("v1", "B", false, "")
	b.ok(create(root, "g"))
	c := e.dial("v2", "C", false, "")
	c.ok(create(root, "h"))
	k1, k2 := existingKeys(e.kv, e.prefix, "v1"), existingKeys(e.kv, e.prefix, "v2")
	if bytes.Equal(k1.p, k2.p) || len(k1.p) >= len(newKeys(e.prefix, "v1").p) {
		t.Fatalf("ids: %x %x", k1.p, k2.p)
	}
	b.fork("v1kid", "")
	kk := existingKeys(e.kv, e.prefix, "v1kid")
	if bytes.Equal(kk.p, k1.p) || bytes.Equal(kk.p, newKeys(e.prefix, "v1kid").p) {
		t.Fatalf("fork child prefix %x", kk.p)
	}
	kid := e.dial("v1kid", "K", false, "")
	if r := kid.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "g"}); r.Inode == nil {
		t.Fatal("fork child does not see the parent's file")
	}
	kid.errno(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "h"}, wire2.ENOENT)
	b.errno(wire2.Req{Op: wire2.OFork, Name2: "v2"}, wire2.EEXIST)
	b.errno(wire2.Req{Op: wire2.OFork, Name2: "old"}, wire2.EEXIST)
}

// Old and new keying side by side: a legacy (name-keyed) volume forks into
// an id-keyed child and lands it back; two metads on one store creating the
// same new volume at once agree on its id; a wiped name gets a fresh id.
func TestShortVolumeIDsCoexist(t *testing.T) {
	e := newEnv(t, nil)
	legacy := newKeys(e.prefix, "lg")
	if _, err := (&Volume{srv: e.s, name: "lg", k: legacy}).ensure(true); err != nil {
		t.Fatal(err)
	}
	p := e.dial("lg", "P", false, "")
	p.ok(create(root, "base"))
	p.fork("lg-kid", "")
	k := e.dial("lg-kid", "K", false, "")
	k.ok(create(root, "kid-file"))
	if ap := p.landOp("lg-kid", wire2.LandApply, ""); ap.Errno != 0 || len(ap.Conflicts) != 0 {
		t.Fatalf("land into the legacy parent: %+v", ap)
	}
	if p.look(root, "kid-file") == nil || p.look(root, "base") == nil {
		t.Fatal("legacy parent after land")
	}
	if kk := existingKeys(e.kv, e.prefix, "lg-kid"); bytes.Equal(kk.p, newKeys(e.prefix, "lg-kid").p) {
		t.Fatal("child of a legacy volume is name-keyed")
	}
	// land of a missing child is ENOENT, not an unknown outcome
	if r := p.landOp("lg-nokid", wire2.LandCheck, ""); r.Errno != wire2.ENOENT {
		t.Fatalf("land of a missing volume: %+v", r)
	}

	cfg := e.s.cfg
	s2, err := New(cfg, e.kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s2.Serve(ol, hl)
	t.Cleanup(s2.Close)
	var wg sync.WaitGroup
	cs := make([]*tc, 8)
	for i := range cs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			addr := e.ops
			if i%2 == 1 {
				addr = ol.Addr().String()
			}
			cs[i] = dialNC(t, mustDial(t, addr), "race", fmt.Sprintf("R%d", i), false, "")
		}(i)
	}
	wg.Wait()
	for i, c := range cs {
		c.ok(create(root, fmt.Sprintf("r%d", i)))
	}
	if n := cs[1].names(root, 100); len(n) != len(cs) {
		t.Fatalf("racing creators split the volume: %v", n)
	}
	before := existingKeys(e.kv, e.prefix, "race").p
	for _, s := range []*Server{e.s, s2} {
		s.mu.Lock()
		delete(s.vols, "race")
		s.mu.Unlock()
	}
	if err := Wipe(e.kv, e.prefix, "race"); err != nil {
		t.Fatal(err)
	}
	c := e.dial("race", "N", false, "")
	if n := c.names(root, 100); len(n) != 0 {
		t.Fatalf("recreated volume sees %v", n)
	}
	if bytes.Equal(existingKeys(e.kv, e.prefix, "race").p, before) {
		t.Fatal("recreated volume reuses the wiped id")
	}
}
