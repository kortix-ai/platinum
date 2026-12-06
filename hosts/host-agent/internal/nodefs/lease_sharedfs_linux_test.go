package nodefs

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

func nodefswireTerm() time.Duration { return nodefswire.LeaseTerm }

// Directory leases (lease_linux.go) need a host client that lends its
// metad lease (client2 sublease.go): these run on the sharedfs rig
// (NODEFS_SHAREDFS_BIN, see reroot_sharedfs_linux_test.go).

// leasedDir makes a directory in g that its relay holds a lease on. The
// host client earns its own lease on the parent from a burst of creates
// (client2 autoLeaseOps); until it has, a MKDIR is granted nothing.
func leasedDir(t *testing.T, g *guest, name string) string {
	t.Helper()
	parent := g.path(name)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 64; i++ {
		if err := writeFile(filepath.Join(parent, fmt.Sprintf("warm%02d", i)), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(20 * time.Second)
	for i := 0; ; i++ {
		before := g.relay.Leases().Grants
		d := filepath.Join(parent, fmt.Sprintf("d%d", i))
		if err := os.Mkdir(d, 0o755); os.IsExist(err) {
			continue
		} else if err != nil {
			t.Fatal(err)
		}
		if g.relay.Leases().Grants > before {
			return d
		}
		if time.Now().After(deadline) {
			t.Fatalf("no lease granted on a new directory in 20 s (session %+v)", g.sess.Leases())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func lstatErr(p string) error {
	var st unix.Stat_t
	return unix.Lstat(p, &st)
}

// A create in a leased directory makes the guest wait on CREATE, WRITE
// and FLUSH only: the relay answers the parent's GETATTR and the LOOKUP of
// the new name itself.
func TestLeasedDirCreatesAskNothingElse(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	const n = 200
	l0, a0, local0 := g.sess.Requests(1), g.sess.Requests(3), g.relay.Leases().LocalAnswers
	for i := 0; i < n; i++ {
		if err := writeFile(filepath.Join(d, fmt.Sprintf("f%03d", i)), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	lookups, getattrs := g.sess.Requests(1)-l0, g.sess.Requests(3)-a0
	local := g.relay.Leases().LocalAnswers - local0
	t.Logf("%d creates: LOOKUP %d, GETATTR %d at the host; %d answered by the relay", n, lookups, getattrs, local)
	if lookups > n/10 || getattrs > n/10 {
		t.Errorf("the host saw %d LOOKUPs and %d GETATTRs for %d creates in a leased directory", lookups, getattrs, n)
	}
	// What the guest made is all there, through another host's mount too.
	for i := 0; i < n; i++ {
		if err := lstatErr(filepath.Join(d, fmt.Sprintf("f%03d", i))); err != nil {
			t.Fatal(err)
		}
	}
}

// Another host's create, unlink and rename in a directory a guest leases
// are seen by the guest's next lookup after the other host's call returns:
// the host client's recall waits for the guest's lease to end.
func TestLeasedDirSeesAnotherHostsChanges(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	// Each change lands in a directory of its own, leased when it comes.
	type change struct {
		name string
		do   func(other string) error
		see  func(d string) error
	}
	sizeIs := func(p string, n int64) error {
		var st unix.Stat_t
		if err := unix.Lstat(p, &st); err != nil {
			return err
		}
		if st.Size != n {
			return fmt.Errorf("size %d, want %d", st.Size, n)
		}
		return nil
	}
	gone := func(p string) error {
		if err := lstatErr(p); err != syscall.ENOENT {
			return fmt.Errorf("lstat: %v, want ENOENT", err)
		}
		return nil
	}
	for i, c := range []change{
		{"create", func(o string) error { return os.WriteFile(filepath.Join(o, "new"), []byte("host b"), 0o644) },
			func(d string) error { return sizeIs(filepath.Join(d, "new"), 6) }},
		{"unlink", func(o string) error { return os.Remove(filepath.Join(o, "f00")) },
			func(d string) error { return gone(filepath.Join(d, "f00")) }},
		{"rename", func(o string) error { return os.Rename(filepath.Join(o, "f02"), filepath.Join(o, "moved")) },
			func(d string) error {
				if err := gone(filepath.Join(d, "f02")); err != nil {
					return fmt.Errorf("f02: %v", err)
				}
				return sizeIs(filepath.Join(d, "moved"), 5)
			}},
		{"rewrite", func(o string) error { return os.WriteFile(filepath.Join(o, "f01"), []byte("host b wrote more"), 0o644) },
			func(d string) error { return sizeIs(filepath.Join(d, "f01"), 17) }},
	} {
		d := leasedDir(t, g, fmt.Sprintf("p%d", i))
		rel, _ := filepath.Rel(g.mnt, d)
		for j := 0; j < 5; j++ {
			if err := writeFile(filepath.Join(d, fmt.Sprintf("f%02d", j)), []byte("guest"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		// The guest has looked these up: its relay answers "no such file"
		// for the new names, and its kernel caches the files it knows.
		for _, name := range []string{"new", "moved"} {
			if err := lstatErr(filepath.Join(d, name)); err != syscall.ENOENT {
				t.Fatalf("%s: %s before: %v", c.name, name, err)
			}
		}
		for j := 0; j < 5; j++ {
			if err := sizeIs(filepath.Join(d, fmt.Sprintf("f%02d", j)), 5); err != nil {
				t.Fatalf("%s: f%02d before: %v", c.name, j, err)
			}
		}
		// Host b learns of the directory once host a's lease has committed
		// it to metad (a few ms of batching); a read there recalls nothing.
		other := filepath.Join(b.mnt, rel)
		for wait := time.Now().Add(10 * time.Second); ; {
			if _, err := os.Stat(filepath.Join(other, "f04")); err == nil {
				break
			}
			if time.Now().After(wait) {
				t.Fatalf("%s: host b never saw %s", c.name, rel)
			}
			time.Sleep(20 * time.Millisecond)
		}
		if g.relay.Leases().Held == 0 {
			t.Fatalf("%s: the relay holds no lease before host b's change", c.name)
		}
		t0 := time.Now()
		if err := c.do(other); err != nil {
			t.Fatalf("%s on host b: %v", c.name, err)
		}
		took := time.Since(t0)
		if err := c.see(d); err != nil {
			t.Errorf("%s: the guest's next lookup after host b's call returned (in %v): %v", c.name, took.Round(time.Millisecond), err)
		} else {
			t.Logf("%s: host b's call took %v; the guest saw it at once", c.name, took.Round(time.Millisecond))
		}
	}
}

// Another guest of the same host changing a leased directory, or a file
// in it, recalls the lease first: the holder sees the change at once.
func TestLeasedDirSeesAnotherGuestsChanges(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a.mnt})
	h := mountGuest(t, hub, Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	rel, _ := filepath.Rel(g.mnt, d)
	if err := writeFile(filepath.Join(d, "kid"), []byte("1"), 0o644); err != nil {
		t.Fatal(err)
	}
	var st unix.Stat_t
	if err := unix.Lstat(filepath.Join(d, "kid"), &st); err != nil || st.Size != 1 {
		t.Fatalf("kid before: %v size %d", err, st.Size)
	}
	if err := lstatErr(filepath.Join(d, "other")); err != syscall.ENOENT {
		t.Fatalf("other before: %v", err)
	}
	revokes := g.sess.Leases().Revokes
	if err := writeFile(h.path(filepath.Join(rel, "other")), []byte("h"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := lstatErr(filepath.Join(d, "other")); err != nil {
		t.Errorf("the holder does not see the other guest's create: %v", err)
	}
	if g.sess.Leases().Revokes == revokes {
		t.Error("the other guest's create recalled nothing")
	}
	// A write to a file in it: the holder's kernel cached its attributes
	// under the lease.
	leasedAgain := leasedDir(t, g, "q")
	relq, _ := filepath.Rel(g.mnt, leasedAgain)
	if err := writeFile(filepath.Join(leasedAgain, "kid"), []byte("1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := unix.Lstat(filepath.Join(leasedAgain, "kid"), &st); err != nil || st.Size != 1 {
		t.Fatalf("q/kid before: %v size %d", err, st.Size)
	}
	if err := writeFile(h.path(filepath.Join(relq, "kid")), []byte("longer"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := unix.Lstat(filepath.Join(leasedAgain, "kid"), &st); err != nil || st.Size != 6 {
		t.Errorf("the holder sees q/kid at size %d (%v) after the other guest rewrote it", st.Size, err)
	}
}

// The relay's set of names follows what the guest itself does in a leased
// directory: after every change, every name it could hold is looked up
// in the guest and on the host, and the directory's attributes the relay
// answers with are the host's.
func TestLeasedDirFollowsTheGuestsOwnChanges(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	other := leasedDir(t, g, "p") // a second leased directory, for renames across
	followOwnChanges(t, g, a.mnt, d, other)
}

// followOwnChanges makes 400 random changes in d (and across to other),
// and after each compares every name and d's attributes between the guest
// and the host (client mount hostMnt).
func followOwnChanges(t *testing.T, g *guest, hostMnt, d, other string) {
	rel, _ := filepath.Rel(g.mnt, d)
	host := filepath.Join(hostMnt, rel)
	names := []string{"a", "b", "c", "dir1", "dir2", "ln", "sym"}
	rng := uint64(12345)
	next := func(n int) int { rng = rng*6364136223846793005 + 1442695040888963407; return int(rng>>33) % n }
	local0 := g.relay.Leases().LocalAnswers
	for step := 0; step < 400; step++ {
		x, y := filepath.Join(d, names[next(len(names))]), filepath.Join(d, names[next(len(names))])
		var what string
		switch next(9) {
		case 0, 1:
			what = "create " + x
			writeFile(x, []byte("v"), 0o644)
		case 2:
			what = "unlink " + x
			unix.Unlink(x)
		case 3:
			what = "rename " + x + " " + y
			unix.Rename(x, y)
		case 4:
			what = "mkdir " + x
			unix.Mkdir(x, 0o755)
		case 5:
			what = "rmdir " + x
			unix.Rmdir(x)
		case 6:
			what = "symlink " + x
			unix.Symlink("target", x)
		case 7:
			what = "link " + x + " " + y
			unix.Link(x, y)
		case 8:
			z := filepath.Join(other, names[next(len(names))])
			if next(2) == 0 {
				what = "rename " + x + " " + z
				unix.Rename(x, z)
			} else {
				what = "rename " + z + " " + x
				unix.Rename(z, x)
			}
		}
		for _, n := range names {
			var gs, hs unix.Stat_t
			ge := unix.Lstat(filepath.Join(d, n), &gs)
			he := unix.Lstat(filepath.Join(host, n), &hs)
			if (ge == nil) != (he == nil) || (ge == nil && gs.Mode&unix.S_IFMT != hs.Mode&unix.S_IFMT) {
				t.Fatalf("step %d (%s): %s in the guest: %v mode %o; on the host: %v mode %o", step, what, n, ge, gs.Mode, he, hs.Mode)
			}
		}
		var gd, hd unix.Stat_t
		if err := unix.Stat(d, &gd); err != nil {
			t.Fatal(err)
		}
		if err := unix.Stat(host, &hd); err != nil {
			t.Fatal(err)
		}
		if gd.Mtim != hd.Mtim || gd.Nlink != hd.Nlink || gd.Mode != hd.Mode {
			t.Fatalf("step %d (%s): the directory in the guest: mtime %v nlink %d mode %o; on the host: %v %d %o",
				step, what, gd.Mtim, gd.Nlink, gd.Mode, hd.Mtim, hd.Nlink, hd.Mode)
		}
	}
	st := g.relay.Leases()
	t.Logf("relay: %+v (%d answered here during the run); session: %+v", st, st.LocalAnswers-local0, g.sess.Leases())
	if st.LocalAnswers-local0 < 100 {
		t.Errorf("the relay answered only %d requests itself: the leases did not last", st.LocalAnswers-local0)
	}
}

// A relay that lost its connection uses none of its leases: a revoke may
// be what it missed. Another guest's create while the holder is cut off
// waits for the holder's lease to run out, and the holder's next lookup,
// once it is back, finds the file.
func TestLeasedDirCutOffHolder(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a.mnt})
	h := mountGuest(t, hub, Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	rel, _ := filepath.Rel(g.mnt, d)
	if err := lstatErr(filepath.Join(d, "new")); err != syscall.ENOENT {
		t.Fatalf("new before: %v", err)
	}
	g.link.down.Store(true)
	g.link.kill(false)
	waitFor(t, "the relay to drop its leases", 5*time.Second, func() bool { return g.relay.Leases().Held == 0 })
	t0 := time.Now()
	if err := writeFile(h.path(filepath.Join(rel, "new")), []byte("h"), 0o644); err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	t.Logf("the other guest's create waited %v for the cut-off holder's lease (session %+v)", took.Round(time.Millisecond), g.sess.Leases())
	if took > nodefswireTerm()+time.Second {
		t.Errorf("the create waited %v, more than the lease term", took)
	}
	got := make(chan error, 1)
	go func() { got <- lstatErr(filepath.Join(d, "new")) }()
	select {
	case err := <-got:
		t.Fatalf("the cut-off holder answered a lookup itself: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	g.link.down.Store(false)
	select {
	case err := <-got:
		if err != nil {
			t.Errorf("the holder's lookup after it came back: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the holder's lookup never returned")
	}
}

// Removing a tree of leased directories recalls each lease from its own
// relay, which answers at once, and lets the host client go once the last
// one ended: no removal waits for a lease or a sublease to run out.
func TestRemovingLeasedTreeWaitsForNoTerm(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	for i := 0; i < 30; i++ {
		sub := filepath.Join(d, fmt.Sprintf("s%02d", i))
		if err := os.Mkdir(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		for j := 0; j < 5; j++ {
			if err := writeFile(filepath.Join(sub, fmt.Sprintf("f%d", j)), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	before := g.sess.Leases()
	t0 := time.Now()
	// The whole of p: the host client's own lease root goes too, and its
	// release waits for whatever guest still relies on it.
	if err := os.RemoveAll(filepath.Dir(d)); err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	after := g.sess.Leases()
	t.Logf("rm -rf of 30 leased dirs with 150 files: %v; session before %+v after %+v; relay %+v", took.Round(time.Millisecond), before, after, g.relay.Leases())
	if after.Timeouts > before.Timeouts {
		t.Errorf("%d recalls waited for the term instead of the relay's answer", after.Timeouts-before.Timeouts)
	}
	if took > time.Second {
		t.Errorf("rm -rf took %v", took)
	}
}
