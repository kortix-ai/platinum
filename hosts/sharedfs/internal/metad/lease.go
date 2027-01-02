package metad

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"os"
	"runtime/debug"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// P3 delegations: lease rows, fencing, recall.
//
// Rows (under the volume prefix):
//   ("lease", dir)           → leaseRec JSON
//   ("lgen", dir)            → last generation (LE u64, never reused)
//   ("lsub", ancestor, dir)  → "" (index: leases strictly below ancestor)
//   ("lby", cid, ep, dir)    → gen (LE) (a client's leases, for renew)
//   ("cool", dir)            → unix ns until which no lease is granted
//   ("rq", cid, ep, dir)     → gen (LE) pending recall for that holder
//   ("rqbell", cid, ep)      → atomic counter the holder's metad watches
//   ("nleases")              → live-ish lease count; 0 = fencing fast path
//   ("pa", ino)              → parent ino, now for files too (first link)

type leaseRec struct {
	Cid string `json:"cid"`
	Ep  string `json:"ep"`
	Gen uint64 `json:"gen"`
	Exp int64  `json:"exp"`
}

func (k *keys) lease(dir uint64) []byte      { return cat(k.p, pack("lease", dir)) }
func (k *keys) lgen(dir uint64) []byte       { return cat(k.p, pack("lgen", dir)) }
func (k *keys) lsub(anc, dir uint64) []byte  { return cat(k.p, pack("lsub", anc, dir)) }
func (k *keys) lsubPrefix(anc uint64) []byte { return cat(k.p, pack("lsub", anc)) }
func (k *keys) lby(cid, ep string, d uint64) []byte {
	return cat(k.p, pack("lby", cid, ep, d))
}
func (k *keys) lbyPrefix(cid, ep string) []byte { return cat(k.p, pack("lby", cid, ep)) }
func (k *keys) cool(dir uint64) []byte          { return cat(k.p, pack("cool", dir)) }
func (k *keys) rq(cid, ep string, d uint64) []byte {
	return cat(k.p, pack("rq", cid, ep, d))
}
func (k *keys) rqPrefix(cid, ep string) []byte { return cat(k.p, pack("rq", cid, ep)) }
func (k *keys) rqbell(cid, ep string) []byte   { return cat(k.p, pack("rqbell", cid, ep)) }
func (k *keys) nleases() []byte                { return cat(k.p, pack("nleases")) }
func (k *keys) lexp(dir uint64) []byte         { return cat(k.p, pack("lexp", dir)) }

// ("opdone", cid, ep) → LE max: the client's Done (ORenew; TrimOps)
func (k *keys) opDone(cid, ep string) []byte { return cat(k.p, pack("opdone", cid, ep)) }

// ("opfloor") → no op record with a later stamp is deleted so far (TrimOps)
func (k *keys) opFloor() []byte { return cat(k.p, pack("opfloor")) }

// The lease row ("lease", dir) changes only on grant and release; renew
// moves the expiry in ("lexp", dir) (LE unix ns). The effective expiry is the
// larger of the two. Splitting them lets a batch read its lease's identity
// with a conflict range (a release or re-grant aborts it) while reading the
// expiry as a snapshot: renew only ever extends a lease whose identity the
// batch already pinned, so a batch never retries because its own holder
// renewed. Shared-mode fencing reads both with conflict ranges.
type leaseFut struct{ rec, exp Future }

func leaseGet(tx Tx, k *keys, dir uint64, snapExp bool) leaseFut {
	f := leaseFut{rec: tx.Get(k.lease(dir))}
	if snapExp {
		f.exp = tx.SnapGet(k.lexp(dir))
	} else {
		f.exp = tx.Get(k.lexp(dir))
	}
	return f
}

func (f leaseFut) get() (*leaseRec, []byte) {
	raw := must(f.rec)
	l := decLease(raw)
	e := leInt(must(f.exp))
	if l != nil && e > l.Exp {
		l.Exp = e
	}
	return l, raw
}

func decLease(v []byte) *leaseRec {
	if v == nil {
		return nil
	}
	var l leaseRec
	if json.Unmarshal(v, &l) != nil {
		return nil
	}
	return &l
}

// leasedErr: the op touches a subtree leased by another live client.
type leasedErr struct {
	dir uint64
	l   leaseRec
	raw []byte
}

func (e *leasedErr) Error() string {
	return fmt.Sprintf("dir %d leased by %s gen %d", e.dir, e.l.Cid, e.l.Gen)
}

func (c *txc) mine(l *leaseRec) bool { return l.Cid == c.cid && l.Ep == c.ep }

func (c *txc) live(l *leaseRec) bool { return l != nil && l.Exp > c.now }

// leasesExist: fast path. The counter is read as a snapshot: while leases
// exist (the common case at scale) the fencing walk follows and reads the
// lease rows on the path with conflict ranges, which is what catches a
// concurrent grant; only a zero (skip the walk) puts the counter in the read
// conflict set, so a concurrent first grant makes this txn retry. (Reading
// it with a conflict range always made every grant and release, which add
// to it, abort every shared mutation in flight: at 10k sandbox setup FDB
// saw 5x more conflicts than commits.)
func (c *txc) leasesExist() bool {
	if c.batchLease != 0 {
		// inside a batch the op is under the batch's own lease; the
		// counter (written by every grant/release) is not read, so a
		// batch never conflicts with another client's grant
		return true
	}
	if !c.nlRead {
		c.nl = snapPositive(c.tx, c.k.nleases()) // only > 0 is used
		if c.nl <= 0 && !c.ro {
			c.tx.AddReadConflictKey(c.k.nleases())
		}
		c.nlRead = true
	}
	return c.nl > 0 || c.batchLease != 0
}

func (c *txc) paOf(ino uint64) uint64 { return uint64(leInt(must(c.vget(kPA, ino)))) }

// paNamed: dir has a live dentry of ino (a scan of the dir: only used to
// check a pointer that failed a fence, never on the normal path).
func (c *txc) paNamed(dir, ino uint64) bool {
	cur := ""
	for {
		ents, next, err := c.dirList(dir, cur, 1000)
		if err != nil {
			panic(kvPanic{err})
		}
		for _, d := range ents {
			if d.Ino == ino {
				return true
			}
		}
		if next == "" || next == cur {
			return false
		}
		cur = next
	}
}

// fenceIno fences an op on ino by the lease rows above the inode's primary
// parent. The pointer is a hint (a hard-linked inode has several names and
// volumes written before the pointer was maintained on every unlink / rename
// may hold a pointer to a removed name or directory): when the walk from it
// is refused as outside the batch's lease and the pointer names no live
// dentry of the inode, the pointer is stale: it is cleared and the op is not
// fenced by it (nothing else is known about where the inode's names are).
// A pointer that names a live name outside the lease still rejects.
func (c *txc) fenceIno(ino uint64) error {
	p := c.paOf(ino)
	err := c.walkFence(p)
	if err == nil || p == 0 || c.batchLease == 0 {
		return err
	}
	var ee *errnoErr
	if !errors.As(err, &ee) || ee.r.Errno != wire2.EINVAL || c.paNamed(p, ino) {
		return err
	}
	c.vclear(kPA, ino)
	return nil
}

// Sticky leases. A lease whose holder stopped renewing is not lost when its
// expiry passes: the row stays (expired) until ANOTHER client changes the
// subtree or takes a lease over it, and that change deletes the row in the
// same transaction (breakStale). So "the row (holder, epoch, gen) still
// exists" proves that nobody else changed anything in the subtree since the
// grant: before the expiry the live lease fenced every foreign mutation, and
// after it the first foreign mutation (or grant) would have deleted the row.
// A holder coming back from a partition (or restarting from its journal) may
// therefore still commit its batch, and doing so re-extends the lease.
//
// Reads are never fenced. A lookup, getattr, readdir, getchunks, getxattrs
// or statfs by another client inside a leased subtree reads the committed
// state (at a shared read version requested after the read arrived,
// readver.go) and leaves the lease alone (no recall, no break). The holder's queued ops are not yet visible to anyone (they become
// visible when their batch commits, client2/lease.go), so the read is
// serialized before the holder's next batch, exactly like a read that ran a
// moment earlier. Only writes change a leased subtree, so the holder's cache
// stays authoritative.
//
// Except an open (getattr with Req.CTO): close-to-open says a close that
// returned before the open is visible to it, and the holder returns a close
// before its batch commits. So an open of a file inside another client's
// live lease recalls that lease first (the holder flushes and releases), as
// an NFS delegation is recalled by a conflicting open. The holder works on
// in shared mode until it earns the lease again.

// breakStale deletes an expired lease of another client because this
// transaction is about to change its subtree (or lease over it).
func (c *txc) breakStale(dir uint64, l *leaseRec) {
	if h := testHookBreak; h != nil {
		h(dir)
	}
	if c.uc == nil {
		c.uc = &ucState{seen: map[string]bool{}}
	}
	h := &txc{v: c.v, k: c.k, tx: c.tx, req: &wire2.Req{}, cid: l.Cid, ep: l.Ep, now: c.now, uc: c.uc}
	c.v.release(h, dir)
	c.broke = append(c.broke, dir)
	if debugBreaks {
		log.Printf("DEBUG breakStale dir=%d holder=%s/%s gen=%d by=%s op=%s", dir, l.Cid, l.Ep, l.Gen, c.cid, c.req.Op)
	}
}

var debugBreaks = os.Getenv("SFS_DEBUG_BREAKS") != ""

// Test hooks (nil outside tests): called inside the transaction right after
// the renew read a lease row, when a mutation is about to break an expired
// lease, and after a group transaction checked a batch's lease row. The race
// tests use them to commit a competing transaction in between.
var testHookRenewRead, testHookBreak, testHookGroupRead func(dir uint64)

// testGroupHold: tests of other packages (client2) park a lease's batch in
// metad before its transaction starts (SetTestGroupHold).
var testGroupHold atomic.Pointer[func(dir uint64)]

// SetTestGroupHold installs (nil: removes) a hook that runs for every lease
// batch metad receives, before its transaction (it is in flight on its
// connection meanwhile). Tests only.
func SetTestGroupHold(f func(dir uint64)) {
	if f == nil {
		testGroupHold.Store(nil)
		return
	}
	testGroupHold.Store(&f)
}

// testRenewHold: tests of other packages (client2) delay every renew
// before its transaction, as a stalled store would (SetTestRenewHold).
var testRenewHold atomic.Pointer[func()]

// SetTestRenewHold installs (nil: removes) a hook that runs for every renew
// metad receives, before its transaction. Tests only.
func SetTestRenewHold(f func()) {
	if f == nil {
		testRenewHold.Store(nil)
		return
	}
	testRenewHold.Store(&f)
}

// stale: an expired lease row of another client.
func (c *txc) stale(l *leaseRec) bool { return l != nil && !c.live(l) && !c.mine(l) }

// walkFence checks the lease rows from dir up to the root. In batch mode the
// walk must reach the batch's lease dir (the op is inside the subtree) and
// stops there. A mutation deletes the expired leases of others it passes.
func (c *txc) walkFence(dir uint64) error {
	if dir == 0 || c.at != nil || !c.leasesExist() {
		return nil
	}
	c.walks++
	gt := c.v.gt.Load()
	for d, n := dir, 0; d != 0 && n < 4096; n++ {
		if d == gt && c.batchLease == 0 {
			// the global trash is no client's: nothing above it fences the
			// reclaimer or a retire (a solo root lease would otherwise be
			// recalled by every reclaim op)
			return nil
		}
		lf := leaseGet(c.tx, c.k, d, c.batch)
		var pf Future
		if d != wire2.RootIno && d != c.batchLease {
			pf = c.vget(kPA, d)
		}
		l, raw := lf.get()
		if c.live(l) && !c.mine(l) {
			return &leasedErr{dir: d, l: *l, raw: raw}
		}
		if c.mut && c.stale(l) && d != c.batchLease {
			c.breakStale(d, l)
		}
		if c.batchLease != 0 && d == c.batchLease {
			return nil
		}
		if c.batchLease == 0 && c.live(l) {
			// our own live lease: no other client holds a lease above it
			// (its grant broke any expired one on the way up and refused a
			// live one, and a later grant above is refused while it is live
			// via the lsub index), so the rest of the walk finds nothing
			return nil
		}
		if pf == nil {
			break
		}
		d = uint64(leInt(must(pf)))
	}
	if c.batchLease != 0 {
		e := fail(wire2.EINVAL, "batch op on dir %d outside lease %d", dir, c.batchLease).(*errnoErr)
		e.outside = true
		return e
	}
	return nil
}

// subtreeFence: dir itself and every lease below it (rmdir/rename of a dir).
func (c *txc) subtreeFence(dir uint64) error {
	if !c.leasesExist() {
		return nil
	}
	if l, raw := leaseGet(c.tx, c.k, dir, false).get(); c.live(l) && !c.mine(l) {
		return &leasedErr{dir: dir, l: *l, raw: raw}
	} else if c.mut && c.stale(l) {
		c.breakStale(dir, l)
	}
	pre := c.k.lsubPrefix(dir)
	b, e := prefixRange(pre)
	for _, kv := range mustRange(c.tx.GetRange(b, e, 0)) {
		sub, _, err := decodeInt(kv.Key[len(pre):])
		if err != nil {
			continue
		}
		if l, raw := leaseGet(c.tx, c.k, sub, false).get(); c.live(l) && !c.mine(l) {
			return &leasedErr{dir: sub, l: *l, raw: raw}
		} else if c.mut && c.stale(l) {
			c.breakStale(sub, l)
		}
	}
	return nil
}

// fenceOp applies the fencing rule for the mutation about to run (reads are
// never fenced: see "Reads are never fenced" above).
func (c *txc) fenceOp() error {
	r := c.req
	if c.at != nil || !c.leasesExist() {
		return nil
	}
	childDir := func(p uint64, n string) uint64 {
		ino, typ, ok := c.dent(c.vget(kD, p, n))
		if ok && typ == "d" {
			return ino
		}
		return 0
	}
	switch r.Op {
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OUnlink, wire2.OMknod:
		return c.walkFence(r.Parent)
	case wire2.ORmdir:
		if err := c.walkFence(r.Parent); err != nil {
			return err
		}
		if d := childDir(r.Parent, r.Name); d != 0 && c.batchLease == 0 {
			return c.subtreeFence(d)
		}
	case wire2.OLink:
		if err := c.walkFence(r.Parent); err != nil {
			return err
		}
		return c.fenceIno(r.Ino)
	case wire2.ORename:
		if err := c.walkFence(r.Parent); err != nil {
			return err
		}
		if err := c.walkFence(r.Parent2); err != nil {
			return err
		}
		if c.batchLease == 0 {
			if d := childDir(r.Parent, r.Name); d != 0 {
				if err := c.subtreeFence(d); err != nil {
					return err
				}
			}
			if d := childDir(r.Parent2, r.Name2); d != 0 {
				return c.subtreeFence(d)
			}
		}
	case wire2.OSetattr, wire2.OPublish, wire2.OSetxattr, wire2.ORemovexattr, wire2.OAppend:
		if c.batchLease == 0 {
			// a dir's own lease covers setattr of the dir itself
			if l, raw := leaseGet(c.tx, c.k, r.Ino, false).get(); c.live(l) && !c.mine(l) {
				return &leasedErr{dir: r.Ino, l: *l, raw: raw}
			} else if c.mut && c.stale(l) {
				c.breakStale(r.Ino, l)
			}
		}
		return c.fenceIno(r.Ino)
	}
	return nil
}

// ancestors returns dir's ancestors (excluding dir), nearest first.
func (c *txc) ancestors(dir uint64) []uint64 {
	var out []uint64
	for d, n := dir, 0; d != wire2.RootIno && d != 0 && n < 4096; n++ {
		d = c.paOf(d)
		if d == 0 {
			break
		}
		out = append(out, d)
	}
	return out
}

// moveLeaseIndex keeps ("lsub") rows right when dir moves from oldParent to
// newParent: every lease at or below dir changes its ancestors above dir.
func (c *txc) moveLeaseIndex(dir, oldParent, newParent uint64) {
	var leased []uint64
	if must(c.tx.Get(c.k.lease(dir))) != nil {
		leased = append(leased, dir)
	}
	pre := c.k.lsubPrefix(dir)
	b, e := prefixRange(pre)
	for _, kv := range mustRange(c.tx.GetRange(b, e, 0)) {
		if sub, _, err := decodeInt(kv.Key[len(pre):]); err == nil {
			leased = append(leased, sub)
		}
	}
	if len(leased) == 0 {
		return
	}
	oldA := append([]uint64{oldParent}, c.ancestors(oldParent)...)
	newA := append([]uint64{newParent}, c.ancestors(newParent)...)
	for _, l := range leased {
		for _, a := range oldA {
			c.tx.Clear(c.k.lsub(a, l))
		}
		for _, a := range newA {
			c.tx.Set(c.k.lsub(a, l), nil)
		}
	}
}

// ---------------- lease ops ----------------

func (v *Volume) ttl() time.Duration {
	if v.srv.cfg.LeaseTTL > 0 {
		return v.srv.cfg.LeaseTTL
	}
	return 10 * time.Second
}

func (v *Volume) coolDur() time.Duration {
	if v.srv.cfg.Cool > 0 {
		return v.srv.cfg.Cool
	}
	return 30 * time.Second
}

// The cooldown row: until (LE unix ns), then the client id whose op made
// the recall. That client is not refused: it is the one working in the dir
// now (rm -rf of a tree another mount wrote and still leases), and its ops
// batch only under a lease. The old holder stays out (client side: hot), so
// two busy writers settle in shared mode after one hand-over, not a
// ping-pong. A row of only the time (older metad) refuses everyone.
func encCool(until int64, by string) []byte { return append(leBytes(until), by...) }

func decCool(v []byte) (int64, string) {
	if len(v) <= 8 {
		return leInt(v), "\x00" // no client id is "\x00"
	}
	return leInt(v), string(v[8:])
}

func ebusy(f string, a ...any) error { return fail(wire2.EBUSY, f, a...) }

// DoL executes any request, including the lease ops. A panic fails only
// this request (EIO, logged with its stack): one bad request on one volume
// must not take the daemon, and with it every volume, down.
func (v *Volume) DoL(cid, ep string, at []byte, r *wire2.ReqL) (out *wire2.RespL) {
	defer func() {
		if p := recover(); p != nil {
			log.Printf("metad PANIC vol=%s cid=%s op=%s ino=%d: %v\n%s", v.name, cid, r.Op, r.Ino, p, debug.Stack())
			out = &wire2.RespL{Resp: wire2.Resp{ID: r.ID, Errno: wire2.EIO, Detail: fmt.Sprintf("metad internal error: %v", p)}}
		}
	}()
	return v.doL(cid, ep, at, r)
}

func (v *Volume) doL(cid, ep string, at []byte, r *wire2.ReqL) *wire2.RespL {
	if r.ReclaimEp != "" && (r.Op == wire2.OBatch || r.Op == wire2.OUnlease) {
		// a restarted client replays the journal of its previous process
		// (same client id): it acts as that epoch for this batch / release
		ep = r.ReclaimEp
	}
	switch r.Op {
	case wire2.OPing:
		return &wire2.RespL{Resp: wire2.Resp{ID: r.ID}}
	case wire2.OVersions:
		t0 := time.Now()
		out := v.versions(at, r)
		out.ID = r.ID
		v.srv.stats.record(r.Op, time.Since(t0), 1, out.Errno)
		return out
	case wire2.OLease, wire2.ORenew, wire2.OUnlease, wire2.OBatch, wire2.OFork, wire2.OSnapshot, wire2.OSnapshots,
		wire2.OLand, wire2.OLock, wire2.OUnlock, wire2.OLockEnd, wire2.OUnsnapshot, wire2.ORetain:
		if at != nil && r.Op != wire2.OSnapshots {
			return &wire2.RespL{Resp: wire2.Resp{ID: r.ID, Errno: wire2.EROFS, Detail: "time-travel session is read-only"}}
		}
	case wire2.OReaddir:
		if r.Plus {
			return v.readdirPlus(cid, ep, at, r)
		}
		return &wire2.RespL{Resp: *v.DoAt(cid, ep, at, &r.Req)}
	default:
		return &wire2.RespL{Resp: *v.DoAt(cid, ep, at, &r.Req)}
	}
	t0 := time.Now()
	var out *wire2.RespL
	var attempts int
	func() {
		defer func() {
			if p := recover(); p != nil {
				e, ok := p.(error)
				if !ok {
					panic(p)
				}
				out = &wire2.RespL{Resp: wire2.Resp{Errno: kvErrno(e), Detail: e.Error()}}
			}
		}()
		switch r.Op {
		case wire2.OLease:
			out, attempts = v.grant(cid, ep, r.Ino)
		case wire2.ORenew:
			if h := testRenewHold.Load(); h != nil {
				(*h)()
			}
			out, attempts = v.renew(cid, ep, r.Done, r.LockReport)
		case wire2.OUnlease:
			out, attempts = v.unlease(cid, ep, r.Ino, r.Gen)
		case wire2.OBatch:
			if h := testGroupHold.Load(); h != nil {
				(*h)(r.Lease)
			}
			out, attempts = v.batch(cid, ep, r)
		case wire2.OFork:
			out, attempts = v.fork(cid, ep, r)
		case wire2.OSnapshot:
			if sat, err := parseStamp(r.AtStamp); err != nil {
				out = &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: err.Error()}}
			} else {
				out, attempts = v.snapshotOpt(r.Name, r.SnapKind, sat, r.Replace)
			}
		case wire2.OUnsnapshot:
			out, attempts = v.unsnapshot(r.Name)
		case wire2.ORetain:
			out, attempts = v.retain(r.Retain)
		case wire2.OLand:
			out, attempts = v.land(cid, ep, r)
		case wire2.OLock:
			out, attempts = v.lock(cid, ep, r)
		case wire2.OUnlock:
			out, attempts = v.unlock(cid, ep, r)
		case wire2.OLockEnd:
			out, attempts = v.lockEnd(cid, ep, r)
		case wire2.OSnapshots:
			ss, err := v.snapshots()
			out = &wire2.RespL{Snaps: ss}
			if err != nil {
				out.Errno, out.Detail = wire2.EIO, err.Error()
			}
		}
	}()
	out.ID = r.ID
	v.srv.stats.record(r.Op, time.Since(t0), attempts, out.Errno)
	if t := v.tail.Load(); out.Stamp != "" && t != nil {
		t.kickNow()
	}
	return out
}

func resultL(r any, err error) *wire2.RespL {
	var ee *errnoErr
	if errors.As(err, &ee) {
		return &wire2.RespL{Resp: *ee.r}
	}
	if err != nil {
		return &wire2.RespL{Resp: wire2.Resp{Errno: kvErrno(err), Detail: err.Error()}}
	}
	return r.(*wire2.RespL)
}

func (v *Volume) grant(cid, ep string, dir uint64) (*wire2.RespL, int) {
	return v.grantOpt(cid, ep, dir, false)
}

// grantOpt: internal holders (land) ignore the recall cooldown.
func (v *Volume) grantOpt(cid, ep string, dir uint64, ignoreCool bool) (*wire2.RespL, int) {
	k := v.k
	r, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		c := &txc{v: v, k: k, tx: tx, req: &wire2.Req{}, cid: cid, ep: ep, now: time.Now().UnixNano()}
		inF, coolF := c.vget(kI, dir), tx.Get(k.cool(dir))
		if err := c.roCheck(); err != nil {
			return nil, err
		}
		if _, err := c.dirInode(inF, dir); err != nil {
			return nil, err
		}
		if until, by := decCool(must(coolF)); until > c.now && !ignoreCool && by != cid {
			return nil, ebusy("dir %d cooling for %v after a recall", dir, time.Duration(until-c.now).Round(time.Millisecond))
		}
		var anc []uint64
		var cur *leaseRec
		for d, steps := dir, 0; d != 0 && steps < 4096; steps++ {
			l, _ := leaseGet(tx, k, d, false).get()
			if c.stale(l) { // another client's expired lease: this grant takes the subtree over
				c.breakStale(d, l)
				l = nil
			}
			if d == dir {
				cur = l
			}
			if c.live(l) {
				if !c.mine(l) {
					return nil, ebusy("dir %d leased by %s", d, l.Cid)
				}
				if d != dir {
					return nil, ebusy("covered by own lease on %d", d)
				}
			}
			if d == wire2.RootIno {
				break
			}
			d = c.paOf(d)
			if d != 0 {
				anc = append(anc, d)
			}
		}
		pre := k.lsubPrefix(dir)
		b, e := prefixRange(pre)
		for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
			sub, _, err := decodeInt(kv.Key[len(pre):])
			if err != nil {
				continue
			}
			if l, _ := leaseGet(tx, k, sub, false).get(); c.live(l) && !c.mine(l) {
				return nil, ebusy("descendant %d leased by %s", sub, l.Cid)
			} else if c.stale(l) {
				c.breakStale(sub, l)
			}
		}
		exp := c.now + int64(v.ttl())
		if cur != nil && c.live(cur) && c.mine(cur) { // already ours: renew
			tx.Set(k.lexp(dir), leBytes(exp))
			return &wire2.RespL{Gen: cur.Gen, Expires: exp}, nil
		}
		gen := uint64(leInt(must(tx.Get(k.lgen(dir))))) + 1
		tx.Set(k.lgen(dir), leBytes(int64(gen)))
		rec, _ := json.Marshal(leaseRec{Cid: cid, Ep: ep, Gen: gen, Exp: exp})
		tx.Set(k.lease(dir), rec)
		tx.Set(k.lexp(dir), leBytes(exp))
		for _, a := range anc {
			tx.Set(k.lsub(a, dir), nil)
		}
		tx.Set(k.lby(cid, ep, dir), leBytes(int64(gen)))
		if cur == nil {
			tx.Add(k.nleases(), 1)
		}
		return &wire2.RespL{Gen: gen, Expires: exp}, nil
	})
	return resultL(r, err), n
}

func (v *Volume) release(c *txc, dir uint64) {
	k := v.k
	c.tx.Clear(k.lease(dir))
	c.tx.Clear(k.rqt(dir))
	c.tx.Clear(k.lexp(dir))
	c.tx.Clear(k.lby(c.cid, c.ep, dir))
	c.tx.Clear(k.rq(c.cid, c.ep, dir))
	for _, a := range c.ancestors(dir) {
		c.tx.Clear(k.lsub(a, dir))
	}
	c.tx.Add(k.nleases(), -1)
}

func (v *Volume) unlease(cid, ep string, dir, gen uint64) (*wire2.RespL, int) {
	defer v.rdone.fire(strconv.FormatUint(dir, 10)) // wake requesters waiting here (they re-check)
	// high priority, as the recall post: a requester is waiting for it
	r, _, n, err := v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
		c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, cid: cid, ep: ep, now: time.Now().UnixNano()}
		l := decLease(must(tx.Get(v.k.lease(dir))))
		if l == nil || !c.mine(l) || (gen != 0 && l.Gen != gen) {
			tx.Clear(v.k.rq(cid, ep, dir))
			tx.Clear(v.k.lby(cid, ep, dir))
			return &wire2.RespL{}, nil
		}
		v.release(c, dir)
		return &wire2.RespL{Gen: l.Gen}, nil
	})
	return resultL(r, err), n
}

// renew is the lease fast lane (see liveness.go): its transaction reads
// the holder's lease rows (identity, with conflict ranges: a release or
// re-grant must abort it) and moves each expiry with an atomic max, so it
// conflicts with nothing a data batch or another renew writes. Lock
// renewal, which reads hot lock rows, runs in its own transaction after.
// With report (ReqL.LockReport) the answer names the lock lease that
// transaction extended (RespL.LockRep, LockGen; 0 once it lapsed) and
// whether the client holds any entry (LockNone), so the client learns
// which of its locks expired while it could not renew them.
func (v *Volume) renew(cid, ep string, done uint64, report bool) (*wire2.RespL, int) {
	t0 := time.Now()
	renewEnd := v.srv.live.renewBegin(t0) // the lease renewal only, not the lock renewal below
	defer renewEnd()                      // (idempotent) a panic must not leave it open
	var tStart, tRead time.Time
	r, _, n, err := v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
		tStart = time.Now()
		now := time.Now().UnixNano()
		exp := now + int64(v.ttl())
		pre := v.k.lbyPrefix(cid, ep)
		b, e := prefixRange(pre)
		out := &wire2.RespL{Leases: []wire2.LeaseInfo{}}
		rows := mustRange(tx.SnapGetRange(b, e, 0))
		fs := make([]leaseFut, len(rows))
		rqts := make([]Future, len(rows)) // read with the rows: one round trip for all, not one per lease
		for i, kv := range rows {
			if dir, _, err := decodeInt(kv.Key[len(pre):]); err == nil {
				fs[i] = leaseGet(tx, v.k, dir, true)
				rqts[i] = v.recallTimeFut(tx, dir)
			}
		}
		for i, kv := range rows {
			dir, _, err := decodeInt(kv.Key[len(pre):])
			if err != nil {
				continue
			}
			// the row with a conflict range (a foreign break or grant after
			// our read version aborts us), the expiry as a snapshot (batches
			// move it too and must not make the renew retry)
			l, _ := fs[i].get()
			tRead = time.Now()
			if h := testHookRenewRead; h != nil {
				h(dir)
			}
			g := uint64(leInt(kv.Value))
			if l == nil || l.Cid != cid || l.Ep != ep || (g != 0 && l.Gen != g) {
				// broken by another client's change (or released)
				tx.Clear(kv.Key)
				out.Leases = append(out.Leases, wire2.LeaseInfo{Ino: dir, Gen: g, Lost: true})
				continue
			}
			if v.recallOverdueAt(rqts[i], l.Gen, now) {
				// recalled more than a TTL ago and still not released: not
				// renewed, so the requester's wait ends at the expiry
				out.Leases = append(out.Leases, wire2.LeaseInfo{Ino: dir, Gen: l.Gen, Expires: l.Exp})
				continue
			}
			// an expired but intact row is reclaimed (sticky leases); the
			// expiry only moves forward (atomic max, a write conflict for any
			// fencing read of it)
			tx.Max(v.k.lexp(dir), exp)
			out.Leases = append(out.Leases, wire2.LeaseInfo{Ino: dir, Gen: l.Gen, Expires: exp, Reclaimed: l.Exp <= now})
		}
		return out, nil
	})
	renewEnd()
	v.srv.live.renewDone(time.Since(t0), err)
	if d := time.Since(t0); d > renewBound/2 {
		log.Printf("metad slow renew %v attempts=%d grv=%v read=%v commit=%v", d.Round(time.Millisecond), n,
			tStart.Sub(t0).Round(time.Millisecond), tRead.Sub(tStart).Round(time.Millisecond), time.Since(tRead).Round(time.Millisecond))
	}
	// the client's Done (client2/opdone.go): stored when it moved, as an
	// atomic max, in the lock renewal's transaction
	sk := cid + "\x00" + ep
	moved := false
	if done > 0 {
		if prev, ok := v.opDone.Load(sk); !ok || prev.(uint64) < done {
			moved = true
		}
	}
	out := resultL(r, err)
	if !moved && !v.holdsLocks(cid, ep) {
		// nothing to extend or store: no second write transaction (on
		// Postgres each is a commit under the volume's lock, twice per
		// renew of every mount)
		if report && out.Errno == 0 {
			// no entries: none to renew; the lease they rode on, if live,
			// says which of the client's were released, not lost
			if gen, gerr := v.lockLeaseGen(cid, ep); gerr == nil {
				out.LockRep, out.LockNone, out.LockGen, out.LockTTL = true, true, gen, int64(v.ttl())
			}
		}
		return out, n
	}
	var gen int64
	var none bool
	_, _, _, lerr := v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
		now := time.Now().UnixNano()
		var noneF RangeFuture
		if report { // (a snapshot read: no conflict with the client's locks)
			b, e := prefixRange(v.k.lkbyPrefix(cid, ep))
			noneF = tx.SnapGetRange(b, e, 1)
		}
		gen = v.renewLocks(tx, cid, ep, now, now+int64(v.ttl())).gen
		if report {
			none = len(mustRange(noneF)) == 0
		}
		if moved {
			tx.Max(v.k.opDone(cid, ep), int64(done))
		}
		return nil, nil
	})
	if moved && lerr == nil {
		v.opDone.Store(sk, done)
	}
	if report && lerr == nil && out.Errno == 0 {
		out.LockRep, out.LockNone, out.LockGen, out.LockTTL = true, none, gen, int64(v.ttl())
	}
	return out, n
}

const batchPartMax = 90 << 10

var slowTxn = 500 * time.Millisecond // FDB values must stay < 100 KB

// batch applies the holder's ops in one txn, all-or-nothing, after checking
// its lease (holder, epoch, gen) is current and unexpired.
func (v *Volume) batch(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	if len(r.Ops) == 0 {
		return &wire2.RespL{}, 0
	}
	if len(r.Ops) > 10000 {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "batch too large"}}, 0
	}
	for i := range r.Ops {
		op := &r.Ops[i]
		switch op.Op {
		case wire2.OCreate, wire2.OMkdir, wire2.OSymlink:
			if op.NewIno == 0 {
				ino, err := v.allocIno()
				if err != nil {
					return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EIO, Detail: err.Error()}}, 0
				}
				op.NewIno = ino
			}
		case wire2.OLink, wire2.OUnlink, wire2.ORmdir, wire2.ORename, wire2.OSetattr, wire2.OPublish:
		default:
			return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "op " + op.Op + " not allowed in a batch"}, FailAt: i}, 0
		}
	}
	// the org's write budget (orgfair.go): a batch over it waits, never fails
	v.admitBatch(len(r.Ops))
	bytes := 0
	for i := range r.Ops {
		bytes += len(r.Ops[i].Data) + 200 + len(r.Ops[i].Name) + len(r.Ops[i].Name2)
	}
	var cs *ChunkStore
	if len(r.Needs) > 0 {
		var err error
		if cs, err = v.chunks(); err != nil {
			return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EIO, Detail: err.Error()}}, 0
		}
		cs.needWaits.Add(1)
		if !needsWaitTxn(v.srv.kv) && !cs.needsStored(r.Needs, needsWait) {
			return needsFailed(), 0
		}
	}
	attempts := 0
	for try := 0; ; try++ {
		g := &gbatch{cid: cid, ep: ep, r: r, opKey: v.k.op(cid, ep, r.ID), bytes: bytes, done: make(chan struct{}), cs: cs}
		if !needsWaitTxn(v.srv.kv) {
			g.cs = nil // stored already (above)
		}
		v.submitBatch(g)
		attempts += g.attempts
		if g.res != needsResp {
			return g.res, attempts
		}
		// its chunks were not there when its transaction was ready to
		// commit: wait outside any transaction, then run it again
		cs.needSlow.Add(1)
		if try > 0 || !cs.needsStored(r.Needs, needsWait) {
			return needsFailed(), attempts
		}
	}
}

// prefetch reads every key the batch's ops will read, in a few rounds, and
// waits; the ops then run in order against the transaction's Go-side read
// cache (cacheTx) instead of paying one dependent round trip per read.
// Round 1: per-op keys (dentries, inodes, parent pointers). Later rounds
// follow what round 1 found: the inode a dentry names (unlink / rmdir /
// rename targets) and the fencing walk from each op's dir up to the lease
// dir (lease row, snapshot expiry, parent pointer). Within a round, keys of
// one family (inode rows, one dir's dentries, ...) are read as ranges
// (cacheTx.MultiGet), so a 1000-op batch costs tens of storage requests,
// not thousands.
func (c *txc) prefetch(ops []wire2.Req) { c.prefetchMany([][]wire2.Req{ops}, []uint64{c.batchLease}) }

// prefetchMany: prefetch for several batches (a group commit) at once;
// fencing walks stop at any of the leases.
func (c *txc) prefetchMany(opss [][]wire2.Req, leases []uint64) {
	isLease := map[uint64]bool{}
	for _, l := range leases {
		isLease[l] = true
	}
	ct, ok := c.tx.(*cacheTx)
	if !ok {
		return
	}
	var ks []mkey
	seen := map[string]bool{}
	ino := func(k []byte, v uint64) {
		if !seen[string(k)] {
			seen[string(k)] = true
			ks = append(ks, mkey{k, len(k) - len(tupInt(nil, v))})
		}
	}
	var dents [][]byte // dentries whose target inode the next round reads
	dent := func(p uint64, n string) {
		k := c.k.dent(p, n)
		if !seen[string(k)] {
			seen[string(k)] = true
			ks = append(ks, mkey{k, len(k) - len(tupStr(nil, n))})
			dents = append(dents, k)
		}
	}
	walked := map[uint64]bool{}
	var dirs []uint64 // dirs whose fencing rows the next round reads
	walk := func(d uint64) {
		if d != 0 && !walked[d] {
			walked[d] = true
			dirs = append(dirs, d)
		}
	}
	var pas [][]byte // parent pointers whose dirs the next round walks
	pa := func(x uint64) {
		k := c.k.parent(x)
		if !seen[string(k)] {
			seen[string(k)] = true
			ks = append(ks, mkey{k, len(k) - len(tupInt(nil, x))})
			pas = append(pas, k)
		}
	}
	for _, ops := range opss {
		for i := range ops {
			c.opKeys(&ops[i], ino, dent, pa, walk)
		}
	}
	for _, l := range leases {
		walk(l)
	}
	for round := 0; round < 8 && (len(ks) > 0 || len(dirs) > 0); round++ {
		var exps []Future
		for _, d := range dirs {
			ino(c.k.lease(d), d)
			if c.batch {
				exps = append(exps, ct.SnapGet(c.k.lexp(d)))
			} else {
				ino(c.k.lexp(d), d)
			}
			if d != wire2.RootIno && !isLease[d] {
				pa(d)
			}
		}
		dirs = nil
		ct.MultiGet(ks)
		ks = nil
		for _, f := range exps {
			must(f)
		}
		for _, k := range dents {
			if v := must(ct.Get(k)); v != nil {
				if t, _, err := decDent(v); err == nil {
					ino(c.k.inode(t), t)
					ino(c.k.parent(t), t) // its live row (read, not walked): unlink/rmdir/rename-over clear it
				}
			}
		}
		dents = nil
		for _, k := range pas {
			walk(uint64(leInt(must(ct.Get(k)))))
		}
		pas = nil
	}
	c.prefetchHist(ct, opss)
}

// opKeys names the keys op o reads first: inode rows (ino), dentries
// (dent), parent pointers (pa), and the dirs whose fencing rows it walks.
func (c *txc) opKeys(o *wire2.Req, ino func(k []byte, v uint64), dent func(p uint64, n string), pa, walk func(uint64)) {
	switch o.Op {
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink:
		ino(c.k.inode(o.Parent), o.Parent)
		dent(o.Parent, o.Name)
		ino(c.k.inode(o.NewIno), o.NewIno)
		ino(c.k.parent(o.NewIno), o.NewIno) // known absent: the create's history upkeep skips it
		walk(o.Parent)
	case wire2.OLink:
		ino(c.k.inode(o.Parent), o.Parent)
		dent(o.Parent, o.Name)
		ino(c.k.inode(o.Ino), o.Ino)
		pa(o.Ino)
		walk(o.Parent)
	case wire2.OUnlink, wire2.ORmdir:
		dent(o.Parent, o.Name)
		walk(o.Parent)
	case wire2.ORename:
		dent(o.Parent, o.Name)
		dent(o.Parent2, o.Name2)
		ino(c.k.inode(o.Parent2), o.Parent2)
		walk(o.Parent)
		walk(o.Parent2)
	case wire2.OSetattr, wire2.OPublish:
		ino(c.k.inode(o.Ino), o.Ino)
		pa(o.Ino)
		if o.Op == wire2.OPublish {
			ino(c.k.writer(o.Ino), o.Ino) // a record from before the writer moved into the inode (publish)
		}
	}
}

// prefetchOne: for a shared op that runs alone in its transaction, its own
// first keys (opKeys, the ones prefetchMany's first round reads for a group)
// and the lease counter, read in one round alongside its idempotency record
// (issued before). Otherwise each is a round trip after the other: record,
// lease counter (leasesExist), the op's reads, and for a create the history
// upkeep of its parent pointer. The fencing walk stays with the op: it runs
// only when leases exist. Point reads with their usual conflict keys
// (MultiGet), the lease counter a snapshot read as leasesExist makes it.
func (c *txc) prefetchOne(o wire2.Req) {
	ct, ok := c.tx.(*cacheTx)
	if !ok {
		return
	}
	var ks []mkey
	ino := func(k []byte, v uint64) { ks = append(ks, mkey{k, len(k) - len(tupInt(nil, v))}) }
	dent := func(p uint64, n string) {
		k := c.k.dent(p, n)
		ks = append(ks, mkey{k, len(k) - len(tupStr(nil, n))})
	}
	pa := func(x uint64) { ino(c.k.parent(x), x) }
	nl := ct.SnapGet(c.k.nleases())
	c.opKeys(&o, ino, dent, pa, func(uint64) {})
	ct.MultiGet(ks)
	must(nl)
}

// prefetchHist: the history-row existence checks the ops' uncollapse will
// make for keys that exist (unlink, rmdir, rename, link, setattr, publish
// change existing rows; creates write new keys and need none), answered in a
// few range reads instead of one per key (MultiHist). Only on volumes whose
// history may be collapsed (uncollapse is a no-op elsewhere).
func (c *txc) prefetchHist(ct *cacheTx, opss [][]wire2.Req) {
	if !c.v.hb || !c.v.mvcc || len(c.layers()) != 1 {
		return
	}
	var hs []mkey
	seen := map[string]bool{}
	add := func(kd vkind, fam []byte, parts ...any) {
		live := c.k.vcur(kd, parts...)
		if e, ok := ct.m[string(live)]; ok && e.v == nil {
			return // known absent: uncollapse skips it without asking
		}
		hp := c.k.vhist(kd, parts...)
		if !seen[string(hp)] {
			seen[string(hp)] = true
			hs = append(hs, mkey{hp, len(fam)})
		}
	}
	ihFam, pahFam := c.k.vhist(kI), c.k.vhist(kPA)
	target := func(p uint64, n string) {
		add(kD, c.k.vhist(kD, p), p, n)
		if v := ct.m[string(c.k.dent(p, n))]; v.v != nil {
			if t, _, err := decDent(v.v); err == nil {
				add(kI, ihFam, t)
				// the parent pointer only changes when the last link goes
				// (an unlink of a hard link with nlink > 1 keeps it)
				if in, _ := decInode(ct.m[string(c.k.inode(t))].v); in == nil || in.Nlink <= 1 || in.Type == "d" {
					add(kPA, pahFam, t)
				}
			}
		}
	}
	for _, ops := range opss {
		for i := range ops {
			o := &ops[i]
			switch o.Op {
			case wire2.OUnlink, wire2.ORmdir:
				target(o.Parent, o.Name)
			case wire2.ORename:
				target(o.Parent, o.Name)
				target(o.Parent2, o.Name2)
			case wire2.OLink:
				add(kI, ihFam, o.Ino)
				add(kD, c.k.vhist(kD, o.Parent), o.Parent, o.Name)
			case wire2.OSetattr, wire2.OPublish:
				add(kI, ihFam, o.Ino)
			}
		}
	}
	if len(hs) == 0 {
		return
	}
	known := ct.MultiHist(hs)
	if c.uc == nil {
		c.uc = &ucState{seen: map[string]bool{}}
	}
	c.uc.hist = known
}

type errnoErrL struct{ r *wire2.RespL }

func (e *errnoErrL) Error() string { return fmt.Sprintf("errno %d: %s", e.r.Errno, e.r.Detail) }

// flushBatchEvents writes the batch's events as one versionstamp split into
// ≤90 KB parts (key = bucket prefix | stamp | u16 part), all in one bucket.
func (c *txc) flushBatchEvents() {
	c.flushGrow()
	if c.dFiles != 0 {
		c.tx.Add(c.k.stat("files"), c.dFiles)
		c.dFiles = 0
	}
	if c.dBytes != 0 {
		c.tx.Add(c.k.stat("bytes"), c.dBytes)
		c.dBytes = 0
	}
	if len(c.events) == 0 {
		return
	}
	p := c.k.logPrefix(rand.Intn(logBuckets))
	part, size := 0, 0
	var cur []*wire2.Event
	emit := func() {
		b := encEvents(cur)
		key := cat(p, make([]byte, stampLen), []byte{byte(part >> 8), byte(part)})
		c.tx.SetVersionstampedKey(key, len(p), b)
		part++
		cur, size = nil, 0
	}
	for _, ev := range c.events {
		// upper bound of the event's binary size (fixed fields <= 160)
		n := 160 + len(ev.Name) + len(ev.Name2) + len(ev.Overwrote) + len(ev.By) + len(ev.Epoch)
		if ev.Inode != nil {
			n += len(ev.Inode.Inline) + len(ev.Inode.Target)
		}
		if size+n > batchPartMax && len(cur) > 0 {
			emit()
		}
		cur = append(cur, ev)
		size += n
	}
	emit()
	c.tx.SetVersionstampedValue(c.k.head(), make([]byte, stampLen), 0)
}

// ---------------- recall ----------------

// recallAndWait asks the holder to flush+release (via its rq rows + doorbell,
// which the holder's metad watches), sets the cooldown, then waits until the
// lease row changes or expires. Requests on this metad fenced by the same
// lease (dir, gen) share one recall: the first posts it and waits, the rest
// wait for that (one rq write, one watch per lease, not per request).
func (v *Volume) recallAndWait(le *leasedErr, by string) {
	k := v.k
	t0 := time.Now()
	rk := [2]uint64{le.dir, le.l.Gen}
	v.rmu.Lock()
	if w := v.rwait[rk]; w != nil {
		v.rmu.Unlock()
		select {
		case <-w:
		case <-v.srv.quit:
		}
		v.srv.stats.recallShared.Add(1)
		v.srv.stats.recallLat.add(time.Since(t0))
		return
	}
	if v.rwait == nil {
		v.rwait = map[[2]uint64]chan struct{}{}
	}
	w := make(chan struct{})
	v.rwait[rk] = w
	v.rmu.Unlock()
	defer func() {
		v.rmu.Lock()
		delete(v.rwait, rk)
		v.rmu.Unlock()
		close(w)
	}()
	// a release through this metad is caught from the moment the recall is
	// posted (the kick channel exists before the post)
	rd := v.rdone.wait(strconv.FormatUint(le.dir, 10))
	// high priority: the requester waits on this and on the holder's
	// release (unlease), while the load that caused the recall fills the
	// store's normal queue
	gone, _, _, _ := v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
		// the requester read the lease at an older version: released (or
		// re-granted) since, there is nothing to recall, and a recall row
		// posted now would outlive the grant it names
		if !bytes.Equal(must(tx.Get(k.lease(le.dir))), le.raw) {
			// a no-op write, so the commit checks this read: the
			// high-priority lane may read at a version older than the
			// requester's (FDB: a read version up to 1 s old), where a
			// lease granted since is not there yet; a read-only "gone"
			// would be believed and the requester would spin until that
			// version caught up
			tx.Add(k.rqbell(le.l.Cid, le.l.Ep), 0)
			return true, nil
		}
		tx.Set(k.rq(le.l.Cid, le.l.Ep, le.dir), leBytes(int64(le.l.Gen)))
		if g, _ := decRecallTime(must(tx.Get(k.rqt(le.dir)))); g != le.l.Gen {
			tx.Set(k.rqt(le.dir), encRecallTime(le.l.Gen, time.Now().UnixNano())) // the first recall of this grant
		}
		tx.Add(k.rqbell(le.l.Cid, le.l.Ep), 1)
		tx.Set(k.cool(le.dir), encCool(time.Now().Add(v.coolDur()).UnixNano(), by))
		return nil, nil
	})
	if gone == true {
		v.srv.stats.recallGone.Add(1)
		v.srv.stats.recallLat.add(time.Since(t0))
		return
	}
	v.rpush(le.l.Cid, le.l.Ep, wire2.Recall{Ino: le.dir, Gen: le.l.Gen}) // a watcher of the holder on this metad sends it now
	v.srv.stats.recalls.Add(1)
	log.Printf("metad vol=%s recall dir=%d holder=%s gen=%d by=%s", v.name, le.dir, le.l.Cid, le.l.Gen, by)
	wait := time.Until(time.Unix(0, le.l.Exp)) + 20*time.Millisecond
	if wait < 0 {
		wait = 0
	}
	// the watch (a release through another metad) is set up on its own:
	// setting it is a store transaction, and a release through this metad
	// must not wait for it
	ch, stopW := make(chan struct{}), make(chan struct{})
	defer close(stopW)
	go func() {
		wc, cancel := v.srv.kv.Watch(k.lease(le.dir), le.raw)
		defer cancel()
		select {
		case <-wc:
			close(ch)
		case <-stopW:
		}
	}()
	select {
	case <-ch:
	case <-rd: // released through this metad
	case <-time.After(wait):
		// the lease expired; the caller's retry proceeds, and if it is a
		// mutation it deletes the expired row in its own transaction
		log.Printf("metad vol=%s recall_timeout dir=%d holder=%s (lease expired)", v.name, le.dir, le.l.Cid)
		v.srv.stats.recallTimeouts.Add(1)
	case <-v.srv.quit:
	}
	v.rdone.fire(strconv.FormatUint(le.dir, 10)) // drop the entry (one waiter per lease here: rwait)
	v.srv.stats.recallWaitUs.Add(time.Since(t0).Microseconds())
	v.srv.stats.recallLat.add(time.Since(t0))
}

// recallWatcher delivers FRecall to a holder connection: it watches the
// holder's doorbell and sends one FRecall per pending (dir, gen).
// On a mux (hostd) connection there is one per guest session (stop closes
// it) and each FRecall names the session.
func (c *conn) recallWatcher(cid, ep string, stop chan struct{}, tag bool) {
	k, kv := c.v.k, c.srv.kv
	defer c.v.rkick.fire(cid + "\x00" + ep) // drop the kick entry
	sent := map[[2]uint64]bool{}
	for {
		type st struct {
			bell []byte
			rs   []wire2.Recall
		}
		// high priority: a recall posted through another metad reaches the
		// holder by this read, and its requester is waiting
		r, err := kv.ReadHi(func(tx Tx) (any, error) {
			bf := tx.Get(k.rqbell(cid, ep))
			pre := k.rqPrefix(cid, ep)
			b, e := prefixRange(pre)
			var rs []wire2.Recall
			for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
				d, _, err := decodeInt(kv.Key[len(pre):])
				if err == nil {
					rs = append(rs, wire2.Recall{Ino: d, Gen: uint64(leInt(kv.Value))})
				}
			}
			return st{must(bf), rs}, nil
		})
		if err != nil {
			select {
			case <-c.closed:
				return
			case <-stop:
				return
			case <-time.After(200 * time.Millisecond):
			}
			continue
		}
		s := r.(st)
		var out []wire2.Recall
		for _, rc := range s.rs {
			if !sent[[2]uint64{rc.Ino, rc.Gen}] {
				sent[[2]uint64{rc.Ino, rc.Gen}] = true
				if tag {
					rc.Cid, rc.Ep = cid, ep
				}
				out = append(out, rc)
			}
		}
		send := func(rs []wire2.Recall) {
			var out []wire2.Recall
			for _, rc := range rs {
				if !sent[[2]uint64{rc.Ino, rc.Gen}] {
					sent[[2]uint64{rc.Ino, rc.Gen}] = true
					if tag {
						rc.Cid, rc.Ep = cid, ep
					}
					out = append(out, rc)
				}
			}
			if len(out) > 0 {
				c.mu.Lock()
				c.recalls = append(c.recalls, out...)
				c.mu.Unlock()
				c.wake()
			}
		}
		if len(out) > 0 {
			c.mu.Lock()
			c.recalls = append(c.recalls, out...)
			c.mu.Unlock()
			c.wake()
		}
		ch, cancel := kv.Watch(k.rqbell(cid, ep), s.bell)
	wait:
		select {
		case <-ch:
		case <-c.v.rkick.wait(cid + "\x00" + ep): // posted on this metad: send it without a read
			send(c.v.rtake(cid, ep))
			goto wait
		case <-time.After(5 * time.Second):
		case <-c.closed:
			cancel()
			return
		case <-stop:
			cancel()
			return
		}
		cancel()
	}
}

func le16(b []byte) int { return int(binary.BigEndian.Uint16(b)) }

// readdirPlus: one snapshot read returning the dirents and their inodes
// (inode reads issued in parallel). Not fenced, like every read.
func (v *Volume) readdirPlus(cid, ep string, at []byte, r *wire2.ReqL) *wire2.RespL {
	t0 := time.Now()
	kvTries := 0
	read := v.srv.kv.Read
	if at == nil {
		read = v.clientRead(t0)
	}
	for {
		res, err := read(func(tx Tx) (any, error) {
			if r.Dl != 0 && time.Now().UnixNano() > r.Dl { // the client gave up: no read starts after it
				return nil, fail(wire2.ETIMEDOUT, "client deadline passed: not read")
			}
			c := &txc{v: v, k: v.k, tx: tx, req: &r.Req, cid: cid, ep: ep, now: time.Now().UnixNano(), at: at}
			if err := c.checkFloor(true); err != nil {
				return nil, err
			}
			limit := r.Limit
			if limit <= 0 {
				limit = 1024
			}
			if limit > 10000 {
				limit = 10000
			}
			if _, err := c.dirInode(c.vget(kI, r.Ino), r.Ino); err != nil {
				return nil, err
			}
			ents, next, err := c.dirList(r.Ino, r.Cursor, limit)
			if err != nil {
				return nil, err
			}
			fs := make([]*vfut, len(ents))
			inos := make([]uint64, len(ents))
			for i, d := range ents {
				fs[i] = c.vget(kI, d.Ino)
				inos[i] = d.Ino
			}
			ins := make([]wire2.Inode, len(ents))
			for i, f := range fs {
				if in := c.inodeF(f); in != nil {
					ins[i] = *in
				}
			}
			c.attachSmallTx(ins)
			return &wire2.RespL{Resp: wire2.Resp{Dirents: ents, Cursor: next}, Inodes: ins, HasXattrs: c.xattrsAny(inos)}, nil
		})
		var ee *errnoErr
		if err != nil && !errors.As(err, &ee) && kvTries < 8 { // KV failure: retry
			kvTries++
			v.srv.stats.kvRetries.Add(1)
			time.Sleep(time.Duration(kvTries*kvTries) * 50 * time.Millisecond)
			continue
		}
		out := resultL(res, err)
		out.ID = r.ID
		if r.PlusRaw && out.Errno == 0 && len(out.Inodes) > 0 {
			moveInlineToPayload(out)
		}
		v.srv.stats.record("readdirplus", time.Since(t0), 1, out.Errno)
		return out
	}
}

// moveInlineToPayload: a readdirplus answer to a client that takes the
// inline bytes raw (ReqL.PlusRaw): every inode's Inline goes, in order, into
// the frame payload, its length into InlineLens, and leaves the JSON.
func moveInlineToPayload(out *wire2.RespL) {
	n := 0
	for i := range out.Inodes {
		n += len(out.Inodes[i].Inline)
	}
	if n == 0 {
		return
	}
	data := make([]byte, 0, n)
	lens := make([]int, len(out.Inodes))
	for i := range out.Inodes {
		in := &out.Inodes[i]
		lens[i] = len(in.Inline)
		data = append(data, in.Inline...)
		in.Inline = nil
	}
	out.Data, out.InlineLens = data, lens
}

// kicks: in-process wake-ups keyed by a string (a holder session's recall
// watcher; requesters waiting for a dir's release). They only shorten a
// wait that an FDB watch already covers (and every waiter re-checks the
// database), so a missed or spurious kick is harmless.
type kicks struct {
	mu sync.Mutex
	m  map[string]chan struct{}
}

func (k *kicks) wait(key string) <-chan struct{} {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.m == nil {
		k.m = map[string]chan struct{}{}
	}
	ch := k.m[key]
	if ch == nil {
		ch = make(chan struct{})
		k.m[key] = ch
	}
	return ch
}

func (k *kicks) fire(key string) {
	k.mu.Lock()
	ch := k.m[key]
	delete(k.m, key)
	k.mu.Unlock()
	if ch != nil {
		close(ch)
	}
}

// rpush hands a recall posted on this metad (its rq row is committed) to the
// holder session's recall watchers here, which send it without reading the
// rq rows back; rtake is their side. Watchers elsewhere use the doorbell.
func (v *Volume) rpush(cid, ep string, rc wire2.Recall) {
	k := cid + "\x00" + ep
	v.rpmu.Lock()
	if v.rpend == nil {
		v.rpend = map[string][]wire2.Recall{}
	}
	if len(v.rpend[k]) < 1024 {
		v.rpend[k] = append(v.rpend[k], rc)
	}
	v.rpmu.Unlock()
	v.rkick.fire(k)
}

func (v *Volume) rtake(cid, ep string) []wire2.Recall {
	k := cid + "\x00" + ep
	v.rpmu.Lock()
	defer v.rpmu.Unlock()
	rs := v.rpend[k]
	delete(v.rpend, k)
	return rs
}

// ---- recall deadline ----
//
// A recalled holder must release within one lease TTL of the first recall of
// that grant. Until then its renewals and batches extend the lease as usual
// (the release flushes through batches); after it they no longer do, so the
// lease expires and the requester's next attempt breaks it (sticky leases:
// the holder's later batch is rejected and its ops reported lost). Without
// this a holder that kept renewing while its release was wedged held the
// requester until the request deadline (the crossed-recall hang).

func (k *keys) rqt(dir uint64) []byte { return cat(k.p, pack("rqt", dir)) }

func encRecallTime(gen uint64, ns int64) []byte {
	b := binary.BigEndian.AppendUint64(nil, gen)
	return binary.BigEndian.AppendUint64(b, uint64(ns))
}

func decRecallTime(b []byte) (gen uint64, ns int64) {
	if len(b) != 16 {
		return 0, 0
	}
	return binary.BigEndian.Uint64(b), int64(binary.BigEndian.Uint64(b[8:]))
}

// recallOverdue: grant gen of dir was first recalled more than a TTL ago
// (snapshot read: a recall posted meanwhile does not abort the renewal).
func (v *Volume) recallOverdue(tx Tx, dir, gen uint64, now int64) bool {
	return v.recallOverdueAt(v.recallTimeFut(tx, dir), gen, now)
}

// recallTimeFut issues recallOverdue's read; a caller checking many leases
// issues them all before it waits on any (each waited read in turn was one
// store round trip per lease: a renew of a hundred leases, or a group of
// lease batches, paid a hundred).
func (v *Volume) recallTimeFut(tx Tx, dir uint64) Future { return tx.SnapGet(v.k.rqt(dir)) }

func (v *Volume) recallOverdueAt(f Future, gen uint64, now int64) bool {
	g, t := decRecallTime(must(f))
	return g == gen && t != 0 && now-t > int64(v.ttl())
}
