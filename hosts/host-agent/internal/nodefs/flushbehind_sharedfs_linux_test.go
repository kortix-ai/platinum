package nodefs

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
)

// A FLUSH (close) the relay answers itself under a directory lease
// (FeatureFlushBehind). Close-to-open must hold as if the guest had
// waited: these hold each such FLUSH back at the host (testBehindDelay)
// and check what other guests and another host see right after the close.
// They run on the sharedfs rig.

// flushBehindRig: a guest on host a with a leased directory holding f
// ("old", already visible to host b); rel is the directory below either
// mount.
func flushBehindRig(t *testing.T) (g, h *guest, d, rel, bmnt string) {
	g, h, d, rel, _, bmnt = flushBehindRigA(t)
	return
}

func flushBehindRigA(t *testing.T) (g, h *guest, d, rel string, a *sharedfsClient, bmnt string) {
	start := sharedfsRig(t)
	var b *sharedfsClient
	a, b = start("a"), start("b")
	hub := newTestHub()
	g = mountGuest(t, hub, Options{Root: a.mnt})
	h = mountGuest(t, hub, Options{Root: a.mnt})
	d = leasedDir(t, g, "p")
	rel, _ = filepath.Rel(g.mnt, d)
	// f is made and committed (fsync) under the lease: host b would read
	// "old" (an open there recalls host a's client lease, so b reads
	// nothing here before the test does).
	fd, err := openFd(filepath.Join(d, "f"), unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeAllFd(fd, []byte("old")); err != nil {
		t.Fatal(err)
	}
	if err := unix.Fsync(fd); err != nil {
		t.Fatal(err)
	}
	unix.Close(fd)
	if g.relay.Leases().Held == 0 {
		t.Fatalf("the guest holds no lease (session %+v)", g.sess.Leases())
	}
	t.Cleanup(func() { testBehindDelay.Store(0) })
	return g, h, d, rel, a, b.mnt
}

// behindOnce checks that the close just made was answered by the relay.
func behindOnce(t *testing.T, g *guest, before uint64) {
	t.Helper()
	if n := g.relay.Leases().FlushBehinds; n != before+1 {
		t.Fatalf("the relay answered %d closes itself, want 1 (relay %+v, session %+v)", n-before, g.relay.Leases(), g.sess.Leases())
	}
}

// rewrite writes data over f and closes it, and reports how long the
// close took.
func rewrite(t *testing.T, f string, data []byte) time.Duration {
	t.Helper()
	fd, err := openFd(f, unix.O_WRONLY|unix.O_TRUNC, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeAllFd(fd, data); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	if err := unix.Close(fd); err != nil {
		t.Fatal(err)
	}
	return time.Since(t0)
}

// The close does not wait for the host; another guest of the host reads
// what was written right after it.
func TestFlushBehindCloseIsSeenByOtherGuests(t *testing.T) {
	g, h, d, rel, _ := flushBehindRig(t)
	testBehindDelay.Store(int64(300 * time.Millisecond))
	behind := g.relay.Leases().FlushBehinds
	took := rewrite(t, filepath.Join(d, "f"), []byte("new data"))
	got, err := readFile(h.path(filepath.Join(rel, "f")))
	t.Logf("close took %v; relay %+v; session %+v", took.Round(time.Microsecond), g.relay.Leases(), g.sess.Leases())
	behindOnce(t, g, behind)
	if took > 100*time.Millisecond {
		t.Errorf("the close took %v", took)
	}
	if err != nil || string(got) != "new data" {
		t.Errorf("the other guest read %q (%v) right after the close", got, err)
	}
}

// Another host that opens the file after the close recalls host a's
// client lease (an open there does): the recall of the guest's lease
// waits for the held-back FLUSH, so host a's client releases with the new
// bytes published, and host b reads them.
func TestFlushBehindRecallWaitsForTheFlush(t *testing.T) {
	g, _, d, rel, bmnt := flushBehindRig(t)
	testBehindDelay.Store(int64(300 * time.Millisecond))
	behind := g.relay.Leases().FlushBehinds
	rewrite(t, filepath.Join(d, "f"), []byte("new data"))
	behindOnce(t, g, behind)
	t0 := time.Now()
	got, err := readFile(filepath.Join(bmnt, rel, "f"))
	t.Logf("host b's read took %v; session %+v", time.Since(t0).Round(time.Millisecond), g.sess.Leases())
	if err != nil || string(got) != "new data" {
		t.Errorf("host b read %q (%v) right after the close", got, err)
	}
	// The guest's RELEASE waited for the FLUSH: it ran on a live handle.
	if n := g.sess.Leases().BehindErrs; n != 0 {
		t.Errorf("%d FLUSHes the relay answered failed here", n)
	}
}

// A request of the guest after the close waits at the host for the
// held-back FLUSH: a create and fsync of another file then commits the
// new bytes of f too (fsync commits every op acknowledged before it), so
// they survive host a's client dying right after, and host b reads them.
// The guest keeps a second descriptor of f open, so the close sends a
// FLUSH and no RELEASE (which would publish too).
func TestFlushBehindOrdersLaterRequests(t *testing.T) {
	g, _, d, rel, a, bmnt := flushBehindRigA(t)
	testBehindDelay.Store(int64(300 * time.Millisecond))
	behind := g.relay.Leases().FlushBehinds
	ffd, err := openFd(filepath.Join(d, "f"), unix.O_WRONLY|unix.O_TRUNC, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeAllFd(ffd, []byte("new data")); err != nil {
		t.Fatal(err)
	}
	keep, err := unix.Dup(ffd)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(keep)
	if err := unix.Close(ffd); err != nil {
		t.Fatal(err)
	}
	behindOnce(t, g, behind)
	t0 := time.Now()
	fd, err := openFd(filepath.Join(d, "g"), unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeAllFd(fd, []byte("g")); err != nil {
		t.Fatal(err)
	}
	if err := unix.Fsync(fd); err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	a.cmd.Process.Kill() // nothing more of host a's reaches metad
	unix.Close(fd)
	t1 := time.Now()
	got, err := readFile(filepath.Join(bmnt, rel, "f"))
	t.Logf("create+fsync of g took %v; host b's read %v; relay %+v", took.Round(time.Millisecond), time.Since(t1).Round(time.Millisecond), g.relay.Leases())
	if err != nil || string(got) != "new data" {
		t.Errorf("host b read %q (%v) after the guest's fsync of another file and host a's death", got, err)
	}
}

// A held-back FLUSH that takes longer than the recall may wait: the host
// publishes the guest's open files itself before the lease ends.
func TestFlushBehindRecallPublishesWhenTheFlushIsLate(t *testing.T) {
	g, _, d, rel, bmnt := flushBehindRig(t)
	testBehindDelay.Store(int64(8 * time.Second))
	behind := g.relay.Leases().FlushBehinds
	rewrite(t, filepath.Join(d, "f"), []byte("new data"))
	behindOnce(t, g, behind)
	t0 := time.Now()
	got, err := readFile(filepath.Join(bmnt, rel, "f"))
	t.Logf("host b's read took %v; session %+v", time.Since(t0).Round(time.Millisecond), g.sess.Leases())
	if err != nil || string(got) != "new data" {
		t.Errorf("host b read %q (%v) right after the close", got, err)
	}
	if g.sess.Leases().BehindPublishes == 0 {
		t.Error("the host did not publish the files itself")
	}
}

// A file renamed into a directory no lease covers (here one host a's
// client holds no lease on either) is closed the old way: its publish
// commits before the close returns.
func TestFlushBehindNotAfterRenameOut(t *testing.T) {
	g, _, d, rel, bmnt := flushBehindRig(t)
	out := g.path("out")
	if err := os.Mkdir(out, 0o755); err != nil {
		t.Fatal(err)
	}
	testBehindDelay.Store(int64(300 * time.Millisecond))
	fd, err := openFd(filepath.Join(d, "f"), unix.O_WRONLY|unix.O_TRUNC, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeAllFd(fd, []byte("new data")); err != nil {
		t.Fatal(err)
	}
	if err := unix.Rename(filepath.Join(d, "f"), filepath.Join(out, "f")); err != nil {
		t.Fatal(err)
	}
	behind := g.relay.Leases().FlushBehinds
	if err := unix.Close(fd); err != nil {
		t.Fatal(err)
	}
	_ = rel
	got, err := readFile(filepath.Join(bmnt, "out", "f"))
	t.Logf("relay %+v", g.relay.Leases())
	if g.relay.Leases().FlushBehinds != behind {
		t.Error("the relay answered the close of a file renamed out of its leased directory")
	}
	if err != nil || string(got) != "new data" {
		t.Errorf("host b read %q (%v) right after the close", got, err)
	}
}

// A recall that reaches the relay while a FLUSH it has taken to answer is
// not sent yet is answered only after that FLUSH is sent, with its Seq
// covered: the server waits for it, so host b, which opens the file once
// the guest's close returned, reads the new bytes. (Answered at once, the
// server would let host a's client go before the FLUSH arrived.)
func TestFlushBehindRevokeWaitsForTheFlushToGoOut(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	taken, release := make(chan struct{}), make(chan struct{})
	var armed atomic.Bool
	hook := func() {
		if armed.CompareAndSwap(true, false) {
			close(taken)
			<-release
		}
	}
	g := mountGuestWith(t, newTestHub(), Options{Root: a.mnt}, nodefsrelay.Options{FlushBehindHook: hook})
	d := leasedDir(t, g, "p")
	rel, _ := filepath.Rel(g.mnt, d)
	fd, err := openFd(filepath.Join(d, "f"), unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	writeAllFd(fd, []byte("old"))
	if err := unix.Fsync(fd); err != nil {
		t.Fatal(err)
	}
	unix.Close(fd)
	t.Cleanup(func() { testBehindDelay.Store(0) })
	testBehindDelay.Store(int64(300 * time.Millisecond))
	if fd, err = openFd(filepath.Join(d, "f"), unix.O_WRONLY|unix.O_TRUNC, 0); err != nil {
		t.Fatal(err)
	}
	writeAllFd(fd, []byte("new data"))
	armed.Store(true)
	closed := make(chan error, 1)
	go func() { closed <- unix.Close(fd) }()
	<-taken
	// Host b's open recalls host a's client lease, and with it the guest's.
	opened := make(chan struct{})
	go func() { readFile(filepath.Join(b.mnt, rel, "f")); close(opened) }()
	time.Sleep(200 * time.Millisecond)
	close(release)
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	<-opened
	got, err := readFile(filepath.Join(b.mnt, rel, "f"))
	t.Logf("relay %+v; session %+v", g.relay.Leases(), g.sess.Leases())
	if err != nil || string(got) != "new data" {
		t.Errorf("host b read %q (%v) after the guest's close returned", got, err)
	}
}

// A rename after the close waits at the host for the held-back FLUSH, so
// no state host a's client commits has the file under its new name with
// its old bytes: here host a's client dies while the FLUSH is held, and
// host b finds the file either not renamed or renamed with the new bytes.
func TestFlushBehindRenameAfterCloseKeepsOrder(t *testing.T) {
	g, _, d, rel, a, bmnt := flushBehindRigA(t)
	testBehindDelay.Store(int64(300 * time.Millisecond))
	behind := g.relay.Leases().FlushBehinds
	rewrite(t, filepath.Join(d, "f"), []byte("new data"))
	behindOnce(t, g, behind)
	renamed := make(chan error, 1)
	go func() { renamed <- unix.Rename(filepath.Join(d, "f"), filepath.Join(d, "f2")) }()
	time.Sleep(100 * time.Millisecond) // a few of host a's batches commit meanwhile
	a.cmd.Process.Kill()
	got, err := readFile(filepath.Join(bmnt, rel, "f2"))
	t.Logf("host b: f2 %q (%v)", got, err)
	if err == nil && string(got) != "new data" {
		t.Errorf("host b finds f2 with %q: the rename committed before the publish", got)
	}
	<-renamed
}
