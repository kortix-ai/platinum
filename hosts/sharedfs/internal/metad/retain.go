package metad

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Version history of a shared volume, on top of the MVCC rows (mvcc.go).
//
// Every write already appends history rows keyed by its stamp, so a version
// of the volume is a stamp: a snapshot names one ("snap", name) → stamp and
// pins it for history GC; creating it is one small transaction whatever the
// volume holds, and nothing on the write path changes. A snapshot also
// carries ("snapm", name) → {ns, kind}: when metad made it and why (wire2
// Snap*), which retention reads. Older snapshots have no such row and are
// kept like tags.
//
// Retention (Retain) follows the block volumes' rules (apps/api vol/gc.ts
// computeRetained): the newest KeepLast non-tag snapshots stay; so does
// every one younger than Days, thinned to the newest per 10 minutes once
// older than an hour unless its kind is api, restore or fork; tags stay
// until removed. Then history GC runs with the retention horizon as its
// cutoff: what no retained snapshot, fork and no point after the horizon
// can read is deleted. Stamps are not a clock on every store (PostgreSQL
// xids), so each pass records a clock mark ("clk", ns) → head stamp and the
// cutoff is the newest mark at or before the horizon: history is kept at
// most one pass longer than the rule says, never shorter.
//
// Chunks are never copied by any of this: a snapshot, a fork and a restore
// name the chunks the version already names. Reach lists them.

type snapMeta struct {
	Ns   int64  `json:"ns"`
	Kind string `json:"k,omitempty"`
	// the volume's statfs counters when it was made (one at an earlier
	// point carries another's of that point, or none)
	Files int64 `json:"f,omitempty"`
	Bytes int64 `json:"b,omitempty"`
}

func (k *keys) snapMeta(name string) []byte { return cat(k.p, pack("snapm", name)) }
func (k *keys) clockPrefix() []byte         { return cat(k.p, pack("clk")) }
func (k *keys) clock(ns int64) []byte       { return cat(k.clockPrefix(), pack(uint64(ns))) }
func (k *keys) gcAt() []byte                { return cat(k.p, pack("gcat")) }

func validSnapKind(k string) bool {
	switch k {
	case "", wire2.SnapTag, wire2.SnapAPI, wire2.SnapRestore, wire2.SnapFork, wire2.SnapAuto:
		return true
	}
	return false
}

// snapStableWait bounds how long a snapshot waits for its stamp to be
// stable (stableAt).
var snapStableWait = 10 * time.Second

// stableAt waits until every transaction with a stamp at or below st has
// finished, so a read at st answers the same from now on. On PostgreSQL
// in xid mode a stamp is a transaction id, and one with a lower id can
// still commit after a higher one; the head (xmin - 1) passes st only when
// none is in flight. Group mode and FDB stamp in commit order: the head is
// already there.
func (v *Volume) stableAt(st []byte) {
	t0 := time.Now()
	for {
		h, err := v.head()
		if err == nil && bytes.Compare(h, st) >= 0 {
			return
		}
		if time.Since(t0) > snapStableWait {
			log.Printf("metad: %s: snapshot stamp %x not stable after %v (head %x, %v)", v.name, st, snapStableWait, h, err)
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// snapshotOpt names the volume as of now (at nil) or as of at.
func (v *Volume) snapshotOpt(name, kind string, at []byte, replace bool) (*wire2.RespL, int) {
	if !v.mvcc {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "volume predates MVCC"}}, 0
	}
	if name == "" || len(name) > 200 {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "bad snapshot name"}}, 0
	}
	if !validSnapKind(kind) {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "bad snapshot kind"}}, 0
	}
	if v.beforeFork(at) {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: beforeForkDetail}}, 0
	}
	now := time.Now().UnixNano()
	var files, nbytes int64
	snap := func(tx Tx) (any, error) {
		if !replace && must(tx.Get(v.k.snap(name))) != nil {
			return nil, fail(wire2.EEXIST, "snapshot %s exists", name)
		}
		m := snapMeta{Ns: now, Kind: kind}
		put := func() {
			files, nbytes = m.Files, m.Bytes
			meta, _ := json.Marshal(m)
			tx.Set(v.k.snapMeta(name), meta)
		}
		if at == nil {
			m.Files, m.Bytes, _ = countersAt(tx, v.k, nil, nil, nil)
			put()
			tx.SetVersionstampedValue(v.k.snap(name), make([]byte, stampLen), 0)
			// FDB: the head moves with it (PostgreSQL drops this write)
			tx.SetVersionstampedValue(v.k.head(), make([]byte, stampLen), 0)
			return nil, nil
		}
		head := must(tx.SnapGet(v.k.head()))
		if bytes.Compare(at, head) > 0 {
			return nil, fail(wire2.EINVAL, "snapshot stamp is in the future")
		}
		// as a fork at a point: refused below the history floor unless at is a pin
		if err := v.checkPoint(tx, at); err != nil {
			return nil, err
		}
		var err error
		if m.Files, m.Bytes, err = countersAt(tx, v.k, at, head, nil); errors.Is(err, errCountMoved) {
			// not counted here: a checkpoint of a busy volume comes this way
			// every time. What another snapshot of the point recorded, or none
			// (0, 0: the control plane counts it when someone lists it)
			m.Files, m.Bytes = recordedAt(tx, v.k, at)
		}
		put()
		tx.Set(v.k.snap(name), at)
		return at, nil
	}
	r, stamp, n, err := v.srv.kv.Update(snap)
	if err != nil {
		return resultL(nil, err), n
	}
	if b, ok := r.([]byte); ok && b != nil {
		stamp = b
	} else {
		v.stableAt(stamp)
	}
	return &wire2.RespL{Resp: wire2.Resp{Stamp: stampHex(stamp)}, Snaps: []wire2.Snap{{Name: name, Stamp: stampHex(stamp), Ns: now, Kind: kind, Files: files, Bytes: nbytes}}}, n
}

// errCountMoved: the volume changed after countPoint found its counters of
// now good for the point: count again (atPoint).
var errCountMoved = errors.New("the volume changed while it was counted")

// recordedAt: the counters a snapshot of the point at recorded (0, 0: none did).
func recordedAt(tx Tx, k *keys, at []byte) (int64, int64) {
	st := stampHex(at)
	for _, s := range readSnaps(tx, k) {
		if s.Stamp == st && (s.Files != 0 || s.Bytes != 0) {
			return s.Files, s.Bytes
		}
	}
	return 0, 0
}

// countersAt: the volume's counters (files, bytes) as of at, for a snapshot
// or a fork made there. The counters are kept for now only, so they are the
// answer at the head and when nothing changed after at (the newest log entry
// is at or below it); otherwise pc is, counted before this transaction: what
// the volume held at a point never changes.
func countersAt(tx Tx, k *keys, at, head []byte, pc *pointCount) (int64, int64, error) {
	if pc != nil {
		return pc.files, pc.bytes, nil
	}
	if at != nil && !bytes.Equal(at, head) {
		if ch := lastChange(tx, k); ch == nil || bytes.Compare(ch, at) > 0 {
			return 0, 0, errCountMoved
		}
	}
	return leInt(must(tx.SnapGet(k.stat("files")))), leInt(must(tx.SnapGet(k.stat("bytes")))), nil
}

// atPoint runs do with the volume's counters as of at, again when a write
// landed between the count and do's transaction.
func (v *Volume) atPoint(at []byte, do func(*pointCount) (int, error)) (n int, err error) {
	for try := 0; try < 5; try++ {
		pc, cerr := v.countPoint(at)
		if errors.Is(cerr, errTooManyInodes) {
			return n, fail(wire2.EINVAL, "this volume holds too many files to branch from that version; branch from the latest files")
		} else if cerr != nil {
			return n, cerr
		}
		var m int
		m, err = do(pc)
		n += m
		if !errors.Is(err, errCountMoved) {
			return n, err
		}
	}
	return n, err
}

func (v *Volume) unsnapshot(name string) (*wire2.RespL, int) {
	_, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		if must(tx.Get(v.k.snap(name))) == nil {
			return nil, fail(wire2.ENOENT, "no snapshot %s", name)
		}
		tx.Clear(v.k.snap(name))
		tx.Clear(v.k.snapMeta(name))
		return nil, nil
	})
	if err != nil {
		return resultL(nil, err), n
	}
	return &wire2.RespL{}, n
}

// readSnaps: the volume's snapshots with their meta, oldest stamp first.
func readSnaps(tx Tx, k *keys) []wire2.Snap {
	pre := cat(k.p, pack("snap"))
	b, e := prefixRange(pre)
	mpre := cat(k.p, pack("snapm"))
	mb, me := prefixRange(mpre)
	sf, mf := tx.GetRange(b, e, 0), tx.GetRange(mb, me, 0)
	metas := map[string]snapMeta{}
	for _, kv := range mustRange(mf) {
		if n, _, err := decodeStr(kv.Key[len(mpre):]); err == nil {
			var m snapMeta
			if json.Unmarshal(kv.Value, &m) == nil {
				metas[n] = m
			}
		}
	}
	var out []wire2.Snap
	for _, kv := range mustRange(sf) {
		if n, _, err := decodeStr(kv.Key[len(pre):]); err == nil {
			m := metas[n]
			out = append(out, wire2.Snap{Name: n, Stamp: stampHex(kv.Value), Ns: m.Ns, Kind: m.Kind, Files: m.Files, Bytes: m.Bytes})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Stamp != out[j].Stamp {
			return out[i].Stamp < out[j].Stamp
		}
		return out[i].Ns < out[j].Ns
	})
	return out
}

// lastChange: the stamp of the volume's newest log entry (nil: none kept).
func lastChange(tx Tx, k *keys) []byte {
	var fs [logBuckets]RangeFuture
	var pre [logBuckets][]byte
	for b := 0; b < logBuckets; b++ {
		pre[b] = k.logPrefix(b)
		lo, hi := prefixRange(pre[b])
		fs[b] = tx.GetRangeRev(lo, hi, 1)
	}
	var best []byte
	for b := 0; b < logBuckets; b++ {
		for _, kv := range mustRange(fs[b]) {
			if len(kv.Key) >= len(pre[b])+stampLen {
				st := kv.Key[len(pre[b]) : len(pre[b])+stampLen]
				if bytes.Compare(st, best) > 0 {
					best = append([]byte(nil), st...)
				}
			}
		}
	}
	return best
}

const (
	retainHour   = int64(time.Hour)
	retainBucket = int64(10 * time.Minute)
)

// RetainedSnaps: which snapshots stay (by name) under the rules, as
// computeRetained in the control plane decides it for block commits.
func RetainedSnaps(snaps []wire2.Snap, now int64, keepLast int, days float64) map[string]bool {
	keep := map[string]bool{}
	horizon := now - int64(days*float64(24*time.Hour))
	var commits []wire2.Snap
	for _, s := range snaps {
		if s.Kind == "" || s.Kind == wire2.SnapTag {
			keep[s.Name] = true
			continue
		}
		commits = append(commits, s)
	}
	// newest first: by stamp, then by time
	sort.SliceStable(commits, func(i, j int) bool {
		if commits[i].Stamp != commits[j].Stamp {
			return commits[i].Stamp > commits[j].Stamp
		}
		return commits[i].Ns > commits[j].Ns
	})
	for i, s := range commits {
		if i < keepLast {
			keep[s.Name] = true
		}
	}
	taken := map[int64]bool{}
	for _, s := range commits {
		if s.Ns < horizon {
			continue
		}
		if now-s.Ns <= retainHour || s.Kind != wire2.SnapAuto {
			keep[s.Name] = true
			continue
		}
		if b := s.Ns / retainBucket; !taken[b] {
			taken[b] = true
			keep[s.Name] = true
		}
	}
	return keep
}

// retain runs one retention pass of the volume.
func (v *Volume) retain(r *wire2.RetainReq) (*wire2.RespL, int) {
	if !v.mvcc {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "volume predates MVCC"}}, 0
	}
	if r == nil || r.KeepLast < 1 || r.Days <= 0 {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "retain: keep_last >= 1 and days > 0 are required"}}, 0
	}
	res, err := Retain(v.srv.kv, v.srv.cfg.Prefix, v.name, *r, func(name string) ([]byte, error) {
		out, _ := v.snapshotOpt(name, wire2.SnapAuto, nil, false)
		if out.Errno != 0 {
			return nil, fmt.Errorf("auto snapshot: %s", out.Detail)
		}
		st, _ := parseStamp(out.Stamp)
		return st, nil
	})
	if err != nil {
		return &wire2.RespL{Resp: wire2.Resp{Errno: kvErrno(err), Detail: err.Error()}}, 0
	}
	return &wire2.RespL{Retained: res}, 0
}

// Retain is one retention pass of vol (ORetain; also `sharedfs metad-gc
// -retain`). snap takes the automatic snapshot (nil: none is taken).
func Retain(kv KV, prefix, vol string, r wire2.RetainReq, snap func(name string) ([]byte, error)) (*wire2.RetainResult, error) {
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		return nil, err
	}
	now := r.NowNs
	if now == 0 {
		now = time.Now().UnixNano()
	}
	out := &wire2.RetainResult{}
	type state struct {
		snaps  []wire2.Snap
		change []byte
	}
	read := func() (*state, error) {
		x, err := kv.Read(func(tx Tx) (any, error) {
			return &state{snaps: readSnaps(tx, k), change: lastChange(tx, k)}, nil
		})
		if err != nil {
			return nil, err
		}
		return x.(*state), nil
	}
	st, err := read()
	if err != nil {
		return nil, err
	}
	if r.Auto && snap != nil && !r.Dry && st.change != nil {
		var newest []byte
		for _, s := range st.snaps {
			if b, _ := hex.DecodeString(s.Stamp); bytes.Compare(b, newest) > 0 {
				newest = b
			}
		}
		if bytes.Compare(st.change, newest) > 0 {
			name := fmt.Sprintf("auto-%d", now)
			stamp, err := snap(name)
			if err != nil {
				return nil, err
			}
			out.Auto = &wire2.Snap{Name: name, Stamp: stampHex(stamp), Ns: now, Kind: wire2.SnapAuto}
			if st, err = read(); err != nil {
				return nil, err
			}
		}
	}
	keep := RetainedSnaps(st.snaps, now, r.KeepLast, r.Days)
	for _, s := range st.snaps {
		if !keep[s.Name] {
			out.Expired = append(out.Expired, s.Name)
		}
	}
	out.Kept = len(st.snaps) - len(out.Expired)
	horizon := now - int64(r.Days*float64(24*time.Hour))
	if r.Dry {
		return out, nil
	}
	// expire, then mark the clock, then (maybe) GC: GC reads the pins after
	// the expiry committed, so it never keeps rows only for an expired pin
	// and never drops rows a retained one reads
	if err := inParts(len(out.Expired), 500, func(a, b int) error {
		_, _, _, err := kv.Update(func(tx Tx) (any, error) {
			for _, n := range out.Expired[a:b] {
				tx.Clear(k.snap(n))
				tx.Clear(k.snapMeta(n))
			}
			return nil, nil
		})
		return err
	}); err != nil {
		return out, err
	}
	var cutoff []byte
	var lastGC int64
	if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
		head := must(tx.SnapGet(k.head()))
		if head != nil {
			tx.Set(k.clock(now), head)
		}
		cutoff, lastGC = nil, 0
		if b := must(tx.Get(k.gcAt())); len(b) == 8 {
			lastGC = int64(binary.BigEndian.Uint64(b))
		}
		// the newest mark at or before the horizon is the cutoff; older
		// ones are of no further use
		lo, _ := prefixRange(k.clockPrefix())
		var older []KVPair
		for _, kv := range mustRange(tx.GetRange(lo, cat(k.clock(horizon), []byte{0x00}), 0)) {
			older = append(older, kv)
		}
		if len(older) > 0 {
			cutoff = append([]byte(nil), older[len(older)-1].Value...)
			for _, kv := range older[:len(older)-1] {
				tx.Clear(kv.Key)
			}
		}
		return nil, nil
	}); err != nil {
		return out, err
	}
	// On the real clock the store's own stamp clock (StampAtAge: the
	// PostgreSQL clock marks, FDB's version clock) gives the horizon's
	// stamp directly; the volume's marks remain the cutoff for a pass on
	// a given clock (NowNs) and mark the volume as one Retain collects
	// (gcsched.go skips it).
	if r.NowNs == 0 {
		if s, err := StampAtAge(kv, time.Duration(time.Now().UnixNano()-horizon)); err == nil && len(s) == stampLen {
			cutoff = s
		}
	}
	if cutoff == nil || len(cutoff) != stampLen {
		return out, nil
	}
	if r.GCEveryS > 0 && now-lastGC < r.GCEveryS*int64(time.Second) {
		return out, nil
	}
	fl, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(k.gcFloorKey())), nil })
	if err != nil {
		return out, err
	}
	if f, _ := fl.([]byte); f != nil && bytes.Compare(f, cutoff) >= 0 {
		return out, nil // already collected up to there
	}
	out.Cutoff = stampHex(cutoff)
	gs, err := GC(kv, prefix, vol, cutoff, false)
	if err != nil {
		return out, err
	}
	out.GCRan, out.Scanned, out.Deleted, out.Collapsed = true, gs.Scanned, gs.Deleted, gs.Collapsed
	if _, err := TrimLog(kv, prefix, vol, cutoff); err != nil {
		return out, err
	}
	_, _, _, err = kv.Update(func(tx Tx) (any, error) {
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(now))
		tx.Set(k.gcAt(), b[:])
		return nil, nil
	})
	return out, err
}

// ---------------- reach: history → chunks ----------------

// ReachStats: what Reach visited.
type ReachStats struct {
	Inodes     int64 `json:"inodes"`      // inode records read (live and history)
	ListBlocks int64 `json:"list_blocks"` // chunk-list blocks walked
	Chunks     int64 `json:"chunks"`      // distinct chunk names reached
}

// Reach calls fn once for every chunk (sha256 hex of its raw bytes) that
// volume vol can still read: at its head, at any retained snapshot, at any
// fork stamp a child holds, and at any point after its history floor.
//
// It needs no knowledge of snapshots. History GC (GC, Retain) deletes
// exactly the inode history rows no retained read point reaches, so the
// inode records still stored, live ("i") and history ("ih"; "hist" on
// volumes without MVCC), ARE the versions the volume can read, and each
// names its chunks: C1 (one-chunk versions, the small-file blobs too), its
// chunk-list tree (LR), or ("c", ino, ver, idx) rows for versions written
// before list trees. A fork child reads its parent's rows as of the fork
// stamp, and those stay in the parent (its "child" pin), so the union of
// Reach over every volume is the store's whole reach; a volume with a
// child must not be wiped while the child exists.
//
// A chunk collector over the store (none runs today) keeps every chunk in
// that union and every chunk younger than its grace window (uploaded by a
// client, not yet named by a publish), and it runs after history GC, never
// interleaved with a GC of the same volume that could still delete rows
// (deleting a row only shrinks the reach).
func Reach(kv KV, prefix, vol string, seen map[string]bool, fn func(sha string)) (ReachStats, error) {
	var st ReachStats
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		return st, err
	}
	if seen == nil {
		seen = map[string]bool{}
	}
	lbSeen := map[clist.Hash]bool{}
	emit := func(s string) {
		if s != "" && !seen[s] {
			seen[s] = true
			st.Chunks++
			fn(s)
		}
	}
	// A KV.Read callback can run again. Publish names and advance the scan
	// only after it succeeds; even a discarded attempt must not mark a
	// list block seen, increment a counter or invoke the caller.
	for _, tag := range []string{"i", "ih", "hist"} {
		b, e := prefixRange(cat(k.p, pack(tag)))
		for {
			r, err := kv.Read(func(tx Tx) (any, error) {
				return tx.GetRange(b, e, sweepPage).Get()
			})
			if err != nil {
				return st, fmt.Errorf("%s page: %w", tag, err)
			}
			rows := r.([]KVPair)
			var roots []clist.Hash
			for _, p := range rows {
				if isTomb(p.Value) {
					continue
				}
				in, err := decInode(p.Value)
				if err != nil {
					return st, fmt.Errorf("%s row %x: %w", tag, p.Key, err)
				}
				st.Inodes++
				if in == nil || in.Type != "f" || in.NChunks == 0 {
					continue
				}
				switch {
				case c1Only(in):
					emit(in.C1)
				case in.LR != "":
					root, err := clist.Parse(in.LR)
					if err != nil {
						return st, err
					}
					roots = append(roots, root)
				default:
					if err := reachLegacyChunks(kv, p, k.chunkPrefix(in.Ino, in.Ver), emit); err != nil {
						return st, err
					}
				}
			}
			if err := reachLists(kv, prefix, roots, lbSeen, &st, emit); err != nil {
				return st, err
			}
			if len(rows) < sweepPage {
				break
			}
			b = cat(rows[len(rows)-1].Key, []byte{0})
		}
	}
	return st, nil
}

// Before list trees, a version named per-index rows, not immutable blocks.
// Check the exact referring inode in the same snapshot as each range. If it
// changed or disappeared, fail rather than silently return a smaller keep set.
func reachLegacyChunks(kv KV, inode KVPair, cp []byte, emit func(string)) error {
	b, e := prefixRange(cp)
	for {
		r, err := kv.Read(func(tx Tx) (any, error) {
			anchor := tx.SnapGet(inode.Key)
			rows := tx.GetRange(b, e, sweepPage)
			if !bytes.Equal(must(anchor), inode.Value) {
				return nil, fmt.Errorf("reach: inode %x changed during legacy chunk scan", inode.Key)
			}
			return rows.Get()
		})
		if err != nil {
			return err
		}
		rows := r.([]KVPair)
		for _, p := range rows {
			emit(hex.EncodeToString(p.Value))
		}
		if len(rows) < sweepPage {
			return nil
		}
		b = cat(rows[len(rows)-1].Key, []byte{0})
	}
}

// As in the blob sweep, list blocks are immutable and their hash is checked
// at each step. Read a bounded batch of them per snapshot, not the whole
// tree in the inode transaction. Issue all futures before waiting on any.
func reachLists(kv KV, prefix string, roots []clist.Hash, seen map[clist.Hash]bool, st *ReachStats, emit func(string)) error {
	const batchSize = 128 // at most 4 MiB of full blocks plus their tags
	lbp := pack(prefix + "-lb")
	var pending []clist.Hash
	queue := func(h clist.Hash) {
		if !seen[h] {
			seen[h] = true
			pending = append(pending, h)
		}
	}
	for _, h := range roots {
		queue(h)
	}
	for len(pending) > 0 {
		n := min(batchSize, len(pending))
		batch := pending[:n]
		pending = pending[n:]
		r, err := kv.Read(func(tx Tx) (any, error) {
			fs := make([]Future, len(batch))
			for i, h := range batch {
				fs[i] = tx.SnapGet(cat(lbp, h[:]))
			}
			out := make([][]byte, len(batch))
			for i, f := range fs {
				out[i] = must(f)
			}
			return out, nil
		})
		if err != nil {
			return fmt.Errorf("reach list block batch: %w", err)
		}
		for i, block := range r.([][]byte) {
			h := batch[i]
			if block == nil {
				return fmt.Errorf("list block %s missing", h)
			}
			tag, entries, err := clist.Decode(h, block)
			if err != nil {
				return err
			}
			st.ListBlocks++
			for _, e := range entries {
				if tag == 1 {
					emit(clist.Name(e))
				} else {
					queue(e)
				}
			}
		}
	}
	return nil
}

// Volumes lists the volumes registered under prefix: every volume created
// since short ids (volid.go). A volume still keyed by its name (made before
// short ids) has no registry row and is not listed; a caller that knows of
// one passes it to ReachAll by name.
func Volumes(kv KV, prefix string) ([]string, error) {
	var out []string
	reg := vidCounterKey(prefix)
	b, e := prefixRange(reg)
	err := scanRange(kv, b, e, func(p KVPair) {
		if s, _, err := decodeStr(p.Key[len(reg):]); err == nil {
			out = append(out, s)
		}
	})
	return out, err
}

// ReachAll is a chunk collector's keep set: fn is called once for every
// chunk (sha256 hex of its raw bytes) any volume of the store can still
// read (Reach over Volumes, plus the named legacy volumes), so every chunk
// a retained snapshot, a fork stamp or a head names. A chunk shared by
// several volumes is reported once. Run it after history GC; a chunk
// uploaded but not yet published is not in it (the collector's grace
// window covers those).
func ReachAll(kv KV, prefix string, legacy []string, fn func(sha string)) (ReachStats, error) {
	var total ReachStats
	vols, err := Volumes(kv, prefix)
	if err != nil {
		return total, err
	}
	seen := map[string]bool{}
	for _, v := range append(vols, legacy...) {
		st, err := Reach(kv, prefix, v, seen, fn)
		if errors.Is(err, errNoVolume) {
			continue // wiped between the listing and its walk
		}
		if err != nil {
			return total, fmt.Errorf("reach %s: %w", v, err)
		}
		total.Inodes += st.Inodes
		total.ListBlocks += st.ListBlocks
		total.Chunks += st.Chunks
	}
	return total, nil
}
