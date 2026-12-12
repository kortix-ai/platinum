package metad

// SFS_PG_STAMP=group ("pgs"): writes of one volume are serialized by the
// volume's lock and group-committed.
//
//   - Every Update is routed to its volume partition's combiner (the
//     partition is found by running fn until its first key access). The
//     combiner takes the queued fns (up to pgsGroupMax), opens ONE READ
//     COMMITTED transaction, takes the partition lock as its first statement
//     (no read happens before the lock), takes the stamp S from the global
//     sequence, and runs the fns one after another, each in its own write
//     layer over the group's: a fn that fails (errno) leaves nothing, the
//     others commit. One COMMIT (one fsync) for the group.
//   - Stamps: fn i of the group gets (S, i) (FDB: commit version + batch
//     order); the partition's head row (sfs_heads) is set to S in the same
//     transaction, and a reader's head is (S, 0xffff): exact for its snapshot.
//   - Isolation: one writer per volume at a time, reads under the lock see the
//     committed state, so the group is serial. Read-only transactions run
//     REPEATABLE READ (a snapshot of whole groups) with no lock.
//   - A fn touching a second volume is taken out of the group and re-run
//     alone with both partitions' locks (ascending order).
//   - A group's transaction writes about pgsGroupBytes at most, so the
//     partition lock, and the wait of a lease renew queued behind it, stays
//     bounded however much is queued. The combiner takes as many fns as fit
//     by the bytes its recent fns wrote; a group that still passes the budget
//     stops accepting and hands the rest back to the head of the queue, as
//     never run, for the next group.
//   - A group that runs out of its time (pgsGroupTimeout) failed for one
//     slow fn or a slow store, not for a conflict: running the same fns
//     together again fails the same way, holding the partition lock all the
//     while (it was re-run up to pgRetryLimit times). So its fns are re-run
//     each in a group of its own, and a fn that runs out of time alone is
//     not re-run: its caller gets errTxnTime, soon enough to answer a
//     client before the client's request deadline (15 s). One fn the store
//     cannot finish in time no longer holds every other write of its
//     volume with it, retry after retry.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// at most 0xfffe: fn i's stamp is (S, i), and 0xffff marks a reader's head
var pgsGroupMax = min(pgEnvInt("SFS_PG_GROUP", 256), 0xfffe)

var pgsGroupSize tring // ops per group transaction

// pgsGroupBytes: the bytes (keys + values) one group writes before it stops
// taking fns. A lease batch of 1,000 creates writes about 2.7 MB, so the
// default commits about three of them per transaction; without it a group
// took up to pgsGroupMax batches at once (hundreds of MB, seconds of lock).
var pgsGroupBytes = pgEnvInt("SFS_PG_GROUP_BYTES", 8<<20)

// pgsGroupTimeout: the time one group transaction has, from taking a
// connection to its commit.
var pgsGroupTimeout = 5 * time.Second

// errTxnTime: a fn ran out of time in a group of its own before its commit;
// nothing of it committed. Not retried by the store: the same work takes as
// long again. A caller that can split its work does (a lease batch: its
// client sends it in halves on "too large", client2 tooBig); any other
// retries it as it does any store error.
var errTxnTime = errors.New("transaction too large: ran out of time before its commit")

// sqlHeadsUnmoved runs under the partition lock at the head of a fast
// commit batch ($1 the parts, $2 their heads as the pre-run read them, $3
// the stamp S0): the database's clock if the heads are those and below
// S0, else it raises (a bad bigint), which stops the batch before any of
// its writes, and its COMMIT, runs. The raising arm depends on the row,
// so it is evaluated only when taken (a constant would be folded, and
// raise, at plan time).
const sqlHeadsUnmoved = `SELECT CASE WHEN x.h IS NOT DISTINCT FROM $2::int8[] AND x.m < $3::int8
	THEN (extract(epoch from clock_timestamp())*1000000)::bigint
	ELSE ('` + pgsHeadMovedTag + ` ' || coalesce(x.h::text, '-'))::bigint END
	FROM (SELECT array_agg(s ORDER BY p) AS h, max(s) AS m FROM sfs_heads WHERE p = ANY($1::int4[])) x`

const pgsHeadMovedTag = "sfs-head-moved"

// errHeadMoved: a fast commit's check found a head moved; the batch
// committed nothing (flushLocked maps it to a pgErr with code "head").
var errHeadMoved = errors.New("a partition head moved since the pre-run")

// errLockTime: a fast commit did not get its partition lock within the
// group's time (lock_timeout); nothing committed.
var errLockTime = errors.New("partition lock not granted in the group's time")

// pgsLockTimeout: a fast commit's lock_timeout, the group's time left less
// a margin for its writes and the answer (at least 1 ms: 0 is none).
func pgsLockTimeout(ctx context.Context) string {
	d := pgsGroupTimeout
	if dl, ok := ctx.Deadline(); ok {
		d = time.Until(dl) - 300*time.Millisecond
	}
	return strconv.FormatInt(max(d.Milliseconds(), 1), 10)
}

// headsUnmovedErr maps the check's raise to errHeadMoved.
func headsUnmovedErr(err error) error {
	var ge *pgconn.PgError
	if errors.As(err, &ge) && ge.Code == "22P02" && strings.Contains(ge.Message, pgsHeadMovedTag) {
		return fmt.Errorf("%w: %s", errHeadMoved, ge.Message)
	}
	return err
}

// pgsRelock: after a fast commit whose check raised, roll the transaction
// back and open another holding the locks of parts, with their heads and
// the group's stamp (S0 if it is above every head, else a new one). One
// round trip, in the simple protocol: the extended one prepares a batch's
// new statements ahead of it, which the aborted transaction refuses. Its
// values are integers (no quoting).
func pgsRelock(ctx context.Context, c *pgxpool.Conn, parts []int, S0 int64) (hs []int64, S int64, err error) {
	ps := make([]string, len(parts))
	for i, p := range parts {
		ps[i] = strconv.Itoa(p)
	}
	arr := "'{" + strings.Join(ps, ",") + "}'::int4[]"
	q := `ROLLBACK; BEGIN ISOLATION LEVEL READ COMMITTED; ` +
		`SELECT count(pg_advisory_xact_lock(` + pgLockClass + `, p)) FROM unnest(` + arr + `) p; ` +
		`SELECT s FROM sfs_heads WHERE p = ANY(` + arr + `) ORDER BY p; ` +
		fmt.Sprintf(`SELECT CASE WHEN max(s) < %d THEN %d ELSE nextval('sfs_stamp_g') END FROM sfs_heads WHERE p = ANY(%s)`, S0, S0, arr)
	res, err := c.Conn().PgConn().Exec(ctx, q).ReadAll()
	if err != nil {
		return nil, 0, err
	}
	if len(res) != 5 || len(res[4].Rows) != 1 || len(res[3].Rows) != len(parts) {
		return nil, 0, fmt.Errorf("sfs relock: unexpected answer (%d results)", len(res))
	}
	for _, row := range res[3].Rows {
		h, err := strconv.ParseInt(string(row[0]), 10, 64)
		if err != nil {
			return nil, 0, err
		}
		hs = append(hs, h)
	}
	S, err = strconv.ParseInt(string(res[4].Rows[0][0]), 10, 64)
	return hs, S, err
}

type gItem struct {
	fn       func(Tx) (any, error)
	hi       bool
	res      any
	stamp    []byte
	err      error
	panicV   any
	done     chan struct{}
	attempts int
	parts    []int // partitions this fn needs (>1: run alone)
	alone    bool  // run in a group of its own (its last group ran out of time)
	grouped  bool  // its last attempt ran in a group with other fns
}

type pgsComb struct {
	k       *pgKV
	part    int
	mu      sync.Mutex
	q       []*gItem
	running bool
	perFn   float64 // bytes written per accepted fn, moving average (loop only)
}

// probe: run fn until its first key access that names a volume.
type probeTx struct{ part int }

func (p *probeTx) hit(key []byte) {
	if q := partOf(key); q >= 0 {
		panic(&pgErr{err: fmt.Errorf("probe"), code: "probe", retry: true, probe: q})
	}
}
func (p *probeTx) Get(k []byte) Future                              { p.hit(k); return doneFut{} }
func (p *probeTx) SnapGet(k []byte) Future                          { p.hit(k); return doneFut{} }
func (p *probeTx) GetRange(b, e []byte, l int) RangeFuture          { p.hit(b); return memRange{} }
func (p *probeTx) GetRangeRev(b, e []byte, l int) RangeFuture       { p.hit(b); return memRange{} }
func (p *probeTx) SnapGetRange(b, e []byte, l int) RangeFuture      { p.hit(b); return memRange{} }
func (p *probeTx) AddReadConflictKey(k []byte)                      { p.hit(k) }
func (p *probeTx) AddReadConflictRange(b, e []byte)                 { p.hit(b) }
func (p *probeTx) Set(k, v []byte)                                  { p.hit(k) }
func (p *probeTx) Clear(k []byte)                                   { p.hit(k) }
func (p *probeTx) ClearRange(b, e []byte)                           { p.hit(b) }
func (p *probeTx) Add(k []byte, d int64)                            { p.hit(k) }
func (p *probeTx) Max(k []byte, v int64)                            { p.hit(k) }
func (p *probeTx) SetVersionstampedKey(k []byte, o int, v []byte)   { p.hit(k) }
func (p *probeTx) SetVersionstampedValue(k []byte, v []byte, o int) { p.hit(k) }

func probePart(fn func(Tx) (any, error)) (part int, res any, err error, direct bool) {
	defer func() {
		if r := recover(); r != nil {
			pe, ok := r.(*pgErr)
			if !ok || pe.code != "probe" {
				panic(r)
			}
			part, direct = pe.probe, false
		}
	}()
	res, err = fn(&probeTx{})
	var pe *pgErr
	if asPgErr(err, &pe) && pe.code == "probe" {
		return pe.probe, nil, nil, false
	}
	return -1, res, err, true // touched no volume key: nothing to lock
}

func asPgErr(err error, pe **pgErr) bool {
	if err == nil {
		return false
	}
	e, ok := err.(*pgErr)
	if ok {
		*pe = e
	}
	return ok
}

func (k *pgKV) groupUpdate(fn func(Tx) (any, error), hi bool) (any, []byte, int, error) {
	part, _, _, direct := probePart(fn)
	it := &gItem{fn: fn, hi: hi}
	if direct || part < 0 {
		it.parts = nil
	} else {
		it.parts = []int{part}
	}
	for {
		it.done = make(chan struct{})
		it.err, it.res, it.stamp, it.panicV = nil, nil, nil, nil
		it.attempts++
		if len(it.parts) == 1 {
			v, _ := k.combs.LoadOrStore(it.parts[0], &pgsComb{k: k, part: it.parts[0]})
			v.(*pgsComb).enqueue(it)
		} else {
			go k.runGroup(it.parts, []*gItem{it})
		}
		<-it.done
		if it.panicV != nil {
			panic(it.panicV)
		}
		var pe *pgErr
		if asPgErr(it.err, &pe) && pe.retry && errors.Is(pe, context.DeadlineExceeded) {
			// out of time: not a conflict that a re-run in the same
			// company resolves (see the top of this file)
			if it.grouped {
				it.alone = true
			} else {
				it.err = &pgErr{err: fmt.Errorf("%w (%v)", errTxnTime, pe.err), code: pe.code} // not retried
			}
		}
		if asPgErr(it.err, &pe) && pe.retry && it.attempts < pgRetryLimit {
			if pe.code == "part" {
				it.parts = mergeParts(it.parts, pe.probe)
			} else {
				pgBackoff(it.attempts)
			}
			continue
		}
		txStats.updates.Add(1)
		if it.attempts > 1 {
			txStats.retries.Add(int64(it.attempts - 1))
		}
		return it.res, it.stamp, it.attempts, it.err
	}
}

func mergeParts(ps []int, p int) []int {
	for _, x := range ps {
		if x == p {
			return ps
		}
	}
	out := append(append([]int(nil), ps...), p)
	sort.Ints(out)
	return out
}

func (c *pgsComb) enqueue(it *gItem) {
	c.mu.Lock()
	if it.hi {
		c.q = append([]*gItem{it}, c.q...)
	} else {
		c.q = append(c.q, it)
	}
	if !c.running {
		c.running = true
		go c.loop()
	}
	c.mu.Unlock()
}

// requeue puts fns a group did not take back at the head of the queue, in
// their order, behind any priority fn queued meanwhile.
func (c *pgsComb) requeue(its []*gItem) {
	c.mu.Lock()
	n := 0
	for n < len(c.q) && c.q[n].hi {
		n++
	}
	q := make([]*gItem, 0, len(c.q)+len(its))
	q = append(append(append(q, c.q[:n]...), its...), c.q[n:]...)
	c.q = q
	c.mu.Unlock()
}

func (c *pgsComb) loop() {
	for {
		c.mu.Lock()
		if len(c.q) == 0 {
			c.running = false
			c.mu.Unlock()
			return
		}
		n := min(len(c.q), pgsGroupMax)
		if c.perFn > 0 {
			n = max(1, min(n, int(float64(pgsGroupBytes)/c.perFn)+1))
		}
		if c.q[0].alone {
			n = 1
		} else {
			// an item to run alone ends the group before it
			for i := 1; i < n; i++ {
				if c.q[i].alone {
					n = i
					break
				}
			}
		}
		if c.q[0].hi && !c.q[0].alone {
			// high-priority items (lease renew, release) sit at the head
			// (enqueue) and ride a group of their own: a renew waits for
			// the group in progress, never for a full group of bulk work
			// queued beside it, so a slow store delays it by one small
			// transaction rather than two large ones
			h := 1
			for h < n && c.q[h].hi && !c.q[h].alone {
				h++
			}
			n = h
		}
		batch := append([]*gItem(nil), c.q[:n]...)
		c.q = c.q[n:]
		c.mu.Unlock()
		rest, wrote, took := c.k.runGroup([]int{c.part}, batch)
		if len(rest) > 0 {
			c.requeue(rest)
		}
		if took > 0 {
			c.perFn = 0.7*c.perFn + 0.3*float64(wrote)/float64(took)
		}
	}
}

// runGroup runs items in one transaction holding the locks of parts (sorted).
// It returns the items it did not take (pgsGroupBytes), for the next group
// (their done channels are still open), and the bytes written by the took
// items it committed.
func (k *pgKV) runGroup(parts []int, items []*gItem) (rest []*gItem, wrote, took int) {
	// Each item's done channel of THIS attempt. An item handed back early
	// (it needs another partition) is re-queued by groupUpdate with a new
	// channel while this group goes on; failing the group later must not
	// close (or answer) that next attempt: a store stall that failed the
	// commit then crashed metad with "close of closed channel". (items
	// only ever shrinks to a prefix, so dones[i] stays aligned.)
	dones := make([]chan struct{}, len(items))
	for i, it := range items {
		dones[i] = it.done
	}
	failAll := func(err error) {
		for i, it := range items {
			select {
			case <-dones[i]: // answered (or handed back) already
			default:
				it.err = err
				close(dones[i])
			}
		}
	}
	hi := false
	for _, it := range items {
		hi = hi || it.hi
		it.grouped = len(items) > 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), pgsGroupTimeout)
	defer cancel()
	t0 := time.Now()
	c, err := k.acquireGroup(ctx, hi)
	if err != nil {
		failAll(wrapPg(err, false))
		return
	}
	defer finish(c)
	base := &pgTx{kv: k, conn: c, ctx: ctx, w: map[string]*ovl{}, began: true, needPart: -1}
	// The fns run first WITHOUT the partition lock (the pre-run), each on
	// the committed state, their reads sharing round trips; the first of
	// those round trips also opens the transaction and reads the heads and
	// the stamp S0 (gstart). A head that has not moved since then means no
	// group committed to these partitions in between: every pre-run read
	// is what it would read under the lock.
	//
	// Fast path: the group is assembled at once on the pre-run, with S0,
	// and its commit batch opens with the lock and a check, under it, that
	// the heads are the ones the pre-run saw (and below S0): lock, writes
	// and COMMIT in one round trip. If a head moved, the check raises, the
	// batch stops there and nothing of it commits: the transaction is
	// rolled back and the group goes on under the lock, as below.
	//
	// Under the lock (a head moved): the lock is taken, with the heads and
	// the stamp, in one round trip. Every store read the pre-run made is
	// read again under the lock, in one round trip, and a fn whose reads
	// all come back the same keeps its result (it is a function of what it
	// read). A fn that read anything that changed, read head (fn 0: when it
	// moved; others: when the stamp had to be taken again), or declared a
	// conflict it did not read (when the head moved), runs again under the
	// lock (those side by side), as does any fn that read what an earlier
	// fn of the group wrote (one by one, after the fns before it).
	//
	// Commit order and stamps stay strict either way: the group commits
	// with a stamp above every head of its parts, checked under the lock,
	// and the lock is held to the commit.
	var S, S0 int64
	prev := map[int]int64{}
	var h0 []int64
	g := &pgsGroup{parts: parts, prev: prev}
	if len(parts) > 0 {
		pgTrips.groups.Add(1)
		// S0: the stamp this group means to commit with, taken now so a
		// pre-run fn that reads head sees (S0, its place - 1). It is kept
		// only if, under the lock, it is above every head of the parts
		// (no group with a later stamp committed first); otherwise a new
		// one is taken there. Heads stay increasing in commit order.
		base.began = false
		base.gstart = func(b *pgx.Batch) func(br pgx.BatchResults) error {
			b.Queue(`BEGIN ISOLATION LEVEL READ COMMITTED`)
			b.Queue(`SELECT array_agg(s ORDER BY p) FROM sfs_heads WHERE p = ANY($1::int4[])`, parts)
			b.Queue(`SELECT nextval('sfs_stamp_g')`)
			return func(br pgx.BatchResults) error {
				if _, err := br.Exec(); err != nil {
					return err
				}
				if err := br.QueryRow().Scan(&h0); err != nil {
					return err
				}
				if err := br.QueryRow().Scan(&S0); err != nil {
					return err
				}
				if len(h0) != len(parts) {
					return fmt.Errorf("sfs_heads: %d rows for %d partitions", len(h0), len(parts))
				}
				for i, p := range parts {
					prev[p] = h0[i]
				}
				g.S = S0
				return nil
			}
		}
	} else {
		if _, err := c.Exec(ctx, `BEGIN ISOLATION LEVEL READ COMMITTED`); err != nil {
			failAll(wrapPg(err, false))
			return
		}
	}
	chs := make([]*pgsTx, len(items))
	runs := make([]childRun, len(items))
	side := func(idx []int) {
		base.runSide(idx, func(i int) {
			chs[i] = &pgsTx{base: base, g: g, idx: i, w: map[string]*ovl{}, needPart: -1, track: true}
			pgTrips.fns.Add(1)
			runs[i].res, runs[i].err, runs[i].pv = runChild(items[i].fn, chs[i])
		})
	}
	if len(items) > 1 || len(parts) > 0 {
		base.prerun = len(parts) > 0
		all := make([]int, len(items))
		for i := range all {
			all[i] = i
		}
		side(all)
		if base.berr == nil && !base.began {
			// the pre-run read nothing from the store: open it now
			base.mu.Lock()
			base.flushLocked(nil)
			base.mu.Unlock()
		}
		base.prerun = false
		if base.berr != nil { // the store failed: the whole group re-runs
			failAll(base.berr)
			return
		}
	}
	tPre := time.Now()
	pgPreRun.add(tPre.Sub(t0))
	valid := make([]bool, len(items))
	for i := range valid {
		valid[i] = true
	}

	// assemble merges the fns' writes into base, in order, with stamp S:
	// a fn that read what an earlier one wrote runs again (on base), and
	// fns past the byte budget go to rest. It runs twice when a fast
	// commit finds a head moved; items the first run handed back (they
	// need another partition) are left alone. false: the store failed
	// (failAll done).
	var wr groupWrites
	var ok []*gItem
	all := items
	nOK, nDeferred := 0, 0
	assemble := func() bool {
		wr, ok, wrote, nOK, nDeferred = groupWrites{}, nil, 0, 0, 0
		items, rest = all, nil
		for i, it := range items {
			select {
			case <-dones[i]:
			default:
				it.res, it.err, it.stamp, it.panicV = nil, nil, nil, nil
			}
		}
		for i, it := range items {
			select {
			case <-dones[i]:
				continue
			default:
			}
			if wrote >= pgsGroupBytes && len(items) > 1 {
				for j := i; j < len(items); j++ {
					select {
					case <-dones[j]: // handed back by the first run: not ours
					default:
						rest = append(rest, items[j])
					}
				}
				items = items[:i] // failAll below must not touch the rest
				nDeferred = len(rest)
				break
			}
			ch := chs[i]
			res, ferr, pv := runs[i].res, runs[i].err, runs[i].pv
			if ch != nil && ch.needPart >= 0 {
				// handed back below: it needs another partition's lock
			} else if ch == nil || wr.stale(ch) {
				if ch != nil {
					pgTrips.reruns.Add(1)
				}
				ch = &pgsTx{base: base, g: g, idx: i, w: map[string]*ovl{}, needPart: -1}
				pgTrips.fns.Add(1)
				res, ferr, pv = runChild(it.fn, ch)
				if base.berr != nil { // the store failed: the whole group re-runs
					failAll(base.berr)
					return false
				}
			} else if len(parts) > 0 && valid[i] {
				nOK++
			}
			switch {
			case pv != nil:
				it.panicV = pv
				ok = append(ok, it)
			case ch.needPart >= 0:
				it.err = &pgErr{err: fmt.Errorf("touches partition %d", ch.needPart), code: "part", retry: true, probe: ch.needPart}
				close(dones[i])
			case ferr != nil:
				// a failed or no-op answer may rest on writes of earlier fns of
				// this group: it is given only once they are committed
				it.res, it.err = res, ferr
				ok = append(ok, it)
			default:
				var st []byte
				if ch.usedVS {
					st = make([]byte, stampLen)
					binary.BigEndian.PutUint64(st, uint64(S))
					binary.BigEndian.PutUint16(st[8:], uint16(i))
				}
				wrote += ch.mergeInto(base, st)
				wr.add(ch, st)
				it.res, it.stamp = res, st
				ok = append(ok, it)
			}
		}
		if len(parts) > 0 {
			base.groupHead, base.groupParts = S, parts
			base.wrote = true
		}
		return true
	}
	failCommit := func(err error) {
		for _, it := range ok {
			it.res, it.stamp, it.panicV = nil, nil, nil
		}
		failAll(err) // FDB retries commit_unknown_result too; the op records make re-runs idempotent
	}
	committed := func(deltaKeys []string) {
		pgTrips.preOK.Add(int64(nOK))
		pgTrips.deferred.Add(int64(nDeferred))
		txStats.commit.add(time.Since(t0))
		txStats.observeCommit(time.Since(t0))
		pgsGroupSize.add(time.Duration(len(items)) * time.Microsecond)
		for _, it := range ok {
			close(it.done)
		}
		k.noteDeltas(deltaKeys)
		if base.wrote {
			k.w.kick()
		}
	}

	if len(parts) == 0 { // nothing to lock
		if !assemble() {
			return
		}
		_, deltaKeys, err := base.commit()
		if err != nil {
			failCommit(err)
			return
		}
		committed(deltaKeys)
		return rest, wrote, len(ok)
	}

	// the fast path: the heads did not move since the pre-run, checked in
	// the commit batch under the lock
	S = S0
	if !assemble() {
		return
	}
	var tq, tg int64
	base.guard = func(b *pgx.Batch) func(br pgx.BatchResults) error {
		// the lock is waited for inside the commit batch, where a client
		// timeout leaves the outcome unknown: the database gives up first
		// (lock_timeout, this transaction only), so a group that cannot
		// get the lock in its time fails as one that ran out of it did
		// before (nothing committed, its fns re-run alone)
		b.Queue(`SELECT (extract(epoch from clock_timestamp())*1000000)::bigint, set_config('lock_timeout', $1, true)`, pgsLockTimeout(ctx))
		b.Queue(`SELECT count(pg_advisory_xact_lock(`+pgLockClass+`, p)) FROM unnest($1::int4[]) p`, parts)
		b.Queue(sqlHeadsUnmoved, parts, h0, S0)
		return func(br pgx.BatchResults) error {
			var lt string
			if err := br.QueryRow().Scan(&tq, &lt); err != nil {
				return err
			}
			if _, err := br.Exec(); err != nil {
				var ge *pgconn.PgError
				if errors.As(err, &ge) && ge.Code == "55P03" {
					return fmt.Errorf("%w: %w (%s)", errLockTime, context.DeadlineExceeded, ge.Message)
				}
				return err
			}
			return headsUnmovedErr(br.QueryRow().Scan(&tg))
		}
	}
	tSend := time.Now()
	_, deltaKeys, err := base.commit()
	if err == nil {
		pgTrips.fast.Add(1)
		pgTrips.preSame.Add(1)
		wait := time.Duration(tg-tq) * time.Microsecond // on the database's clock
		pgLockWait.add(wait)
		pgLockHold.add(time.Since(tSend) - wait)
		committed(deltaKeys)
		return rest, wrote, len(ok)
	}
	var pe *pgErr
	if !asPgErr(err, &pe) || pe.code != "head" {
		failCommit(err)
		return
	}

	// a head moved: nothing of the batch committed (it stopped at the
	// check). The transaction is rolled back and the group goes on under
	// the lock, the pre-run's reads checked again there.
	pgTrips.fastMiss.Add(1)
	base.mu.Lock()
	base.w, base.cleared, base.vsk, base.vsv = map[string]*ovl{}, nil, nil, nil
	base.berr, base.guard, base.groupParts, base.wrote = nil, nil, nil, false
	base.mu.Unlock()
	pgTrips.start.Add(1)
	tLockSend := time.Now()
	hs, S, err := pgsRelock(ctx, c, parts, S0)
	if err != nil {
		failAll(wrapPg(err, false))
		return
	}
	tGrant := time.Now()
	pgLockWait.add(tGrant.Sub(tLockSend))
	same := slices.Equal(hs, h0)
	for i, p := range parts {
		prev[p] = hs[i]
	}
	g.S = S
	for i, ch := range chs {
		if ch != nil && (ch.readHead && (i > 0 && S != S0 || i == 0 && !same) || ch.declared && !same) {
			valid[i] = false
			if ch.readHead {
				pgStaleCount("(head)")
			} else {
				pgStaleCount("(declared)")
			}
		}
	}
	if !same {
		if err := base.revalidate(chs, valid); err != nil {
			failAll(err)
			return
		}
	}
	// the fns the pre-run cannot vouch for run again, side by side, on the
	// state under the lock (not those handed back already)
	var again []int
	for i, ch := range chs {
		select {
		case <-dones[i]:
			continue
		default:
		}
		if !valid[i] && ch != nil && ch.needPart < 0 {
			again = append(again, i)
		}
	}
	if len(again) > 0 {
		pgTrips.preStale.Add(int64(len(again)))
		side(again)
		if base.berr != nil {
			failAll(base.berr)
			return
		}
	}
	if !assemble() {
		return
	}
	_, deltaKeys, err = base.commit()
	if err != nil {
		failCommit(err)
		return
	}
	pgLockHold.add(time.Since(tGrant))
	committed(deltaKeys)
	return rest, wrote, len(ok)
}

// acquireGroup: a group with a priority fn (a lease renew) takes a
// connection of the priority pool, or one of the normal pool when that has
// room and the priority pool has none. Nearly every group of a volume
// whose mounts hold leases carries a renew, so with the priority pool alone
// (SFS_PG_HICONNS, 4) those groups queued for its connections while the
// normal pool sat idle.
func (k *pgKV) acquireGroup(ctx context.Context, hi bool) (*pgxpool.Conn, error) {
	if hi && !hasRoom(k.hi) && hasRoom(k.pool) {
		return k.pool.Acquire(ctx)
	}
	return k.acquire(ctx, hi)
}

// hasRoom: an Acquire of p would not wait (a connection is idle or may be opened).
func hasRoom(p *pgxpool.Pool) bool {
	st := p.Stat()
	return st.IdleConns() > 0 || st.TotalConns() < st.MaxConns()
}

func runChild(fn func(Tx) (any, error), ch *pgsTx) (res any, err error, pv any) {
	defer func() {
		if r := recover(); r != nil {
			if pe, ok := r.(*pgErr); ok {
				err = pe
				return
			}
			pv = r
		}
	}()
	res, err = fn(ch)
	return
}

type pgsGroup struct {
	parts []int
	prev  map[int]int64
	S     int64
}

func (g *pgsGroup) has(p int) bool {
	for _, x := range g.parts {
		if x == p {
			return true
		}
	}
	return false
}

// head of partition p as fn idx sees it: the previous group, then this
// group's fns before it.
func (g *pgsGroup) head(p, idx int) []byte {
	b := make([]byte, stampLen)
	if idx == 0 {
		binary.BigEndian.PutUint64(b, uint64(g.prev[p]))
		binary.BigEndian.PutUint16(b[8:], 0xffff)
		return b
	}
	binary.BigEndian.PutUint64(b, uint64(g.S))
	binary.BigEndian.PutUint16(b[8:], uint16(idx-1))
	return b
}

// headFut: a head read before the group's transaction is open.
type headFut struct {
	c *pgsTx
	p int
	r *pgRead
}

func (f headFut) Get() ([]byte, error) {
	if err := f.c.base.resolve(f.r); err != nil {
		return nil, err
	}
	return f.c.g.head(f.p, f.c.idx), nil
}

// revalidate reads again, in one round trip under the lock, every store
// read the pre-run fns made, and clears valid[i] for a fn whose read came
// back different (or never came back).
func (t *pgTx) revalidate(chs []*pgsTx, valid []bool) error {
	type pair struct {
		i       int
		was, is *pgRead
	}
	var ps []pair
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, ch := range chs {
		if ch == nil || !valid[i] {
			continue
		}
		for _, r := range ch.sreads {
			if !r.done || r.err != nil || r.kind == 'c' || r.kind == 'h' {
				valid[i] = false
				break
			}
			x := &pgRead{kind: r.kind, key: r.key, end: r.end, limit: r.limit, rev: r.rev, local: r.local, ov: r.ov, cl: r.cl, logRange: r.logRange}
			ps = append(ps, pair{i, r, x})
			t.pend = append(t.pend, x)
		}
	}
	if len(t.pend) == 0 {
		return nil
	}
	if err := t.flushLocked(nil); err != nil {
		return err
	}
	for _, p := range ps {
		if !valid[p.i] {
			continue
		}
		var same bool
		switch {
		case p.was.sign:
			same = (leInt(p.was.val) > 0) == (leInt(p.is.val) > 0)
		case p.was.kind == 'r':
			same = len(p.was.rawKVs) == len(p.is.rawKVs)
			for j := 0; same && j < len(p.was.rawKVs); j++ {
				same = bytes.Equal(p.was.rawKVs[j].Key, p.is.rawKVs[j].Key) && bytes.Equal(p.was.rawKVs[j].Value, p.is.rawKVs[j].Value)
			}
		default:
			same = bytes.Equal(p.was.raw, p.is.raw)
		}
		if !same {
			valid[p.i] = false
			pgStaleTag(p.was.key)
		}
	}
	return nil
}

// pgStaleTags: the key kinds whose re-read under the lock differed from the
// pre-run's (stats: what makes pre-runs fail).
var pgStaleTags sync.Map // tag -> *atomic.Int64

func pgStaleTag(key []byte) { pgStaleCount(keyTag(key)) }

func pgStaleCount(t string) {
	v, _ := pgStaleTags.LoadOrStore(t, new(atomic.Int64))
	v.(*atomic.Int64).Add(1)
}

func pgStaleTagsOut() map[string]int64 {
	out := map[string]int64{}
	pgStaleTags.Range(func(k, v any) bool { out[k.(string)] = v.(*atomic.Int64).Load(); return true })
	return out
}

// ---------------- the per-fn write layer ----------------

type gop struct {
	kind     byte // s set, c clear, r clearrange, a atomic, k vskey, v vsval
	key, end []byte
	val      []byte
	d        pgDelta
	off      int
}

type pgsTx struct {
	base     *pgTx
	g        *pgsGroup
	idx      int
	mu       sync.Mutex
	w        map[string]*ovl
	cleared  [][2][]byte
	ops      []gop
	usedVS   bool
	needPart int

	// track: the fn runs alongside the group's other fns (runGroup); what it
	// read from outside its own layer is kept to check it against the
	// writes of the fns accepted before it
	track bool
	rk    [][]byte    // keys read
	rr    [][2][]byte // ranges read

	// pre-run (before the lock): the store reads it made, whether it read
	// head, whether it declared a conflict it did not read
	sreads   []*pgRead
	readHead bool
	declared bool
}

type childRun struct {
	res any
	err error
	pv  any
}

// read records a key this fn's answer depends on.
func (c *pgsTx) read(key []byte) {
	if c.track {
		c.mu.Lock()
		c.rk = append(c.rk, append([]byte(nil), key...))
		c.mu.Unlock()
	}
}

func (c *pgsTx) readRange(b, e []byte) {
	if c.track {
		c.mu.Lock()
		c.rr = append(c.rr, [2][]byte{append([]byte(nil), b...), append([]byte(nil), e...)})
		c.mu.Unlock()
	}
}

// groupWrites: the keys and ranges the accepted fns of a group wrote.
type groupWrites struct {
	keys     map[string]bool
	sorted   []string // keys; sorted when a range read is checked
	unsorted bool
	ranges   [][2][]byte
}

func (w *groupWrites) addKey(k string) {
	if w.keys[k] {
		return
	}
	w.keys[k] = true
	w.sorted = append(w.sorted, k)
	w.unsorted = true
}

func (w *groupWrites) add(c *pgsTx, st []byte) {
	if w.keys == nil {
		w.keys = map[string]bool{}
	}
	for _, o := range c.ops {
		switch o.kind {
		case 'r':
			w.ranges = append(w.ranges, [2][]byte{o.key, o.end})
		case 'k':
			k := append([]byte(nil), o.key...)
			copy(k[o.off:o.off+stampLen], st)
			w.addKey(string(k))
		default: // s c a v
			w.addKey(string(o.key))
		}
	}
}

// stale: c read something an accepted fn wrote (its answer may differ
// from the one it would give after them).
func (w *groupWrites) stale(c *pgsTx) bool {
	if w.keys == nil {
		return false
	}
	for _, k := range c.rk {
		if w.keys[string(k)] || inRanges(k, w.ranges) {
			return true
		}
	}
	for _, r := range c.rr {
		for _, x := range w.ranges {
			if bytes.Compare(x[0], r[1]) < 0 && bytes.Compare(x[1], r[0]) > 0 {
				return true
			}
		}
		if w.unsorted {
			sort.Strings(w.sorted)
			w.unsorted = false
		}
		if i := sort.SearchStrings(w.sorted, string(r[0])); i < len(w.sorted) && w.sorted[i] < string(r[1]) {
			return true
		}
	}
	return false
}

func (c *pgsTx) guard(key []byte) {
	if p := partOf(key); p >= 0 && !c.g.has(p) {
		c.needPart = p
		panic(&pgErr{err: fmt.Errorf("partition %d not locked", p), code: "part", retry: true, probe: p})
	}
}

func inRanges(key []byte, rs [][2][]byte) bool {
	for _, r := range rs {
		if bytes.Compare(key, r[0]) >= 0 && bytes.Compare(key, r[1]) < 0 {
			return true
		}
	}
	return false
}

// lookup: the entry for key from this fn's layer, else the group's; cl = cleared.
func (c *pgsTx) lookup(key []byte) (o *ovl, cl bool) {
	if o := c.w[string(key)]; o != nil {
		return o, false
	}
	if inRanges(key, c.cleared) {
		return nil, true
	}
	b := c.base
	b.mu.Lock()
	defer b.mu.Unlock()
	if o := b.w[string(key)]; o != nil {
		cp := *o
		cp.deltas = append([]pgDelta(nil), o.deltas...)
		return &cp, false
	}
	return nil, inRanges(key, b.cleared)
}

func (c *pgsTx) get(key []byte) Future {
	txStats.reads.Add(1)
	c.guard(key)
	cls := classOf(key)
	if cls.head {
		c.mu.Lock()
		c.readHead = true
		c.mu.Unlock()
		p, b := partOf(key), c.base
		b.mu.Lock()
		if !b.began {
			// the heads and the stamp come with the group's first round
			// trip (runGroup gstart)
			r := &pgRead{kind: 'H', key: append([]byte(nil), key...)}
			b.pend = append(b.pend, r)
			b.mu.Unlock()
			return headFut{c, p, r}
		}
		b.mu.Unlock()
		return doneFut{c.g.head(p, c.idx)}
	}
	c.mu.Lock()
	own := c.w[string(key)]
	ownDecides := own != nil && own.base != 0
	o, cl := c.lookup(key)
	c.mu.Unlock()
	if !ownDecides {
		c.read(key) // not decided by this fn's own write
	}
	if o != nil {
		switch o.base {
		case 1:
			return doneFut{append([]byte(nil), o.val...)}
		case 2:
			return doneFut{nil}
		}
	} else if cl {
		return doneFut{nil}
	}
	r := &pgRead{kind: 'g', key: append([]byte(nil), key...)}
	if cls.delta {
		r.kind = 'd'
		if o != nil {
			r.local = append([]pgDelta(nil), o.deltas...)
		}
	}
	c.mu.Lock()
	c.sreads = append(c.sreads, r)
	c.mu.Unlock()
	c.base.mu.Lock()
	c.base.pend = append(c.base.pend, r)
	c.base.mu.Unlock()
	return pgFut{c.base, r}
}

// positive reads a counter whose reader only tests > 0 (1 or 0): a
// pre-run is checked against that, not the count, so another group's grant
// or release does not send it back under the lock.
func (c *pgsTx) positive(key []byte) int64 {
	f := c.get(key)
	if pf, ok := f.(pgFut); ok {
		c.base.mu.Lock()
		pf.r.sign = true
		c.base.mu.Unlock()
	}
	if leInt(must(f)) > 0 {
		return 1
	}
	return 0
}

// snapPositive: SnapGet of a counter whose caller only tests > 0; the count
// itself on every store but Postgres groups (pgsTx.positive).
func snapPositive(tx Tx, key []byte) int64 {
	in := tx
	if c, ok := tx.(*cacheTx); ok {
		in = c.Tx
	}
	if p, ok := in.(*pgsTx); ok {
		return p.positive(key)
	}
	return leInt(must(tx.SnapGet(key)))
}

func (c *pgsTx) Get(k []byte) Future     { return c.get(k) }
func (c *pgsTx) SnapGet(k []byte) Future { return c.get(k) }

func (c *pgsTx) rangeRead(b, e []byte, limit int, rev bool) RangeFuture {
	c.guard(b)
	c.readRange(b, e)
	r := &pgRead{kind: 'r', key: append([]byte(nil), b...), end: append([]byte(nil), e...), limit: limit, rev: rev}
	m := map[string]ovl{}
	c.mu.Lock()
	base := c.base
	base.mu.Lock()
	for k, o := range base.w {
		if k >= string(b) && k < string(e) && !inRanges([]byte(k), c.cleared) {
			m[k] = ovl{base: o.base, val: o.val, deltas: append([]pgDelta(nil), o.deltas...)}
		}
	}
	for _, x := range base.cleared {
		if bytes.Compare(x[0], e) < 0 && bytes.Compare(x[1], b) > 0 {
			r.cl = append(r.cl, x)
		}
	}
	for k, o := range c.w {
		if k >= string(b) && k < string(e) {
			m[k] = ovl{base: o.base, val: o.val, deltas: append([]pgDelta(nil), o.deltas...)}
		}
	}
	for _, x := range c.cleared {
		if bytes.Compare(x[0], e) < 0 && bytes.Compare(x[1], b) > 0 {
			r.cl = append(r.cl, x)
		}
	}
	for k, o := range m {
		r.ov = append(r.ov, ovlAt{k, o})
	}
	base.pend = append(base.pend, r)
	base.mu.Unlock()
	c.sreads = append(c.sreads, r)
	c.mu.Unlock()
	pgRangeTag(b)
	return pgRangeFut{base, r}
}

func (c *pgsTx) GetRange(b, e []byte, l int) RangeFuture     { return c.rangeRead(b, e, l, false) }
func (c *pgsTx) GetRangeRev(b, e []byte, l int) RangeFuture  { return c.rangeRead(b, e, l, true) }
func (c *pgsTx) SnapGetRange(b, e []byte, l int) RangeFuture { return c.rangeRead(b, e, l, false) }

// conflicts: the volume lock serializes groups; inside a group they are
// checked like reads
func (c *pgsTx) AddReadConflictKey(k []byte) {
	c.guard(k)
	c.read(k)
	if !c.readFromStore(k, cat(k, []byte{0x00})) {
		c.declare()
	}
}

func (c *pgsTx) AddReadConflictRange(b, e []byte) {
	c.guard(b)
	c.readRange(b, e)
	if !c.readFromStore(b, e) {
		c.declare()
	}
}

// readFromStore: every key of [b, e) is answered by a store read this fn
// made (a point read of b, or a range read whose answer covers it), which
// a pre-run re-reads under the lock; then a conflict declared on it needs
// nothing more. Otherwise the declared conflict holds the fn's result only
// while the head does not move.
func (c *pgsTx) readFromStore(b, e []byte) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.base.mu.Lock()
	defer c.base.mu.Unlock()
	point := bytes.Equal(e, cat(b, []byte{0x00}))
	for _, r := range c.sreads {
		if !r.done || r.err != nil {
			continue
		}
		switch r.kind {
		case 'g', 'd':
			if point && bytes.Equal(r.key, b) {
				return true
			}
		case 'r':
			if bytes.Compare(r.key, b) > 0 || bytes.Compare(e, r.end) > 0 {
				continue
			}
			// a range cut by its limit answers only up to its last row
			if r.limit > 0 && len(r.rawKVs) >= r.limit {
				if r.rev || len(r.rawKVs) == 0 || bytes.Compare(e, cat(r.rawKVs[len(r.rawKVs)-1].Key, []byte{0x00})) > 0 {
					continue
				}
			}
			return true
		}
	}
	return false
}

func (c *pgsTx) declare() {
	c.mu.Lock()
	c.declared = true
	c.mu.Unlock()
}

func (c *pgsTx) Set(k, v []byte) {
	c.guard(k)
	txStats.writes.Add(1)
	noteMut(k, len(k)+len(v))
	c.mu.Lock()
	defer c.mu.Unlock()
	val := append([]byte{}, v...)
	c.w[string(k)] = &ovl{base: 1, val: val}
	c.ops = append(c.ops, gop{kind: 's', key: append([]byte(nil), k...), val: val})
}

func (c *pgsTx) Clear(k []byte) {
	c.guard(k)
	txStats.writes.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.w[string(k)] = &ovl{base: 2}
	c.ops = append(c.ops, gop{kind: 'c', key: append([]byte(nil), k...)})
}

func (c *pgsTx) ClearRange(b, e []byte) {
	c.guard(b)
	c.mu.Lock()
	defer c.mu.Unlock()
	for k := range c.w {
		if k >= string(b) && k < string(e) {
			delete(c.w, k)
		}
	}
	r := [2][]byte{append([]byte(nil), b...), append([]byte(nil), e...)}
	c.cleared = append(c.cleared, r)
	c.ops = append(c.ops, gop{kind: 'r', key: r[0], end: r[1]})
}

func (c *pgsTx) atomic(k []byte, x pgDelta) {
	c.guard(k)
	c.mu.Lock()
	defer c.mu.Unlock()
	o := c.w[string(k)]
	if o == nil {
		if inRanges(k, c.cleared) {
			o = &ovl{base: 2}
		} else if bo, cl := c.lookup(k); bo != nil {
			o = bo // a copy
		} else if cl {
			o = &ovl{base: 2}
		} else {
			o = &ovl{}
		}
		c.w[string(k)] = o
	}
	switch o.base {
	case 0:
		o.deltas = append(o.deltas, x)
	case 1:
		o.val = fold(o.val, []pgDelta{x})
	case 2:
		o.base, o.val = 1, fold(nil, []pgDelta{x})
	}
	c.ops = append(c.ops, gop{kind: 'a', key: append([]byte(nil), k...), d: x})
}

func (c *pgsTx) Add(k []byte, d int64) { noteMut(k, len(k)+8); c.atomic(k, pgDelta{0, d}) }
func (c *pgsTx) Max(k []byte, v int64) { noteMut(k, len(k)+8); c.atomic(k, pgDelta{1, v}) }

func (c *pgsTx) SetVersionstampedKey(key []byte, off int, val []byte) {
	c.guard(key)
	txStats.writes.Add(1)
	noteMut(key, len(key)+len(val))
	c.mu.Lock()
	defer c.mu.Unlock()
	c.usedVS = true
	c.ops = append(c.ops, gop{kind: 'k', key: append([]byte(nil), key...), val: append([]byte{}, val...), off: off})
}

func (c *pgsTx) SetVersionstampedValue(key []byte, val []byte, off int) {
	c.guard(key)
	txStats.writes.Add(1)
	noteMut(key, len(key)+len(val))
	c.mu.Lock()
	defer c.mu.Unlock()
	c.usedVS = true
	if classOf(key).head {
		return // the head row is set by the group
	}
	c.ops = append(c.ops, gop{kind: 'v', key: append([]byte(nil), key...), val: append([]byte{}, val...), off: off})
}

// mergeInto replays this fn's writes onto the group's layer, with its stamp
// written into versionstamped keys and values. It returns their bytes.
func (c *pgsTx) mergeInto(b *pgTx, st []byte) (n int) {
	for _, o := range c.ops {
		n += len(o.key) + len(o.val)
		switch o.kind {
		case 's':
			b.Set(o.key, o.val)
		case 'c':
			b.Clear(o.key)
		case 'r':
			b.ClearRange(o.key, o.end)
		case 'a':
			b.atomic(o.key, o.d)
		case 'k':
			k := append([]byte(nil), o.key...)
			copy(k[o.off:o.off+stampLen], st)
			b.Set(k, o.val)
		case 'v':
			v := append([]byte(nil), o.val...)
			copy(v[o.off:o.off+stampLen], st)
			b.Set(o.key, v)
		}
	}
	return n
}
