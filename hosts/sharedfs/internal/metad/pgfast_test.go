package metad

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"

	"github.com/jackc/pgx/v5"
)

// The fast group commit (kv_pgs.go): lock, head check, writes and COMMIT in
// one batch; a head that moved since the pre-run rolls the batch back and
// the group goes on under the lock. Needs SFS_PG (group mode).

func pgFastEnv(t *testing.T) (*tenv, *pgx.Conn) {
	dsn := os.Getenv("SFS_PG")
	if dsn == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	e := newEnv(t, nil)
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	pgConnParams(cfg)
	c, err := pgx.ConnectConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(context.Background()) })
	return e, c
}

// TestPgFastCommitHeadMoved: a write committed to the volume between a
// group's pre-run and its commit (here by another connection, the head
// moved with it) makes the fast batch commit nothing; the fn runs again
// under the lock on the new value. A fast commit there would lose it.
func TestPgFastCommitHeadMoved(t *testing.T) {
	e, c := pgFastEnv(t)
	ctx := context.Background()
	key := pack(e.prefix, "v", "t", "ctr")
	part := partOf(key)
	if part < 0 {
		t.Fatal("test key has no partition")
	}
	enc := func(n uint64) []byte { return binary.BigEndian.AppendUint64(nil, n) }
	dec := func(b []byte) uint64 {
		if len(b) < 8 {
			return 0
		}
		return binary.BigEndian.Uint64(b)
	}
	fast0, miss0 := pgTrips.fast.Load(), pgTrips.fastMiss.Load()
	var runs atomic.Int32
	_, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		n := dec(must(tx.Get(key)))
		if runs.Add(1) == 1 {
			// another writer commits to this volume after the pre-run read
			if _, err := c.Exec(ctx, `INSERT INTO kv(k,v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`, key, enc(100)); err != nil {
				t.Error(err)
			}
			if _, err := c.Exec(ctx, `UPDATE sfs_heads SET s = nextval('sfs_stamp_g') WHERE p = $1`, part); err != nil {
				t.Error(err)
			}
		}
		tx.Set(key, enc(n+1))
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	v, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(key)), nil })
	if got := dec(v.([]byte)); got != 101 {
		t.Fatalf("counter %d after a concurrent write of 100 and an increment, want 101", got)
	}
	if runs.Load() < 2 {
		t.Fatalf("fn ran %d times: the moved head did not send it back", runs.Load())
	}
	if pgTrips.fastMiss.Load() == miss0 {
		t.Fatal("no fast commit missed")
	}
	// the next group of the volume commits fast again
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(key, enc(dec(must(tx.Get(key)))+1))
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	if pgTrips.fast.Load() == fast0 {
		t.Fatal("no group committed on the fast path")
	}
}

// TestPgFastCommitLockTimeout: a group that cannot get its partition lock
// in its time (another session holds it) fails as not committed, the way
// a group out of time does, not as a commit of unknown outcome: the lock is
// waited for inside the commit batch, and the database gives up first.
func TestPgFastCommitLockTimeout(t *testing.T) {
	e, c := pgFastEnv(t)
	pgsShortGroups(t, 400*time.Millisecond)
	ctx := context.Background()
	key := pack(e.prefix, "v", "t", "locked")
	if _, err := c.Exec(ctx, `SELECT pg_advisory_lock(`+pgLockClass+`, $1)`, partOf(key)); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	_, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		must(tx.Get(key))
		tx.Set(key, []byte("x"))
		return nil, nil
	})
	took := time.Since(t0)
	if _, err := c.Exec(ctx, `SELECT pg_advisory_unlock_all()`); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(err, errTxnTime) || kvErrno(err) != wire2.EIO {
		t.Fatalf("update behind a held lock: %v (errno %d), want errTxnTime answered as EIO", err, kvErrno(err))
	}
	v, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(key)), nil })
	if v.([]byte) != nil {
		t.Fatal("it committed")
	}
	t.Logf("failed after %v: %v", took, err)
}

// TestPgFastCommitStamps: concurrent writers of one volume, each fn reads
// the volume's head first (before its group has a round trip) and writes a
// versionstamped key. Every stamp is unique, above the head the fn read,
// and the head after all of them is at least the highest stamp.
func TestPgFastCommitStamps(t *testing.T) {
	e, _ := pgFastEnv(t)
	k := newKeys(e.prefix, "v")
	const writers, each = 16, 20
	var mu sync.Mutex
	seen := map[string]bool{}
	var maxSt []byte
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < each; i++ {
				var head []byte
				_, st, _, err := e.kv.Update(func(tx Tx) (any, error) {
					head = must(tx.Get(k.head()))
					must(tx.Get(cat(k.p, pack("t", fmt.Sprint("r", w)))))
					vk := cat(k.p, pack("t", "vs"), make([]byte, stampLen))
					tx.SetVersionstampedKey(vk, len(vk)-stampLen, []byte("x"))
					return nil, nil
				})
				if err != nil {
					t.Error(err)
					return
				}
				mu.Lock()
				if seen[string(st)] {
					t.Errorf("stamp %x given twice", st)
				}
				seen[string(st)] = true
				if bytes.Compare(st, head) <= 0 {
					t.Errorf("stamp %x not above the head %x its fn read", st, head)
				}
				if bytes.Compare(st, maxSt) > 0 {
					maxSt = st
				}
				mu.Unlock()
			}
		}(w)
	}
	wg.Wait()
	h, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(k.head())), nil })
	if bytes.Compare(h.([]byte), maxSt) < 0 {
		t.Fatalf("head %x below the last stamp %x", h, maxSt)
	}
	t.Logf("%d stamps; fast commits %d, misses %d", len(seen), pgTrips.fast.Load(), pgTrips.fastMiss.Load())
}
