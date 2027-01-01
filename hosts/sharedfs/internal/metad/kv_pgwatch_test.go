package metad

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"testing"
	"time"
)

// Two metads on one Postgres (SFS_PG=dsn): a holds the doorbell watches,
// b writes. The full re-read is pushed out of the way so a watch can fire
// only by its notification, its first read, or the listener not being live.
func pgWatchPair(t *testing.T) (a, b *pgKV, k *keys) {
	t.Helper()
	dsn := os.Getenv("SFS_PG")
	if dsn == "" {
		t.Skip("needs SFS_PG")
	}
	full, beat := pgWatchFull, pgWatchBeat
	pgWatchFull, pgWatchBeat = time.Hour, 100*time.Millisecond
	t.Cleanup(func() { pgWatchFull, pgWatchBeat = full, beat; pgWatchDeaf.Store(false) })
	open := func() *pgKV {
		kv, err := OpenKV("pg", dsn)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(kv.Close)
		return kv.(*pgKV)
	}
	a, b = open(), open()
	var r [6]byte
	rand.Read(r[:])
	k = newKeys("sfstest-"+hex.EncodeToString(r[:]), "v")
	t.Cleanup(func() {
		lo, hi := prefixRange(k.p)
		b.Update(func(tx Tx) (any, error) { tx.ClearRange(lo, hi); return nil, nil })
	})
	pgWaitFor(t, "listener live", 5*time.Second, func() bool { a.w.mu.Lock(); defer a.w.mu.Unlock(); return a.w.liveLocked(time.Now()) })
	return a, b, k
}

func pgWaitFor(t *testing.T, what string, d time.Duration, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("%s: not within %v", what, d)
}

func fired(ch <-chan struct{}, d time.Duration) bool {
	select {
	case <-ch:
		return true
	case <-time.After(d):
		return false
	}
}

func ring(t *testing.T, kv KV, key []byte) {
	t.Helper()
	if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Add(key, 1); return nil, nil }); err != nil {
		t.Fatal(err)
	}
}

func bellVal(t *testing.T, kv KV, key []byte) []byte {
	t.Helper()
	v, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(key)), nil })
	if err != nil {
		t.Fatal(err)
	}
	b, _ := v.([]byte)
	return b
}

// TestPgWatchReadsPerCommit: with N sessions' doorbells watched, a commit
// that rings none of them costs the watch no doorbell reads (the poll used
// to read all N after every commit), and a ring through another metad
// still reaches its one watcher.
func TestPgWatchReadsPerCommit(t *testing.T) {
	a, b, k := pgWatchPair(t)
	const n = 500
	chs := make([]<-chan struct{}, n)
	for i := 0; i < n; i++ {
		ch, cancel := a.Watch(k.rqbell(fmt.Sprintf("c%d", i), "e"), nil)
		defer cancel()
		chs[i] = ch
	}
	pgWaitFor(t, "first reads", 5*time.Second, func() bool {
		a.w.mu.Lock()
		defer a.w.mu.Unlock()
		for x := range a.w.ws {
			if !x.read {
				return false
			}
		}
		return true
	})
	k0, f0 := pgStats.watchKeys.Load(), pgStats.watchFull.Load()
	const commits = 200
	for i := 0; i < commits; i++ {
		for _, kv := range []KV{a, b} { // a's own commits kick its poll
			if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Set(k.inode(uint64(i+1)), []byte("x")); return nil, nil }); err != nil {
				t.Fatal(err)
			}
		}
	}
	time.Sleep(50 * time.Millisecond)
	// a full read (an earlier test's volume clear notifies "*") reads all n
	full := pgStats.watchFull.Load() - f0
	if got := pgStats.watchKeys.Load() - k0; got > full*n+n/10 {
		t.Fatalf("%d doorbell reads for %d commits with %d watches and %d full reads (want only those)", got, 2*commits, n, full)
	}
	if full > 2 {
		t.Fatalf("%d full reads during %d commits", full, 2*commits)
	}
	ring(t, b, k.rqbell("c7", "e"))
	if !fired(chs[7], 2*time.Second) {
		t.Fatal("a ring through the other metad did not fire its watch")
	}
	for i, ch := range chs {
		if i != 7 && fired(ch, 0) {
			t.Fatalf("watch %d fired without a ring", i)
		}
	}
}

// TestPgWatchNewWatchStale: a watch registered after its key changed (its
// notification came and went before the watch existed) fires.
func TestPgWatchNewWatchStale(t *testing.T) {
	a, b, k := pgWatchPair(t)
	key := k.rqbell("late", "e")
	old := bellVal(t, a, key)
	got := pgStats.notifyGot.Load()
	ring(t, b, key)
	pgWaitFor(t, "notification", 2*time.Second, func() bool { return pgStats.notifyGot.Load() >= got+2 }) // a's and b's listeners
	time.Sleep(50 * time.Millisecond)                                                                     // a's poll took it, unwatched
	ch, cancel := a.Watch(key, old)
	defer cancel()
	if !fired(ch, 2*time.Second) {
		t.Fatal("a watch registered with a stale value did not fire")
	}
}

// TestPgWatchMissedNotification: a listener that silently stops hearing
// (its notifications lost) is found by its heartbeat; the polls read every
// doorbell until it is live again, so a ring made meanwhile still fires,
// and the listener comes back.
func TestPgWatchMissedNotification(t *testing.T) {
	a, b, k := pgWatchPair(t)
	key := k.rqbell("deaf", "e")
	ch, cancel := a.Watch(key, nil)
	defer cancel()
	pgWaitFor(t, "first read", 2*time.Second, func() bool {
		a.w.mu.Lock()
		defer a.w.mu.Unlock()
		for x := range a.w.ws {
			return x.read
		}
		return false
	})
	pgWatchDeaf.Store(true)
	ring(t, b, key)
	if !fired(ch, 3*time.Second) {
		t.Fatal("a ring whose notification was lost never fired")
	}
	if pgWatchLive.Load() != 0 {
		t.Fatal("listener still live while deaf")
	}
	pgWatchDeaf.Store(false)
	pgWaitFor(t, "listener live again", 5*time.Second, func() bool { a.w.mu.Lock(); defer a.w.mu.Unlock(); return a.w.liveLocked(time.Now()) })
	// and after a reconnect (backend killed) it is live and delivering
	a.w.mu.Lock()
	pid := a.w.lconn.PgConn().PID()
	a.w.mu.Unlock()
	if _, err := b.pool.Exec(t.Context(), `SELECT pg_terminate_backend($1)`, pid); err != nil {
		t.Fatal(err)
	}
	ch2, cancel2 := a.Watch(key, bellVal(t, a, key))
	defer cancel2()
	ring(t, b, key)
	if !fired(ch2, 3*time.Second) {
		t.Fatal("a ring around a listener reconnect never fired")
	}
	pgWaitFor(t, "listener live after reconnect", 5*time.Second, func() bool { a.w.mu.Lock(); defer a.w.mu.Unlock(); return a.w.liveLocked(time.Now()) })
}

// TestPgWatchClearRange: clearing a range that holds doorbells (a volume
// drop) fires their watches; a range inside another key kind notifies
// nothing.
func TestPgWatchClearRange(t *testing.T) {
	a, b, k := pgWatchPair(t)
	key := k.rqbell("drop", "e")
	ring(t, b, key)
	ch, cancel := a.Watch(key, bellVal(t, a, key))
	defer cancel()
	time.Sleep(50 * time.Millisecond)
	if fired(ch, 0) {
		t.Fatal("fired before the clear")
	}
	lo, hi := prefixRange(k.p)
	if _, _, _, err := b.Update(func(tx Tx) (any, error) { tx.ClearRange(lo, hi); return nil, nil }); err != nil {
		t.Fatal(err)
	}
	if !fired(ch, 2*time.Second) {
		t.Fatal("clearing the volume's range did not fire its doorbell watch")
	}
	ib, ie := prefixRange(cat(k.p, pack("i")))
	if rangeMayHoldBells(ib, ie) {
		t.Fatal("an inode range was taken to hold doorbells")
	}
	if !rangeMayHoldBells(prefixRange(cat(k.p, pack("rqbell")))) || !rangeMayHoldBells(lo, hi) {
		t.Fatal("a doorbell range was missed")
	}
}
