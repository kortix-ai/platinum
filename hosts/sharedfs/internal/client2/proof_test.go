package client2

import (
	"fmt"
	"sort"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A client never contradicts what the server last told it directly (proof.go):
// after a reply that proves a name exists or not, the same client's next
// lookup / readdir agrees, while its own stream lags (b.testHold).

type proofRig struct {
	name string
	mk   func(t *testing.T) (a, b *Client)
}

func proofRigs() []proofRig {
	return []proofRig{
		{"shared", func(t *testing.T) (*Client, *Client) { return sharedPair(t) }},
		{"leases", func(t *testing.T) (*Client, *Client) { a, b, _ := realPair(t, nil); return a, b }},
		{"hostd-filtered", func(t *testing.T) (*Client, *Client) {
			r := newFilterRig(t, true)
			return r.guest("a"), r.guest("b")
		}},
		{"hostd-unfiltered", func(t *testing.T) (*Client, *Client) {
			r := newFilterRig(t, false)
			return r.guest("a"), r.guest("b")
		}},
	}
}

type proofCase struct {
	name string
	// owner: who makes the shared dir d (and so holds its lease when leases
	// are on): "a" (the other client) or "b" (this client)
	run func(t *testing.T, a, b *Client, d uint64)
}

func pfE(t *testing.T, what string, got, want syscall.Errno) {
	t.Helper()
	if got != want {
		t.Fatalf("%s: %v, want %v", what, got, want)
	}
}

func entNames(es []wire2.Dirent) []string {
	var out []string
	for _, e := range es {
		out = append(out, e.Name)
	}
	sort.Strings(out)
	return out
}

func pfHas(es []wire2.Dirent, n string) bool {
	for _, e := range es {
		if e.Name == n {
			return true
		}
	}
	return false
}

func pfNew(t *testing.T, c *Client, dir uint64, name string) uint64 {
	t.Helper()
	f, _, e := c.Create(dir, name, 0o644, true, false)
	if e != 0 {
		t.Fatalf("create %s: %v", name, e)
	}
	ino := f.Ino
	f.Close()
	return ino
}

// warm: b caches d's complete listing and the attrs of its entries.
func pfWarm(t *testing.T, b *Client, d uint64) {
	t.Helper()
	if _, e := b.Readdir(d); e != 0 {
		t.Fatalf("b readdir: %v", e)
	}
}

var proofCases = []proofCase{
	{"mkdir-EEXIST-then-lookup-readdir-create", func(t *testing.T, a, b *Client, d uint64) {
		pfWarm(t, b, d)
		pfE(t, "b lookup x before", pfLookup(b, d, "x"), syscall.ENOENT)
		b.testHold.Store(true)
		if _, e := a.Mkdir(d, "x", 0o755); e != 0 {
			t.Fatal(e)
		}
		_, e := b.Mkdir(d, "x", 0o755)
		pfE(t, "b mkdir x", e, syscall.EEXIST)
		in, e := b.Lookup(d, "x")
		pfE(t, "b lookup x after EEXIST", e, 0)
		ls, e := b.Readdir(d)
		if e != 0 || !pfHas(ls, "x") {
			t.Fatalf("b readdir after EEXIST: %v %v", entNames(ls), e)
		}
		f, _, e := b.Create(in.Ino, "tmp_obj_1", 0o444, true, false)
		pfE(t, "b create x/tmp_obj_1", e, 0)
		f.Close()
	}},
	{"create-excl-EEXIST-then-open", func(t *testing.T, a, b *Client, d uint64) {
		pfWarm(t, b, d)
		b.testHold.Store(true)
		pfNew(t, a, d, "f")
		_, _, e := b.Create(d, "f", 0o644, true, false)
		pfE(t, "b create excl f", e, syscall.EEXIST)
		in, e := b.Lookup(d, "f")
		pfE(t, "b lookup f", e, 0)
		f, e := b.OpenIno(in.Ino, false)
		pfE(t, "b open f", e, 0)
		f.Close()
	}},
	{"create-nonexcl-existing-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		pfWarm(t, b, d)
		b.testHold.Store(true)
		ino := pfNew(t, a, d, "f")
		f, existed, e := b.Create(d, "f", 0o644, false, false)
		pfE(t, "b create f", e, 0)
		f.Close()
		if !existed || f.Ino != ino {
			t.Fatalf("b create f: existed=%v ino=%d want %d", existed, f.Ino, ino)
		}
		in, e := b.Lookup(d, "f")
		if e != 0 || in.Ino != ino {
			t.Fatalf("b lookup f: %v %v", in, e)
		}
	}},
	{"unlink-ENOENT-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		pfNew(t, a, d, "f")
		waitFor(t, func() bool { return pfLookup(b, d, "f") == 0 })
		pfWarm(t, b, d)
		b.testHold.Store(true)
		pfE(t, "a unlink f", a.Unlink(d, "f"), 0)
		pfE(t, "b unlink f", b.Unlink(d, "f"), syscall.ENOENT)
		pfE(t, "b lookup f after ENOENT", pfLookup(b, d, "f"), syscall.ENOENT)
		ls, _ := b.Readdir(d)
		if pfHas(ls, "f") {
			t.Fatalf("b readdir after unlink ENOENT lists f: %v", entNames(ls))
		}
	}},
	{"rmdir-ENOENT-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		if _, e := a.Mkdir(d, "s", 0o755); e != 0 {
			t.Fatal(e)
		}
		waitFor(t, func() bool { return pfLookup(b, d, "s") == 0 })
		pfWarm(t, b, d)
		b.testHold.Store(true)
		pfE(t, "a rmdir s", a.rmdirEntry(d, "s"), 0)
		pfE(t, "b rmdir s", b.rmdirEntry(d, "s"), syscall.ENOENT)
		pfE(t, "b lookup s", pfLookup(b, d, "s"), syscall.ENOENT)
	}},
	{"rmdir-ENOTEMPTY-then-readdir", func(t *testing.T, a, b *Client, d uint64) {
		s, e := a.Mkdir(d, "s", 0o755)
		if e != 0 {
			t.Fatal(e)
		}
		waitFor(t, func() bool { return pfLookup(b, d, "s") == 0 })
		pfWarm(t, b, s.Ino) // b: s is empty
		b.testHold.Store(true)
		pfNew(t, a, s.Ino, "child")
		pfE(t, "b rmdir s", b.rmdirEntry(d, "s"), syscall.ENOTEMPTY)
		ls, e := b.Readdir(s.Ino)
		if e != 0 || !pfHas(ls, "child") {
			t.Fatalf("b readdir s after ENOTEMPTY: %v %v", entNames(ls), e)
		}
		pfE(t, "b lookup s/child", pfLookup(b, s.Ino, "child"), 0)
	}},
	{"rename-noreplace-EEXIST-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		pfNew(t, b, d, "src")
		pfWarm(t, b, d)
		b.testHold.Store(true)
		pfNew(t, a, d, "dst")
		pfE(t, "b rename noreplace", b.Rename(d, "src", d, "dst", 1), syscall.EEXIST)
		pfE(t, "b lookup dst", pfLookup(b, d, "dst"), 0)
		pfE(t, "b lookup src", pfLookup(b, d, "src"), 0)
	}},
	{"rename-source-ENOENT-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		pfNew(t, a, d, "src")
		waitFor(t, func() bool { return pfLookup(b, d, "src") == 0 })
		pfWarm(t, b, d)
		b.testHold.Store(true)
		pfE(t, "a unlink src", a.Unlink(d, "src"), 0)
		pfE(t, "b rename src", b.Rename(d, "src", d, "dst", 0), syscall.ENOENT)
		pfE(t, "b lookup src", pfLookup(b, d, "src"), syscall.ENOENT)
	}},
	{"link-EEXIST-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		ino := pfNew(t, b, d, "f")
		pfWarm(t, b, d)
		b.testHold.Store(true)
		pfNew(t, a, d, "g")
		_, e := b.linkEntry(ino, d, "g")
		pfE(t, "b link f g", e, syscall.EEXIST)
		pfE(t, "b lookup g", pfLookup(b, d, "g"), 0)
	}},
	{"symlink-EEXIST-then-lookup", func(t *testing.T, a, b *Client, d uint64) {
		pfWarm(t, b, d)
		b.testHold.Store(true)
		if _, _, e := a.createEntry(wire2.OSymlink, d, "l", 0, 0, 0, false, "t1", 0); e != 0 {
			t.Fatal(e)
		}
		_, _, e := b.createEntry(wire2.OSymlink, d, "l", 0, 0, 0, false, "t2", 0)
		pfE(t, "b symlink l", e, syscall.EEXIST)
		in, e := b.Lookup(d, "l")
		if e != 0 || in.Target != "t1" {
			t.Fatalf("b lookup l: %v %v", in, e)
		}
	}},
	{"lookup-ENOENT-then-lagging-replay", func(t *testing.T, a, b *Client, d uint64) {
		// b's stream replays an older create of a name the server already
		// told b is gone: b must not answer from the replayed state
		pfNew(t, a, d, "y")
		waitFor(t, func() bool { return pfLookup(b, d, "y") == 0 })
		b.mu.Lock()
		delete(b.dirs, d) // as after a resync: d's listing is not known
		b.mu.Unlock()
		pfE(t, "b lookup y", pfLookup(b, d, "y"), 0) // from metad: d's dirc, incomplete
		b.testHold.Store(true)
		pfNew(t, a, d, "x")
		pfE(t, "a unlink x", a.Unlink(d, "x"), 0)
		// a lease holder's ops are visible to others at batch commit (reads
		// never recall): a's fsync(dir) before it tells b anything
		pfE(t, "a fsync d", a.flushFor(d), 0)
		pfE(t, "b lookup x (server)", pfLookup(b, d, "x"), syscall.ENOENT)
		b.testApplyDelay.Store(int64(150 * time.Millisecond))
		b.testHold.Store(false)
		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			if e := pfLookup(b, d, "x"); e != syscall.ENOENT {
				t.Fatalf("b lookup x while the stream replays: %v (the server said ENOENT)", e)
			}
			time.Sleep(2 * time.Millisecond)
		}
		b.testApplyDelay.Store(0)
	}},
	{"mkdir-p-race", func(t *testing.T, a, b *Client, d uint64) {
		pfWarm(t, b, d)
		pfWarm(t, a, d)
		for round := 0; round < 6; round++ {
			top := fmt.Sprintf("r%d", round)
			b.testHold.Store(round%2 == 0)
			a.testHold.Store(round%3 == 0)
			var wg sync.WaitGroup
			errs := make([]error, 2)
			for i, c := range []*Client{a, b} {
				wg.Add(1)
				go func(i int, c *Client) {
					defer wg.Done()
					p := d
					for _, n := range []string{top, "b", "c", "d"} {
						ino, e := c.MkdirP(p, n)
						if e != 0 {
							errs[i] = fmt.Errorf("client %d mkdir -p %s/%s: %v", i, top, n, e)
							return
						}
						p = ino
					}
					if f, _, e := c.Create(p, fmt.Sprintf("f%d", i), 0o644, true, false); e != 0 {
						errs[i] = fmt.Errorf("client %d create in %s/b/c/d: %v", i, top, e)
					} else {
						f.Close()
					}
				}(i, c)
			}
			wg.Wait()
			a.testHold.Store(false)
			b.testHold.Store(false)
			for _, err := range errs {
				if err != nil {
					t.Fatal(err)
				}
			}
		}
	}},
}

func pfLookup(c *Client, dir uint64, name string) syscall.Errno {
	_, e := c.Lookup(dir, name)
	return e
}

func TestNeverContradictServer(t *testing.T) {
	for _, rig := range proofRigs() {
		for _, owner := range []string{"a", "b"} {
			if owner == "b" && rig.name != "leases" {
				continue // only leases make the owner matter
			}
			for _, pc := range proofCases {
				rig, owner, pc := rig, owner, pc
				t.Run(rig.name+"/owner-"+owner+"/"+pc.name, func(t *testing.T) {
					a, b := rig.mk(t)
					oc := a
					if owner == "b" {
						oc = b
					}
					din, e := oc.Mkdir(wire2.RootIno, "d", 0o755)
					if e != 0 {
						t.Fatal(e)
					}
					d := din.Ino
					other := b
					if owner == "b" {
						other = a
					}
					waitFor(t, func() bool { return pfLookup(other, wire2.RootIno, "d") == 0 })
					if owner == "b" && rig.name == "leases" {
						waitLease(t, b, d) // b (this client) holds d; a's ops recall it
					}
					defer b.testHold.Store(false)
					defer a.testHold.Store(false)
					pc.run(t, a, b, d)
				})
			}
		}
	}
}
