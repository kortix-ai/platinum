//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// gatedStore answers a Get only once open is closed, whatever its context
// says: an object the store does not answer.
type gatedStore struct {
	*memStore
	open chan struct{}
	gets atomic.Int64
}

func (s *gatedStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.gets.Add(1)
	<-s.open
	return s.memStore.Get(ctx, org, sha)
}

// stalledBaseMount is a test mount whose block 1 is a base block that only
// the gated store holds.
func stalledBaseMount(t *testing.T) (*Mount, *gatedStore, []byte) {
	t.Helper()
	m := newTestMount(t, 4*BlockSize)
	raw := bytes.Repeat([]byte{0x5a}, BlockSize)
	ms := m.d.cfg.Store.(*memStore)
	h, _, err := ms.Put(context.Background(), "org", raw)
	if err != nil {
		t.Fatal(err)
	}
	sha, err := ParseSha(h)
	if err != nil {
		t.Fatal(err)
	}
	setBlock(t, m.ls.Load().base, 1, sha)
	gs := &gatedStore{memStore: ms, open: make(chan struct{})}
	m.d.cfg.Store = gs
	return m, gs, raw
}

// A guest read of a block the store does not answer fails with EIO within
// its deadline instead of hanging for as long as the fetch retries. Nothing
// the guest was acknowledged is lost: its write reads back, and the
// request's buffer is not written after the answer (the queue reuses it).
func TestGuestReadOfAStalledBlockFailsWithinItsDeadline(t *testing.T) {
	prev := guestReadTimeout
	guestReadTimeout = 200 * time.Millisecond
	t.Cleanup(func() { guestReadTimeout = prev })
	m, gs, raw := stalledBaseMount(t)
	opened := false
	defer func() {
		if !opened {
			close(gs.open)
		}
	}()
	ctx := context.Background()

	data := bytes.Repeat([]byte{7}, UnitSize)
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: data}); got != int32(UnitSize) {
		t.Fatalf("write = %d", got)
	}

	buf := make([]byte, UnitSize)
	start := time.Now()
	got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: BlockSize, Len: UnitSize, Buf: buf})
	if got != -int32(syscall.EIO) {
		t.Fatalf("read of a stalled block = %d, want -EIO", got)
	}
	if el := time.Since(start); el > 5*time.Second {
		t.Fatalf("the read failed after %s; want about %s", el, guestReadTimeout)
	}
	// A second reader joins the fetch in flight and is bounded the same way.
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: BlockSize, Len: UnitSize, Buf: make([]byte, UnitSize)}); got != -int32(syscall.EIO) {
		t.Fatalf("second read of a stalled block = %d, want -EIO", got)
	}

	// The acknowledged write is intact, served while the fetch is stuck.
	back := make([]byte, UnitSize)
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: back}); got != int32(UnitSize) || !bytes.Equal(back, data) {
		t.Fatalf("read back of an acknowledged write = %d, equal=%v", got, bytes.Equal(back, data))
	}

	// The fetch lands for the next reader; the failed request's buffer,
	// reused meanwhile, is never written.
	for i := range buf {
		buf[i] = 0xee
	}
	opened = true
	close(gs.open)
	deadline := time.Now().Add(5 * time.Second)
	for !m.d.l1.Has("org", blockAt(t, m.ls.Load().base, 1).String()) {
		if time.Now().After(deadline) {
			t.Fatal("the detached fetch never stored the block")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !bytes.Equal(buf, bytes.Repeat([]byte{0xee}, UnitSize)) {
		t.Fatal("a read answered with EIO wrote into its buffer afterwards")
	}
	if n := gs.gets.Load(); n != 1 {
		t.Fatalf("store gets = %d; the second reader should have joined the first fetch", n)
	}
	got = m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: BlockSize, Len: UnitSize, Buf: back})
	if got != int32(UnitSize) || !bytes.Equal(back, raw[:UnitSize]) {
		t.Fatalf("read after the fetch landed = %d, equal=%v", got, bytes.Equal(back, raw[:UnitSize]))
	}
}

// A fetch's first waiter that gives up returns at once; the fetch goes on
// and a panic in it is an error for every waiter, not a crash.
func TestL1EnsureWaiterReturnsOnItsDeadline(t *testing.T) {
	l1, err := NewL1(filepath.Join(t.TempDir(), "l1"), 0)
	if err != nil {
		t.Fatal(err)
	}
	raw := bytes.Repeat([]byte{1}, BlockSize)
	sha := sum(raw).String()
	release := make(chan struct{})
	fetch := func(context.Context) ([]byte, error) { <-release; return raw, nil }
	ctx, cancel := context.WithTimeout(WithGiveUp(context.Background()), 50*time.Millisecond)
	defer cancel()
	if _, err := l1.ReadAt(ctx, "org", sha, make([]byte, 16), 0, fetch); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("ReadAt past its deadline: %v", err)
	}
	close(release)
	got := make([]byte, 16)
	if _, err := l1.ReadAt(context.Background(), "org", sha, got, 0, fetch); err != nil || !bytes.Equal(got, raw[:16]) {
		t.Fatalf("ReadAt after the fetch: %v", err)
	}

	bad := sum([]byte("panics")).String()
	ctx2, cancel2 := context.WithTimeout(WithGiveUp(context.Background()), 5*time.Second)
	defer cancel2()
	for _, c := range []context.Context{context.Background(), ctx2} { // inline, and on its own goroutine
		if _, err := l1.Ensure(c, "org", bad, func(context.Context) ([]byte, error) { panic("boom") }); err == nil || errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("a panicking fetch: %v", err)
		}
	}
	if _, err := l1.Ensure(ctx2, "org", bad, func(context.Context) ([]byte, error) { return nil, errors.New("again") }); err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a fetch after a panicked one: %v (its flight must be cleared)", err)
	}
}

// A mount fenced for a stuck state lock fails every new request with EIO and
// says so in its stats; what it was acknowledged stays in its overlay for its
// commit. The rest of the daemon is untouched.
func TestWedgedMountFailsItsIOAndKeepsItsWrites(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	other := newTestMount(t, 4*BlockSize)
	ctx := context.Background()
	data := bytes.Repeat([]byte{9}, UnitSize)
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: data}); got != int32(UnitSize) {
		t.Fatalf("write = %d", got)
	}
	if !m.Wedge("held its state lock for 5m0s") {
		t.Fatal("Wedge did not fence the mount")
	}
	if m.Wedge("again") {
		t.Fatal("a second Wedge reported fencing it again")
	}
	for _, op := range []uint8{ublk.OpRead, ublk.OpWrite, ublk.OpFlush} {
		if got := m.handle(&ublk.Request{Ctx: ctx, Op: op, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}); got != -int32(syscall.EIO) {
			t.Fatalf("op %d on a wedged mount = %d, want -EIO", op, got)
		}
	}
	back := make([]byte, UnitSize)
	if err := m.readAt(ctx, back, 0); err != nil || !bytes.Equal(back, data) {
		t.Fatalf("the acknowledged write is gone from the overlay: %v", err)
	}
	st, _, _ := m.stats(false)
	if !st.Wedged || st.Clean || st.DirtyBytes == 0 || st.Faulted {
		t.Fatalf("stats of a wedged mount: wedged=%v clean=%v dirty=%d faulted=%v", st.Wedged, st.Clean, st.DirtyBytes, st.Faulted)
	}
	if got := other.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: data}); got != int32(UnitSize) {
		t.Fatalf("another mount's write = %d", got)
	}
}

// The wedge call reaches the mount without any of its locks: it is answered
// while the mount's state lock is held.
func TestWedgeRPCWhileTheStateLockIsHeld(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.d.mounts[mountKey("vm_test", 1)] = m
	m.publishView()
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: NewServer(m.d, ServerHooks{})}
	go srv.Serve(ln)
	t.Cleanup(func() { _ = srv.Close() })

	m.stMu.Lock()
	defer m.stMu.Unlock()
	c := NewClient(sock)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.Wedge(ctx, "vm_test", 1, "stuck"); err != nil {
		t.Fatalf("wedge: %v", err)
	}
	if !m.wedged.Load() {
		t.Fatal("the mount was not fenced")
	}
	st, err := c.Stats(ctx)
	if err != nil || len(st.Mounts) != 1 || !st.Mounts[0].Wedged || !st.Mounts[0].Stale {
		t.Fatalf("stats: %+v %v", st.Mounts, err)
	}
	if err := c.Wedge(ctx, "vm_gone", 1, "stuck"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wedge of an unknown mount: %v", err)
	}
}

// A call whose context has no deadline is bounded unless it moves data.
func TestClientCallsWithoutADeadlineAreBounded(t *testing.T) {
	for p, want := range map[string]bool{
		"open": true, "mounts?sandbox=x": true, "mounts/vm_a?gen=1": true, "mounts/vm_a/freeze": true,
		"mounts/vm_a/wedge": true, "version": true, "stats": true,
		"mounts/vm_a/commit": false, "mounts/vm_a/close": false, "mounts/vm_a/flush": false,
		"prewarm": false, "replicas/open": false, "replicas/close": false, "l2/flush": false, "block?org=o": false,
	} {
		if got := callBound(p) > 0; got != want {
			t.Errorf("callBound(%q) bounded=%v, want %v", p, got, want)
		}
	}

	prev := callTimeout
	callTimeout = 200 * time.Millisecond
	t.Cleanup(func() { callTimeout = prev })
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	hang := make(chan struct{})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-hang:
		case <-r.Context().Done():
		}
	})}
	go srv.Serve(ln)
	t.Cleanup(func() { close(hang); _ = srv.Close() })
	start := time.Now()
	if _, err := NewClient(sock).Open(context.Background(), MountSpec{}); err == nil {
		t.Fatal("an open the daemon never answered succeeded")
	}
	if el := time.Since(start); el > 5*time.Second {
		t.Fatalf("an unanswered open returned after %s", el)
	}
}

// A root disk's read is not given up on: an EIO there can corrupt the
// guest's root filesystem or panic its init. It waits for the fetch.
func TestRootDiskReadWaitsForTheFetch(t *testing.T) {
	prev := guestReadTimeout
	guestReadTimeout = 100 * time.Millisecond
	t.Cleanup(func() { guestReadTimeout = prev })
	m, gs, raw := stalledBaseMount(t)
	m.st.MountPath = "/"
	buf := make([]byte, UnitSize)
	done := make(chan int32, 1)
	go func() {
		done <- m.handle(&ublk.Request{Ctx: context.Background(), Op: ublk.OpRead, Off: BlockSize, Len: UnitSize, Buf: buf})
	}()
	select {
	case got := <-done:
		close(gs.open)
		t.Fatalf("a root disk's stalled read answered %d before its block came", got)
	case <-time.After(5 * guestReadTimeout):
	}
	close(gs.open)
	select {
	case got := <-done:
		if got != int32(UnitSize) || !bytes.Equal(buf, raw[:UnitSize]) {
			t.Fatalf("root read = %d, equal=%v", got, bytes.Equal(buf, raw[:UnitSize]))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the root read never finished after its block came")
	}
}

// A fence set for a state lock that was only slow lifts once the lock is
// free again: the mount's I/O is served, and its error cleared.
func TestWedgeLiftsOnceTheStateLockIsFree(t *testing.T) {
	prev := wedgePoll
	wedgePoll = 10 * time.Millisecond
	t.Cleanup(func() { wedgePoll = prev })
	m := newTestMount(t, 4*BlockSize)
	ctx := context.Background()
	m.stMu.Lock()
	if !m.Wedge("held its state lock for 5m0s") {
		m.stMu.Unlock()
		t.Fatal("not fenced")
	}
	time.Sleep(50 * time.Millisecond)
	got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)})
	m.stMu.Unlock()
	if got != -int32(syscall.EIO) {
		t.Fatalf("read while the lock is still held = %d, want -EIO", got)
	}
	deadline := time.Now().Add(5 * time.Second)
	for m.wedged.Load() {
		if time.Now().After(deadline) {
			t.Fatal("the fence never lifted after the lock was freed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}); got != int32(UnitSize) {
		t.Fatalf("write after the fence lifted = %d", got)
	}
	if e := m.lastErr.Load(); e != nil {
		t.Fatalf("the fence's error stayed: %s", *e)
	}
}

// A fenced mount that closes does not stay fenced: Close lifts the fence once
// it has the state lock (its device is stopped by then), and a mount fenced
// while already closed lifts once the lock is free, as an open one does.
// Left on, a kept view was listed as fenced for as long as it was held.
func TestClosedMountDropsItsFence(t *testing.T) {
	prev := wedgePoll
	wedgePoll = 10 * time.Millisecond
	t.Cleanup(func() { wedgePoll = prev })

	m := newTestMount(t, 4*BlockSize)
	m.stMu.Lock()
	if !m.Wedge("held its state lock for 5m0s") {
		m.stMu.Unlock()
		t.Fatal("not fenced")
	}
	// Close marks the mount closed before it takes the state lock.
	m.closed.Store(true)
	time.Sleep(50 * time.Millisecond)
	m.stMu.Unlock()
	deadline := time.Now().Add(5 * time.Second)
	for m.wedged.Load() {
		if time.Now().After(deadline) {
			t.Fatal("a closed mount kept its fence after its state lock was freed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if e := m.lastErr.Load(); e != nil {
		t.Fatalf("the fence's error stayed: %s", *e)
	}

	// Close's own lift, before the watcher comes round.
	wedgePoll = time.Hour
	c := newTestMount(t, 4*BlockSize)
	if !c.Wedge("held its state lock for 5m0s") {
		t.Fatal("not fenced")
	}
	c.closed.Store(true)
	c.stMu.Lock()
	c.markClosedLocked()
	c.stMu.Unlock()
	c.unwedgeClosed()
	st, _, _ := c.stats(false)
	if st.Wedged || st.LastError != "" {
		t.Fatalf("a closed mount's stats still fenced: wedged=%v err=%q", st.Wedged, st.LastError)
	}
}

// A root disk is never fenced: an EIO there can abort the guest's ext4
// journal or SIGBUS its init, and lifting the fence repairs neither. Its
// requests are served as before.
func TestRootMountIsNeverWedged(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.MountPath = "/"
	if m.Wedge("held its state lock for 5m0s") {
		t.Fatal("Wedge fenced a root disk")
	}
	if m.wedged.Load() {
		t.Fatal("a root disk is marked fenced")
	}
	ctx := context.Background()
	data := bytes.Repeat([]byte{7}, UnitSize)
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: data}); got != int32(UnitSize) {
		t.Fatalf("root write after a refused wedge = %d", got)
	}
	back := make([]byte, UnitSize)
	if got := m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: back}); got != int32(UnitSize) || !bytes.Equal(back, data) {
		t.Fatalf("root read after a refused wedge = %d", got)
	}
}

// A faulted root disk's request is held, not failed: it is reissued to the
// next daemon after the handoff. Only a device that stops ends it (EIO). A
// faulted data volume still fails at once.
func TestFaultedRootRequestWaitsForTheHandoff(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.MountPath = "/"
	m.faulted.Store(true)
	ctx, cancel := context.WithCancel(context.Background())
	got := make(chan int32, 1)
	go func() {
		got <- m.handle(&ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)})
	}()
	select {
	case r := <-got:
		t.Fatalf("a faulted root disk's read answered %d; want it held", r)
	case <-time.After(200 * time.Millisecond):
	}
	cancel()
	select {
	case r := <-got:
		if r != -int32(syscall.EIO) {
			t.Fatalf("a stopped device's held read = %d, want -EIO", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a held read outlived its device")
	}

	data := newTestMount(t, 4*BlockSize)
	data.faulted.Store(true)
	if r := data.handle(&ublk.Request{Ctx: context.Background(), Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}); r != -int32(syscall.EIO) {
		t.Fatalf("a faulted data volume's read = %d, want -EIO", r)
	}
}
