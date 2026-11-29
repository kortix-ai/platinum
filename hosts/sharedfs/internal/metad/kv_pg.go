package metad

// PostgreSQL backend (the default; FoundationDB is the optional other
// backend behind the same KV interface). arg = a pgx DSN.
//
// It lives in the control plane's Postgres, isolated from it:
//
//   - its own schema (search_path "sharedfs" unless the DSN sets one); the
//     tables and sequences come from the control plane's versioned
//     migrations, never from this process (openPgKV only checks them);
//   - its own capped pools (SFS_PG_CONNS, default 16, plus SFS_PG_HICONNS,
//     default 4, per metad process);
//   - its own advisory locks: the two-key form with class pgLockClass. The
//     control plane takes only single-key locks (hashtext of a string) plus
//     one two-key lock whose class is a hashtext, so the two spaces do not
//     meet.
//
// How the KV contract maps onto Postgres:
//
//   - Transactions run SERIALIZABLE (SSI). Serialization failures (40001) and
//     deadlocks (40P01) re-run fn, as FDB's retry loop does on not_committed.
//     Writes are buffered in the transaction (read-your-writes overlay) and
//     sent with COMMIT in one pipelined batch; reads are futures that are sent
//     together, one round trip per batch of futures.
//   - Snapshot reads (SnapGet, SnapGetRange) are ordinary reads: SSI has no
//     read without conflict tracking. Stricter than FDB (more aborts), never
//     weaker. AddReadConflict* reads the key/range.
//   - Versionstamps: the transaction's xid8 (8 bytes big-endian + 2 zero
//     bytes), assigned at the commit batch (every write is buffered, so after
//     the snapshot). Every transaction that read or overwrote another's write
//     has a larger xid. A snapshot exposes log rows only below its xmin, so a
//     reader never sees a stamp before a smaller one that is still in flight.
//   - ("head") is virtual: reads return the snapshot's xmin-1; the blind
//     versionstamped write every mutation makes to it is dropped (a real row
//     would be a write-write conflict between every pair of mutations).
//   - Atomic Add / Max (no conflict in FDB) become insert-only delta rows in
//     kvd, folded on read; Set / Clear of the key delete the deltas they see.
//     A background compaction folds keys with many deltas.
//   - Watch: one poller per process, every SFS_PG_POLL (5 ms) and right after
//     each local commit.
//   - Priority (UpdateHi / ReadHi): a separate connection pool.

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"math/rand"
	"os"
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

// pgErr is a store error; retry = SSI conflict / deadlock (re-run fn);
// unknown = the commit's outcome is unknown (connection lost or timed out
// during COMMIT).
type pgErr struct {
	err     error
	code    string
	retry   bool
	unknown bool
	probe   int // pgs: the partition a probe or a guard found
}

func (e *pgErr) Error() string { return "pg: " + e.err.Error() }
func (e *pgErr) Unwrap() error { return e.err }

func wrapPg(err error, inCommit bool) *pgErr {
	if err == nil {
		return nil
	}
	var pe *pgErr
	if errors.As(err, &pe) {
		return pe
	}
	var ge *pgconn.PgError
	if errors.As(err, &ge) {
		switch ge.Code {
		case "40001", "40P01":
			return &pgErr{err: err, code: ge.Code, retry: true}
		case "57014": // statement cancelled (timeout)
			return &pgErr{err: err, code: ge.Code, unknown: inCommit, retry: !inCommit}
		}
		return &pgErr{err: err, code: ge.Code}
	}
	// connection-level error or context deadline
	return &pgErr{err: err, code: "conn", unknown: inCommit, retry: !inCommit}
}

func pgCodeNum(c string) int {
	switch c {
	case "40001":
		return 40001
	case "40P01":
		return 40901
	case "conn":
		return 8000
	}
	n, _ := strconv.Atoi(c)
	return n
}

var pgPoll = func() time.Duration {
	if d, err := time.ParseDuration(os.Getenv("SFS_PG_POLL")); err == nil && d > 0 {
		return d
	}
	// Every metad process polls; the default keeps two or three processes
	// to a few hundred cheap reads a second against a shared database.
	return 5 * time.Millisecond
}()

const pgReadSer = "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY"

var pgReadIso = func() string {
	if os.Getenv("SFS_PG_READ") == "rr" || pgGroup {
		return "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
	}
	return pgReadSer
}()

func pgEnvInt(n string, d int) int {
	if v, err := strconv.Atoi(os.Getenv(n)); err == nil && v > 0 {
		return v
	}
	return d
}

// pgStats: the backend's own counters, in /stats under "txn.errors" (codes)
// and here.
var pgStats struct {
	serFail, deadlock, unknown, compactions, polls, multiPart atomic.Int64
	// the watch (watches below): keys read by polls, polls that read every
	// bell, bell notifications sent with commits and received
	watchKeys, watchFull, notifySent, notifyGot atomic.Int64
}

// PgStats is "pg" in /stats (a Postgres store only). lock_wait is the
// partition lock's queue, where Postgres saturated first under load
// (docs/internal/sharedfs-scaling.md); unknown counts commits whose outcome
// was lost with the connection.
func PgStats() map[string]any {
	return map[string]any{"ser_fail": pgStats.serFail.Load(), "deadlock": pgStats.deadlock.Load(),
		"unknown": pgStats.unknown.Load(), "compactions": pgStats.compactions.Load(), "polls": pgStats.polls.Load(),
		"watch_keys": pgStats.watchKeys.Load(), "watch_full": pgStats.watchFull.Load(),
		"notify_sent": pgStats.notifySent.Load(), "notify_got": pgStats.notifyGot.Load(), "watch_live": pgWatchLive.Load(),
		"lock_wait": pgLockWait.pcts(), "prerun": pgPreRun.pcts(), "prerun_stale_tags": pgStaleTagsOut(), "group_fns": pgsGroupSize.pcts(), "lock_hold": pgLockHold.pcts(), "group_deferred": pgTrips.deferred.Load(),
		"prerun_trips": pgTrips.pre.Load(), "prerun_ok": pgTrips.preOK.Load(), "prerun_stale": pgTrips.preStale.Load(), "prerun_same_head": pgTrips.preSame.Load(),
		"read_trips": pgTrips.read.Load(), "lock_trips": pgTrips.start.Load(), "commit_trips": pgTrips.commit.Load(),
		"groups": pgTrips.groups.Load(), "group_fast": pgTrips.fast.Load(), "group_fast_miss": pgTrips.fastMiss.Load()}
}

const pgSchema = `
CREATE TABLE IF NOT EXISTS kv (k bytea PRIMARY KEY, v bytea NOT NULL);
CREATE TABLE IF NOT EXISTS kvd (k bytea NOT NULL, id bigserial, op smallint NOT NULL, d bigint NOT NULL, PRIMARY KEY (k, id));
`

func init() {
	prevPanic := kvRetryPanic
	kvRetryPanic = func(p any) bool {
		if _, ok := p.(*pgErr); ok {
			return true
		}
		return prevPanic(p)
	}
	prevRetryable := storeRetryable
	storeRetryable = func(err error) bool {
		var pe *pgErr
		if errors.As(err, &pe) {
			return pe.retry || pe.unknown
		}
		return prevRetryable(err)
	}
	RegisterKV("pg", openPgKV)
}

type pgKV struct {
	pool, hi *pgxpool.Pool
	w        *pgWatcher
	compactQ chan string
	dcount   sync.Map // delta key -> *atomic.Int64 (deltas written since last compaction)
	combs    sync.Map // group mode: partition -> *pgsComb (kv_pgs.go)
}

// pgLockClass is the first key of every advisory lock this backend takes
// (the second is a volume partition, 0..pgParts-1).
const pgLockClass = "7600"

// pgSchemaName is the schema the tables live in when the DSN sets no
// search_path.
const pgSchemaName = "sharedfs"

func openPgKV(dsn string) (KV, error) {
	if dsn == "" {
		return nil, errors.New("pg: a DSN is required (-cluster)")
	}
	ctx := context.Background()
	mk := func(n int) (*pgxpool.Pool, error) {
		cfg, err := pgxpool.ParseConfig(dsn)
		if err != nil {
			return nil, err
		}
		pgConnParams(cfg.ConnConfig)
		cfg.MaxConns = int32(n)
		cfg.MinConns = int32(n / 4)
		return pgxpool.NewWithConfig(ctx, cfg)
	}
	pool, err := mk(pgEnvInt("SFS_PG_CONNS", 16))
	if err != nil {
		return nil, err
	}
	hi, err := mk(pgEnvInt("SFS_PG_HICONNS", 4))
	if err != nil {
		pool.Close()
		return nil, err
	}
	if os.Getenv("SFS_PG_CREATE") == "1" { // tests against a scratch database
		err = PgCreateSchema(ctx, pool)
	} else {
		err = pgCheckSchema(ctx, pool)
	}
	if err == nil {
		err = pgCheckMode(ctx, pool)
	}
	if err != nil {
		pool.Close()
		hi.Close()
		return nil, err
	}
	go pgStatsLogger()
	wcfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		pool.Close()
		hi.Close()
		return nil, err
	}
	pgConnParams(wcfg)
	k := &pgKV{pool: pool, hi: hi, compactQ: make(chan string, 4096)}
	k.w = newPgWatcher(k, wcfg)
	go k.compactor()
	return k, nil
}

// pgConnParams: the session settings of every connection metad opens.
func pgConnParams(c *pgx.ConnConfig) {
	if _, ok := c.RuntimeParams["search_path"]; !ok {
		c.RuntimeParams["search_path"] = pgSchemaName
	}
	if c.RuntimeParams["application_name"] == "" {
		c.RuntimeParams["application_name"] = "sharedfs-metad"
	}
}

// pgCheckSchema fails unless the migrated tables and sequences are there.
func pgCheckSchema(ctx context.Context, pool *pgxpool.Pool) error {
	var missing []string
	for _, rel := range append([]string{"kv", "kvd", "sfs_heads", "sfs_stamp_g"}, fmt.Sprintf("sfs_stamp_%d", pgParts-1)) {
		var ok bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, rel).Scan(&ok); err != nil {
			return err
		}
		if !ok {
			missing = append(missing, rel)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("pg: %v missing from the search path: apply the control plane migrations (bun run db:migrate)", missing)
	}
	return nil
}

// pgModeKey: the stamp mode the store is written in. Outside the tuple key
// space (tuples start 0x02), so no volume or partition owns it.
var pgModeKey = []byte("\x01sfs-stamp-mode")

// pgCheckMode refuses to serve a store written in another stamp mode. The
// modes take stamps from different counters (xid8 vs sfs_stamp_g) and
// isolate differently (SERIALIZABLE vs the partition lock), so a switch
// would order new log entries below old ones and let a group-mode and an
// xid-mode metad commit conflicting writes side by side. A store with data
// but no record predates the record; its mode is inferred (pgStoreMode).
// An xid store converts to group with `sharedfs metad-stamp` (kv_pgstamp.go).
func pgCheckMode(ctx context.Context, pool *pgxpool.Pool) error {
	mode := pgStampMode
	switch mode {
	case "":
		mode = "group"
	case "group", "commit", "xid":
	default:
		return fmt.Errorf("pg: SFS_PG_STAMP=%q: want group, commit or xid", mode)
	}
	for {
		have, recorded, err := pgStoreMode(ctx, pool)
		if err != nil {
			return err
		}
		if recorded {
			if have != mode {
				return fmt.Errorf("pg: this store is written in stamp mode %q; start metad with SFS_PG_STAMP=%s (this process: %q)", have, have, mode)
			}
			return nil
		}
		rec := mode
		if have != "" {
			rec = have
		}
		if _, err := pool.Exec(ctx, `INSERT INTO kv(k, v) VALUES ($1, $2) ON CONFLICT (k) DO NOTHING`, pgModeKey, []byte(rec)); err != nil {
			return err
		}
	}
}

// PgCreateSchema creates what the control plane's migration creates, in
// the connection's search path. Tests only: deployments migrate.
func PgCreateSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if _, err := pool.Exec(ctx, pgSchema); err != nil {
		return err
	}
	if _, err := pool.Exec(ctx, `CREATE SEQUENCE IF NOT EXISTS sfs_stamp_g START 1000; SELECT setval('sfs_stamp_g', greatest(nextval('sfs_stamp_g'), 1000000000))`); err != nil {
		return err
	}
	if _, err := pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS sfs_heads (p int PRIMARY KEY, s bigint NOT NULL); INSERT INTO sfs_heads SELECT g, 0 FROM generate_series(0, 63) g ON CONFLICT DO NOTHING`); err != nil {
		return err
	}
	for p := 0; p < pgParts; p++ { // per partition: the last stamp committed in it (head); last_value is a used value
		if _, err := pool.Exec(ctx, fmt.Sprintf(`CREATE SEQUENCE IF NOT EXISTS sfs_stamp_%d START 1000; SELECT nextval('sfs_stamp_%d')`, p, p)); err != nil {
			return err
		}
	}
	return nil
}

func (k *pgKV) Close() { k.w.close(); k.pool.Close(); k.hi.Close() }

// ---------------- key classes ----------------

var deltaTags = map[string]bool{"stat": true, "nleases": true, "lexp": true, "rqbell": true, "ialloc": true, "qa": true, "opdone": true, "lkn": true} // qa: quota.go; opdone: TrimOps; lkn: locks.go

// bell: a recall doorbell (lease.go rqbell), the key every client session's
// recall watcher watches; a commit that writes one notifies the watchers.
type keyClass struct{ delta, head, log, bell bool }

var kcMu sync.RWMutex
var kcByRaw = map[string]keyClass{}

func classOf(key []byte) keyClass {
	// (prefix-trash, vol): the trash pending counter (Add)
	if n1 := tupEnd(key); n1 > 0 && key[0] == 0x02 && bytes.HasSuffix(key[:n1-1], []byte("-trash")) {
		return keyClass{delta: true}
	}
	raw := tagRaw(key)
	kcMu.RLock()
	c, ok := kcByRaw[string(raw)]
	kcMu.RUnlock()
	if ok {
		return c
	}
	t := keyTag(key)
	c = keyClass{delta: deltaTags[t], head: t == "head", log: len(t) > 4 && t[:4] == "log/", bell: t == "rqbell"}
	kcMu.Lock()
	kcByRaw[string(raw)] = c
	kcMu.Unlock()
	return c
}

// logStampOff: offset of the versionstamp in a log key (prefix, vol, "log", bucket, stamp...); -1 if not one.
func logStampOff(key []byte) int {
	off := 0
	for i := 0; i < 4; i++ {
		n := tupEnd(key[off:])
		if n <= 0 {
			return -1
		}
		off += n
	}
	if len(key) < off+8 {
		return -1
	}
	return off
}

func encStamp(x uint64) []byte {
	b := make([]byte, stampLen)
	binary.BigEndian.PutUint64(b, x)
	return b
}

// ---------------- deltas ----------------

type pgDelta struct {
	op int16 // 0 add, 1 max
	d  int64
}

func fold(base []byte, ds []pgDelta) []byte {
	if len(ds) == 0 {
		return base
	}
	have := base != nil
	v := leInt(base)
	for _, x := range ds {
		switch x.op {
		case 0:
			v += x.d
		case 1:
			if !have || x.d > v {
				v = x.d
			}
		}
		have = true
	}
	return leBytes(v)
}

// ---------------- transaction ----------------

// ovl: the transaction's own writes to one key. base: 0 = none (the store's
// value), 1 = set val, 2 = deleted. deltas: adds/maxes on top (only while
// base is 0; otherwise folded into val at once).
type ovl struct {
	base   int8
	val    []byte
	deltas []pgDelta
}

type vsOp struct {
	key, val []byte
	off      int
}

type pgRead struct {
	kind     byte // g get, d get with deltas, r range, h head, c conflict range, x key conflict
	key, end []byte
	limit    int
	rev      bool
	local    []pgDelta // own deltas when the read was issued (get)
	ov       []ovlAt   // own writes in range when the read was issued (range)
	cl       [][2][]byte
	done     bool
	val      []byte
	kvs      []KVPair
	err      error
	logRange bool
	// the store's answer before the read's own writes were applied (a
	// group's pre-run is checked against it under the lock): g/x val,
	// d the folded store value, r the rows
	raw    []byte
	rawKVs []KVPair
	sign   bool // the reader only tests value > 0 (snapPositive): a pre-run is checked on that
}

type ovlAt struct {
	k string
	o ovl
}

type pgTx struct {
	kv      *pgKV
	conn    *pgxpool.Conn
	ctx     context.Context
	ro      bool
	readIso string
	mu      sync.Mutex
	began   bool
	xmin    uint64
	pend    []*pgRead
	w       map[string]*ovl
	cleared [][2][]byte
	prerun  bool // a group's pre-run: its reads go out before the lock
	// fns running side by side on this transaction, and those of them
	// waiting on a read (resolve)
	active, waiting int
	wc              *sync.Cond
	vsk             []vsOp
	vsv             []vsOp
	usedVS          bool
	wrote           bool
	berr            error          // sticky error: the transaction is dead
	locked          bool           // holds the session-level shared stamp lock (commit order)
	prelock         []int          // partitions to lock at the snapshot (retry hint)
	parts           []int          // partitions locked at the snapshot
	heads           map[int]uint64 // their last stamps
	needPart        int            // a head read of a partition not locked: retry with it
	groupHead       int64          // pgs: set these partitions' head rows to groupHead at commit
	groupParts      []int
	// pgs: gstart opens the transaction in the first batch in place of
	// BEGIN (a group's BEGIN, heads and stamp ride its pre-run's first
	// reads); guard is sent at the head of the commit batch (the partition
	// lock and the check that the heads did not move, kv_pgs.go)
	gstart, guard func(b *pgx.Batch) func(br pgx.BatchResults) error
}

type pgFut struct {
	t *pgTx
	r *pgRead
}

func (f pgFut) Get() ([]byte, error) {
	if err := f.t.resolve(f.r); err != nil {
		return nil, err
	}
	return f.r.val, nil
}

type pgRangeFut struct {
	t *pgTx
	r *pgRead
}

func (f pgRangeFut) Get() ([]KVPair, error) {
	if err := f.t.resolve(f.r); err != nil {
		return nil, err
	}
	return f.r.kvs, nil
}

type doneFut struct{ v []byte }

func (f doneFut) Get() ([]byte, error) { return f.v, nil }

func (t *pgTx) inCleared(key []byte) bool {
	for _, r := range t.cleared {
		if bytes.Compare(key, r[0]) >= 0 && bytes.Compare(key, r[1]) < 0 {
			return true
		}
	}
	return false
}

func (t *pgTx) get(key []byte) Future {
	txStats.reads.Add(1)
	tagOf(key).gets.Add(1)
	t.mu.Lock()
	defer t.mu.Unlock()
	c := classOf(key)
	if c.head {
		r := &pgRead{kind: 'h', key: append([]byte(nil), key...)}
		t.pend = append(t.pend, r)
		return pgFut{t, r}
	}
	if o := t.w[string(key)]; o != nil {
		switch o.base {
		case 1:
			return doneFut{append([]byte(nil), o.val...)}
		case 2:
			return doneFut{nil}
		}
	} else if t.inCleared(key) {
		return doneFut{nil}
	}
	r := &pgRead{kind: 'g', key: append([]byte(nil), key...)}
	if c.delta {
		r.kind = 'd'
		if o := t.w[string(key)]; o != nil {
			r.local = append([]pgDelta(nil), o.deltas...)
		}
	}
	t.pend = append(t.pend, r)
	return pgFut{t, r}
}

func (t *pgTx) Get(key []byte) Future     { return t.get(key) }
func (t *pgTx) SnapGet(key []byte) Future { return t.get(key) }

func (t *pgTx) rangeRead(b, e []byte, limit int, rev bool) RangeFuture {
	t.mu.Lock()
	defer t.mu.Unlock()
	r := &pgRead{kind: 'r', key: append([]byte(nil), b...), end: append([]byte(nil), e...), limit: limit, rev: rev}
	r.logRange = classOf(b).log
	for k, o := range t.w {
		if k >= string(b) && k < string(e) {
			r.ov = append(r.ov, ovlAt{k, ovl{base: o.base, val: o.val, deltas: append([]pgDelta(nil), o.deltas...)}})
		}
	}
	for _, c := range t.cleared {
		if bytes.Compare(c[0], e) < 0 && bytes.Compare(c[1], b) > 0 {
			r.cl = append(r.cl, c)
		}
	}
	t.pend = append(t.pend, r)
	pgRangeTag(b)
	return pgRangeFut{t, r}
}

func pgRangeTag(b []byte) *tagCount {
	c := tagOf(b)
	c.rangeReads.Add(1)
	return c
}

func (t *pgTx) GetRange(b, e []byte, limit int) RangeFuture    { return t.rangeRead(b, e, limit, false) }
func (t *pgTx) GetRangeRev(b, e []byte, limit int) RangeFuture { return t.rangeRead(b, e, limit, true) }
func (t *pgTx) SnapGetRange(b, e []byte, limit int) RangeFuture {
	return t.rangeRead(b, e, limit, false)
}

func (t *pgTx) AddReadConflictKey(k []byte) {
	t.mu.Lock()
	t.pend = append(t.pend, &pgRead{kind: 'x', key: append([]byte(nil), k...)})
	t.mu.Unlock()
}

func (t *pgTx) AddReadConflictRange(b, e []byte) {
	t.mu.Lock()
	t.pend = append(t.pend, &pgRead{kind: 'c', key: append([]byte(nil), b...), end: append([]byte(nil), e...)})
	t.mu.Unlock()
}

func (t *pgTx) wcheck() {
	if t.ro {
		panic("write in read transaction")
	}
	t.wrote = true
}

func (t *pgTx) Set(k, v []byte) {
	txStats.writes.Add(1)
	txStats.writeBytes.Add(int64(len(k) + len(v)))
	noteMut(k, len(k)+len(v))
	t.mu.Lock()
	defer t.mu.Unlock()
	t.wcheck()
	t.w[string(k)] = &ovl{base: 1, val: append([]byte{}, v...)} // non-nil: empty is a value, not NULL
}

func (t *pgTx) Clear(k []byte) {
	txStats.writes.Add(1)
	noteMut(k, len(k))
	t.mu.Lock()
	defer t.mu.Unlock()
	t.wcheck()
	t.w[string(k)] = &ovl{base: 2}
}

func (t *pgTx) ClearRange(b, e []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.wcheck()
	for k := range t.w {
		if k >= string(b) && k < string(e) {
			delete(t.w, k)
		}
	}
	t.cleared = append(t.cleared, [2][]byte{append([]byte(nil), b...), append([]byte(nil), e...)})
}

func (t *pgTx) atomic(k []byte, x pgDelta) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.wcheck()
	o := t.w[string(k)]
	if o == nil {
		o = &ovl{}
		if t.inCleared(k) {
			o.base = 2
		}
		t.w[string(k)] = o
	}
	switch o.base {
	case 0:
		o.deltas = append(o.deltas, x)
	case 1:
		o.val = fold(o.val, []pgDelta{x})
	case 2:
		o.base, o.val = 1, fold(nil, []pgDelta{x})
	}
}

func (t *pgTx) Add(k []byte, d int64) {
	noteMut(k, len(k)+8)
	t.atomic(k, pgDelta{0, d})
}

func (t *pgTx) Max(k []byte, v int64) {
	txStats.writes.Add(1)
	noteMut(k, len(k)+8)
	t.atomic(k, pgDelta{1, v})
}

func (t *pgTx) SetVersionstampedKey(key []byte, off int, val []byte) {
	txStats.writes.Add(1)
	txStats.writeBytes.Add(int64(len(key) + len(val)))
	noteMut(key, len(key)+len(val))
	t.mu.Lock()
	defer t.mu.Unlock()
	t.wcheck()
	t.usedVS = true
	t.vsk = append(t.vsk, vsOp{append([]byte(nil), key...), append([]byte{}, val...), off})
}

func (t *pgTx) SetVersionstampedValue(key []byte, val []byte, off int) {
	txStats.writes.Add(1)
	txStats.writeBytes.Add(int64(len(key) + len(val)))
	noteMut(key, len(key)+len(val))
	t.mu.Lock()
	defer t.mu.Unlock()
	t.wcheck()
	t.usedVS = true
	if classOf(key).head {
		return // virtual
	}
	t.vsv = append(t.vsv, vsOp{append([]byte(nil), key...), append([]byte(nil), val...), off})
}

// pgWaveWait: the longest a group's fn waits for the others to reach a
// read before its own reads go out alone.
const pgWaveWait = 2 * time.Millisecond

// resolve sends every pending read (one round trip) if r is not done yet.
// While a group's fns run side by side (active > 1), a fn that needs a read
// waits until every running fn is waiting on one (or pgWaveWait), so their
// reads share the round trip: a group then costs about its longest chain of
// dependent reads in round trips, not the sum of every fn's chain.
func (t *pgTx) resolve(r *pgRead) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.active > 1 && !r.done {
		end := time.Now().Add(pgWaveWait)
		t.waiting++
		for !r.done && t.waiting < t.active && time.Now().Before(end) {
			tm := time.AfterFunc(time.Until(end), t.wake)
			t.wc.Wait()
			tm.Stop()
		}
		t.waiting--
	}
	if r.done {
		return r.err
	}
	err := t.flushLocked(nil)
	if t.wc != nil {
		t.wc.Broadcast()
	}
	if err != nil {
		return err
	}
	return r.err
}

func (t *pgTx) wake() {
	t.mu.Lock()
	t.wc.Broadcast()
	t.mu.Unlock()
}

// runSide runs fns[i] for each i in idx side by side on t, their reads
// batched (resolve), and waits for all of them.
func (t *pgTx) runSide(idx []int, run func(i int)) {
	t.mu.Lock()
	if t.wc == nil {
		t.wc = sync.NewCond(&t.mu)
	}
	t.active = len(idx)
	t.mu.Unlock()
	var wg sync.WaitGroup
	for _, i := range idx {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			defer func() {
				t.mu.Lock()
				t.active--
				t.wc.Broadcast()
				t.mu.Unlock()
			}()
			run(i)
		}(i)
	}
	wg.Wait()
}

const sqlXmin = `SELECT pg_snapshot_xmin(pg_current_snapshot())::text::bigint`

// flushLocked sends BEGIN (first time), all pending reads, then tail (the
// commit statements) in one batch. tail's results are read by readTail.
func (t *pgTx) flushLocked(tail func(b *pgx.Batch) func(br pgx.BatchResults) error) error {
	if t.berr != nil {
		return t.berr
	}
	pend := t.pend
	t.pend = nil
	if len(pend) == 0 && t.began && tail == nil {
		return nil
	}
	b := &pgx.Batch{}
	first := !t.began
	var readStart func(br pgx.BatchResults) error
	if first {
		if t.gstart != nil {
			readStart = t.gstart(b)
		} else if pgGroup {
			// heads are rows written by the groups: exact for the snapshot, no lock
			b.Queue(t.readIso)
			b.Queue(`SELECT array_agg(s ORDER BY p) FROM sfs_heads`)
			b.Queue(`SELECT 0`)
			t.parts = allParts
		} else if pgCommitOrder {
			// the snapshot is taken while no stamped commit of the volumes
			// it reads is in progress (they hold their partition's lock
			// exclusively), so it holds exactly the stamps <= last_value
			// of each. Own round trip: a statement before BEGIN in the same
			// pipeline would take the snapshot early.
			set := map[int]bool{}
			for _, p := range t.prelock {
				set[p] = true
			}
			for _, r := range pend {
				if p := partOf(r.key); p >= 0 {
					set[p] = true
				}
			}
			t.parts = t.parts[:0]
			for p := range set {
				t.parts = append(t.parts, p)
			}
			sort.Ints(t.parts)
			if len(t.parts) > 0 {
				t.locked = true
				t0 := time.Now()
				if _, err := t.conn.Exec(t.ctx, `SELECT pg_advisory_lock_shared(`+pgLockClass+`, p) FROM unnest($1::int4[]) p`, t.parts); err != nil {
					pe := wrapPg(err, false)
					t.berr = pe
					for _, r := range pend {
						r.done, r.err = true, pe
					}
					return pe
				}
				pgSnapWait.add(time.Since(t0))
			}
			b.Queue(t.readIso)
			b.Queue(headsSQL(t.parts))
			if len(t.parts) > 0 {
				b.Queue(`SELECT count(pg_advisory_unlock_shared(`+pgLockClass+`, p)) FROM unnest($1::int4[]) p`, t.parts)
			} else {
				b.Queue(`SELECT 0`)
			}
		} else {
			b.Queue(t.readIso)
			b.Queue(sqlXmin)
		}
	}
	// point reads go out as one statement: a readdir page or a group's
	// creates read hundreds of keys at once, and one statement per key cost
	// more than the reads themselves
	var gets [][]byte
	for _, r := range pend {
		if r.kind == 'g' || r.kind == 'x' {
			gets = append(gets, r.key)
		}
	}
	multi := len(gets) > 1
	if multi {
		b.Queue(`SELECT k, v FROM kv WHERE k = ANY($1::bytea[])`, gets)
	}
	for _, r := range pend {
		switch r.kind {
		case 'h', 'H':
			// answered from xmin / the group's start
		case 'g', 'x':
			if !multi {
				b.Queue(`SELECT v FROM kv WHERE k=$1`, r.key)
			}
		case 'd':
			b.Queue(`SELECT (SELECT v FROM kv WHERE k=$1), (SELECT array_agg(op ORDER BY id) FROM kvd WHERE k=$1), (SELECT array_agg(d ORDER BY id) FROM kvd WHERE k=$1)`, r.key)
		case 'c':
			b.Queue(`SELECT count(*) FROM kv WHERE k>=$1 AND k<$2`, r.key, r.end)
		case 'r':
			q := `SELECT k, v FROM kv WHERE k>=$1 AND k<$2 ORDER BY k`
			if r.rev {
				q += ` DESC`
			}
			var lim any
			if r.limit > 0 && len(r.ov) == 0 && len(r.cl) == 0 && !r.logRange {
				lim = int64(r.limit)
			}
			b.Queue(q+` LIMIT $3`, r.key, r.end, lim)
		}
	}
	var readTail func(br pgx.BatchResults) error
	if tail != nil {
		readTail = tail(b)
	}
	if tail == nil && t.prerun {
		pgTrips.pre.Add(1)
	} else if tail == nil {
		pgTrips.read.Add(1)
	} else {
		pgTrips.commit.Add(1)
	}
	br := t.conn.SendBatch(t.ctx, b)
	err := func() error {
		if first && readStart != nil {
			if err := readStart(br); err != nil {
				return err
			}
			t.began = true
		} else if first {
			if _, err := br.Exec(); err != nil {
				return err
			}
			var x int64
			if pgCommitOrder {
				var hs []int64
				if err := br.QueryRow().Scan(&hs); err != nil {
					return err
				}
				t.heads = map[int]uint64{}
				for i, p := range t.parts {
					t.heads[p] = uint64(hs[i])
				}
				if _, err := br.Exec(); err != nil {
					return err
				}
				t.locked = false
			} else if err := br.QueryRow().Scan(&x); err != nil {
				return err
			}
			t.xmin = uint64(x)
			t.began = true
		}
		if multi {
			rows, err := br.Query()
			if err != nil {
				return err
			}
			got := make(map[string][]byte, len(gets))
			for rows.Next() {
				var k, v []byte
				if err := rows.Scan(&k, &v); err != nil {
					rows.Close()
					return err
				}
				got[string(k)] = v
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			for _, r := range pend {
				if r.kind == 'g' || r.kind == 'x' {
					r.done, r.val = true, got[string(r.key)]
					r.raw = r.val
				}
			}
			pgTrips.multiGets.Add(int64(len(gets)))
		}
		for _, r := range pend {
			if multi && (r.kind == 'g' || r.kind == 'x') {
				continue
			}
			if err := t.readOne(br, r); err != nil {
				return err
			}
		}
		if readTail != nil {
			return readTail(br)
		}
		return nil
	}()
	cerr := br.Close()
	if err == nil {
		err = cerr
	}
	if err != nil {
		pe := wrapPg(err, tail != nil)
		if errors.Is(err, errHeadMoved) {
			// the guard failed: the batch stopped there, nothing committed
			pe = &pgErr{err: err, code: "head", retry: true}
		} else if errors.Is(err, errLockTime) {
			// lock_timeout at the head of the batch: nothing committed;
			// a deadline, as a group out of its time (groupUpdate)
			pe = &pgErr{err: err, code: "55P03", retry: true}
		}
		t.berr = pe
		for _, r := range pend {
			if !r.done {
				r.done, r.err = true, pe
			}
		}
		return pe
	}
	return nil
}

func (t *pgTx) readOne(br pgx.BatchResults, r *pgRead) error {
	r.done = true
	switch r.kind {
	case 'H':
		return nil // a group's head: answered by its start (kv_pgs.go headFut)
	case 'h':
		if pgCommitOrder {
			p := partOf(r.key)
			h, ok := t.heads[p]
			if !ok {
				t.needPart = p
				return &pgErr{err: fmt.Errorf("head of partition %d read without its snapshot lock", p), code: "part", retry: true}
			}
			r.val = encHead(h)
			return nil
		}
		r.val = encStamp(t.xmin - 1)
		return nil
	case 'g', 'x':
		var v []byte
		err := br.QueryRow().Scan(&v)
		if errors.Is(err, pgx.ErrNoRows) {
			err = nil
			v = nil
		}
		r.val, r.raw = v, v
		return err
	case 'd':
		var v []byte
		var ops []int16
		var ds []int64
		if err := br.QueryRow().Scan(&v, &ops, &ds); err != nil {
			return err
		}
		all := make([]pgDelta, 0, len(ops)+len(r.local))
		for i := range ops {
			all = append(all, pgDelta{ops[i], ds[i]})
		}
		r.raw = fold(v, all)
		all = append(all, r.local...)
		r.val = fold(v, all)
		return nil
	case 'c':
		var n int64
		return br.QueryRow().Scan(&n)
	case 'r':
		rows, err := br.Query()
		if err != nil {
			return err
		}
		var out []KVPair
		var nb int64
		for rows.Next() {
			var k, v []byte
			if err := rows.Scan(&k, &v); err != nil {
				rows.Close()
				return err
			}
			nb += int64(len(k) + len(v))
			out = append(out, KVPair{Key: k, Value: v})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		c := tagOf(r.key)
		c.rangeRows.Add(int64(len(out)))
		c.rangeBytes.Add(nb)
		r.rawKVs = append([]KVPair(nil), out...)
		r.kvs = t.mergeRange(r, out)
		return nil
	}
	return nil
}

// mergeRange applies the read's own-write snapshot and the log visibility
// rule (stamps >= xmin hidden) to the store's rows.
func (t *pgTx) mergeRange(r *pgRead, db []KVPair) []KVPair {
	if r.logRange && !pgCommitOrder {
		j := 0
		for _, kv := range db {
			if off := logStampOff(kv.Key); off >= 0 && binary.BigEndian.Uint64(kv.Key[off:off+8]) >= t.xmin {
				continue
			}
			db[j] = kv
			j++
		}
		db = db[:j]
	}
	if len(r.ov) == 0 && len(r.cl) == 0 {
		if r.limit > 0 && len(db) > r.limit {
			db = db[:r.limit]
		}
		return db
	}
	m := make(map[string][]byte, len(db))
	for _, kv := range db {
		in := false
		for _, c := range r.cl {
			if bytes.Compare(kv.Key, c[0]) >= 0 && bytes.Compare(kv.Key, c[1]) < 0 {
				in = true
				break
			}
		}
		if !in {
			m[string(kv.Key)] = kv.Value
		}
	}
	for _, x := range r.ov {
		switch x.o.base {
		case 1:
			m[x.k] = x.o.val
		case 2:
			delete(m, x.k)
		default:
			if len(x.o.deltas) > 0 {
				m[x.k] = fold(m[x.k], x.o.deltas)
			}
		}
	}
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	if r.rev {
		for i, j := 0, len(ks)-1; i < j; i, j = i+1, j-1 {
			ks[i], ks[j] = ks[j], ks[i]
		}
	}
	if r.limit > 0 && len(ks) > r.limit {
		ks = ks[:r.limit]
	}
	out := make([]KVPair, len(ks))
	for i, k := range ks {
		out[i] = KVPair{Key: []byte(k), Value: m[k]}
	}
	return out
}

// pgParts: volume partitions for commit-order stamps (one advisory lock
// and one sequence each). A volume's keys start with (prefix, vol).
const pgParts = 64

// sharedKeyspace: a keyspace of rows no volume owns, written blind (each
// write is the whole truth of its row): small-file blobs, and the S3 tier's
// recipe and catalog rows (fmt2kv.go). They take no partition lock: they
// carry no stamp, and a transaction that writes many of them (an upload
// batch) must not lock every partition.
func sharedKeyspace(first []byte) bool {
	for _, suf := range [][]byte{[]byte("-blob"), []byte("-f2r"), []byte("-f2c")} {
		if bytes.HasSuffix(first, suf) {
			return true
		}
	}
	return false
}

// fenceKeyspace: the S3 tier's state rows, trash recipe rows and sweep
// lease (fmt2kv.go, sweep.go), read and written together by the writers'
// claims and the sweep's tombstones. In group mode a transaction is
// isolated by its partition's lock, so all of them share one partition:
// one lock, whatever rows a batch touches.
func fenceKeyspace(first []byte) ([]byte, bool) {
	for _, suf := range [][]byte{[]byte("-f2g-lease"), []byte("-f2g"), []byte("-f2t")} {
		if bytes.HasSuffix(first, suf) {
			return first[:len(first)-len(suf)], true
		}
	}
	return nil, false
}

func partOf(key []byte) int {
	if len(key) == 0 || key[0] != 0x02 {
		return -1
	}
	n1 := tupEnd(key)
	if n1 <= 0 || sharedKeyspace(key[:n1-1]) {
		return -1
	}
	if base, ok := fenceKeyspace(key[:n1-1]); ok {
		// one partition for the prefix's fence rows: hash the prefix alone
		h := fnv.New32a()
		h.Write(base)
		h.Write([]byte("-f2fence"))
		return int(h.Sum32() % pgParts)
	}
	n2 := tupEnd(key[n1:])
	if n2 <= 0 {
		// a one-element key (e.g. the volume-id counter): global, its own partition
		h := fnv.New32a()
		h.Write(key[:n1])
		return int(h.Sum32() % pgParts)
	}
	h := fnv.New32a()
	if bytes.HasSuffix(key[:n1-1], []byte("-trash")) { // (prefix-trash, vol): the volume's partition
		h.Write(key[:n1-1-len("-trash")])
		h.Write([]byte{0})
		h.Write(key[n1 : n1+n2])
	} else {
		h.Write(key[:n1+n2])
	}
	return int(h.Sum32() % pgParts)
}

var allParts = func() []int {
	ps := make([]int, pgParts)
	for i := range ps {
		ps[i] = i
	}
	return ps
}()

// headsSQLExpr: the array of every partition's last stamp.
func headsSQLExpr() string { return "(" + headsSQL(allParts)[len("SELECT "):] + ")" }

func headsSQL(parts []int) string {
	if len(parts) == 0 {
		return `SELECT ARRAY[]::bigint[]`
	}
	q := `SELECT ARRAY[`
	for i, p := range parts {
		if i > 0 {
			q += `,`
		}
		q += fmt.Sprintf(`(SELECT last_value FROM sfs_stamp_%d)`, p)
	}
	return q + `]::bigint[]`
}

// lock hold (stamp lock taken -> commit visible to us), lock wait (commit
// batch sent -> lock taken), snapshot shared-lock round trip
// pgPreRun: a group's pre-run (its fns before the lock); pgGroupFns: fns
// per group, in µs units of the ring.
var pgLockHold, pgLockWait, pgSnapWait, pgPreRun tring

// pgTrips: round trips to Postgres (reads inside transactions, commit
// batches, group starts) and functions run (pgs), for per-op counts
// pre: read round trips of group pre-runs (before the lock; the first one
// also opens the group's transaction); start: lock round trips (a group
// whose heads moved before its commit); preOK / preStale: pre-run fns
// accepted as run / re-run under the lock. groups: group transactions of
// volume partitions; fast: those committed in the commit batch that took
// the lock; fastMiss: those whose heads had moved (the batch rolled back,
// the group went on under the lock). Round trips per group: (pre + read +
// start + commit) / groups.
var pgTrips struct {
	read, commit, start, fns, reruns, deferred, multiGets atomic.Int64
	pre, preOK, preStale, preSame                         atomic.Int64
	groups, fast, fastMiss                                atomic.Int64
}

func pgStatsLogger() {
	var lastU, lastR, lastS int64
	for range time.Tick(10 * time.Second) {
		u, r, sf := txStats.updates.Load(), txStats.retries.Load(), pgStats.serFail.Load()
		h, w, sw := pgLockHold.pcts(), pgLockWait.pcts(), pgSnapWait.pcts()
		c := txStats.commit.pcts()
		log.Printf("pgstat updates=%d retries=%d ser_fail=%d d_updates=%d d_retries=%d d_serfail=%d deadlock=%d unknown=%d multipart=%d "+
			"commit_us=%d/%d lockhold_us=%d/%d lockwait_us=%d/%d snapwait_us=%d/%d group_fns=%d group_reruns=%d group_deferred=%d "+
			"polls=%d watch_keys=%d watch_full=%d notify_sent=%d notify_got=%d watch_live=%d "+
			"prerun_trips=%d prerun_ok=%d prerun_stale=%d prerun_same_head=%d read_trips=%d lock_trips=%d commit_trips=%d groups=%d group_fast=%d group_fast_miss=%d",
			u, r, sf, u-lastU, r-lastR, sf-lastS, pgStats.deadlock.Load(), pgStats.unknown.Load(), pgStats.multiPart.Load(),
			c["p50_us"], c["p99_us"], h["p50_us"], h["p99_us"], w["p50_us"], w["p99_us"], sw["p50_us"], sw["p99_us"], pgTrips.fns.Load(), pgTrips.reruns.Load(), pgTrips.deferred.Load(),
			pgStats.polls.Load(), pgStats.watchKeys.Load(), pgStats.watchFull.Load(), pgStats.notifySent.Load(), pgStats.notifyGot.Load(), pgWatchLive.Load(),
			pgTrips.pre.Load(), pgTrips.preOK.Load(), pgTrips.preStale.Load(), pgTrips.preSame.Load(), pgTrips.read.Load(), pgTrips.start.Load(), pgTrips.commit.Load(),
			pgTrips.groups.Load(), pgTrips.fast.Load(), pgTrips.fastMiss.Load())
		lastU, lastR, lastS = u, r, sf
	}
}

// lastWins keeps the last of versionstamped writes with the same key
// template (they resolve to the same key; FDB applies them in order).
func lastWins(ops []vsOp) []vsOp {
	if len(ops) < 2 {
		return ops
	}
	at := make(map[string]int, len(ops))
	for i, x := range ops {
		at[string(x.key)+"|"+strconv.Itoa(x.off)] = i
	}
	out := ops[:0:0]
	for i, x := range ops {
		if at[string(x.key)+"|"+strconv.Itoa(x.off)] == i {
			out = append(out, x)
		}
	}
	return out
}

const sqlStamp = `(SELECT int8send(pg_current_xact_id()::text::bigint) || '\x0000'::bytea AS s)`

// SFS_PG_STAMP picks how mutations are ordered and stamped:
//   - group (the default): per-volume group commit under the volume lock
//     (kv_pgs.go). No serialization failures: concurrent creates of one
//     volume do not abort each other.
//   - commit: SERIALIZABLE transactions, stamps from a sequence taken in
//     commit order (see flushLocked / commit).
//   - xid: SERIALIZABLE transactions, the transaction id is the stamp.
//
// Under SERIALIZABLE, Postgres tracks reads with page-granular predicate
// locks on the kv primary key. A create reads its dentry, its new inode and
// its idempotency record as absent and then inserts them; concurrent
// creates do the same on neighbouring keys (one dir's dentries, consecutive
// inode numbers, one client's op records) on the same index pages, so each
// read is invalidated by another's insert and SSI aborts one of every pair.
//
// The modes stamp differently: a store is run in one mode for its life.
var pgStampMode = os.Getenv("SFS_PG_STAMP")

var pgCommitOrder = pgStampMode == "commit" || pgGroup

var pgGroup = pgStampMode == "" || pgStampMode == "group"

// encHead: a head value; pgs heads cover a whole group (batch order 0xffff)
func encHead(x uint64) []byte {
	b := encStamp(x)
	if pgGroup {
		b[8], b[9] = 0xff, 0xff
	}
	return b
}

// commit sends the buffered writes and COMMIT; returns the xid if one was assigned.
func (t *pgTx) commit() (uint64, []string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	var xid int64
	var deltaKeys []string
	var cparts []int
	var lockedAtUs int64
	tail := func(b *pgx.Batch) func(br pgx.BatchResults) error {
		var readGuard func(br pgx.BatchResults) error
		if t.guard != nil {
			readGuard = t.guard(b)
		}
		n := 0
		for _, c := range t.cleared {
			b.Queue(`DELETE FROM kv WHERE k>=$1 AND k<$2`, c[0], c[1])
			b.Queue(`DELETE FROM kvd WHERE k>=$1 AND k<$2`, c[0], c[1])
			n += 2
		}
		ks := make([]string, 0, len(t.w))
		for k := range t.w {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		var upK, upV, delK, resetK, dK [][]byte
		var dOp []int16
		var dD []int64
		for _, k := range ks {
			o := t.w[k]
			kb := []byte(k)
			delta := classOf(kb).delta
			switch o.base {
			case 1:
				upK, upV = append(upK, kb), append(upV, o.val)
				if delta {
					resetK = append(resetK, kb)
				}
			case 2:
				delK = append(delK, kb)
				if delta {
					resetK = append(resetK, kb)
				}
			default:
				for _, x := range o.deltas {
					dK, dOp, dD = append(dK, kb), append(dOp, x.op), append(dD, x.d)
				}
				if len(o.deltas) > 0 {
					deltaKeys = append(deltaKeys, k)
				}
			}
		}
		if len(delK) > 0 {
			b.Queue(`DELETE FROM kv WHERE k = ANY($1::bytea[])`, delK)
			n++
		}
		if len(resetK) > 0 {
			b.Queue(`DELETE FROM kvd WHERE k = ANY($1::bytea[])`, resetK)
			n++
		}
		if len(upK) > 0 {
			b.Queue(`INSERT INTO kv(k,v) SELECT * FROM unnest($1::bytea[], $2::bytea[]) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`, upK, upV)
			n++
		}
		if len(dK) > 0 {
			b.Queue(`INSERT INTO kvd(k,op,d) SELECT * FROM unnest($1::bytea[], $2::int2[], $3::int8[])`, dK, dOp, dD)
			n++
		}
		if ns := watchNotes(t.w, t.cleared); len(ns) > 0 {
			// delivered to the listeners once this commits (never if it does not)
			b.Queue(`SELECT count(pg_notify('`+pgWatchChan+`', x)) FROM unnest($1::text[]) x`, ns)
			n++
			pgStats.notifySent.Add(int64(len(ns)))
		}
		stampSQL := sqlStamp
		nPre := n
		if pgCommitOrder && t.usedVS {
			// commit order per volume partition: the stamp is taken last,
			// under the partition's lock, held until the commit is visible
			// (released at COMMIT)
			set := map[int]bool{}
			for _, x := range t.vsk {
				if p := partOf(x.key); p >= 0 {
					set[p] = true
				}
			}
			for _, x := range t.vsv {
				if p := partOf(x.key); p >= 0 {
					set[p] = true
				}
			}
			for p := range set {
				cparts = append(cparts, p)
			}
			sort.Ints(cparts)
			if len(cparts) == 0 {
				cparts = []int{0}
			}
			if len(cparts) > 1 {
				pgStats.multiPart.Add(1)
			}
			// one number space (sfs_stamp_g) taken under the volume's
			// lock: each volume's stamps follow its commit order, also for
			// a transaction that writes several volumes; each partition's
			// own sequence only records its last stamp (its head)
			b.Queue(`SELECT count(pg_advisory_xact_lock(`+pgLockClass+`, p)) FROM unnest($1::int4[]) p`, cparts)
			b.Queue(`SELECT (extract(epoch from clock_timestamp())*1000000)::bigint`)
			b.Queue(`SELECT count(setval(('sfs_stamp_' || p)::regclass, nextval('sfs_stamp_g'))) FROM (SELECT p FROM unnest($1::int4[]) p LIMIT 1) x`, cparts)
			if len(cparts) > 1 {
				b.Queue(`SELECT count(setval(('sfs_stamp_' || p)::regclass, currval('sfs_stamp_g'))) FROM unnest($1::int4[]) p`, cparts[1:])
			} else {
				b.Queue(`SELECT 0`)
			}
			stampSQL = `(SELECT int8send(currval('sfs_stamp_g')) || '\x0000'::bytea AS s)`
		}
		t.vsk, t.vsv = lastWins(t.vsk), lastWins(t.vsv)
		if len(t.vsk) > 0 {
			sort.Slice(t.vsk, func(i, j int) bool { return bytes.Compare(t.vsk[i].key, t.vsk[j].key) < 0 })
			var k, v [][]byte
			var o []int32
			for _, x := range t.vsk {
				k, v, o = append(k, x.key), append(v, x.val), append(o, int32(x.off+1))
			}
			b.Queue(`INSERT INTO kv(k,v) SELECT overlay(t.k placing st.s from t.o), t.v FROM unnest($1::bytea[], $2::int4[], $3::bytea[]) AS t(k,o,v), `+stampSQL+` st ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`, k, o, v)
			n++
		}
		if len(t.vsv) > 0 {
			sort.Slice(t.vsv, func(i, j int) bool { return bytes.Compare(t.vsv[i].key, t.vsv[j].key) < 0 })
			var k, v [][]byte
			var o []int32
			for _, x := range t.vsv {
				k, v, o = append(k, x.key), append(v, x.val), append(o, int32(x.off+1))
			}
			b.Queue(`INSERT INTO kv(k,v) SELECT t.k, overlay(t.v placing st.s from t.o) FROM unnest($1::bytea[], $2::int4[], $3::bytea[]) AS t(k,o,v), `+stampSQL+` st ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`, k, o, v)
			n++
		}
		switch {
		case pgCommitOrder && t.usedVS:
			b.Queue(`SELECT currval('sfs_stamp_g')`)
		case pgCommitOrder:
			b.Queue(`SELECT 0::bigint`)
		default:
			b.Queue(`SELECT coalesce(pg_current_xact_id_if_assigned()::text::bigint, 0)`)
		}
		if t.groupParts != nil {
			b.Queue(`UPDATE sfs_heads SET s=$1 WHERE p = ANY($2::int4[])`, t.groupHead, t.groupParts)
		}
		b.Queue(`COMMIT`)
		return func(br pgx.BatchResults) error {
			if readGuard != nil {
				if err := readGuard(br); err != nil {
					return err
				}
			}
			for i := 0; i < nPre; i++ {
				if _, err := br.Exec(); err != nil {
					return err
				}
			}
			if cparts != nil {
				if _, err := br.Exec(); err != nil { // locks
					return err
				}
				if err := br.QueryRow().Scan(&lockedAtUs); err != nil {
					return err
				}
				if _, err := br.Exec(); err != nil { // nextval
					return err
				}
				if _, err := br.Exec(); err != nil { // other partitions' heads
					return err
				}
			}
			for i := nPre; i < n; i++ {
				if _, err := br.Exec(); err != nil {
					return err
				}
			}
			if err := br.QueryRow().Scan(&xid); err != nil {
				return err
			}
			if t.groupParts != nil {
				if _, err := br.Exec(); err != nil {
					return err
				}
			}
			_, err := br.Exec()
			return err
		}
	}
	tSend := time.Now()
	err := t.flushLocked(tail)
	if err == nil && lockedAtUs > 0 {
		now := time.Now()
		la := time.UnixMicro(lockedAtUs)
		pgLockHold.add(now.Sub(la))
		pgLockWait.add(la.Sub(tSend))
	}
	return uint64(xid), deltaKeys, err
}

// ---------------- transaction runner ----------------

func (k *pgKV) acquire(ctx context.Context, hi bool) (*pgxpool.Conn, error) {
	if hi {
		return k.hi.Acquire(ctx)
	}
	return k.pool.Acquire(ctx)
}

// finish returns the connection: rolled back if a transaction is open, destroyed if broken.
func finish(c *pgxpool.Conn, unlock ...bool) {
	pc := c.Conn().PgConn()
	if pc.IsClosed() {
		c.Release()
		return
	}
	if len(unlock) > 0 && unlock[0] {
		// a first batch failed between the shared lock and its unlock
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		c.Exec(ctx, "ROLLBACK")
		if _, err := c.Exec(ctx, "SELECT pg_advisory_unlock_all()"); err != nil {
			c.Conn().Close(context.Background())
		}
		cancel()
	}
	if pc.TxStatus() != 'I' {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, err := c.Exec(ctx, "ROLLBACK")
		cancel()
		if err != nil {
			c.Conn().Close(context.Background())
		}
	}
	c.Release()
}

func pgBackoff(i int) {
	d := time.Duration(1<<min(i, 7)) * 500 * time.Microsecond // 0.5 ms .. 64 ms
	time.Sleep(d/2 + time.Duration(rand.Int63n(int64(d))))
}

const pgRetryLimit = 100

func (k *pgKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	if pgGroup {
		return k.groupUpdate(fn, false)
	}
	return k.update(fn, false)
}
func (k *pgKV) UpdateHi(fn func(Tx) (any, error)) (any, []byte, int, error) {
	if pgGroup {
		return k.groupUpdate(fn, true)
	}
	return k.update(fn, true)
}

func (k *pgKV) update(fn func(Tx) (any, error), hi bool) (any, []byte, int, error) {
	attempts := 0
	var res any
	var lastErr error
	var pre []int
	for attempts < pgRetryLimit {
		attempts++
		var stamp []byte
		var err error
		var retry bool
		res, stamp, err, retry = k.attempt(fn, hi, &pre)
		if err == nil {
			txStats.updates.Add(1)
			if attempts > 1 {
				txStats.retries.Add(int64(attempts - 1))
			}
			return res, stamp, attempts, nil
		}
		lastErr = err
		if !retry {
			break
		}
		pgBackoff(attempts)
	}
	txStats.updates.Add(1)
	if attempts > 1 {
		txStats.retries.Add(int64(attempts - 1))
	}
	return res, nil, attempts, lastErr
}

func noteErr(pe *pgErr) {
	txStats.errCode(pgCodeNum(pe.code))
	switch pe.code {
	case "40001":
		pgStats.serFail.Add(1)
	case "40P01":
		pgStats.deadlock.Add(1)
	}
	if pe.unknown {
		pgStats.unknown.Add(1)
	}
}

func (k *pgKV) attempt(fn func(Tx) (any, error), hi bool, pre *[]int) (res any, stamp []byte, err error, retry bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	t0 := time.Now()
	c, err := k.acquire(ctx, hi)
	if err != nil {
		pe := wrapPg(err, false)
		noteErr(pe)
		return nil, nil, pe, true
	}
	t := &pgTx{kv: k, conn: c, ctx: ctx, w: map[string]*ovl{}, readIso: "BEGIN ISOLATION LEVEL SERIALIZABLE", prelock: *pre, needPart: -1}
	defer func() {
		finish(c, t.locked)
		if t.needPart >= 0 {
			*pre = append(*pre, t.needPart)
		}
	}()
	t1 := time.Now()
	txStats.grv.add(t1.Sub(t0)) // pool wait (the closest analog of FDB's GRV queue)
	res, err = func() (ret any, e error) {
		defer func() {
			if r := recover(); r != nil {
				pe, ok := r.(*pgErr)
				if !ok {
					panic(r)
				}
				e = pe
			}
		}()
		return fn(t)
	}()
	fnEnd := time.Now()
	txStats.fn.add(fnEnd.Sub(t1))
	if err != nil {
		var pe *pgErr
		if errors.As(err, &pe) {
			noteErr(pe)
			return nil, nil, pe, pe.retry
		}
		return res, nil, err, false
	}
	if !t.wrote && !t.began {
		return res, nil, nil, false // nothing read from or written to the store
	}
	xid, deltaKeys, err := t.commit()
	if err != nil {
		pe := err.(*pgErr)
		noteErr(pe)
		if pe.unknown {
			return nil, nil, pe, false
		}
		return nil, nil, pe, pe.retry
	}
	d := time.Since(fnEnd)
	txStats.commit.add(d)
	txStats.observeCommit(d)
	if t.usedVS && xid != 0 {
		stamp = encStamp(xid)
	}
	if t.wrote {
		k.w.kick()
	}
	k.noteDeltas(deltaKeys)
	return res, stamp, nil, false
}

func (k *pgKV) read(fn func(Tx) (any, error), hi bool) (any, uint64, error) {
	var last error
	var pre []int
	for i := 0; i < pgRetryLimit; i++ {
		res, xmin, err, retry := k.readOnce(fn, hi, &pre)
		if err == nil || !retry {
			return res, xmin, err
		}
		last = err
		pgBackoff(i)
	}
	return nil, 0, last
}

func (k *pgKV) readOnce(fn func(Tx) (any, error), hi bool, pre *[]int) (res any, xmin uint64, err error, retry bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	t0 := time.Now()
	c, err := k.acquire(ctx, hi)
	if err != nil {
		pe := wrapPg(err, false)
		noteErr(pe)
		return nil, 0, pe, true
	}
	readStats.grvs.Add(1)
	txStats.grv.add(time.Since(t0))
	t := &pgTx{kv: k, conn: c, ctx: ctx, ro: true, w: map[string]*ovl{}, readIso: pgReadIso, prelock: *pre, needPart: -1}
	endLater := false
	defer func() {
		if endLater {
			go finish(c, t.locked) // ends the transaction off the caller's path
		} else {
			finish(c, t.locked)
		}
		if t.needPart >= 0 {
			*pre = append(*pre, t.needPart)
		}
	}()
	res, err = func() (ret any, e error) {
		defer func() {
			if r := recover(); r != nil {
				pe, ok := r.(*pgErr)
				if !ok {
					panic(r)
				}
				e = pe
			}
		}()
		return fn(t)
	}()
	if err != nil {
		var pe *pgErr
		if errors.As(err, &pe) {
			noteErr(pe)
			return nil, 0, pe, pe.retry
		}
		return res, t.xmin, err, false
	}
	if t.began && pgReadIso != pgReadSer {
		// a REPEATABLE READ read-only transaction cannot fail at its end
		// (nothing to validate): its answer stands, and the round trip that
		// ends it need not delay the reply (finish rolls it back, which for
		// a read-only transaction is the same as committing it)
		endLater = !t.locked
	} else if t.began {
		// a SERIALIZABLE read-only transaction can still fail at COMMIT
		if _, err := c.Exec(ctx, "COMMIT"); err != nil {
			pe := wrapPg(err, false)
			noteErr(pe)
			return nil, 0, pe, pe.retry || pe.unknown
		}
	}
	return res, t.xmin, nil, false
}

func (k *pgKV) Read(fn func(Tx) (any, error)) (any, error) {
	r, _, err := k.read(fn, false)
	return r, err
}

func (k *pgKV) ReadHi(fn func(Tx) (any, error)) (any, error) {
	r, _, err := k.read(fn, true)
	return r, err
}

// ReadAt: every read takes its own snapshot, which is taken after the read
// arrived (notBefore holds trivially).
func (k *pgKV) ReadAt(notBefore int64, fn func(Tx) (any, error)) (any, int64, error) {
	readStats.fresh.Add(1)
	r, x, err := k.read(fn, false)
	return r, int64(x), err
}

// ReadVersion: xmin of a current snapshot (NOT a clock: xids, not ≈1e6/s).
// StampAtAge does not use it on Postgres: it reads the store's clock marks
// (StampAt, kv_pgclock.go).
func (k *pgKV) ReadVersion() (int64, error) {
	var x int64
	q := sqlXmin
	if pgCommitOrder {
		q = `SELECT last_value + 1 FROM sfs_stamp_0`
	}
	err := k.hi.QueryRow(context.Background(), q).Scan(&x)
	return x, err
}

// ---------------- compaction ----------------

// noteDeltas counts delta rows written per key and queues a key for
// compaction every 64.
func (k *pgKV) noteDeltas(keys []string) {
	for _, dk := range keys {
		v, _ := k.dcount.LoadOrStore(dk, &atomic.Int64{})
		if v.(*atomic.Int64).Add(1) >= 64 {
			v.(*atomic.Int64).Store(0)
			select {
			case k.compactQ <- dk:
			default:
			}
		}
	}
}

func (k *pgKV) compactor() {
	for key := range k.compactQ {
		kb := []byte(key)
		_, _, _, err := k.Update(func(tx Tx) (any, error) {
			v := must(tx.Get(kb))
			if v == nil {
				tx.Clear(kb)
			} else {
				tx.Set(kb, v)
			}
			return nil, nil
		})
		if err != nil {
			log.Printf("pg compaction %q: %v", key, err)
		}
		pgStats.compactions.Add(1)
	}
}

// ---------------- watches ----------------
//
// Most watched keys are recall doorbells (rqbell): one per client session,
// watched for the session's whole life, written only when a recall is
// posted. Reading every one of them on every poll (every SFS_PG_POLL and
// after every local commit) made the poll's work sessions x commits. So a
// commit that writes a doorbell also sends NOTIFY sfs_watch naming the key
// (Postgres delivers it only if the transaction commits, after its writes
// are visible), every metad LISTENs on a connection of its own, and a poll
// reads only the doorbells it was told of. The other watched keys (a
// recall's lease, a lock waiter's lock: a few at a time) and head are read
// on every poll as before. The poll runs on a connection of its own too, so
// it never queues with lease renewals for the priority pool.
//
// No change is missed:
//   - a notification is kept whether or not its key is watched yet; a poll
//     takes the ones received so far before it reads, so a commit after the
//     read's snapshot is in the next poll's set;
//   - a new watch is read once after it is registered (it may have missed
//     the notification of a change made after its caller read cur);
//   - the listener is live only once a heartbeat it NOTIFYs to itself every
//     pgWatchBeat after its LISTEN came back, and a beat came back within
//     3 x pgWatchBeat; a poll that does not know it live reads every
//     doorbell (the old poll), and so does the first poll after it becomes
//     live (the changes made while it was not);
//   - every pgWatchFull a poll reads every doorbell anyway;
//   - a transaction that clears a key range that may hold a doorbell
//     notifies "*": every doorbell is read.

const pgWatchChan = "sfs_watch"

var (
	pgWatchBeat = time.Second
	pgWatchFull = time.Second
)

// pgWatchLive: 1 while this process's listener is live (stats).
var pgWatchLive atomic.Int64

// watchNotes: the notification payloads a commit sends: the hex of each
// doorbell it writes, or "*" for a cleared range that may hold one.
func watchNotes(w map[string]*ovl, cleared [][2][]byte) []string {
	for _, c := range cleared {
		if rangeMayHoldBells(c[0], c[1]) {
			return []string{"*"}
		}
	}
	var ns []string
	for k := range w {
		if classOf([]byte(k)).bell {
			ns = append(ns, hex.EncodeToString([]byte(k)))
		}
	}
	return ns
}

// rangeMayHoldBells: [b, e) may contain a doorbell key (prefix, vol,
// "rqbell", ...). A range inside one volume is checked exactly; anything
// else is assumed to.
func rangeMayHoldBells(b, e []byte) bool {
	n1 := tupEnd(b)
	if n1 <= 0 {
		return true
	}
	n2 := tupEnd(b[n1:])
	if n2 <= 0 {
		return true
	}
	p := b[:n1+n2]
	if !bytes.HasPrefix(e, p) {
		return true
	}
	lo := cat(p, pack("rqbell"))
	hi := cat(lo, []byte{0xff})
	return bytes.Compare(b, hi) < 0 && bytes.Compare(e, lo) > 0
}

type pgWatch struct {
	key  []byte
	cur  []byte
	ch   chan struct{}
	bell bool
	read bool // bell: read since it was registered
}

type pgWatcher struct {
	k     *pgKV
	cfg   *pgx.ConnConfig
	token string // this watcher's heartbeat payload prefix
	quit  chan struct{}
	once  sync.Once
	kickC chan struct{}

	mu    sync.Mutex
	ws    map[*pgWatch]struct{}
	dirty map[string]bool // doorbells notified since the last poll took them
	all   bool            // a "*" notification: the next poll reads every doorbell
	upAt  int64           // unix ns the current listener's LISTEN returned (0: none)
	beat  int64           // unix ns the last own heartbeat that came back was sent
	lconn *pgx.Conn       // the listener's connection (closed to restart it)

	// poller goroutine only
	heads    []int64 // commit order: last stamp per partition
	pconn    *pgx.Conn
	wasLive  bool
	lastFull time.Time
	lastBeat time.Time
}

func newPgWatcher(k *pgKV, cfg *pgx.ConnConfig) *pgWatcher {
	var tb [8]byte
	crand.Read(tb[:])
	w := &pgWatcher{k: k, cfg: cfg, token: "hb:" + hex.EncodeToString(tb[:]) + ":", quit: make(chan struct{}),
		ws: map[*pgWatch]struct{}{}, dirty: map[string]bool{}, kickC: make(chan struct{}, 1)}
	go w.loop()
	go w.listen()
	return w
}

func (w *pgWatcher) close() {
	w.once.Do(func() {
		close(w.quit)
		w.mu.Lock()
		if w.lconn != nil {
			w.lconn.PgConn().Conn().Close()
		}
		w.mu.Unlock()
	})
}

func (w *pgWatcher) kick() {
	select {
	case w.kickC <- struct{}{}:
	default:
	}
}

func (k *pgKV) Watch(key, cur []byte) (<-chan struct{}, func()) {
	x := &pgWatch{key: append([]byte(nil), key...), cur: append([]byte(nil), cur...), ch: make(chan struct{}), bell: classOf(key).bell}
	k.w.mu.Lock()
	k.w.ws[x] = struct{}{}
	k.w.mu.Unlock()
	k.w.kick()
	return x.ch, func() {
		k.w.mu.Lock()
		delete(k.w.ws, x)
		k.w.mu.Unlock()
	}
}

// listen keeps a LISTEN connection and records what it is told.
func (w *pgWatcher) listen() {
	for {
		select {
		case <-w.quit:
			return
		default:
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		c, err := pgx.ConnectConfig(ctx, w.cfg)
		if err == nil {
			_, err = c.Exec(ctx, "LISTEN "+pgWatchChan)
			if err != nil {
				c.Close(context.Background())
			}
		}
		cancel()
		if err != nil {
			log.Printf("pg watch: listener: %v", err)
			select {
			case <-w.quit:
				return
			case <-time.After(time.Second):
			}
			continue
		}
		w.mu.Lock()
		select {
		case <-w.quit:
			w.mu.Unlock()
			c.Close(context.Background())
			return
		default:
		}
		w.lconn, w.upAt = c, time.Now().UnixNano()
		w.mu.Unlock()
		w.kick() // its first beat goes out now
		for {
			n, err := c.WaitForNotification(context.Background())
			if err != nil {
				break
			}
			w.note(n.Payload)
		}
		w.mu.Lock()
		w.lconn, w.upAt = nil, 0
		w.mu.Unlock()
		c.Close(context.Background())
	}
}

// pgWatchDeaf (tests): the listener drops what it is told, as one whose
// connection silently stopped delivering.
var pgWatchDeaf atomic.Bool

func (w *pgWatcher) note(p string) {
	if pgWatchDeaf.Load() {
		return
	}
	if strings.HasPrefix(p, "hb:") {
		if strings.HasPrefix(p, w.token) {
			if ns, err := strconv.ParseInt(p[len(w.token):], 10, 64); err == nil {
				w.mu.Lock()
				if ns > w.beat {
					w.beat = ns
				}
				w.mu.Unlock()
			}
		}
		return
	}
	pgStats.notifyGot.Add(1)
	w.mu.Lock()
	if p == "*" {
		w.all = true
	} else if b, err := hex.DecodeString(p); err == nil {
		w.dirty[string(b)] = true
	}
	w.mu.Unlock()
	w.kick()
}

// liveLocked: every commit since the listener's LISTEN is being delivered.
func (w *pgWatcher) liveLocked(now time.Time) bool {
	return w.upAt != 0 && w.beat >= w.upAt && now.UnixNano()-w.beat < int64(3*pgWatchBeat)
}

func (w *pgWatcher) loop() {
	tk := time.NewTicker(pgPoll)
	defer tk.Stop()
	defer func() {
		if w.pconn != nil {
			w.pconn.Close(context.Background())
		}
	}()
	for {
		select {
		case <-tk.C:
		case <-w.kickC:
		case <-w.quit:
			return
		}
		now := time.Now()
		if now.Sub(w.lastBeat) >= pgWatchBeat {
			w.heartbeat(now)
		}
		w.mu.Lock()
		live := w.liveLocked(now)
		if !live {
			if w.lconn != nil && w.upAt != 0 && now.UnixNano()-w.upAt > int64(3*pgWatchBeat) {
				// up but its beats stopped coming back: restart it
				w.lconn.PgConn().Conn().Close()
			}
			if w.wasLive {
				log.Printf("pg watch: listener not live: every poll reads every doorbell until it is")
			}
		}
		full := !live || !w.wasLive || w.all || now.Sub(w.lastFull) >= pgWatchFull
		w.wasLive = live
		if live {
			pgWatchLive.Store(1)
		} else {
			pgWatchLive.Store(0)
		}
		dirty := w.dirty
		w.dirty, w.all = map[string]bool{}, false
		if len(w.ws) == 0 {
			w.mu.Unlock()
			continue
		}
		var ks, dks [][]byte
		seen := map[string]bool{}
		for x := range w.ws {
			c := classOf(x.key)
			if c.head || seen[string(x.key)] {
				continue
			}
			if x.bell && !full && x.read && !dirty[string(x.key)] {
				continue
			}
			seen[string(x.key)] = true
			ks = append(ks, x.key)
			if c.delta {
				dks = append(dks, x.key)
			}
		}
		w.mu.Unlock()
		vals, head, err := w.poll(ks, dks)
		pgStats.polls.Add(1)
		if err != nil {
			w.mu.Lock()
			w.all = true // the doorbells taken for this poll were not read
			w.mu.Unlock()
			select {
			case <-time.After(10 * time.Millisecond):
			case <-w.quit:
				return
			}
			continue
		}
		pgStats.watchKeys.Add(int64(len(ks)))
		if full {
			pgStats.watchFull.Add(1)
			w.lastFull = now
		}
		w.mu.Lock()
		for x := range w.ws {
			var v []byte
			if classOf(x.key).head {
				v = head
				if pgCommitOrder {
					if p := partOf(x.key); p >= 0 && p < len(w.heads) {
						v = encHead(uint64(w.heads[p]))
					}
				}
			} else if seen[string(x.key)] {
				v = vals[string(x.key)]
				x.read = true
			} else {
				continue
			}
			if !bytes.Equal(v, x.cur) {
				close(x.ch)
				delete(w.ws, x)
			}
		}
		w.mu.Unlock()
	}
}

// heartbeat: NOTIFY this watcher's own beat (it proves the listener live
// when it comes back).
func (w *pgWatcher) heartbeat(now time.Time) {
	w.lastBeat = now
	c, err := w.conn()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := c.Exec(ctx, `SELECT pg_notify('`+pgWatchChan+`', $1)`, w.token+strconv.FormatInt(now.UnixNano(), 10)); err != nil {
		w.drop()
	}
}

func (w *pgWatcher) conn() (*pgx.Conn, error) {
	if w.pconn != nil && !w.pconn.IsClosed() {
		return w.pconn, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := pgx.ConnectConfig(ctx, w.cfg)
	if err != nil {
		return nil, err
	}
	w.pconn = c
	return c, nil
}

func (w *pgWatcher) drop() {
	if w.pconn != nil {
		w.pconn.Close(context.Background())
		w.pconn = nil
	}
}

func (w *pgWatcher) poll(ks, dks [][]byte) (vals map[string][]byte, head []byte, err error) {
	c, err := w.conn()
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		if err != nil {
			w.drop()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	b := &pgx.Batch{}
	if pgGroup {
		b.Queue(`SELECT array_agg(s ORDER BY p) FROM sfs_heads`)
	} else if pgCommitOrder {
		// may run ahead by the commit in flight: only a wake-up
		b.Queue(`SELECT ARRAY(SELECT x FROM unnest(` + headsSQLExpr() + `) x)`)
	} else {
		b.Queue(sqlXmin)
	}
	b.Queue(`SELECT k, v FROM kv WHERE k = ANY($1::bytea[])`, ks)
	b.Queue(`SELECT k, op, d FROM kvd WHERE k = ANY($1::bytea[]) ORDER BY k, id`, dks)
	br := c.SendBatch(ctx, b)
	defer func() {
		if cerr := br.Close(); err == nil && cerr != nil {
			err = cerr
		}
	}()
	var x int64
	if pgCommitOrder {
		var hs []int64
		if err := br.QueryRow().Scan(&hs); err != nil {
			return nil, nil, err
		}
		w.heads = hs
	} else if err := br.QueryRow().Scan(&x); err != nil {
		return nil, nil, err
	}
	vals = map[string][]byte{}
	rows, err := br.Query()
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var k, v []byte
		if err := rows.Scan(&k, &v); err != nil {
			rows.Close()
			return nil, nil, err
		}
		vals[string(k)] = v
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	rows, err = br.Query()
	if err != nil {
		return nil, nil, err
	}
	ds := map[string][]pgDelta{}
	for rows.Next() {
		var k []byte
		var op int16
		var d int64
		if err := rows.Scan(&k, &op, &d); err != nil {
			rows.Close()
			return nil, nil, err
		}
		ds[string(k)] = append(ds[string(k)], pgDelta{op, d})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	for k, d := range ds {
		vals[k] = fold(vals[k], d)
	}
	return vals, encStamp(uint64(x) - 1), nil
}

var _ = fmt.Sprintf
