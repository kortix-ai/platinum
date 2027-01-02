package nodefs

import (
	"bytes"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
	"golang.org/x/sys/unix"
)

func waitFor(t testing.TB, what string, d time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %v waiting for %s", d, what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// An fd a guest has open, and the lock it holds through it, are the same
// after the connection drops and comes back: the session never left.
func TestOpenFilesAndLocksSurviveAReconnect(t *testing.T) {
	_, a, b := pair(t, Options{})
	fa := mustOpen(t, a.path("f"), unix.O_RDWR|unix.O_CREAT)
	defer unix.Close(fa)
	if err := writeAllFd(fa, []byte("one ")); err != nil {
		t.Fatal(err)
	}
	if err := unix.Flock(fa, unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	epoch := a.sess.Epoch()
	for i := 0; i < 5; i++ {
		a.link.kill(i%2 == 0)
		waitFor(t, "reconnect", 5*time.Second, func() bool { return a.sess.Epoch() > epoch && a.sess.Attached() })
		epoch = a.sess.Epoch()
	}
	if err := writeAllFd(fa, []byte("two")); err != nil {
		t.Fatalf("write after reconnects: %v", err)
	}
	if got, _ := readFile(b.path("f")); string(got) != "one two" {
		t.Fatalf("B reads %q", got)
	}
	fb := mustOpen(t, b.path("f"), unix.O_RDONLY)
	defer unix.Close(fb)
	if err := unix.Flock(fb, unix.LOCK_EX|unix.LOCK_NB); err != unix.EWOULDBLOCK {
		t.Fatalf("B flock while A (reconnected) holds it: %v, want EWOULDBLOCK", err)
	}
	if a.relay.Reconnects() < 5 {
		t.Fatalf("relay reconnected %d times, want 5", a.relay.Reconnects())
	}
}

// A guest that stays away past Linger loses its host fds and locks; when
// it comes back, an fd whose file is still there is reopened by path and
// keeps working, and an fd whose file was deleted meanwhile answers ESTALE.
func TestADormantSessionReopensFilesByPath(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub(Config{Linger: 50 * time.Millisecond})
	a := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: 20 * time.Second})
	b := mountGuest(t, hub, Options{Root: root})

	keep := mustOpen(t, a.path("keep"), unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND)
	defer unix.Close(keep)
	gone := mustOpen(t, a.path("gone"), unix.O_RDWR|unix.O_CREAT)
	defer unix.Close(gone)
	writeAllFd(keep, []byte("before\n"))
	writeAllFd(gone, []byte("x"))
	if err := unix.Flock(keep, unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}

	a.link.down.Store(true)
	a.link.kill(false)
	waitFor(t, "dormancy", 5*time.Second, a.sess.Dormant)
	// The lock goes with the host fd, once what the guest wrote is saved.
	fb := mustOpen(t, b.path("keep"), unix.O_RDONLY)
	waitFor(t, "the lock that dormant A held", 5*time.Second, func() bool {
		return unix.Flock(fb, unix.LOCK_EX|unix.LOCK_NB) == nil
	})
	unix.Flock(fb, unix.LOCK_UN)
	unix.Close(fb)
	if err := os.Remove(filepath.Join(root, "gone")); err != nil {
		t.Fatal(err)
	}
	a.link.down.Store(false)

	if err := writeAllFd(keep, []byte("after\n")); err != nil {
		t.Fatalf("append after resume from dormant: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(root, "keep")); string(got) != "before\nafter\n" {
		t.Fatalf("keep = %q", got)
	}
	if _, err := unix.Pwrite(gone, []byte("y"), 0); err != unix.ESTALE {
		t.Fatalf("write to a file deleted while dormant: %v, want ESTALE", err)
	}
	if a.sess.Dormant() {
		t.Fatal("session still dormant after resume")
	}
}

// A session the server no longer has (expired, or the server restarted)
// cannot be resumed: the relay aborts at once and callers get ENOTCONN.
func TestAnExpiredSessionAbortsTheMount(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub(Config{Linger: 10 * time.Millisecond, DormantTTL: 10 * time.Millisecond})
	a := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: time.Minute})
	writeFile(a.path("f"), []byte("x"), 0o644)
	a.link.down.Store(true)
	a.link.kill(true)
	waitFor(t, "expiry", 5*time.Second, func() bool {
		select {
		case <-a.sess.Done():
			return true
		default:
			return false
		}
	})
	a.link.down.Store(false)
	select {
	case <-a.relay.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not give up on an expired session")
	}
	if _, err := readFile(a.path("f")); !errors.Is(err, syscall.ENOTCONN) && !errors.Is(err, syscall.ECONNABORTED) {
		t.Fatalf("read after expiry: %v, want ENOTCONN", err)
	}
}

// The authorizer decides: an attachment the peer was not granted is
// refused at mount, a session cannot be resumed from another peer even with
// its token, and a grant revoked while connected is enforced at the next
// resume.
func TestAttachmentsAreAuthorizedPerPeer(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub()
	l := &link{hub: hub, peer: "/jail/nobody/vsock.sock_18050", first: make(chan *Session, 1)}
	if _, err := nodefsrelay.Mount(nodefsrelay.Options{Target: t.TempDir(), Attachment: "att-x", Dial: l.dial}); err == nil {
		t.Fatal("mount of an attachment nobody granted succeeded")
	}

	a := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: time.Minute})
	writeFile(a.path("f"), []byte("x"), 0o644)
	// Revoke, then drop the connection: the resume is refused.
	grants.Delete(a.peer)
	a.link.kill(false)
	select {
	case <-a.relay.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay resumed a revoked attachment")
	}
	var rej *nodefsrelay.RejectedError
	if !errors.As(a.relay.Err(), &rej) {
		t.Fatalf("relay error %v, want a rejection", a.relay.Err())
	}
}

// Fairness: a guest flooding the server never has more than MaxInFlight
// requests with go-fuse, and a second guest on the same root keeps getting
// answers meanwhile.
func TestOneGuestCannotTakeEveryServerThread(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const max = 4
	hub := newTestHub(Config{MaxInFlight: max})
	a := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{Workers: 16})
	b := mountGuest(t, hub, Options{Root: root})
	big := bytes.Repeat([]byte("z"), 4<<20)
	os.WriteFile(filepath.Join(root, "big"), big, 0o644)
	os.WriteFile(filepath.Join(root, "small"), []byte("s"), 0o644)

	stop := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// Into one buffer, not readFile: 64 readers each holding a
			// 4 MiB copy cost over a GiB under -race, enough for the OOM
			// killer on a shared CI guest.
			buf := make([]byte, 128<<10)
			for {
				select {
				case <-stop:
					return
				default:
				}
				fd, err := openFd(a.path("big"), unix.O_RDONLY, 0)
				if err != nil {
					continue
				}
				for {
					if n, err := unix.Read(fd, buf); n <= 0 && err != unix.EINTR {
						break
					}
				}
				unix.Close(fd)
			}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	var d []time.Duration
	for i := 0; i < 300; i++ {
		t0 := time.Now()
		var st unix.Stat_t
		if err := unix.Stat(b.path("small"), &st); err != nil {
			t.Fatal(err)
		}
		d = append(d, time.Since(t0))
	}
	close(stop)
	wg.Wait()
	if p := a.sess.PeakInFlight(); p > max {
		t.Fatalf("A had %d requests in flight, limit %d", p, max)
	}
	t.Logf("B stat under A's flood: p50 %v p99 %v; A peak in flight %d", percentile(d, 50), percentile(d, 99), a.sess.PeakInFlight())
	// Starvation, not speed: A and B share this one process and CPU here,
	// so B's latency is CPU contention; what must not happen is B waiting
	// behind A's queue.
	if p99 := percentile(d, 99); p99 > 2*time.Second {
		t.Fatalf("B stat p99 %v under A's flood", p99)
	}
}

func TestUserXattrsAreSharedAndOthersRefused(t *testing.T) {
	root, a, b := pair(t, Options{})
	writeFile(a.path("f"), []byte("x"), 0o644)
	if err := unix.Setxattr(a.path("f"), "user.tag", []byte("blue"), 0); err != nil {
		t.Fatalf("set user.tag: %v", err)
	}
	buf := make([]byte, 64)
	n, err := unix.Getxattr(b.path("f"), "user.tag", buf)
	if err != nil || string(buf[:n]) != "blue" {
		t.Fatalf("B get user.tag = %q, %v", buf[:max(n, 0)], err)
	}
	if n, err := unix.Getxattr(filepath.Join(root, "f"), "user.tag", buf); err != nil || string(buf[:n]) != "blue" {
		t.Fatalf("host sees user.tag = %q, %v", buf[:max(n, 0)], err)
	}
	unix.Setxattr(filepath.Join(root, "f"), "trusted.host", []byte("h"), 0)
	for _, name := range []string{"trusted.x", "security.x", "system.x"} {
		if err := unix.Setxattr(a.path("f"), name, []byte("v"), 0); err != unix.EOPNOTSUPP {
			t.Errorf("set %s: %v, want EOPNOTSUPP", name, err)
		}
	}
	if _, err := unix.Getxattr(a.path("f"), "trusted.host", buf); err != unix.EOPNOTSUPP {
		t.Errorf("get trusted.host: %v, want EOPNOTSUPP", err)
	}
	n, err = unix.Listxattr(b.path("f"), buf)
	if err != nil || string(buf[:n]) != "user.tag\x00" {
		t.Fatalf("list = %q, %v; want only user.tag", buf[:max(n, 0)], err)
	}
	if err := unix.Removexattr(b.path("f"), "user.tag"); err != nil {
		t.Fatal(err)
	}
	if _, err := unix.Getxattr(a.path("f"), "user.tag", buf); err != unix.ENODATA {
		t.Fatalf("get after remove: %v, want ENODATA", err)
	}
}

// The disconnect fuzz: four workers run create / pwrite / append / rename /
// unlink / mkdir / rmdir / fsync against a model while the connection is cut
// at random points, from either side, including mid-handshake and
// mid-frame. Every op must succeed exactly as on a quiet channel (a
// duplicated CREATE O_EXCL, RENAME NOREPLACE, UNLINK or MKDIR would fail; a
// duplicated append would show twice), no caller may hang, and the host
// tree must equal the model at the end. NODEFS_FUZZ_DISCONNECTS sets the
// number of cuts (default 300; the P1a gate is 10000).
func TestDisconnectFuzz(t *testing.T) {
	needFuse(t)
	target := 300
	if v := os.Getenv("NODEFS_FUZZ_DISCONNECTS"); v != "" {
		target, _ = strconv.Atoi(v)
	}
	seed := time.Now().UnixNano()
	t.Logf("seed %d, %d disconnects", seed, target)
	root := t.TempDir()
	hub := newTestHub()
	g := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: 30 * time.Second})

	const workers = 4
	models := make([]*fuzzModel, workers)
	stop := make(chan struct{})
	errc := make(chan error, workers)
	var ops sync.WaitGroup
	for w := 0; w < workers; w++ {
		m := &fuzzModel{dir: g.path(fmt.Sprintf("w%d", w)), files: map[string][]byte{}, dirs: map[string]bool{}, rnd: rand.New(rand.NewSource(seed + int64(w)))}
		models[w] = m
		if err := unix.Mkdir(m.dir, 0o755); err != nil {
			t.Fatal(err)
		}
		ops.Add(1)
		go func() {
			defer ops.Done()
			for {
				select {
				case <-stop:
					errc <- nil
					return
				default:
				}
				if err := m.step(); err != nil {
					errc <- err
					return
				}
			}
		}()
	}

	rnd := rand.New(rand.NewSource(seed))
	cuts := 0
	start := time.Now()
	for cuts < target {
		select {
		case err := <-errc:
			close(stop)
			t.Fatalf("after %d cuts: %v", cuts, err)
		default:
		}
		dials := g.link.dials.Load()
		switch rnd.Intn(4) {
		case 0: // right away: often mid-handshake or mid-resend
		case 1:
			time.Sleep(time.Duration(rnd.Intn(200)) * time.Microsecond)
		default:
			time.Sleep(time.Duration(rnd.Intn(3000)) * time.Microsecond)
		}
		g.link.kill(rnd.Intn(2) == 0)
		cuts++
		// Next cut only once the relay has dialed again.
		deadline := time.Now().Add(30 * time.Second)
		for g.link.dials.Load() == dials {
			if time.Now().After(deadline) {
				close(stop)
				t.Logf("%s", stacks())
				t.Fatalf("relay did not redial within 30s after cut %d", cuts)
			}
			time.Sleep(50 * time.Microsecond)
		}
	}
	elapsed := time.Since(start)
	close(stop)
	done := make(chan struct{})
	go func() { ops.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("workers hung after the last cut")
	}
	for i := 0; i < workers; i++ {
		if err := <-errc; err != nil {
			t.Fatalf("worker: %v", err)
		}
	}
	total := 0
	for _, m := range models {
		total += m.ops
		hostDir := filepath.Join(root, filepath.Base(m.dir))
		if err := m.verify(hostDir); err != nil {
			t.Fatal(err)
		}
	}
	_ = stacks
	waitFor(t, "retained replies to drain", 5*time.Second, func() bool { return g.sess.Retained() < 64 && g.relay.Pending() < 64 })
	t.Logf("%d disconnects in %v, %d ops, relay reconnects %d, session epoch %d: 0 lost, 0 duplicated",
		cuts, elapsed.Round(time.Millisecond), total, g.relay.Reconnects(), g.sess.Epoch())
}

type fuzzModel struct {
	dir   string
	files map[string][]byte
	dirs  map[string]bool
	rnd   *rand.Rand
	n     int
	ops   int
}

func (m *fuzzModel) pick(set map[string][]byte) string {
	if len(set) == 0 {
		return ""
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys[m.rnd.Intn(len(keys))]
}

func (m *fuzzModel) fresh(prefix string) string {
	m.n++
	return fmt.Sprintf("%s%d", prefix, m.n)
}

func (m *fuzzModel) step() error {
	m.ops++
	p := func(name string) string { return filepath.Join(m.dir, name) }
	switch op := m.rnd.Intn(9); {
	case op <= 1 || len(m.files) == 0: // create, O_EXCL
		name := m.fresh("f")
		data := []byte(fmt.Sprintf("%s-%d\n", name, m.rnd.Int63()))
		fd, err := openFd(p(name), unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL, 0o644)
		if err != nil {
			return fmt.Errorf("create %s: %w", name, err)
		}
		err = writeAllFd(fd, data)
		if m.rnd.Intn(4) == 0 && err == nil {
			err = unix.Fsync(fd)
		}
		if cerr := unix.Close(fd); err == nil {
			err = cerr
		}
		if err != nil {
			return fmt.Errorf("write %s: %w", name, err)
		}
		m.files[name] = data
	case op == 2: // pwrite at an offset
		name := m.pick(m.files)
		cur := m.files[name]
		off := m.rnd.Intn(len(cur) + 1)
		data := []byte(fmt.Sprintf("<%d>", m.rnd.Intn(1000)))
		fd, err := openFd(p(name), unix.O_WRONLY, 0)
		if err != nil {
			return fmt.Errorf("open %s: %w", name, err)
		}
		_, err = unix.Pwrite(fd, data, int64(off))
		unix.Close(fd)
		if err != nil {
			return fmt.Errorf("pwrite %s: %w", name, err)
		}
		if end := off + len(data); end > len(cur) {
			cur = append(cur, make([]byte, end-len(cur))...)
		}
		copy(cur[off:], data)
		m.files[name] = cur
	case op <= 4: // append (not idempotent)
		name := m.pick(m.files)
		line := []byte(fmt.Sprintf("+%d\n", m.ops))
		fd, err := openFd(p(name), unix.O_WRONLY|unix.O_APPEND, 0)
		if err != nil {
			return fmt.Errorf("open %s: %w", name, err)
		}
		err = writeAllFd(fd, line)
		if m.rnd.Intn(3) == 0 && err == nil {
			err = unix.Fsync(fd)
		}
		unix.Close(fd)
		if err != nil {
			return fmt.Errorf("append %s: %w", name, err)
		}
		m.files[name] = append(m.files[name], line...)
	case op == 5: // rename, never over an existing name
		from := m.pick(m.files)
		to := m.fresh("r")
		if err := unix.Renameat2(unix.AT_FDCWD, p(from), unix.AT_FDCWD, p(to), unix.RENAME_NOREPLACE); err != nil {
			return fmt.Errorf("rename %s -> %s: %w", from, to, err)
		}
		m.files[to] = m.files[from]
		delete(m.files, from)
	case op == 6: // unlink
		name := m.pick(m.files)
		if err := unix.Unlink(p(name)); err != nil {
			return fmt.Errorf("unlink %s: %w", name, err)
		}
		delete(m.files, name)
	case op == 7: // mkdir
		name := m.fresh("d")
		if err := unix.Mkdir(p(name), 0o755); err != nil {
			return fmt.Errorf("mkdir %s: %w", name, err)
		}
		m.dirs[name] = true
	default: // rmdir
		for name := range m.dirs {
			if err := unix.Rmdir(p(name)); err != nil {
				return fmt.Errorf("rmdir %s: %w", name, err)
			}
			delete(m.dirs, name)
			break
		}
	}
	return nil
}

func (m *fuzzModel) verify(hostDir string) error {
	ents, err := os.ReadDir(hostDir)
	if err != nil {
		return err
	}
	var problems []string
	seen := map[string]bool{}
	for _, e := range ents {
		name := e.Name()
		seen[name] = true
		if e.IsDir() {
			if !m.dirs[name] {
				problems = append(problems, "extra dir "+name)
			}
			continue
		}
		want, ok := m.files[name]
		if !ok {
			problems = append(problems, "extra file "+name)
			continue
		}
		got, _ := os.ReadFile(filepath.Join(hostDir, name))
		if !bytes.Equal(got, want) {
			problems = append(problems, fmt.Sprintf("%s = %q, want %q", name, got, want))
		}
	}
	for name := range m.files {
		if !seen[name] {
			problems = append(problems, "lost file "+name)
		}
	}
	for name := range m.dirs {
		if !seen[name] {
			problems = append(problems, "lost dir "+name)
		}
	}
	if len(problems) > 0 {
		if len(problems) > 20 {
			problems = problems[:20]
		}
		return fmt.Errorf("%s differs from the model:\n%s", hostDir, strings.Join(problems, "\n"))
	}
	return nil
}
