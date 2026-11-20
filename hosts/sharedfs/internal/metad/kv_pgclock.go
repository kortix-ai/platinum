package metad

// The clock of a PostgreSQL store: when each stamp was current.
//
// PostgreSQL stamps are counters (the group sequence sfs_stamp_g, or xids),
// not a clock, so "the stamp of an hour ago" cannot be computed from the
// stamp of now. Instead every metad marks the store's clock once a minute
// (SFS_PG_CLOCK): a row (pgClockPrefix, unix ns) → the stamp current at
// that moment. StampAt(t) is the newest mark at or before t.
//
// A mark taken at T holds a stamp L such that every write that takes its
// stamp after T gets one above L: group and commit mode take stamps from
// sfs_stamp_g, so L is its last value taken (as a group head, (L, 0xffff));
// xid mode stamps with the writer's xid, assigned after T, so L is xmin - 1
// of a snapshot taken at T. So a cutoff StampAt(now - age) never names a
// write younger than age: history GC and TrimOps keep at least age, and at
// most age plus one mark interval.
//
// Before the first mark StampAt answers the zero stamp: nothing is old
// enough. Marks older than pgClockKeep are deleted as new ones are written.

import (
	"context"
	"encoding/binary"
	"errors"
	"log"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
)

// pgClockPrefix: outside the tuple key space (tuples start 0x02), like
// pgModeKey, so no volume or partition owns the marks.
var pgClockPrefix = []byte("\x01sfs-clock\x00")

var pgClockEvery = func() time.Duration {
	if d, err := time.ParseDuration(os.Getenv("SFS_PG_CLOCK")); err == nil && d > 0 {
		return d
	}
	return time.Minute
}()

// pgClockKeep: how long marks are kept (the longest age StampAt resolves).
const pgClockKeep = 400 * 24 * time.Hour

func pgClockKey(ns int64) []byte {
	return binary.BigEndian.AppendUint64(append([]byte(nil), pgClockPrefix...), uint64(max(ns, 0)))
}

// nowStamp: a stamp at or above every stamp taken so far, and below every
// stamp taken after this returns.
func (k *pgKV) nowStamp(ctx context.Context) ([]byte, error) {
	var x int64
	if pgCommitOrder {
		err := k.hi.QueryRow(ctx, `SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM sfs_stamp_g`).Scan(&x)
		return encHead(uint64(max(x, 0))), err
	}
	err := k.hi.QueryRow(ctx, sqlXmin).Scan(&x)
	return encStamp(uint64(max(x-1, 0))), err
}

// markClock records (now → current stamp) and drops marks past pgClockKeep.
func (k *pgKV) markClock(now time.Time) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	st, err := k.nowStamp(ctx)
	if err != nil {
		return err
	}
	if _, err := k.hi.Exec(ctx, `INSERT INTO kv(k, v) VALUES ($1, $2) ON CONFLICT (k) DO NOTHING`, pgClockKey(now.UnixNano()), st); err != nil {
		return err
	}
	_, err = k.hi.Exec(ctx, `DELETE FROM kv WHERE k >= $1 AND k < $2`, pgClockPrefix, pgClockKey(now.Add(-pgClockKeep).UnixNano()))
	return err
}

// StartClock marks the clock now and every pgClockEvery until quit (metad
// runs it; one-shot tools do not write marks).
func (k *pgKV) StartClock(quit <-chan struct{}) {
	go func() {
		t := time.NewTicker(pgClockEvery)
		defer t.Stop()
		for {
			if err := k.markClock(time.Now()); err != nil {
				log.Printf("pg clock mark: %v", err)
			}
			select {
			case <-quit:
				return
			case <-t.C:
			}
		}
	}()
}

// StampAt: the stamp current at unix time ns, by the newest mark at or
// before it (the zero stamp before the first mark).
func (k *pgKV) StampAt(ns int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var v []byte
	err := k.hi.QueryRow(ctx, `SELECT v FROM kv WHERE k >= $1 AND k <= $2 ORDER BY k DESC LIMIT 1`, pgClockPrefix, pgClockKey(ns)).Scan(&v)
	if errors.Is(err, pgx.ErrNoRows) {
		return make([]byte, stampLen), nil
	}
	if err != nil {
		return nil, err
	}
	if len(v) != stampLen {
		return make([]byte, stampLen), nil
	}
	return v, nil
}
