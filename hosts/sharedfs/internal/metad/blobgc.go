package metad

// Chunk-row sweep: deletes the store-wide rows no version names any more.
//
// Two row kinds are content-addressed and shared by every volume of the
// store, so no volume's history GC can delete them:
//
//   - small-file blob rows, (prefix-oblob, org)|sha and (prefix-blob)|sha
//     (smallfiles.go), named by a one-chunk version's C1 and by the leaves
//     of a list that was cut from such a version;
//   - chunk-list blocks, (prefix-lb)|name (chunklist.go), named by a
//     version's list root (LR) and by the nodes above them.
//
// Writers dedupe against them (a list block already stored is not written
// again), so a sweep that marks what the inode rows name and then deletes
// the rest would race a writer that found a row present after the mark and
// names it in a commit before the delete. Claims close that race.
//
// Claims. A claim is one row per name, (prefix-gcc)|name → the versionstamp
// of the newest transaction that named it, written with a versionstamped
// value (no read, so no conflict between writers). A transaction writes a
// claim for every blob row it writes (smallChunk), every list block it
// writes or finds present (putBlocks; a block found present is also read
// with a conflict), and the C1 and list root of every inode record it
// writes (putInode, land). The store stamps in commit order (memKV, FDB),
// so a claim newer than a read version was committed after it.
//
// A pass (SweepChunkRows), run inside the scheduled GC pass (gcsched.go),
// holding the sweep lease (one pass at a time, below):
//
//  1. rv0 = the store's read version.
//  2. Candidates: every blob and list-block row (one shard of names at a
//     time when there are many).
//  3. Mark: every inode record of every volume under the prefix (live "i",
//     history "ih" and "hist", found by skipping through the prefix's
//     key range, so volumes the short-id registry does not list are seen
//     too) and every legacy ("c") chunk row: C1, list roots, every block of
//     each list tree and every name in its leaves.
//  4. Wait until the store's version is a transaction lifetime past the
//     end of the mark (FDB: no transaction that read before then can still
//     commit), then read the claims: every name claimed after rv0, and the
//     tree under it, is kept.
//  5. Delete the unmarked candidates, ~256 names per transaction; each
//     reads the name's claim with a conflict and keeps the row if the claim
//     is newer than rv0.
//  6. Clear the claims at or below rv0 (each re-read with a conflict).
//
// Why that is enough: take a row named at the end of the pass that the
// mark did not reach. Some transaction W wrote the reference after the mark
// read that key, and W claimed the name it wrote (C1, list root, every block
// it wrote or deduped). If step 4 read W's claim, the tree under it was
// marked. If not, W committed after step 4, so (the wait) it read after the
// mark ended: every block W reused without writing came from a record W
// read (the version it patched, a history row it restored, a fork parent's
// row), which existed then and when the mark read it — unless another such
// writer replaced it in between, and the same holds for that one, back to a
// record the mark read. So every block the reference reaches was marked or
// claimed by its writer; step 5 reads that claim with a conflict, and a
// block found present by putBlocks is read with one too, so a delete and a
// dedupe of the same row cannot both commit.
//
// Rollout. A metad without this code writes no claims, so it can race a
// pass. Passes therefore only delete once claims have been written for the
// grace (the scheduled GC's -gc-keep) and no write without a claim has been
// seen: every pass checks the history rows ("ih", MVCC volumes) written
// since the last pass against the claims, and one that names a chunk with
// no claim at least as new as itself restarts the grace. The state row
// (prefix-gccs) holds when claims were first seen on (and last restarted)
// and the read version the last pass checked from.
//
// PostgreSQL stamps are transaction ids, not commit order: no claims are
// written and no pass runs there.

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

// sweepStore: a store whose versionstamps are commit versions, comparable
// with its read versions. txnLifeVersions: how far (in versions) a
// transaction's read version can trail its commit version.
type sweepStore interface{ txnLifeVersions() int64 }

// memKV transactions run under one lock: read and commit at one version.
func (kv *memKV) txnLifeVersions() int64 { return 0 }

func claimPrefix(prefix string) []byte           { return pack(prefix + "-gcc") }
func claimKey(prefix string, name []byte) []byte { return cat(claimPrefix(prefix), name) }
func sweepStateKey(prefix string) []byte         { return pack(prefix + "-gccs") }
func sweepLeaseKey(prefix string) []byte         { return pack(prefix + "-gccl") }

// One pass at a time: a pass deletes the claims at or below its rv0, which
// a pass that started earlier (lower rv0) still needs. A pass holds the
// sweep lease (prefix-gccl) → {id, expiry}, renews it while it runs, and
// every transaction that deletes (rows or claims) checks it with a
// conflict, so a pass whose lease lapsed deletes nothing more.
var sweepLeaseTTL = 2 * time.Minute

type sweepLease struct {
	ID  string `json:"id"`
	Exp int64  `json:"exp_ns"`
}

var errSweepLease = errors.New("sweep lease lost")

// takeLease takes (or renews) the lease for id; false: another pass holds it.
func takeLease(kv KV, prefix, id string) (bool, error) {
	r, _, _, err := kv.Update(func(tx Tx) (any, error) {
		now := time.Now().UnixNano()
		if b := must(tx.Get(sweepLeaseKey(prefix))); b != nil {
			var l sweepLease
			if json.Unmarshal(b, &l) == nil && l.ID != id && l.Exp > now {
				return false, nil
			}
		}
		b, _ := json.Marshal(sweepLease{ID: id, Exp: now + int64(sweepLeaseTTL)})
		tx.Set(sweepLeaseKey(prefix), b)
		return true, nil
	})
	if err != nil {
		return false, err
	}
	return r.(bool), nil
}

// holdsLease (inside a deleting transaction, with a conflict): id still
// holds an unexpired lease.
func holdsLease(tx Tx, prefix, id string) error {
	var l sweepLease
	if b := must(tx.Get(sweepLeaseKey(prefix))); b == nil || json.Unmarshal(b, &l) != nil || l.ID != id || l.Exp <= time.Now().UnixNano() {
		return errSweepLease
	}
	return nil
}

func dropLease(kv KV, prefix, id string) {
	kv.Update(func(tx Tx) (any, error) {
		if holdsLease(tx, prefix, id) == nil {
			tx.Clear(sweepLeaseKey(prefix))
		}
		return nil, nil
	})
}

// claim records that this transaction names chunk-row name (32 bytes).
func (c *txc) claim(name []byte) {
	if !c.v.srv.claims || len(name) != 32 {
		return
	}
	c.tx.SetVersionstampedValue(claimKey(c.v.srv.cfg.Prefix, name), make([]byte, stampLen), 0)
}

// claimRefs claims what inode record in names: its C1 and its list root.
func (c *txc) claimRefs(in *wire2.Inode) {
	if !c.v.srv.claims || in == nil || in.NChunks == 0 {
		return
	}
	for _, s := range [2]string{in.C1, in.LR} {
		if len(s) == 64 {
			if b, err := hex.DecodeString(s); err == nil {
				c.claim(b)
			}
		}
	}
}

// stampVer: the commit version in a versionstamp's first 8 bytes.
func stampVer(st []byte) int64 {
	if len(st) < 8 {
		return 0
	}
	return int64(binary.BigEndian.Uint64(st))
}

type sweepState struct {
	Since int64 `json:"since_ns"` // claims on since (restarted by an unclaimed write)
	RV    int64 `json:"rv"`       // the last pass's rv0: history rows after it are checked
}

// SweepOpts: a pass's knobs.
type SweepOpts struct {
	Grace time.Duration // deletes wait until claims have been on this long
	Dry   bool          // mark and count, delete nothing, write nothing
	Now   time.Time     // zero: time.Now()

	shardCap  int    // candidates per shard (0: sweepShardCap)
	afterMark func() // tests: runs after step 4, before the deletes
}

// SweepStats: what a pass did.
type SweepStats struct {
	Shards        int    `json:"shards"`
	Volumes       int64  `json:"volumes"`
	Inodes        int64  `json:"inodes"`
	ListBlocks    int64  `json:"list_blocks"`
	Candidates    int64  `json:"candidates"`
	Garbage       int64  `json:"garbage"`        // unmarked candidate rows
	Deleted       int64  `json:"deleted"`        // rows cleared
	Claimed       int64  `json:"claimed"`        // unmarked rows kept for a claim newer than rv0
	ClaimsTrimmed int64  `json:"claims_trimmed"` // claims at or below rv0 cleared
	Held          string `json:"held,omitempty"` // why nothing was deleted
}

// sweepShardCap: candidates held in memory per shard (~100 B each).
const sweepShardCap = 4 << 20

const sweepPage = 1000

type sweepCand struct {
	h   [32]byte
	key []byte
}

type sweeper struct {
	kv     KV
	prefix string
	rv0    int64
	st     *SweepStats
	lease  string // the sweep lease's id (deletes check it)

	lo, hi int // the shard: names whose first byte is in [lo, hi)
	cands  []sweepCand
	marked []bool
	seen   map[[32]byte]bool // list blocks walked this shard

	checkFrom int64 // > 0: collect history rows newer than this (rollout check)
	checks    []sweepCheck
}

// sweepCheck: a history row (stamp) naming h, checked against h's claim.
type sweepCheck struct {
	h     [32]byte
	stamp [stampLen]byte
	where string
}

// SweepChunkRows runs one pass (see the top of this file).
func SweepChunkRows(kv KV, prefix string, o SweepOpts) (SweepStats, error) {
	var st SweepStats
	ss, ok := kv.(sweepStore)
	if !ok {
		st.Held = "store stamps are not commit versions"
		return st, nil
	}
	now := o.Now
	if now.IsZero() {
		now = time.Now()
	}
	capN := o.shardCap
	if capN <= 0 {
		capN = sweepShardCap
	}
	id := newStoreID()
	if ok, err := takeLease(kv, prefix, id); err != nil || !ok {
		if err == nil {
			st.Held = "another pass is running"
		}
		return st, err
	}
	defer dropLease(kv, prefix, id)
	done := make(chan struct{})
	defer close(done)
	go func() {
		t := time.NewTicker(sweepLeaseTTL / 4)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				if ok, err := takeLease(kv, prefix, id); err == nil && !ok {
					return // lost: the deletes' check stops the pass
				}
			}
		}
	}()
	rv0, err := kv.ReadVersion()
	if err != nil {
		return st, err
	}
	state, err := readSweepState(kv, prefix)
	if err != nil {
		return st, err
	}
	first := state == nil
	if first {
		state = &sweepState{Since: now.UnixNano(), RV: rv0}
	}
	switch {
	case o.Dry:
		st.Held = "dry run"
	case now.UnixNano()-state.Since < int64(o.Grace):
		st.Held = fmt.Sprintf("claims on for %v of %v", time.Duration(now.UnixNano()-state.Since).Round(time.Second), o.Grace)
	}
	sw := &sweeper{kv: kv, prefix: prefix, rv0: rv0, st: &st, lease: id}
	if !first {
		sw.checkFrom = state.RV
	}
	var claims map[[32]byte][]byte
	for lo := 0; lo < 256; {
		sw.lo, sw.hi, sw.cands, sw.marked, sw.seen = lo, 256, nil, nil, map[[32]byte]bool{}
		if err := sw.collect(capN); err != nil {
			return st, err
		}
		st.Shards++
		st.Candidates += int64(len(sw.cands))
		if err := sw.markAll(); err != nil {
			return st, err
		}
		if st.Held == "" {
			// no transaction that read before the mark ended can commit
			// after this: one whose claim the read below misses read
			// after the mark
			rvM, err := kv.ReadVersion()
			if err != nil {
				return st, err
			}
			if err := waitVersion(kv, rvM+ss.txnLifeVersions()); err != nil {
				return st, err
			}
		}
		if claims, err = readClaims(kv, prefix); err != nil {
			return st, err
		}
		if sw.checks != nil || sw.checkFrom > 0 {
			if bad := sw.unclaimed(claims); bad != "" {
				st.Held = "a write without a claim: " + bad
				state.Since = now.UnixNano()
				log.Printf("metad sweep: %s: claims restart now (a metad without them is running?)", st.Held)
			}
			sw.checks, sw.checkFrom = nil, 0 // the first shard checks every row
		}
		var late []sweepItem
		for h, v := range claims {
			if stampVer(v) > rv0 {
				sw.mark(h)
				late = append(late, sweepItem{h: h})
			}
		}
		if err := sw.walk(late); err != nil {
			return st, err
		}
		if o.afterMark != nil {
			o.afterMark()
		}
		for _, ok := range sw.marked {
			if !ok {
				st.Garbage++
			}
		}
		if st.Held != "" {
			break // the first shard's count and check are what a held pass reports
		}
		if err := sw.deleteUnmarked(); err != nil {
			return st, err
		}
		lo = sw.hi
	}
	if o.Dry {
		return st, nil
	}
	// claims at or below rv0 can only matter to a pass whose rv0 is lower
	var old [][32]byte
	for h, v := range claims {
		if stampVer(v) <= rv0 {
			old = append(old, h)
		}
	}
	if err := inParts(len(old), 256, func(a, b int) error {
		r, _, _, err := kv.Update(func(tx Tx) (any, error) {
			if err := holdsLease(tx, prefix, id); err != nil {
				return nil, err
			}
			fs := make([]Future, b-a)
			for i, h := range old[a:b] {
				fs[i] = tx.Get(claimKey(prefix, h[:]))
			}
			n := int64(0)
			for i, h := range old[a:b] {
				if v := must(fs[i]); v != nil && stampVer(v) <= rv0 {
					tx.Clear(claimKey(prefix, h[:]))
					n++
				}
			}
			return n, nil
		})
		if err == nil {
			st.ClaimsTrimmed += r.(int64)
		}
		return err
	}); err != nil {
		return st, err
	}
	state.RV = rv0
	return st, writeSweepState(kv, prefix, id, state)
}

func readSweepState(kv KV, prefix string) (*sweepState, error) {
	r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(sweepStateKey(prefix))), nil })
	if err != nil {
		return nil, err
	}
	b, _ := r.([]byte)
	if b == nil {
		return nil, nil
	}
	var s sweepState
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, fmt.Errorf("sweep state %q: %v", b, err)
	}
	return &s, nil
}

func writeSweepState(kv KV, prefix, id string, s *sweepState) error {
	b, _ := json.Marshal(s)
	_, _, _, err := kv.Update(func(tx Tx) (any, error) {
		if err := holdsLease(tx, prefix, id); err != nil {
			return nil, err
		}
		// a restart another pass recorded meanwhile stands
		if cur := must(tx.Get(sweepStateKey(prefix))); cur != nil {
			var c sweepState
			if json.Unmarshal(cur, &c) == nil && c.Since > s.Since {
				s2 := *s
				s2.Since = c.Since
				b, _ = json.Marshal(s2)
			}
		}
		tx.Set(sweepStateKey(prefix), b)
		return nil, nil
	})
	return err
}

// waitVersion waits until the store's read version reaches v.
func waitVersion(kv KV, v int64) error {
	for {
		cur, err := kv.ReadVersion()
		if err != nil {
			return err
		}
		if cur >= v {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func readClaims(kv KV, prefix string) (map[[32]byte][]byte, error) {
	out := map[[32]byte][]byte{}
	p := claimPrefix(prefix)
	err := scanRange(kv, p, prefixEnd(p), func(kv KVPair) {
		if len(kv.Key) == len(p)+32 {
			var h [32]byte
			copy(h[:], kv.Key[len(p):])
			out[h] = kv.Value
		}
	})
	return out, err
}

// scanRange calls fn on every row of [b, e), a page per read transaction.
func scanRange(kv KV, b, e []byte, fn func(KVPair)) error {
	for {
		r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, sweepPage)), nil })
		if err != nil {
			return err
		}
		kvs := r.([]KVPair)
		for _, p := range kvs {
			fn(p)
		}
		if len(kvs) < sweepPage {
			return nil
		}
		b = cat(kvs[len(kvs)-1].Key, []byte{0x00})
	}
}

// collect reads the shard's candidates: names with first byte in [lo, hi),
// hi lowered while reading so that at most capN are held (a single first
// byte over capN is taken whole).
func (sw *sweeper) collect(capN int) error {
	add := func(key []byte) {
		if len(key) < 32 {
			return
		}
		var h [32]byte
		copy(h[:], key[len(key)-32:])
		if int(h[0]) < sw.lo || int(h[0]) >= sw.hi {
			return
		}
		sw.cands = append(sw.cands, sweepCand{h: h, key: append([]byte(nil), key...)})
		if len(sw.cands) > capN && int(h[0]) > sw.lo {
			sw.hi = int(h[0])
			keep := sw.cands[:0]
			for _, c := range sw.cands {
				if int(c.h[0]) < sw.hi {
					keep = append(keep, c)
				}
			}
			sw.cands = keep
		}
	}
	// (prefix-lb)|name and (prefix-blob)|sha: ordered by name
	for _, p := range [][]byte{pack(sw.prefix + "-lb"), pack(sw.prefix + "-blob")} {
		b := cat(p, []byte{byte(sw.lo)})
		for {
			e := prefixEnd(p)
			if sw.hi < 256 {
				e = cat(p, []byte{byte(sw.hi)})
			}
			r, err := sw.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, sweepPage)), nil })
			if err != nil {
				return err
			}
			kvs := r.([]KVPair)
			for _, kv := range kvs {
				if len(kv.Key) == len(p)+32 {
					add(kv.Key)
				}
			}
			if len(kvs) < sweepPage {
				break
			}
			b = cat(kvs[len(kvs)-1].Key, []byte{0x00})
		}
	}
	// (prefix-oblob, org)|sha: every org's rows, filtered by name
	op := pack(sw.prefix + "-oblob")
	if err := scanRange(sw.kv, op, prefixEnd(op), func(kv KVPair) {
		if _, rest, err := decodeStr(kv.Key[len(op):]); err == nil && len(rest) == 32 {
			add(kv.Key)
		}
	}); err != nil {
		return err
	}
	sort.Slice(sw.cands, func(i, j int) bool {
		if c := bytes.Compare(sw.cands[i].h[:], sw.cands[j].h[:]); c != 0 {
			return c < 0
		}
		return bytes.Compare(sw.cands[i].key, sw.cands[j].key) < 0
	})
	sw.marked = make([]bool, len(sw.cands))
	return nil
}

// mark keeps every candidate row named h.
func (sw *sweeper) mark(h [32]byte) {
	if int(h[0]) < sw.lo || int(h[0]) >= sw.hi {
		return
	}
	i := sort.Search(len(sw.cands), func(i int) bool { return bytes.Compare(sw.cands[i].h[:], h[:]) >= 0 })
	for ; i < len(sw.cands) && sw.cands[i].h == h; i++ {
		sw.marked[i] = true
	}
}

// sweepItem: a list block to walk; must: it is named by a stored record (a
// list root or a node's child), so it must exist. A claimed name need not
// be a list block at all.
type sweepItem struct {
	h    [32]byte
	must bool
}

// walk marks the list trees under items: every block and every name in
// their leaves. Blocks are read a batch per transaction (they never
// change while named, so separate reads are consistent).
func (sw *sweeper) walk(items []sweepItem) error {
	lbp := pack(sw.prefix + "-lb")
	for len(items) > 0 {
		var batch []sweepItem
		rest := items[:0:0]
		for _, it := range items {
			if it.h == clist.Zero || sw.seen[it.h] {
				continue
			}
			if len(batch) < 256 {
				sw.seen[it.h] = true
				batch = append(batch, it)
			} else {
				rest = append(rest, it)
			}
		}
		if len(batch) == 0 {
			break
		}
		r, err := sw.kv.Read(func(tx Tx) (any, error) {
			fs := make([]Future, len(batch))
			for i, it := range batch {
				fs[i] = tx.SnapGet(cat(lbp, it.h[:]))
			}
			out := make([][]byte, len(batch))
			for i := range fs {
				out[i] = must(fs[i])
			}
			return out, nil
		})
		if err != nil {
			return err
		}
		for i, b := range r.([][]byte) {
			it := batch[i]
			if b == nil {
				if it.must {
					return fmt.Errorf("list block %x missing", it.h)
				}
				continue
			}
			tag, ents, err := clist.Decode(clist.Hash(it.h), b)
			if err != nil {
				return fmt.Errorf("list block %x: %v", it.h, err)
			}
			sw.st.ListBlocks++
			sw.mark(it.h)
			for _, e := range ents {
				if e == clist.Zero {
					continue
				}
				if tag == 1 { // a leaf: chunk names (a small file's blob among them)
					sw.mark(e)
				} else {
					rest = append(rest, sweepItem{h: e, must: true})
				}
			}
		}
		items = rest
	}
	return nil
}

// markAll marks what every volume under the prefix names.
func (sw *sweeper) markAll() error {
	vp := pack(sw.prefix)
	cur, end := vp, prefixEnd(vp)
	nvol := int64(0)
	for {
		r, err := sw.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(cur, end, 1)), nil })
		if err != nil {
			return err
		}
		kvs := r.([]KVPair)
		if len(kvs) == 0 {
			break
		}
		key := kvs[0].Key
		el := key[len(vp):]
		var rest []byte
		switch {
		case len(el) > 0 && el[0] == 0x02:
			_, rest, err = decodeStr(el)
		case len(el) > 0 && el[0] >= 0x14 && el[0] <= 0x1c:
			_, rest, err = decodeInt(el)
		default:
			err = errBadTuple
		}
		if err != nil {
			// a key this does not understand could be a volume's: delete nothing
			return fmt.Errorf("key %x under the volumes' prefix: %v", key, err)
		}
		volp := key[:len(key)-len(rest)]
		if err := sw.markVolume(append([]byte(nil), volp...)); err != nil {
			return err
		}
		nvol++
		cur = prefixEnd(volp)
	}
	if sw.st.Shards == 1 {
		sw.st.Volumes = nvol
	}
	return nil
}

// markVolume marks what one volume's inode records and chunk rows name.
func (sw *sweeper) markVolume(volp []byte) error {
	var items []sweepItem
	flush := func() error {
		err := sw.walk(items)
		items = items[:0]
		return err
	}
	for _, tag := range []string{"i", "ih", "hist"} {
		pre := cat(volp, pack(tag))
		b, e := prefixRange(pre)
		var perr error
		if err := scanRange(sw.kv, b, e, func(p KVPair) {
			if perr != nil || isTomb(p.Value) {
				return
			}
			in, err := decInode(p.Value)
			if err != nil {
				perr = fmt.Errorf("%s row %x: %v", tag, p.Key, err)
				return
			}
			sw.st.Inodes++
			if in == nil || in.NChunks == 0 {
				return
			}
			var stamp []byte
			if tag == "ih" && sw.checkFrom > 0 && len(p.Key) >= len(pre)+stampLen {
				if s := p.Key[len(p.Key)-stampLen:]; stampVer(s) > sw.checkFrom {
					stamp = s
				}
			}
			for _, s := range [2]string{in.C1, in.LR} {
				if len(s) != 64 {
					continue
				}
				var h [32]byte
				if _, err := hex.Decode(h[:], []byte(s)); err != nil {
					continue
				}
				if s == in.LR {
					items = append(items, sweepItem{h: h, must: true})
				} else {
					sw.mark(h)
				}
				if stamp != nil {
					var c sweepCheck
					c.h, c.where = h, fmt.Sprintf("ino %d", in.Ino)
					copy(c.stamp[:], stamp)
					sw.checks = append(sw.checks, c)
				}
			}
		}); err != nil {
			return err
		}
		if perr != nil {
			return perr
		}
		if len(items) > 0 {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	// ("c", ino, ver, idx) → raw chunk name: versions from before list trees
	b, e := prefixRange(cat(volp, pack("c")))
	return scanRange(sw.kv, b, e, func(p KVPair) {
		if len(p.Value) == 32 {
			var h [32]byte
			copy(h[:], p.Value)
			sw.mark(h)
		}
	})
}

// unclaimed: a history row written after the last pass whose name has no
// claim at least as new ("" = none).
func (sw *sweeper) unclaimed(claims map[[32]byte][]byte) string {
	for _, c := range sw.checks {
		if v := claims[c.h]; v == nil || bytes.Compare(v, c.stamp[:]) < 0 {
			return fmt.Sprintf("%s at %x names %x", c.where, c.stamp, c.h)
		}
	}
	return ""
}

// deleteUnmarked clears the shard's unmarked rows, ~256 names per
// transaction, each kept when claimed after rv0.
func (sw *sweeper) deleteUnmarked() error {
	type group struct {
		h    [32]byte
		keys [][]byte
	}
	var gs []group
	for i, c := range sw.cands {
		if sw.marked[i] {
			continue
		}
		if n := len(gs); n > 0 && gs[n-1].h == c.h {
			gs[n-1].keys = append(gs[n-1].keys, c.key)
		} else {
			gs = append(gs, group{h: c.h, keys: [][]byte{c.key}})
		}
	}
	type res struct{ deleted, claimed int64 }
	return inParts(len(gs), 256, func(a, b int) error {
		r, _, _, err := sw.kv.Update(func(tx Tx) (any, error) {
			if err := holdsLease(tx, sw.prefix, sw.lease); err != nil {
				return nil, err
			}
			fs := make([]Future, b-a)
			for i, g := range gs[a:b] {
				fs[i] = tx.Get(claimKey(sw.prefix, g.h[:])) // a conflict: a claim committed meanwhile retries this
			}
			var out res
			for i, g := range gs[a:b] {
				if v := must(fs[i]); v != nil && stampVer(v) > sw.rv0 {
					out.claimed += int64(len(g.keys))
					continue
				}
				for _, k := range g.keys {
					tx.Clear(k)
				}
				out.deleted += int64(len(g.keys))
			}
			return out, nil
		})
		if err != nil {
			return err
		}
		o := r.(res)
		sw.st.Deleted += o.deleted
		sw.st.Claimed += o.claimed
		return nil
	})
}
