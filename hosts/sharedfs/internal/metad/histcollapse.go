package metad

import (
	"bytes"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// History collapse.
//
// After history GC every live key still had one history row: the newest
// version at or before the cutoff, kept so that a read at any point after
// the cutoff finds it. Its value is the live row's. On a volume created with
// HistBase, GC deletes that last row too (a "collapsed" key: no history
// rows, live row holds) when
//   - it is the key's newest history row and it is at or before the cutoff,
//   - no snapshot or fork pin is older than it (every legitimate read point
//     after GC is >= its stamp), and
//   - the live row still equals it (a tombstone: the live row is absent),
//
// all checked in the deleting transaction.
//
// Contract:
//   - Readers (a layer read at a point): no history row at or before the
//     point AND no history row at all → the live row is the answer.
//   - Writers: the first change of a key in a transaction, when the key has
//     a live row (a fork's tombstone included) and no history rows, first
//     writes the live value back as a history row at stamp 0 ("valid since
//     before any legitimate read point"),
//     so reads between the cutoff and this write still find it. Its cost: one
//     extra range read (limit 1) when the live row exists; none for new keys.
//   - Directory listings at a point merge the history listing with the live
//     listing of names that have no history rows.
//   - Legitimate read points: GC records its cutoff as the volume's history
//     floor ("gcfloor", before it reads the pins or deletes anything). A read
//     at a point (time-travel session, fork AtStamp) below the floor of a
//     layer it reads is refused with ESTALE unless that point is a pin of the
//     layer (snapshot or fork stamp): collapsed keys would otherwise answer
//     with their current value, deleted rows with "absent".

var zeroStamp = make([]byte, stampLen)

// hasHist: does any history row exist under hp (one key's history prefix)?
func (c *txc) hasHist(hp []byte) bool {
	b, e := cat(hp, zeroStamp), cat(hp, bytes.Repeat([]byte{0xff}, stampLen+1))
	for _, kv := range mustRange(c.tx.GetRange(b, e, 1)) {
		if len(kv.Key) == len(hp)+stampLen {
			return true
		}
	}
	return false
}

// ucState: the keys this FDB transaction changed (shared by every txc on
// it) and, in deferred mode, the reads still to resolve.
type ucState struct {
	seen     map[string]bool
	deferred bool // finishUncollapse runs before commit
	// hist: history prefixes whose existence the batch prefetch already read
	// (MultiHist, conflict ranges recorded), as of before this transaction
	hist map[string]bool
	pend []ucPend
	// xgone: the xattr rows of inodes reaped in this transaction, read
	// before they were cleared; their bytes leave the volume's count in
	// finishUncollapse (xattr.go xattrGone)
	xgone []*vfut
	// parent: the transaction's state when this one is a single op's
	// within a group (sgroup.go): keys the group's earlier ops changed
	// count as changed; this op's join the parent only if it commits
	parent *ucState
}

// saw: did this transaction (or, in a group, an earlier committed op of
// it) already change the key with history prefix hp?
func (u *ucState) saw(hp string) bool {
	for x := u; x != nil; x = x.parent {
		if x.seen[hp] {
			return true
		}
	}
	return false
}

// mergeUp: this op committed: its changed keys are the group's.
func (u *ucState) mergeUp() {
	if u.parent == nil {
		return
	}
	for k := range u.seen {
		u.parent.seen[k] = true
	}
}

type ucPend struct {
	hp []byte
	lf Future
	hf RangeFuture
}

// deferUncollapse: the caller runs finishUncollapse at the end of the
// transaction; uncollapse then issues its reads without waiting (a batch of
// creates would otherwise wait for one read per key in turn).
func (c *txc) deferUncollapse() *ucState {
	c.uc = &ucState{seen: map[string]bool{}, deferred: true}
	return c.uc
}

// uncollapse: called before a key's live row changes (vset/vclear). The
// reads are issued before the write, so they see the value before it.
func (c *txc) uncollapse(kd vkind, parts ...any) {
	if !c.v.hb || !c.v.mvcc {
		return
	}
	hp := c.k.vhist(kd, parts...)
	if c.uc == nil {
		c.uc = &ucState{seen: map[string]bool{}}
	}
	if c.uc.saw(string(hp)) {
		return
	}
	c.uc.seen[string(hp)] = true
	live := c.k.vcur(kd, parts...)
	if ac, ok := c.tx.(absentCache); ok && ac.cachedAbsent(live) {
		// the live row is known absent (read through the transaction, so its
		// conflict range is recorded): resolveUC would do nothing, so the
		// history range read (and its conflict range) is not needed. New
		// keys (every create) take this path.
		return
	}
	if has, ok := c.uc.hist[string(hp)]; ok {
		if has {
			return // a history row exists: nothing to preserve
		}
		// no history row: preserve the live value (read now, before the write)
		p := ucPend{hp: hp, lf: c.tx.Get(live)}
		if c.uc.deferred {
			c.uc.pend = append(c.uc.pend, p)
			return
		}
		c.resolveUC(p)
		return
	}
	b, e := cat(hp, zeroStamp), cat(hp, bytes.Repeat([]byte{0xff}, stampLen+1))
	p := ucPend{hp: hp, lf: c.tx.Get(live), hf: c.tx.GetRange(b, e, 1)}
	if c.uc.deferred {
		c.uc.pend = append(c.uc.pend, p)
		return
	}
	c.resolveUC(p)
}

func (c *txc) resolveUC(p ucPend) {
	live := must(p.lf)
	if live == nil {
		return // nothing to preserve: no history row ≤ a read point means absent
	}
	var hist []KVPair
	if p.hf != nil { // nil: the prefetch already found no history row
		hist = mustRange(p.hf)
	}
	// a fork's tombstone is preserved too: without a row ≤ a read point the
	// reader falls through to the parent layer, which may still have the key
	for _, kv := range hist {
		if len(kv.Key) == len(p.hp)+stampLen {
			return
		}
	}
	c.tx.Set(cat(p.hp, zeroStamp), live)
}

// finishUncollapse resolves the deferred reads (end of the transaction).
func (c *txc) finishUncollapse() {
	if c.uc == nil {
		return
	}
	for _, p := range c.uc.pend {
		c.resolveUC(p)
	}
	c.uc.pend = nil
	for _, f := range c.uc.xgone {
		v, _ := f.Get()
		c.addXattrBytes(-xattrRowBytes(v))
	}
	c.uc.xgone = nil
}

// layerDirHB: one layer's listing; for a collapsible history layer, the
// history listing plus live names that have no history rows.
func (c *txc) layerDirHB(l layer, dir uint64, cursor string, m int) ([]dent, string, bool) {
	if l.at == nil || !l.hb {
		return c.layerDir(l, dir, cursor, m)
	}
	seen := map[string]bool{}
	h, hfront, hmore := c.layerDirSeen(l, dir, cursor, m, seen)
	lv, lfront, lmore := c.layerDir(layer{k: l.k}, dir, cursor, m)
	// safe: the smaller scan frontier. A live name the history scan has
	// seen is dropped below, so the list can be empty while trunc holds:
	// the caller continues from safe, never from the list's tail.
	var safe string
	trunc := false
	if hmore {
		safe, trunc = hfront, true
	}
	if lmore && (!trunc || lfront < safe) {
		safe, trunc = lfront, true
	}
	out := h
	for _, d := range lv {
		if !seen[d.name] {
			out = append(out, d)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name })
	if trunc {
		n := sort.Search(len(out), func(i int) bool { return out[i].name > safe })
		out = out[:n]
	}
	return out, safe, trunc
}

// collapseCand: a history row GC may delete if the live row still equals it.
type collapseCand struct {
	hist, live, val []byte
}

// gcCollapse decides, for one key's versions (ascending) after gcGroup's
// deletions, whether its newest row can go: it must be the only row left,
// at or before cutoff, and not newer than any pin.
func gcCollapse(vs []KVPair, del [][]byte, pins [][]byte, cutoff []byte) bool {
	if len(vs)-len(del) != 1 {
		return false
	}
	last := vs[len(vs)-1].Key
	st := last[len(last)-stampLen:]
	if bytes.Compare(st, cutoff) > 0 {
		return false
	}
	for _, p := range pins {
		if bytes.Compare(p, st) < 0 {
			return false
		}
	}
	return true
}

// liveKeyOf maps a history key (k.p, hist tag, parts…, stamp) to its live key.
func liveKeyOf(k *keys, hist []byte) []byte {
	rest := hist[len(k.p):]
	tag, parts, err := decodeStr(rest)
	if err != nil || len(parts) < stampLen {
		return nil
	}
	for _, kd := range []vkind{kI, kD, kPA, kX} {
		if kd.hist == tag {
			return cat(k.p, pack(kd.cur), parts[:len(parts)-stampLen])
		}
	}
	return nil
}

// collapseTx deletes the candidates whose live row still equals their value
// and that are still their key's newest history row.
func collapseTx(tx Tx, cs []collapseCand) int {
	type fs struct {
		live  Future
		after RangeFuture
	}
	f := make([]fs, len(cs))
	for i, c := range cs {
		base := c.hist[:len(c.hist)-stampLen]
		f[i] = fs{tx.Get(c.live), tx.GetRange(cat(c.hist, []byte{0x00}), cat(base, bytes.Repeat([]byte{0xff}, stampLen+1)), 1)}
	}
	n := 0
	for i, c := range cs {
		live := must(f[i].live)
		newer := false
		for _, kv := range mustRange(f[i].after) {
			if len(kv.Key) == len(c.hist) {
				newer = true
			}
		}
		if newer {
			continue
		}
		same := bytes.Equal(live, c.val)
		if isTomb(c.val) {
			same = live == nil || isTomb(live)
		}
		if !same {
			continue
		}
		tx.Clear(c.hist)
		n++
	}
	return n
}

// ---- log retention ----

func (k *keys) logFloorKey() []byte { return cat(k.p, pack("logfloor")) }

// errLogTrimmed: readLog from a cursor below the log floor (the entries after
// it may be gone): the subscriber gets a resync, never a silent gap.
var errLogTrimmed = errors.New("log trimmed past the cursor")

// logTrimmedPast: a reader at cursor, below the log floor fl, missed
// trimmed entries. Only if the head is past the cursor: a cursor at the head
// has read every entry there was. A volume idle past the GC horizon has its
// whole log trimmed and its floor above its head, so a reader at the head is
// below the floor and still current (answering it errLogTrimmed made a
// tailer resync to the head, read again and get it again, forever).
func logTrimmedPast(cursor, head, fl []byte) bool {
	return bytes.Compare(cursor, fl) < 0 && head != nil && bytes.Compare(cursor, head) < 0
}

// logFloor: the stamp below which the volume's log was trimmed (nil: never).
func (v *Volume) logFloor() []byte {
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(v.k.logFloorKey())), nil })
	if err != nil {
		return nil
	}
	b, _ := r.([]byte)
	return b
}

// TrimLog deletes the volume's log entries at or before cutoff and records
// the floor; a subscriber resuming from before the floor gets a resync.
// The log after a fork child's fork stamp is kept while the child exists:
// land reads it to find the parent's changes since the fork (with it gone,
// land failed, and before readLog checked the floor it missed them).
// Returns the number of log rows deleted.
func TrimLog(kv KV, prefix, vol string, cutoff []byte) (int64, error) {
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		return 0, err
	}
	r, err := kv.Read(func(tx Tx) (any, error) {
		b, e := prefixRange(cat(k.p, pack("child")))
		return mustRange(tx.GetRange(b, e, 0)), nil
	})
	if err != nil {
		return 0, err
	}
	for _, p := range r.([]KVPair) {
		if len(p.Value) == stampLen && bytes.Compare(p.Value, cutoff) < 0 {
			cutoff = p.Value
		}
	}
	var n int64
	for b := 0; b < logBuckets; b++ {
		p := k.logPrefix(b)
		lo, hi := cat(p, []byte{0x00}), cat(p, cutoff, []byte{0xff, 0xff, 0xff})
		for {
			r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(lo, hi, 2000)), nil })
			if err != nil {
				return n, err
			}
			kvs := r.([]KVPair)
			if len(kvs) == 0 {
				break
			}
			end := cat(kvs[len(kvs)-1].Key, []byte{0x00})
			if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
				if fl := must(tx.Get(k.logFloorKey())); fl == nil || bytes.Compare(fl, cutoff) < 0 {
					tx.Set(k.logFloorKey(), cutoff) // floor first (same txn as the first clear)
				}
				tx.ClearRange(lo, end)
				return nil, nil
			}); err != nil {
				return n, err
			}
			n += int64(len(kvs))
			if len(kvs) < 2000 {
				break
			}
			lo = end
		}
	}
	return n, nil
}

// OpRetain: TrimOps never deletes an idempotency record younger than this,
// whatever the cutoff. A shared op is retried with its id until its deadline
// (Req.Dl: ReqTimeout, 15 s; a journal replay 4x that) plus FDB's 5 s
// transaction limit; a retry that finds no record re-executes the op (an
// O_EXCL create of its own name would then answer EEXIST).
var OpRetain = 5 * time.Minute

// TrimOps deletes the volume's idempotency records ("op", cid, epoch, id)
// written at or before cutoff (and at least OpRetain ago): they serve a
// client retrying a request after an unknown commit, seconds to minutes
// later. Records of a (client, epoch) that still has a lease row are kept: a
// lease batch is retried for as long as its holder is cut off, and replayed
// from its journal at the holder's next start, however late (sticky leases:
// the lease row survives until another client changes the subtree); with
// the record gone the replay would apply the batch a second time. So they
// are kept unless the holder said, with its renew, that it will not send
// that id again: an id below the holder's Done ("opdone", cid, ep;
// client2/opdone.go) is trimmed like any other. A holder that never sent
// Done (an older client) keeps all its records. Up to where records may be
// deleted is noted first (opFloor), for a request that is sent again later still
// (forgotten); also when there is none to delete, as a metad that notes nothing
// may have been here before. None goes that is younger than the volume's last
// change: a client sends what it knows of these with its request, and cannot know
// of a younger record. (It is one that says "not done", Req.Void: what a volume
// without changes has of them stays until its next one.) Returns the number deleted.
func TrimOps(kv KV, prefix, vol string, cutoff []byte) (int64, error) {
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		return 0, err
	}
	if OpRetain > 0 {
		floor, err := StampAtAge(kv, OpRetain)
		if err != nil {
			return 0, err
		}
		if bytes.Compare(floor, cutoff) < 0 {
			cutoff = floor
		}
	}
	fl, _, _, err := kv.Update(func(tx Tx) (any, error) {
		fl := cutoff
		if head := must(tx.SnapGet(k.head())); bytes.Compare(head, fl) < 0 {
			fl = append([]byte(nil), head...)
		}
		if bytes.Compare(must(tx.Get(k.opFloor())), fl) < 0 {
			tx.Set(k.opFloor(), fl)
		}
		return fl, nil
	})
	if err != nil {
		return 0, err
	}
	cutoff = fl.([]byte)
	opP := cat(k.p, pack("op"))
	type holder struct {
		leased bool
		done   uint64 // the client's Done: no id below it is sent again (0: unknown)
	}
	holders := map[string]holder{} // cid\x00ep
	holderOf := func(cid, ep string) holder {
		hk := cid + "\x00" + ep
		if h, ok := holders[hk]; ok {
			return h
		}
		r, err := kv.Read(func(tx Tx) (any, error) {
			b, e := prefixRange(k.lbyPrefix(cid, ep))
			h := holder{leased: len(mustRange(tx.GetRange(b, e, 1))) > 0}
			if h.leased {
				h.done = uint64(leInt(must(tx.Get(k.opDone(cid, ep)))))
			}
			return h, nil
		})
		h := holder{leased: true} // unreadable: keep
		if err == nil {
			h = r.(holder)
		}
		holders[hk] = h
		return h
	}
	holds := func(key []byte) bool {
		cid, rest, err := decodeStr(key[len(opP):])
		if err != nil {
			return true // unknown layout: keep
		}
		ep, rest, err := decodeStr(rest)
		if err != nil {
			return true
		}
		h := holderOf(cid, ep)
		if !h.leased {
			return false
		}
		// a lease holder's record is kept unless the holder said it will
		// never send that id again (client2/opdone.go)
		id, _, err := decodeInt(rest)
		return err != nil || h.done == 0 || id >= h.done
	}
	lo, hi := prefixRange(opP)
	var n int64
	for {
		r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(lo, hi, 5000)), nil })
		if err != nil {
			return n, err
		}
		kvs := r.([]KVPair)
		var del [][]byte
		for _, p := range kvs {
			if len(p.Value) >= stampLen && bytes.Compare(p.Value[:stampLen], cutoff) <= 0 && !holds(p.Key) {
				del = append(del, p.Key)
			}
		}
		if len(del) > 0 {
			if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
				for _, d := range del {
					tx.Clear(d)
				}
				return nil, nil
			}); err != nil {
				return n, err
			}
			n += int64(len(del))
		}
		if len(kvs) < 5000 {
			// a client with no lease left needs no Done any more
			for hk, h := range holders {
				if !h.leased {
					cid, ep, _ := strings.Cut(hk, "\x00")
					kv.Update(func(tx Tx) (any, error) { tx.Clear(k.opDone(cid, ep)); return nil, nil })
				}
			}
			return n, nil
		}
		lo = cat(kvs[len(kvs)-1].Key, []byte{0x00})
	}
}

// forgotten answers a request that is sent again (Req.Since) and has no record,
// if one of it may have been deleted; else nil. It asks after the record was
// looked for: what was deleted in between is noted by then.
func (k *keys) forgotten(tx Tx, req *wire2.Req) *wire2.Resp {
	if req.Since == "" {
		return nil
	}
	if fl := must(tx.Get(k.opFloor())); fl == nil || stampHex(fl) <= req.Since {
		return nil
	}
	return &wire2.Resp{Errno: wire2.EFORGOT, Detail: "sent again after the records of its time were deleted: not applied now, it may have been before"}
}

// inParts runs fn over [0, n) in parts of up to size; a failed part (a
// transaction too big or too slow for the store's time limit) is retried in
// halves, down to 8 items.
func inParts(n, size int, fn func(a, b int) error) error {
	for off := 0; off < n; {
		end := min(off+size, n)
		if err := fn(off, end); err != nil {
			if size <= 8 {
				return err
			}
			size /= 2
			continue
		}
		off = end
	}
	return nil
}

// ---- history floor ----

func (k *keys) gcFloorKey() []byte { return cat(k.p, pack("gcfloor")) }

// setGCFloor raises the volume's history floor to cutoff (never lowers it).
func setGCFloor(kv KV, k *keys, cutoff []byte) error {
	_, _, _, err := kv.Update(func(tx Tx) (any, error) {
		if fl := must(tx.Get(k.gcFloorKey())); fl == nil || bytes.Compare(fl, cutoff) < 0 {
			tx.Set(k.gcFloorKey(), cutoff)
		}
		return nil, nil
	})
	return err
}

// checkHistFloor: every layer this point-in-time read uses must be read at
// or above that layer's history floor, or at one of its pins.
func (c *txc) checkHistFloor() error {
	return c.checkFloor(false)
}

// Only reads can use the idle-head exception. Creating a pin below the
// floor while GC is already running needs the original, stricter check.
func (c *txc) checkFloor(read bool) error {
	if c.at == nil {
		return nil
	}
	ls := c.layers()
	fs := make([]Future, len(ls))
	for i, l := range ls {
		if l.at != nil {
			fs[i] = c.tx.Get(l.k.gcFloorKey())
		}
	}
	for i, l := range ls {
		if fs[i] == nil {
			continue
		}
		fl := must(fs[i])
		if fl == nil || bytes.Compare(l.at, fl) >= 0 {
			continue
		}
		// An idle volume's last write can predate the GC horizon. Its current
		// state still exists. Check the exact head in this read transaction,
		// on every request, and keep checking ancestor layers independently.
		if read && i == 0 && bytes.Equal(l.at, must(c.tx.Get(l.k.head()))) {
			continue
		}
		if c.isPin(l.k, l.at) {
			continue
		}
		return fail(wire2.ESTALE, "history before %x was collected (read point %x)", fl, l.at)
	}
	return nil
}

// isPin: at is a snapshot or fork stamp of the volume with keys k.
func (c *txc) isPin(k *keys, at []byte) bool {
	for _, name := range []string{"snap", "child"} {
		b, e := prefixRange(cat(k.p, pack(name)))
		for _, kv := range mustRange(c.tx.GetRange(b, e, 0)) {
			if bytes.Equal(kv.Value, at) {
				return true
			}
		}
	}
	return false
}
