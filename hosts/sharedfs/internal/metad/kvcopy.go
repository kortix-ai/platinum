package metad

// CopyFromPg moves a stopped PostgreSQL store to another backend
// (FoundationDB): every logical key, as the PostgreSQL backend's point reads
// answer it, into an empty target.
//
// A PostgreSQL store is not its kv table. Three things a reader sees are
// made up by the backend (kv_pg.go, kv_pgs.go), and a copy of the kv rows
// alone loses them:
//
//   - delta keys (deltaTags, the trash pending counters): Add / Max write
//     insert-only rows to kvd, and a point read folds them onto the kv row.
//     A key may live in kvd alone. Range reads do not fold.
//   - heads, (prefix, vol, "head"): never stored. A read answers the head of
//     the volume's partition: sfs_heads (group mode, as (S, 0xffff)) or the
//     partition's sequence (commit mode). Every volume with a vol record
//     gets one, as on FoundationDB, where every mutation writes it.
//   - the backend's own keys below 0x02 (the stamp mode record, the clock
//     marks): not tuples, never read through the KV interface; not copied.
//
// The export reads kv and kvd in key order inside one REPEATABLE READ
// snapshot and folds each key's deltas in id order (fold, as readOne does).
// The store must be stopped: it refuses while a metad session is connected,
// while a lease, a lock or a clock mark is younger than Quiet (a metad or
// client was live), and when the store changed between its passes (a hash
// of every kv, kvd and head row and the stamp sequence).
//
// Stamps stored in keys and values are carried as bytes: the first 8 bytes
// of a PostgreSQL stamp are its group counter, of a FoundationDB stamp its
// commit version, so they order as one only if the target reads above the
// source's current stamp. And FoundationDB versions run at about 1e6 a
// second: a copied stamp reads as (target version - stamp)/1e6 seconds old
// to history GC (StampAtAge), so a target far above the source would age the
// copied history past its keep at once. The target's read version must lie
// in (source stamp, source stamp + MaxAhead]; CopyFromPg names the fdbcli
// advanceversion that puts it there.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// CopyOptions configure CopyFromPg.
type CopyOptions struct {
	Apply bool // copy (else check and count only)
	// Quiet: a lease or lock expiry, or a clock mark, after now - Quiet
	// means a metad or a client was live: refused. Default 2 minutes.
	Quiet time.Duration
	// MaxAhead: how far (in versions, ≈1e6 a second) the target may read
	// above the source's stamp. Default 600 s worth.
	MaxAhead uint64
	Now      func() time.Time // tests
}

// CopyStats reports a CopyFromPg.
type CopyStats struct {
	Mode       string // the source's stamp mode
	SrcStamp   uint64 // the source's current stamp counter
	DstVersion uint64 // the target's read version before the copy
	KVRows     int64  // rows of kv read
	KVDRows    int64  // delta rows of kvd folded
	DeltaKeys  int64  // keys whose value has deltas folded in
	DeltaOnly  int64  // of them, keys with no kv row (kvd only)
	Heads      int64  // head keys written from the partition heads
	HeadRows   int64  // stored rows of head keys (a read never sees them)
	Skipped    int64  // the source backend's own keys (below 0x02)
	Keys       int64  // logical keys copied
	Bytes      int64
	Volumes    int
	Prefixes   []string // metad prefixes of the volumes found
	Digest     string   // sha256 of the logical keys and values in key order
}

// AdvanceTo is the target read version to advance to before the copy.
func (s CopyStats) AdvanceTo() uint64 { return s.SrcStamp + copyAdvance }

const (
	copyAdvance     = 100_000_000 // 100 s of FoundationDB versions above the source stamp
	copyMaxAhead    = 600_000_000
	copyQuiet       = 2 * time.Minute
	copyPage        = 1000
	copyFetch       = 2000
	copyTxnBytes    = 2 << 20 // well under FoundationDB's 10 MB transaction limit
	copyTxnKeys     = 5000
	copyApp         = "sharedfs-kvcopy"
	copyLiveReports = 5
)

var copyBegin, copyEnd = []byte{0x02}, []byte{0xff}

var errStoresDiffer = errors.New("stores differ")

// CopyFromPg copies the stopped PostgreSQL store at dsn into dst (see the
// file comment). Without Apply it checks the source, the target and the
// versions and counts what it would copy; the stats are filled in either
// way, also when the version check fails.
func CopyFromPg(ctx context.Context, dsn string, dst KV, opt CopyOptions) (CopyStats, error) {
	if opt.Quiet <= 0 {
		opt.Quiet = copyQuiet
	}
	if opt.MaxAhead == 0 {
		opt.MaxAhead = copyMaxAhead
	}
	now := time.Now
	if opt.Now != nil {
		now = opt.Now
	}
	var st CopyStats
	c, err := pgToolConn(ctx, dsn, copyApp)
	if err != nil {
		return st, fmt.Errorf("source: %w", err)
	}
	defer c.Close(context.Background())
	if err := pgNoMetad(ctx, c); err != nil {
		return st, err
	}
	first, err := exportPg(ctx, c, now(), opt.Quiet, nil)
	if first != nil {
		st = first.st
	}
	if err != nil {
		return st, fmt.Errorf("source: %w", err)
	}
	if err := first.liveErr(); err != nil {
		return st, err
	}
	dv, err := dst.ReadVersion()
	if err != nil {
		return st, fmt.Errorf("target version: %w", err)
	}
	st.DstVersion = uint64(max(dv, 0))
	if err := versionGuard(st.SrcStamp, st.DstVersion, opt.MaxAhead); err != nil {
		return st, err
	}
	page, err := readPage(dst, copyBegin)
	if err != nil {
		return st, fmt.Errorf("target: %w", err)
	}
	if len(page) > 0 {
		return st, fmt.Errorf("target is not empty (first key %x)", page[0].Key)
	}
	if !opt.Apply {
		return st, nil
	}

	// the copy: its own snapshot, written as it is read; it must read what
	// the first pass read
	w := &copyWriter{kv: dst}
	second, err := exportPg(ctx, c, now(), opt.Quiet, w.add)
	if err == nil {
		err = w.flush()
	}
	if err != nil {
		return st, fmt.Errorf("copy: %w", err)
	}
	if second.raw != first.raw || second.st.SrcStamp != first.st.SrcStamp {
		return st, errors.New("the source changed between the check and the copy: a metad or client is writing to it (the target is partly written: empty it before the next run)")
	}
	// nothing wrote while it was copied, nor connected since
	if err := pgNoMetad(ctx, c); err != nil {
		return st, err
	}
	third, err := exportPg(ctx, c, now(), opt.Quiet, nil)
	if err != nil {
		return st, fmt.Errorf("source after the copy: %w", err)
	}
	if third.raw != second.raw || third.st.SrcStamp != second.st.SrcStamp {
		return st, errors.New("the source changed during the copy: a metad or client is writing to it (do not start the target)")
	}
	// the target holds exactly the keys and values read
	dd, n, err := storeDigest(dst)
	if err != nil {
		return st, fmt.Errorf("target read back: %w", err)
	}
	if n != st.Keys || dd != st.Digest {
		return st, fmt.Errorf("%w: the target holds %d keys (digest %s), the source export %d (digest %s)", errStoresDiffer, n, dd, st.Keys, st.Digest)
	}
	return st, nil
}

// versionGuard: the target must read above every source stamp, and not so
// far above that copied history is aged past its keep (see the file comment).
func versionGuard(src, dst, maxAhead uint64) error {
	if dst <= src {
		return fmt.Errorf("target reads at version %d, not above the source stamp %d: advance it first (fdbcli --exec 'advanceversion %d')",
			dst, src, src+copyAdvance)
	}
	if dst-src > maxAhead {
		return fmt.Errorf("target reads at version %d, %d s of versions above the source stamp %d (at most %d s): copied history would read as that much older to history GC and be dropped early. "+
			"Use a target that reads below %d (a new cluster), then advance it (fdbcli --exec 'advanceversion %d')",
			dst, (dst-src)/1e6, src, maxAhead/1e6, src+maxAhead, src+copyAdvance)
	}
	return nil
}

// pgToolConn: a connection of a one-shot tool to the store at dsn (its own
// application_name, so it is not counted as a metad).
func pgToolConn(ctx context.Context, dsn, app string) (*pgx.Conn, error) {
	if dsn == "" {
		return nil, errors.New("pg: a DSN is required")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	if _, ok := cfg.RuntimeParams["search_path"]; !ok {
		cfg.RuntimeParams["search_path"] = pgSchemaName
	}
	cfg.RuntimeParams["application_name"] = app
	return pgx.ConnectConfig(ctx, cfg)
}

// pgNoMetad fails while a metad session is connected to the store's database.
func pgNoMetad(ctx context.Context, c *pgx.Conn) error {
	var n int
	if err := c.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
		WHERE datname = current_database() AND pid <> pg_backend_pid() AND application_name = $1`, pgMetadApp).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return fmt.Errorf("%d %s session(s) are connected to the source database: stop every metad serving the store first", n, pgMetadApp)
	}
	return nil
}

// pgExport is one pass over the store.
type pgExport struct {
	st    CopyStats
	raw   [32]byte // every kv, kvd and head row and the stamp, as stored
	live  []string // leases, locks or clock marks younger than the quiet time
	nLive int
}

func (e *pgExport) liveErr() error {
	if e.nLive == 0 {
		return nil
	}
	return fmt.Errorf("the source store is not quiet (%d findings; stop every metad and wait for its leases to expire): %s", e.nLive, strings.Join(e.live, "; "))
}

func (e *pgExport) noteLive(f string, a ...any) {
	e.nLive++
	if len(e.live) < copyLiveReports {
		e.live = append(e.live, fmt.Sprintf(f, a...))
	}
}

type pgCursor struct {
	tx   pgx.Tx
	name string
	cols int
	buf  [][]any
	done bool
}

func (cu *pgCursor) peek(ctx context.Context) ([]any, error) {
	if len(cu.buf) == 0 && !cu.done {
		rows, err := cu.tx.Query(ctx, fmt.Sprintf("FETCH %d FROM %s", copyFetch, cu.name))
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var k []byte
			r := []any{&k}
			switch cu.cols {
			case 2:
				var v []byte
				r = append(r, &v)
			case 4:
				var id int64
				var op int16
				var d int64
				r = append(r, &id, &op, &d)
			}
			if err := rows.Scan(r...); err != nil {
				rows.Close()
				return nil, err
			}
			cu.buf = append(cu.buf, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if len(cu.buf) < copyFetch {
			cu.done = true
		}
	}
	if len(cu.buf) == 0 {
		return nil, nil
	}
	return cu.buf[0], nil
}

func rowKey(r []any) []byte { return *(r[0].(*[]byte)) }

// pairHash: sha256 of length-prefixed keys and values in order.
type pairHash struct {
	h hash.Hash
	n int64
}

func newPairHash() *pairHash { return &pairHash{h: sha256.New()} }

func (p *pairHash) add(parts ...[]byte) {
	var b [binary.MaxVarintLen64]byte
	for _, x := range parts {
		p.h.Write(b[:binary.PutUvarint(b[:], uint64(len(x)))])
		p.h.Write(x)
	}
	p.n++
}

func (p *pairHash) sum() [32]byte {
	var s [32]byte
	copy(s[:], p.h.Sum(nil))
	return s
}

// volRecPrefix: the volume prefix (prefix, vol) of a vol record key
// (prefix, vol, "vol").
func volRecPrefix(k []byte) ([]byte, bool) {
	n1 := tupEnd(k)
	if n1 <= 0 || k[0] != 0x02 || sharedKeyspace(k[:n1-1]) {
		return nil, false
	}
	if _, ok := fenceKeyspace(k[:n1-1]); ok {
		return nil, false
	}
	n2 := tupEnd(k[n1:])
	if n2 <= 0 || !bytes.Equal(k[n1+n2:], pack("vol")) {
		return nil, false
	}
	return k[:n1+n2], true
}

var histTags = map[string]bool{kI.hist: true, kD.hist: true, kPA.hist: true, kX.hist: true}

// exportPg reads the store in one snapshot and hands every logical key to
// emit (nil: count and check only), in key order.
func exportPg(ctx context.Context, c *pgx.Conn, now time.Time, quiet time.Duration, emit func(k, v []byte) error) (*pgExport, error) {
	e := &pgExport{}
	tx, err := c.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.Background())
	mode, _, err := pgStoreMode(ctx, tx)
	if err != nil {
		return nil, err
	}
	switch mode {
	case "", "group", "commit":
	default:
		return nil, fmt.Errorf("the store is in stamp mode %q: convert it to group first (sharedfs metad-stamp)", mode)
	}
	if mode == "" {
		mode = "group" // empty store
	}
	e.st.Mode = mode
	var stamp int64
	if err := tx.QueryRow(ctx, `SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM sfs_stamp_g`).Scan(&stamp); err != nil {
		return nil, err
	}
	e.st.SrcStamp = uint64(max(stamp, 0))
	var heads []int64
	q := `SELECT array_agg(s ORDER BY p) FROM sfs_heads WHERE p BETWEEN 0 AND 63`
	if mode == "commit" {
		q = headsSQL(allParts)
	}
	if err := tx.QueryRow(ctx, q).Scan(&heads); err != nil {
		return nil, err
	}
	if len(heads) != pgParts {
		return nil, fmt.Errorf("%d partition heads, want %d", len(heads), pgParts)
	}
	headVal := func(key []byte) ([]byte, error) {
		p := partOf(key)
		if p < 0 {
			return nil, fmt.Errorf("head key %x has no partition", key)
		}
		h := uint64(heads[p])
		if h > e.st.SrcStamp {
			return nil, fmt.Errorf("partition %d head %d above the stamp sequence %d", p, h, e.st.SrcStamp)
		}
		b := encStamp(h)
		if mode == "group" {
			b[8], b[9] = 0xff, 0xff
		}
		return b, nil
	}
	raw := newPairHash()
	raw.add([]byte(mode), binary.BigEndian.AppendUint64(nil, e.st.SrcStamp))
	for _, h := range heads {
		raw.add(binary.BigEndian.AppendUint64(nil, uint64(h)))
	}

	// the heads: one per volume record, in key order
	var hs []headKV
	rows, err := tx.Query(ctx, `SELECT k FROM kv WHERE length(k) > 5 AND substring(k from length(k) - 4) = $1 ORDER BY k`, pack("vol"))
	if err != nil {
		return nil, err
	}
	var volKeys [][]byte
	for rows.Next() {
		var k []byte
		if err := rows.Scan(&k); err != nil {
			rows.Close()
			return nil, err
		}
		volKeys = append(volKeys, k)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	prefixes := map[string]bool{}
	for _, k := range volKeys {
		vp, ok := volRecPrefix(k)
		if !ok {
			continue
		}
		hk := cat(vp, pack("head"))
		hv, err := headVal(hk)
		if err != nil {
			return nil, err
		}
		hs = append(hs, headKV{hk, hv})
		if p, _, err := decodeStr(vp); err == nil {
			prefixes[p] = true
		}
	}
	sort.Slice(hs, func(i, j int) bool { return bytes.Compare(hs[i].k, hs[j].k) < 0 })
	e.st.Volumes = len(hs)
	for p := range prefixes {
		e.st.Prefixes = append(e.st.Prefixes, p)
	}
	sort.Strings(e.st.Prefixes)

	if _, err := tx.Exec(ctx, `DECLARE sfs_ckv NO SCROLL CURSOR FOR SELECT k, v FROM kv ORDER BY k`); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `DECLARE sfs_ckvd NO SCROLL CURSOR FOR SELECT k, id, op, d FROM kvd ORDER BY k, id`); err != nil {
		return nil, err
	}
	ckv := &pgCursor{tx: tx, name: "sfs_ckv", cols: 2}
	ckvd := &pgCursor{tx: tx, name: "sfs_ckvd", cols: 4}
	logical := newPairHash()
	cutoff := now.Add(-quiet).UnixNano()
	var lastClock int64
	hi := 0
	for {
		rk, err := ckv.peek(ctx)
		if err != nil {
			return nil, err
		}
		rd, err := ckvd.peek(ctx)
		if err != nil {
			return nil, err
		}
		var key []byte
		for _, cand := range [][]byte{keyOf(rk), keyOf(rd), headKeyAt(hs, hi)} {
			if cand != nil && (key == nil || bytes.Compare(cand, key) < 0) {
				key = cand
			}
		}
		if key == nil {
			break
		}
		key = append([]byte(nil), key...)
		var base []byte
		hasBase := false
		if rk != nil && bytes.Equal(rowKey(rk), key) {
			base, hasBase = *(rk[1].(*[]byte)), true
			raw.add(key, base)
			ckv.buf = ckv.buf[1:]
			e.st.KVRows++
		}
		var ds []pgDelta
		for {
			rd, err := ckvd.peek(ctx)
			if err != nil {
				return nil, err
			}
			if rd == nil || !bytes.Equal(rowKey(rd), key) {
				break
			}
			id, op, d := *(rd[1].(*int64)), *(rd[2].(*int16)), *(rd[3].(*int64))
			raw.add(key, binary.BigEndian.AppendUint64(nil, uint64(id)), []byte{byte(op)}, binary.BigEndian.AppendUint64(nil, uint64(d)))
			ds = append(ds, pgDelta{op, d})
			ckvd.buf = ckvd.buf[1:]
			e.st.KVDRows++
		}
		synth := hi < len(hs) && bytes.Equal(hs[hi].k, key)

		if key[0] < 0x02 {
			// the backend's own keys: the stamp mode record and the clock marks
			switch {
			case len(ds) > 0:
				return nil, fmt.Errorf("delta rows on backend key %x", key)
			case bytes.Equal(key, pgModeKey):
			case bytes.HasPrefix(key, pgClockPrefix) && len(key) == len(pgClockPrefix)+8:
				lastClock = max(lastClock, int64(binary.BigEndian.Uint64(key[len(pgClockPrefix):])))
			default:
				return nil, fmt.Errorf("unknown key %x below the tuple space", key)
			}
			e.st.Skipped++
			continue
		}
		if key[0] == 0xff {
			return nil, fmt.Errorf("key %x in the system key space", key)
		}
		cls := classOf(key)
		var val []byte
		switch {
		case synth || cls.head:
			// never stored: a read answers the partition's head
			if len(ds) > 0 {
				return nil, fmt.Errorf("delta rows on head key %x", key)
			}
			if hasBase {
				e.st.HeadRows++
			}
			if synth {
				val = hs[hi].v
				hi++
			} else if val, err = headVal(key); err != nil {
				return nil, err
			}
			e.st.Heads++
		case len(ds) > 0 && !cls.delta:
			// Postgres reads this key without its deltas: what it holds is
			// not what any read returns
			return nil, fmt.Errorf("delta rows on key %x, which reads without them (tag %q)", key, keyTag(key))
		case len(ds) > 0:
			val = fold(base, ds)
			e.st.DeltaKeys++
			if !hasBase {
				e.st.DeltaOnly++
			}
		default:
			val = base
		}

		switch tag := keyTag(key); {
		case tag == "lease":
			if l := decLease(val); l != nil && l.Exp > cutoff {
				e.noteLive("lease %x held by %s until %s", key, l.Cid, time.Unix(0, l.Exp).UTC().Format(time.RFC3339))
			}
		case tag == "lexp":
			if x := leInt(val); x > cutoff {
				e.noteLive("lease expiry %x renewed until %s", key, time.Unix(0, x).UTC().Format(time.RFC3339))
			}
		case tag == "lk":
			var ls []lockEnt
			if json.Unmarshal(val, &ls) == nil {
				for _, l := range ls {
					if l.Exp > cutoff {
						e.noteLive("lock %x held by %s until %s", key, l.Cid, time.Unix(0, l.Exp).UTC().Format(time.RFC3339))
						break
					}
				}
			}
		case cls.log:
			if off := logStampOff(key); off >= 0 && binary.BigEndian.Uint64(key[off:off+8]) > e.st.SrcStamp {
				return nil, fmt.Errorf("log key %x has a stamp above the stamp sequence %d", key, e.st.SrcStamp)
			}
		case histTags[tag]:
			if len(key) > stampLen && binary.BigEndian.Uint64(key[len(key)-stampLen:]) > e.st.SrcStamp {
				return nil, fmt.Errorf("history key %x has a stamp above the stamp sequence %d", key, e.st.SrcStamp)
			}
		}

		logical.add(key, val)
		e.st.Keys++
		e.st.Bytes += int64(len(key) + len(val))
		if emit != nil {
			if err := emit(key, val); err != nil {
				return nil, err
			}
		}
	}
	if hi != len(hs) {
		return nil, fmt.Errorf("internal: %d of %d heads not written", len(hs)-hi, len(hs))
	}
	if lastClock > cutoff {
		e.noteLive("the clock was marked at %s (a metad ran)", time.Unix(0, lastClock).UTC().Format(time.RFC3339))
	}
	e.raw = raw.sum()
	d := logical.sum()
	e.st.Digest = hex.EncodeToString(d[:])
	return e, nil
}

func keyOf(r []any) []byte {
	if r == nil {
		return nil
	}
	return rowKey(r)
}

type headKV struct{ k, v []byte }

func headKeyAt(hs []headKV, i int) []byte {
	if i >= len(hs) {
		return nil
	}
	return hs[i].k
}

// copyWriter batches sets into transactions of at most copyTxnBytes.
type copyWriter struct {
	kv    KV
	batch []KVPair
	size  int
}

func (w *copyWriter) add(k, v []byte) error {
	if len(w.batch) > 0 && (w.size+len(k)+len(v) > copyTxnBytes || len(w.batch) >= copyTxnKeys) {
		if err := w.flush(); err != nil {
			return err
		}
	}
	w.batch = append(w.batch, KVPair{Key: k, Value: v})
	w.size += len(k) + len(v)
	return nil
}

func (w *copyWriter) flush() error {
	if len(w.batch) == 0 {
		return nil
	}
	b := w.batch
	if _, _, _, err := w.kv.Update(func(t Tx) (any, error) {
		for _, p := range b {
			t.Set(p.Key, p.Value)
		}
		return nil, nil
	}); err != nil {
		return fmt.Errorf("target write: %w", err)
	}
	w.batch, w.size = nil, 0
	return nil
}

// readPage reads up to copyPage keys of kv at or after begin.
func readPage(kv KV, begin []byte) ([]KVPair, error) {
	r, err := kv.Read(func(t Tx) (any, error) { return t.SnapGetRange(begin, copyEnd, copyPage).Get() })
	if err != nil {
		return nil, err
	}
	return r.([]KVPair), nil
}

// storeDigest: the digest of kv's tuple keys and values (as the export
// computes it) and their number.
func storeDigest(kv KV) (string, int64, error) {
	h := newPairHash()
	for begin := copyBegin; ; {
		page, err := readPage(kv, begin)
		if err != nil {
			return "", 0, err
		}
		for _, p := range page {
			h.add(p.Key, p.Value)
		}
		if len(page) < copyPage {
			break
		}
		begin = append(append([]byte(nil), page[len(page)-1].Key...), 0)
	}
	d := h.sum()
	return hex.EncodeToString(d[:]), h.n, nil
}
