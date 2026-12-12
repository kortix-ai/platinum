package nodefs

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Leases on directories that have names already (FeatureLeaseNames): the
// grant lists them, so the relay answers the LOOKUPs of names the
// directory lacks there too. These run on the sharedfs rig.

// existingDir makes dir rel with n files through the host client's own
// mount (no guest made it), which earns that client a lease on it.
func existingDir(t *testing.T, hostMnt, rel string, n int) string {
	t.Helper()
	d := filepath.Join(hostMnt, rel)
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < n; i++ {
		if err := writeFile(filepath.Join(d, fmt.Sprintf("old%02d", i)), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return d
}

// Creates in a directory the guest did not make wait on CREATE, WRITE
// and FLUSH only, from the first one on: the first LOOKUP that finds
// nothing brings the lease with its names.
func TestListedLeaseCreatesInExistingDir(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	existingDir(t, a.mnt, "p/e", 64)
	d := g.path("p/e")
	const n = 200
	l0, a0, local0 := g.sess.Requests(1), g.sess.Requests(3), g.relay.Leases().LocalAnswers
	for i := 0; i < n; i++ {
		if err := writeFile(filepath.Join(d, fmt.Sprintf("new%03d", i)), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	lookups, getattrs := g.sess.Requests(1)-l0, g.sess.Requests(3)-a0
	local := g.relay.Leases().LocalAnswers - local0
	t.Logf("%d creates in a directory of 64 files: LOOKUP %d, GETATTR %d at the host; %d answered by the relay; session %+v",
		n, lookups, getattrs, local, g.sess.Leases())
	if g.sess.Leases().Listed == 0 {
		t.Fatal("no lease was granted with a list of names")
	}
	if lookups > n/10 || getattrs > n/10 {
		t.Errorf("the host saw %d LOOKUPs and %d GETATTRs for %d creates", lookups, getattrs, n)
	}
	// The names it had are all still found, and what the guest made is on
	// the host.
	for i := 0; i < 64; i++ {
		if err := lstatErr(filepath.Join(d, fmt.Sprintf("old%02d", i))); err != nil {
			t.Fatalf("old%02d in the guest: %v", i, err)
		}
	}
	for i := 0; i < n; i++ {
		if err := lstatErr(filepath.Join(a.mnt, "p/e", fmt.Sprintf("new%03d", i))); err != nil {
			t.Fatalf("new%03d on the host: %v", i, err)
		}
	}
}

// The list the relay got follows what the guest does in the directory.
func TestListedLeaseFollowsTheGuestsOwnChanges(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	host := existingDir(t, a.mnt, "p/e", 40)
	for _, n := range []string{"a", "dir1", "sym"} {
		switch n {
		case "dir1":
			os.Mkdir(filepath.Join(host, n), 0o755)
		case "sym":
			os.Symlink("target", filepath.Join(host, n))
		default:
			writeFile(filepath.Join(host, n), []byte("v"), 0o644)
		}
	}
	d := g.path("p/e")
	before := g.sess.Leases().Listed
	if err := lstatErr(filepath.Join(d, "nothing")); err == nil {
		t.Fatal("nothing exists")
	}
	if g.sess.Leases().Listed == before {
		t.Fatalf("no lease with names granted (session %+v)", g.sess.Leases())
	}
	other := leasedDir(t, g, "p")
	followOwnChanges(t, g, a.mnt, d, other)
}

// A change the guest makes itself while a grant with names is being made
// is in the list the relay ends up with: one made before the grant goes
// out voids the grant (the list may predate it), one whose reply comes
// after the grant is applied to the list by the relay. The guest's kernel
// sends these at once only through a revalidation (no directory lock),
// so that is how it is driven here.
func TestListedLeaseRacesTheGuestsOwnCreate(t *testing.T) {
	for _, stage := range []int{1, 2} {
		t.Run(fmt.Sprintf("stage%d", stage), func(t *testing.T) {
			start := sharedfsRig(t)
			a := start("a")
			g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
			host := existingDir(t, a.mnt, "p/e", 40)
			d := g.path("p/e")
			if err := lstatErr(filepath.Join(d, "old00")); err != nil {
				t.Fatal(err)
			}
			// The guest's name for old00 expires; the file goes meanwhile
			// (on the host's own mount: nothing recalls, no lease yet).
			if err := os.Remove(filepath.Join(host, "old00")); err != nil {
				t.Fatal(err)
			}
			time.Sleep(1200 * time.Millisecond)
			reached, release := make(chan struct{}), make(chan struct{})
			var once bool
			hook := func(s int) {
				if s == stage && !once {
					once = true
					close(reached)
					<-release
				}
			}
			testGrantHook.Store(&hook)
			t.Cleanup(func() { testGrantHook.Store(nil) })
			revalidated := make(chan error, 1)
			go func() { revalidated <- lstatErr(filepath.Join(d, "old00")) }()
			select {
			case <-reached:
			case <-time.After(10 * time.Second):
				t.Fatal("no grant was tried on the revalidation's miss")
			}
			creates := g.sess.Requests(35)
			created := make(chan error, 1)
			go func() { created <- writeFile(filepath.Join(d, "x"), []byte("x"), 0o644) }()
			if stage == 1 {
				if err := <-created; err != nil {
					t.Fatal(err)
				}
			} else {
				waitFor(t, "the CREATE at the host", 5*time.Second, func() bool { return g.sess.Requests(35) > creates })
				time.Sleep(50 * time.Millisecond) // into touch, which waits for the grant
			}
			close(release)
			if err := <-revalidated; err == nil {
				t.Fatal("old00 is still there")
			}
			if stage == 2 {
				if err := <-created; err != nil {
					t.Fatal(err)
				}
			}
			t.Logf("session %+v relay %+v", g.sess.Leases(), g.relay.Leases())
			// Past the guest's own name for x (from the create's reply): its
			// next lookup goes to the relay.
			time.Sleep(1200 * time.Millisecond)
			if err := lstatErr(filepath.Join(d, "x")); err != nil {
				t.Errorf("the guest does not find the file it made: %v", err)
			}
		})
	}
}

// Another guest's write that was already under way when a lease with
// names was granted (no lease was held, so it did not look) recalls that
// lease once it is made: the holder may have cached the file's attributes
// from before it.
func TestListedLeaseRecalledByAWriteUnderWay(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a.mnt})
	h := mountGuest(t, hub, Options{Root: a.mnt})
	existingDir(t, a.mnt, "p/e", 40)
	fd, err := openFd(h.path("p/e/old01"), unix.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if g.sess.leaseTab().n.Load() != 0 {
		t.Fatal("a lease is held already")
	}
	reached, release := make(chan struct{}), make(chan struct{})
	var once bool
	hook := func() {
		if !once {
			once = true
			close(reached)
			<-release
		}
	}
	testKidHook.Store(&hook)
	t.Cleanup(func() { testKidHook.Store(nil) })
	wrote := make(chan error, 1)
	go func() { _, err := unix.Pwrite(fd, []byte("longer than old"), 0); wrote <- err }()
	<-reached
	// The write is past its look at the leases. g's lookup of a missing
	// name brings a lease with names, and g caches old01 under it.
	if err := lstatErr(g.path("p/e/missing")); err == nil {
		t.Fatal("missing exists")
	}
	if g.sess.Leases().Listed == 0 {
		t.Fatalf("no lease with names granted (session %+v)", g.sess.Leases())
	}
	var st unix.Stat_t
	if err := unix.Lstat(g.path("p/e/old01"), &st); err != nil || st.Size != 3 {
		t.Fatalf("old01 before the write: size %d (%v)", st.Size, err)
	}
	revokes := g.sess.Leases().Revokes
	close(release)
	if err := <-wrote; err != nil {
		t.Fatal(err)
	}
	if g.sess.Leases().Revokes == revokes {
		t.Errorf("the write under way recalled nothing (session %+v)", g.sess.Leases())
	}
}
