package client2

import (
	"crypto/rand"
	"encoding/hex"
	"math"
	"net"
	"os"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A host that dies holding a lock: each host runs one client of a volume,
// and a dead host's client stops renewing without unlocking or closing
// anything. Its locks must pass to another host once their lease expires,
// never before, and never to two hosts at once.
//
// The store is Postgres when SFS_PG is set (a scratch database holding an
// empty "sharedfs" schema, with SFS_PG_CREATE=1), else the in-memory store. The lock lease is metad's
// default (10 s) unless SFS_LOCK_TTL overrides it.

type lockHost struct {
	t   *testing.T
	ops string
	hl  string
	ttl time.Duration
}

func newLockHost(t *testing.T, mod ...func(*metad.Config)) *lockHost {
	t.Parallel() // each case waits out a lease on its own metad
	cfg := metad.DefaultConfig()
	var b [4]byte
	rand.Read(b[:])
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfslockhost-"+hex.EncodeToString(b[:]), t.TempDir(), false
	if s := os.Getenv("SFS_LOCK_TTL"); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil {
			t.Fatal(err)
		}
		cfg.LeaseTTL = d
	}
	for _, f := range mod {
		f(&cfg)
	}
	ttl := cfg.LeaseTTL
	if ttl == 0 {
		ttl = 10 * time.Second // metad's default (Volume.ttl)
	}
	var kv metad.KV = metad.NewMemKV()
	store := "mem"
	if dsn := os.Getenv("SFS_PG"); dsn != "" {
		k, err := metad.OpenKV("pg", dsn)
		if err != nil {
			t.Fatal(err)
		}
		kv, store = k, "pg"
	}
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	t.Logf("store=%s lock lease=%v", store, ttl)
	return &lockHost{t: t, ops: ol.Addr().String(), hl: hl.Addr().String(), ttl: ttl}
}

// host starts a client as one host's. With a proxy between it and metad,
// crash() kills the host: its connections are cut (reset: closed under it,
// or silent: a partition, nothing closed) and it never reaches metad again
// unless healed. Nothing is unlocked or released.
func (e *lockHost) host(id string, viaProxy bool) (*Client, *netfault.Proxy) {
	addr := e.ops
	var px *netfault.Proxy
	if viaProxy {
		var err error
		px, err = netfault.Listen("127.0.0.1:0", e.ops)
		if err != nil {
			e.t.Fatal(err)
		}
		e.t.Cleanup(px.Close)
		addr = px.Addr()
	}
	c, err := New(Config{Metad: addr, HTTP: e.hl, Vol: "lockhost", Cache: e.t.TempDir(), ID: id, Mountpoint: "/x"})
	if err != nil {
		e.t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(c.Close)
	return c, px
}

func crash(px *netfault.Proxy, reset bool) time.Time {
	px.Cut()
	if reset {
		px.Reset()
	}
	return time.Now()
}

// file: an inode in metad, made by a host that does not crash.
func (e *lockHost) file(c *Client, name string) uint64 {
	ino, errno := c.LibCreateFile(1, name, []byte("x"))
	if errno != 0 {
		e.t.Fatal(errno)
	}
	if errno := c.flushFor(ino); errno != 0 {
		e.t.Fatal(errno)
	}
	return ino
}

// holder: the lock metad reports conflicting with a write lock of
// [start, start+ln) by c (another owner: c's own entries do not count).
func deathHolder(t *testing.T, c *Client, ino uint64, kind string, start, ln int64) *wire2.LockInfo {
	t.Helper()
	r, errno := c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: wire2.LockWrite,
		LockStart: start, LockLen: ln, LockOwner: 1 << 40, LockTest: true})
	if errno != 0 {
		t.Fatalf("test lock: %v", errno)
	}
	return r.Lock
}

var (
	flockW = &fuse.FileLock{Typ: fWrlck, End: math.MaxUint64}
	flockU = &fuse.FileLock{Typ: fUnlck, End: math.MaxUint64}
)

func posixW(start, end uint64) *fuse.FileLock {
	return &fuse.FileLock{Typ: fWrlck, Start: start, End: end}
}
func posixU(start, end uint64) *fuse.FileLock {
	return &fuse.FileLock{Typ: fUnlck, Start: start, End: end}
}

// passOnDeath: a holds lk on ino and dies; b, blocked on the same lock,
// gets it at the dead holder's expiry (read from metad after the crash),
// not before. Returns the wait from the crash.
func passOnDeath(t *testing.T, e *lockHost, a, b, obs *Client, pxA *netfault.Proxy, ino uint64,
	lkA, lkB *fuse.FileLock, flags uint32, kind string, start, ln int64, reset bool) time.Duration {
	if errno := a.setlk(bg, ino, 11, lkA, flags, false); errno != 0 {
		t.Fatalf("a's lock: %v", errno)
	}
	// held past one lease: renewals keep it
	time.Sleep(e.ttl + 2*time.Second)
	if h := deathHolder(t, obs, ino, kind, start, ln); h == nil || h.Cid != a.cfg.ID {
		t.Fatalf("after one lease a no longer holds the lock: %+v", h)
	}
	// case 4: b's try-lock fails while a's lease runs
	if errno := b.setlk(bg, ino, 22, lkB, flags, false); errno != syscall.EAGAIN {
		t.Fatalf("b's try-lock during a's lease: %v, want EAGAIN", errno)
	}
	granted := make(chan time.Time, 1)
	go func() {
		errno := b.setlk(bg, ino, 22, lkB, flags, true)
		if errno != 0 {
			t.Errorf("b's blocking lock: %v", errno)
		}
		granted <- time.Now()
	}()
	select {
	case at := <-granted:
		t.Fatalf("b got the lock at %v while a is alive", at)
	case <-time.After(time.Second):
	}
	crashAt := crash(pxA, reset)
	time.Sleep(300 * time.Millisecond) // a renew in flight at the crash has landed or never will
	h := deathHolder(t, obs, ino, kind, start, ln)
	if h == nil || h.Cid != a.cfg.ID {
		t.Fatalf("right after the crash the holder is %+v, want a", h)
	}
	exp := time.Unix(0, h.Exp)
	var at time.Time
	select {
	case at = <-granted:
	case <-time.After(e.ttl + 15*time.Second):
		t.Fatalf("b never got the lock (dead holder's expiry was %v after the crash)", exp.Sub(crashAt))
	}
	if at.Before(exp) {
		t.Fatalf("b got the lock %v BEFORE the dead holder's expiry: two holders", exp.Sub(at))
	}
	if late := at.Sub(exp); late > 1500*time.Millisecond {
		t.Errorf("b got the lock %v after the dead holder's expiry", late)
	}
	if h := deathHolder(t, obs, ino, kind, start, ln); h == nil || h.Cid != b.cfg.ID {
		t.Fatalf("after the grant the holder is %+v, want b", h)
	}
	wait := at.Sub(crashAt)
	t.Logf("wait from crash to b's grant %v: dead holder's expiry %v after the crash, grant %v after expiry (lease %v, renew every min(2s, lease/5) ±10%%)",
		wait.Round(time.Millisecond), exp.Sub(crashAt).Round(time.Millisecond), at.Sub(exp).Round(time.Millisecond), e.ttl)
	return wait
}

// Case 1: an exclusive flock of a host that dies (connections reset).
func TestLockHostDeathFlock(t *testing.T) {
	e := newLockHost(t)
	a, pxA := e.host("hostA", true)
	b, _ := e.host("hostB", false)
	obs, _ := e.host("obs", false)
	ino := e.file(obs, "flock")
	passOnDeath(t, e, a, b, obs, pxA, ino, flockW, flockW, fuse.FUSE_LK_FLOCK, wire2.LockFlock, 0, 0, true)
}

// Case 2: a POSIX byte-range write lock of a host that goes silent (a
// partition or power loss: nothing closed, nothing answered).
func TestLockHostDeathPosix(t *testing.T) {
	e := newLockHost(t)
	a, pxA := e.host("hostA", true)
	b, _ := e.host("hostB", false)
	obs, _ := e.host("obs", false)
	ino := e.file(obs, "posix")
	// a range a does not hold is b's at once, while a lives
	if errno := a.setlk(bg, ino, 11, posixW(100, 199), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.setlk(bg, ino, 22, posixW(0, 49), 0, false); errno != 0 {
		t.Fatalf("b's lock of a range a does not hold: %v", errno)
	}
	// b wants [150, 249]: overlaps a's [100, 199]
	passOnDeath(t, e, a, b, obs, pxA, ino, posixW(100, 199), posixW(150, 249), 0, wire2.LockPosix, 100, 100, false)
}

// Case 4: b polls with try-locks after a dies: EAGAIN until the dead
// holder's expiry, then granted.
func TestLockHostDeathTryLock(t *testing.T) {
	e := newLockHost(t)
	a, pxA := e.host("hostA", true)
	b, _ := e.host("hostB", false)
	obs, _ := e.host("obs", false)
	ino := e.file(obs, "try")
	if errno := a.setlk(bg, ino, 11, flockW, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatal(errno)
	}
	time.Sleep(time.Second)
	crashAt := crash(pxA, true)
	time.Sleep(300 * time.Millisecond)
	h := deathHolder(t, obs, ino, wire2.LockFlock, 0, 0)
	if h == nil || h.Cid != a.cfg.ID {
		t.Fatalf("holder after the crash %+v, want a", h)
	}
	exp := time.Unix(0, h.Exp)
	fails := 0
	for {
		now := time.Now()
		errno := b.setlk(bg, ino, 22, flockW, fuse.FUSE_LK_FLOCK, false)
		if errno == 0 {
			if now.Before(exp) {
				t.Fatalf("try-lock granted %v before the dead holder's expiry", exp.Sub(now))
			}
			t.Logf("try-lock: %d EAGAINs, then granted %v after the crash (%v after the dead holder's expiry; lease %v)",
				fails, time.Since(crashAt).Round(time.Millisecond), time.Since(exp).Round(time.Millisecond), e.ttl)
			if time.Since(exp) > 1500*time.Millisecond {
				t.Errorf("try-lock granted %v after the dead holder's expiry", time.Since(exp))
			}
			break
		}
		if errno != syscall.EAGAIN {
			t.Fatalf("try-lock: %v, want EAGAIN or success", errno)
		}
		fails++
		if time.Since(crashAt) > e.ttl+15*time.Second {
			t.Fatal("try-lock never granted")
		}
		time.Sleep(100 * time.Millisecond)
	}
	if fails == 0 {
		t.Fatal("try-lock granted at once after the crash")
	}
}

// Case 3: the dead host comes back as a new client of the same id (new
// epoch): it does not own its old locks; it waits for them like any host.
// Then the old client resumes (its partition heals, stale epoch): it is
// told its locks are lost (the lock ops on them fail EIO until it closes
// the file), and it can neither unlock, renew nor take what is now someone
// else's.
func TestLockHostDeathEpoch(t *testing.T) {
	e := newLockHost(t)
	a1, px1 := e.host("hostC", true)
	obs, _ := e.host("obs", false)
	ino := e.file(obs, "epoch")
	const owner = 7
	if errno := a1.setlk(bg, ino, owner, flockW, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a1.setlk(bg, ino, owner, posixW(0, 9), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	time.Sleep(time.Second)
	crashAt := crash(px1, false) // silent: the old client can resume later
	a2, _ := e.host("hostC", false)
	if a2.EpochID() == a1.EpochID() {
		t.Fatal("restarted client has the old epoch")
	}
	// same client id, same owner number: not the owner
	if errno := a2.setlk(bg, ino, owner, flockW, fuse.FUSE_LK_FLOCK, false); errno != syscall.EAGAIN {
		t.Fatalf("new epoch's try-lock of its old flock: %v, want EAGAIN", errno)
	}
	if errno := a2.setlk(bg, ino, owner, posixW(0, 9), 0, false); errno != syscall.EAGAIN {
		t.Fatalf("new epoch's try-lock of its old posix lock: %v, want EAGAIN", errno)
	}
	// its unlock does not release the old epoch's locks
	if errno := a2.setlk(bg, ino, owner, flockU, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a2.setlk(bg, ino, owner, posixU(0, 9), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	h := deathHolder(t, obs, ino, wire2.LockFlock, 0, 0)
	if h == nil || h.Ep != a1.EpochID() {
		t.Fatalf("after the new epoch's unlock the flock holder is %+v, want the old epoch", h)
	}
	if h := deathHolder(t, obs, ino, wire2.LockPosix, 0, 10); h == nil || h.Ep != a1.EpochID() {
		t.Fatalf("after the new epoch's unlock the posix holder is %+v, want the old epoch", h)
	}
	exp := time.Unix(0, h.Exp)
	if errno := a2.setlk(bg, ino, owner, flockW, fuse.FUSE_LK_FLOCK, true); errno != 0 {
		t.Fatalf("new epoch's blocking flock: %v", errno)
	}
	at := time.Now()
	if at.Before(exp) {
		t.Fatalf("new epoch got the flock %v before the old epoch's expiry", exp.Sub(at))
	}
	if errno := a2.setlk(bg, ino, owner, posixW(0, 9), 0, true); errno != 0 {
		t.Fatalf("new epoch's blocking posix lock: %v", errno)
	}
	t.Logf("restarted host (new epoch) got its old flock %v after the crash (%v after the old epoch's expiry; lease %v)",
		at.Sub(crashAt).Round(time.Millisecond), at.Sub(exp).Round(time.Millisecond), e.ttl)

	// the old client resumes with its stale epoch
	px1.Heal()
	deadline := time.Now().Add(e.ttl + 30*time.Second)
	for {
		if _, errno := a1.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockFlock,
			LockType: wire2.LockWrite, LockOwner: 1 << 41, LockTest: true}); errno == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("old client never reached metad again")
		}
		time.Sleep(100 * time.Millisecond)
	}
	// a renew answered after the partition tells the stale client its
	// locks are gone (metad no longer lists them), before any op of its
	// own looks at them
	for _, sp := range []string{"f", "p"} {
		if !waitLostNoted(a1, lockKey{ino, owner, sp}, 10*time.Second) {
			t.Fatalf("stale client not told it lost its %s lock (renew report)", sp)
		}
	}
	if a1.holdsLock(ino, owner, "f") || a1.holdsLock(ino, owner, "p") {
		t.Fatal("stale client's lock table still says it holds the locks it lost")
	}
	// lock ops on what it lost fail EIO until the file is closed
	if errno := a1.setlk(bg, ino, owner, flockW, fuse.FUSE_LK_FLOCK, false); errno != syscall.EIO {
		t.Fatalf("stale epoch's try-lock of the flock it lost: %v, want EIO", errno)
	}
	if errno := a1.setlk(bg, ino, owner, posixW(0, 9), 0, false); errno != syscall.EIO {
		t.Fatalf("stale epoch's try-lock of the posix lock it lost: %v, want EIO", errno)
	}
	// it renews nothing of them for longer than a lease
	time.Sleep(e.ttl + 2*time.Second)
	if h := deathHolder(t, obs, ino, wire2.LockFlock, 0, 0); h == nil || h.Ep != a2.EpochID() {
		t.Fatalf("after the stale epoch resumed the flock holder is %+v, want the new epoch", h)
	}
	if h := deathHolder(t, obs, ino, wire2.LockPosix, 0, 10); h == nil || h.Ep != a2.EpochID() {
		t.Fatalf("after the stale epoch resumed the posix holder is %+v, want the new epoch", h)
	}
	// its unlocks fail EIO and do not release the new holder
	if errno := a1.setlk(bg, ino, owner, flockU, fuse.FUSE_LK_FLOCK, false); errno != syscall.EIO {
		t.Fatalf("stale epoch's unlock of the flock it lost: %v, want EIO", errno)
	}
	if errno := a1.setlk(bg, ino, owner, posixU(0, 9), 0, false); errno != syscall.EIO {
		t.Fatalf("stale epoch's unlock of the posix lock it lost: %v, want EIO", errno)
	}
	if h := deathHolder(t, obs, ino, wire2.LockFlock, 0, 0); h == nil || h.Ep != a2.EpochID() {
		t.Fatalf("after the stale epoch's unlock the flock holder is %+v, want the new epoch", h)
	}
	if h := deathHolder(t, obs, ino, wire2.LockPosix, 0, 10); h == nil || h.Ep != a2.EpochID() {
		t.Fatalf("after the stale epoch's unlock the posix holder is %+v, want the new epoch", h)
	}
	// the new holder is the only one: no entry of the stale epoch came back
	if h := deathHolder(t, a2, ino, wire2.LockFlock, 0, 0); h != nil && h.Cid == a1.cfg.ID && h.Ep == a1.EpochID() {
		t.Fatalf("stale epoch's flock entry is back: %+v", h)
	}
	r, errno := a2.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockPosix,
		LockType: wire2.LockWrite, LockStart: 0, LockLen: 10, LockOwner: owner, LockTest: true})
	if errno != 0 || r.Lock != nil {
		t.Fatalf("a lock other than the new epoch's on the posix range: %v %+v", errno, r)
	}
	// the close forgets what it lost: it locks afresh, waiting like any host
	a1.dropLocks(ino, owner, "f", "p")
	if errno := a1.setlk(bg, ino, owner, flockW, fuse.FUSE_LK_FLOCK, false); errno != syscall.EAGAIN {
		t.Fatalf("stale client's try-lock after the close: %v, want EAGAIN (the new epoch holds it)", errno)
	}
	if errno := a2.setlk(bg, ino, owner, flockU, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a1.setlk(bg, ino, owner, flockW, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatalf("stale client's fresh lock after the new epoch's unlock: %v", errno)
	}
	t.Logf("stale epoch resumed: told it lost its locks (lost %d), lock ops on them EIO, the new epoch the only holder; after the close it locked afresh",
		a1.stats.locksLost.Load())
}

// lostNoted: k is marked lost in c's table (by a renew report or an op),
// without judging it by its expiry bound here.
func lostNoted(c *Client, k lockKey) bool {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	e := c.locks.held[k]
	return e != nil && e.lost
}

func waitLostNoted(c *Client, k lockKey, d time.Duration) bool {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if lostNoted(c, k) {
			return true
		}
	}
	return false
}
