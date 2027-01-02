package metad

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"math/rand"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const EPERM = 1

// Volume is the metad view of one volume: key builders + helpers. Stateless
// apart from caches; any number of metads may serve the same volume.
type Volume struct {
	xinherit atomic.Int32 // xattrsInherited: 0 not read yet, 1 no, 2 yes

	srv  *Server
	name string
	k    *keys
	vorg volOrg // its org: whose store holds its chunks (volorg.go)

	merges sync.Map // *wire2.Req -> *mergeMemo: merge publishes in flight, premerged (merge.go)
	pmu    sync.Mutex
	pend   map[pendKey]*pendMerge // chunks being premerged (merge.go)

	inoMu   sync.Mutex
	inoNext uint64
	inoEnd  uint64

	combMu sync.Mutex
	comb   *combiner // group commit of lease batches (group.go)
	scomb  *sgComb   // group commit of shared-mode mutations (sgroup.go)

	rmu   sync.Mutex
	rwait map[[2]uint64]chan struct{} // recalls in flight on this metad (lease.go)
	rkick kicks                       // recall posted for a holder session (lease.go)
	rpmu  sync.Mutex
	rpend map[string][]wire2.Recall // recalls posted here, not yet taken by a watcher
	rdone kicks                     // a dir's lease released through this metad

	tail   atomic.Pointer[tailer]
	tailMu sync.Mutex

	initMu sync.Mutex    // chain, mvcc, hb: set once, by the first hellos
	chain  []chainLink   // fork chain: [self, parent@fork, …]; loaded once
	gt     atomic.Uint64 // the global trash dir's inode once seen (trash.go)
	mvcc   bool
	hb     bool // volume record HistBase (histcollapse.go)
	famIno bool // volume record FamIno: a fork whose inode numbers are family-unique

	hmu       sync.Mutex
	hot       map[uint64]*hotQ // per-inode queues of hot-file ops (hotfile.go)
	casPend   map[uint64]int   // conditional publishes in a shared group, per inode (sgroup.go casSolo)
	hotPruned time.Time

	q      quotaState // quota.go
	opDone sync.Map   // cid\x00ep -> uint64: the last Done stored for that client (TrimOps)
}

// Do runs a live (non-time-travel) request.
func (v *Volume) Do(cid, ep string, req *wire2.Req) *wire2.Resp { return v.DoAt(cid, ep, nil, req) }

// errnoErr aborts a transaction (nothing is committed) with a result.
type errnoErr struct {
	r       *wire2.Resp
	outside bool // batch op outside the batch's lease subtree (walkFence)
}

func (e *errnoErr) Error() string { return fmt.Sprintf("errno %d: %s", e.r.Errno, e.r.Detail) }

func fail(errno int, f string, a ...any) error {
	return &errnoErr{r: &wire2.Resp{Errno: errno, Detail: fmt.Sprintf(f, a...)}}
}

// noop aborts with a successful result that needs no write (e.g. create of an
// existing name without O_EXCL).
func noop(r *wire2.Resp) error { return &errnoErr{r: r} }

func must(f Future) []byte {
	v, err := f.Get()
	if err != nil {
		panic(err) // raw: the FDB retry loop recovers fdb.Error panics and retries
	}
	return v
}

func mustRange(f RangeFuture) []KVPair {
	v, err := f.Get()
	if err != nil {
		panic(err)
	}
	return v
}

// kvPanic carries a KV error out of deep helpers; recovered in run().
type kvPanic struct{ err error }

func (k kvPanic) Error() string { return k.err.Error() }

func validName(n string) bool {
	return n != "" && n != "." && n != ".." && len(n) <= 255 && !strings.ContainsAny(n, "/\x00")
}

type txc struct {
	v   *Volume
	k   *keys
	tx  Tx
	req *wire2.Req
	cid string
	ep  string
	now int64

	// delegations
	batch      bool           // inside an OBatch: events are buffered
	grouped    bool           // a shared op in a group transaction (sgroup.go): events and counters buffered as in a batch, fencing as a single op
	batchLease uint64         // the batch's leased dir (fencing walks stop there)
	events     []*wire2.Event // buffered batch events
	nlRead     bool
	nl         int64
	walks      int
	mut        bool     // a mutation: fencing deletes other clients' expired leases it passes
	ro         bool     // a read transaction (an open's fence check, Req.CTO): no conflict ranges
	broke      []uint64 // expired leases this txn deleted (sticky leases, lease.go)

	dFiles, dBytes int64            // batch: statfs deltas, one atomic add each per txn
	grow           map[string]int64 // batch: growth per client (quota.go)

	xused int8 // 0 unknown, 1 the volume never had an xattr, 2 it has (xattrsUsed)

	at []byte  // time-travel readpoint (nil = live)
	ls []layer // cached layers()

	// uc: history keys this FDB transaction already changed and deferred
	// reads (shared by every txc on the same transaction; histcollapse.go)
	uc *ucState
}

func (c *txc) inode(ino uint64) *wire2.Inode {
	in, err := decInode(must(c.vget(kI, ino)))
	if err != nil {
		panic(kvPanic{err})
	}
	return in
}

func (c *txc) inodeF(f Future) *wire2.Inode {
	in, err := decInode(must(f))
	if err != nil {
		panic(kvPanic{err})
	}
	return in
}

func (c *txc) dirInode(f Future, ino uint64) (*wire2.Inode, error) {
	in := c.inodeF(f)
	if in == nil {
		return nil, fail(wire2.ENOENT, "dir %d missing", ino)
	}
	if in.Type != "d" {
		return nil, fail(wire2.ENOTDIR, "%d is not a dir", ino)
	}
	return in, nil
}

func (c *txc) dent(f Future) (uint64, string, bool) {
	v := must(f)
	if v == nil {
		return 0, "", false
	}
	ino, typ, err := decDent(v)
	if err != nil {
		panic(kvPanic{err})
	}
	return ino, typ, true
}

func (c *txc) putInode(in *wire2.Inode) {
	c.claimRefs(in)
	c.vset(kI, encInode(in), in.Ino)
}

// logEvent appends the txn's single log entry and moves head; both get the
// txn versionstamp.
func (c *txc) logEvent(ev *wire2.Event) {
	ev.By, ev.Epoch, ev.WallNs, ev.Batch = c.cid, c.ep, c.req.WallNs, c.batchLease != 0 // land runs batch txcs without a lease: not marked
	if c.batch || c.grouped {
		cp := *ev
		if ev.Inode != nil {
			in := *ev.Inode
			cp.Inode = &in
		}
		c.events = append(c.events, &cp)
		return
	}
	b := encEvents([]*wire2.Event{ev})
	p := c.k.logPrefix(rand.Intn(logBuckets))
	c.tx.SetVersionstampedKey(cat(p, make([]byte, stampLen)), len(p), b)
	c.tx.SetVersionstampedValue(c.k.head(), make([]byte, stampLen), 0)
}

// statAdd moves a statfs counter. In a batch the deltas are summed and
// written once per transaction (flushBatchEvents), not once per op.
func (c *txc) statAdd(name string, d int64) {
	if name == "bytes" {
		c.addGrow(c.cid, d)
	}
	if c.batch || c.grouped {
		if name == "files" {
			c.dFiles += d
		} else {
			c.dBytes += d
		}
		return
	}
	c.tx.Add(c.k.stat(name), d)
}

// putHist keeps the record of a version that is being replaced or
// unlinked. On an MVCC volume the inode history row ("ih", ino)|stamp already
// holds it (histInode finds it there), so only non-MVCC volumes write the
// separate ("hist", ino, ver) row: one inode copy less per publish/unlink.
func (c *txc) putHist(in *wire2.Inode) {
	if c.v.mvcc {
		return
	}
	c.tx.Set(c.k.hist(in.Ino, in.Ver), encInode(in))
}

// reapInode drops an inode whose last link went away: its record moves to
// history (chunks stay keyed by version, open handles elsewhere can finish).
func (c *txc) reapInode(in *wire2.Inode) {
	c.putHist(in)
	c.vclear(kI, in.Ino)
	c.vclear(kPA, in.Ino)
	if c.xattrsUsed() || c.xattrsInherited() {
		c.xattrGone(in.Ino)
		c.clearXattrs(in.Ino)
	}
	c.statAdd("files", -1)
	if in.Type == "f" {
		c.statAdd("bytes", -in.Size)
	}
}

// isMutation: ops that write (and log) on success.
func isMutation(op string) bool {
	switch op {
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OLink, wire2.OUnlink, wire2.ORmdir,
		wire2.ORename, wire2.OSetattr, wire2.OPublish, wire2.OMknod, wire2.OSetxattr, wire2.ORemovexattr, wire2.OAppend:
		return true
	}
	return false
}

// isClientRead: the read ops a client sends (never fenced, never commit).
func isClientRead(op string) bool {
	switch op {
	case wire2.OLookup, wire2.OGetattr, wire2.OReaddir, wire2.OGetChunks, wire2.OStatfs, wire2.OGetxattrs:
		return true
	}
	return false
}

// Do executes one request as one transaction.
func (v *Volume) DoAt(cid, ep string, at []byte, req *wire2.Req) *wire2.Resp {
	t0 := time.Now()
	var resp *wire2.Resp
	var attempts int
	ok := false
	if at == nil && req.Op == wire2.OPublish && req.Merge {
		mm, release := v.premerge(cid, ep, req)
		v.merges.Store(req, mm)
		defer func() { v.merges.Delete(req); release() }()
	}
	if at == nil && hotEligible(req) {
		if v.casSolo(req) {
			// no other writer on the inode: one op of a shared group
			// (sgroup.go) instead of a hot-file transaction of its own
			defer v.casSoloDone(req.Ino)
		} else {
			resp, attempts, ok = v.hotDo(cid, ep, req)
		}
	}
	if !ok {
		resp, attempts = v.do(cid, ep, at, req)
	}
	resp.ID = req.ID
	v.srv.stats.record(req.Op, time.Since(t0), attempts, resp.Errno)
	if t := v.tail.Load(); resp.Stamp != "" && t != nil {
		t.kickWaiter()
	}
	return resp
}

func (v *Volume) do(cid, ep string, at []byte, req *wire2.Req) (resp *wire2.Resp, attempts int) {
	// open: an attempt ended without the store saying whether it committed. A
	// later one that fails before it can look leaves that as it is.
	open := false
	defer func() {
		if p := recover(); p != nil {
			e, ok := p.(error)
			if !ok {
				panic(p)
			}
			resp = &wire2.Resp{Errno: kvErrno(e), Detail: e.Error()}
			if open {
				resp.Errno = wire2.EUNKNOWN
			}
		}
	}()
	deadline := time.Now().Add(v.ttl() + 5*time.Second)
	kvRetries := 0
	for round := 0; ; round++ {
		// admission per attempt: an op fenced by another client's lease
		// waits for the recall OUTSIDE the shared slots and key queues (a
		// recall wait can last a lease TTL; it must not hold commit-path
		// capacity that the holder's own flush and release may need)
		var resp *kvResp
		var n int
		var le *leasedErr
		h := ShedHook.Load()
		shed := h != nil && (*h)(round)
		var shedResp *wire2.Resp
		if shed || !v.admitShared(cid, ep, req, &shedResp, func() { resp, n, le = v.attempt(cid, ep, at, req) }) || resp != nil && resp.shed {
			if kvRetries > 0 {
				// an earlier attempt failed in the store and may have
				// committed: "shed, nothing done" would be a lie; the client
				// re-sends the same id and the idempotency record answers
				return &wire2.Resp{Errno: wire2.EUNKNOWN, Detail: "metad overloaded after a store error: outcome unknown, re-send"}, attempts
			}
			if shedResp != nil {
				return shedResp, attempts
			}
			return &wire2.Resp{Errno: wire2.EBUSY, Detail: "metad overloaded: shared op shed, retry", RetryMs: 200}, attempts
		}
		attempts += n
		if le == nil {
			// A KV failure (FDB txn timeout under heavy contention, cluster
			// recovering) is retried in a fresh transaction: reads are
			// side-effect free and mutations carry idempotency records, so
			// a retry after an unknown outcome returns the stored result.
			if failed := (resp.Errno == wire2.EIO || resp.Errno == wire2.EUNKNOWN) && resp.KV; failed {
				open = open || resp.Errno == wire2.EUNKNOWN
				if kvRetries < 8 {
					kvRetries++
					v.srv.stats.kvRetries.Add(1)
					time.Sleep(time.Duration(kvRetries*kvRetries) * 50 * time.Millisecond)
					continue
				}
				if open {
					resp.Errno = wire2.EUNKNOWN
				}
			}
			resp.KV = false
			return &resp.Resp, attempts
		}
		if time.Now().After(deadline) {
			if kvRetries > 0 {
				return &wire2.Resp{Errno: wire2.EUNKNOWN, Detail: "lease wait timed out after a store error: outcome unknown, re-send"}, attempts
			}
			return &wire2.Resp{Errno: wire2.EBUSY, Detail: le.Error()}, attempts
		}
		_ = round
		v.recallAndWait(le, cid)
	}
}

// ShedHook: tests only (also from other packages): true sheds that round
// of a shared op (admission refused).
var ShedHook atomic.Pointer[func(round int) bool]

// SetShedHook: tests only: set (nil: clear) ShedHook.
func SetShedHook(f func(round int) bool) {
	if f == nil {
		ShedHook.Store(nil)
		return
	}
	ShedHook.Store(&f)
}

// attempt runs the op once; a *leasedErr means it was fenced by another
// client's lease and nothing was committed.
type kvResp struct {
	wire2.Resp
	KV   bool // EIO came from the KV layer (retryable), not from the op's logic
	shed bool // a shared group got no slot in time: nothing done (sgroup.go)
}

func kvr(r *wire2.Resp, err error) *kvResp {
	var ee *errnoErr
	return &kvResp{Resp: *r, KV: err != nil && !errors.As(err, &ee)}
}

func (v *Volume) attempt(cid, ep string, at []byte, req *wire2.Req) (*kvResp, int, *leasedErr) {
	var le *leasedErr
	switch req.Op {
	case wire2.OLookup, wire2.OGetattr, wire2.OReaddir, wire2.OGetChunks, wire2.OStatfs, wire2.OGetxattrs:
		// reads are never fenced (lease.go): committed state, no recall,
		// at a shared read version requested after the read arrived
		// (readver.go). The one exception is an open's getattr (Req.CTO):
		// it recalls another client's lease over the file first.
		read := v.srv.kv.Read
		if at == nil {
			read = v.clientRead(time.Now())
		}
		r, err := read(func(tx Tx) (any, error) {
			// the client gave up at Dl: no read starts after it (nothing to
			// undo, but its answer would only be dropped)
			if req.Dl != 0 && time.Now().UnixNano() > req.Dl {
				return nil, fail(wire2.ETIMEDOUT, "client deadline passed: not read")
			}
			var hF Future
			if at == nil && (req.Op == wire2.OLookup || req.Op == wire2.OGetattr) {
				hF = tx.SnapGet(v.k.head()) // in parallel with the op's own reads
			}
			c := &txc{v: v, k: v.k, tx: tx, req: req, cid: cid, ep: ep, now: time.Now().UnixNano(), at: at}
			if req.CTO && at == nil && req.Op == wire2.OGetattr {
				le = nil // this attempt's own answer (the txn may run again)
				c.ro = true
				c.prefetchCTO(req) // the whole check in one round trip (ctoread.go)
				if err := c.fenceIno(req.Ino); err != nil {
					if errors.As(err, &le) {
						return nil, nil // recalled below, then read again
					}
					return nil, err
				}
			}
			res, err := c.read()
			if hF != nil {
				stampAt(res, err, must(hF))
			}
			return res, err
		})
		if le != nil && err == nil {
			return &kvResp{}, 1, le
		}
		return kvr(result(r, err), err), 1, nil
	case wire2.OQuota:
		if at != nil {
			return &kvResp{Resp: wire2.Resp{Errno: wire2.EROFS, Detail: "read-only"}}, 0, nil
		}
		r, n, err := v.quotaGrant(cid, req.QUsed, req.QWant)
		if err != nil {
			return kvr(result(nil, err), err), n, nil
		}
		return &kvResp{Resp: *r}, n, nil
	case wire2.OAllocInos:
		if at != nil {
			return &kvResp{Resp: wire2.Resp{Errno: wire2.EROFS, Detail: "read-only"}}, 0, nil
		}
		r, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			first, err := v.allocInos(tx, wire2.InoRange)
			if err != nil {
				return nil, err
			}
			return &wire2.Resp{First: first}, nil
		})
		return kvr(result(r, err), err), n, nil
	}
	if !isMutation(req.Op) {
		return &kvResp{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "unknown op " + req.Op}}, 0, nil
	}
	if at != nil {
		return &kvResp{Resp: wire2.Resp{Errno: wire2.EROFS, Detail: "time-travel session is read-only"}}, 0, nil
	}
	if (req.Op == wire2.OCreate || req.Op == wire2.OMkdir || req.Op == wire2.OSymlink || req.Op == wire2.OMknod) && req.NewIno == 0 {
		ino, err := v.allocIno()
		if err != nil {
			return &kvResp{Resp: wire2.Resp{Errno: kvErrno(err), Detail: err.Error()}, KV: true}, 0, nil
		}
		req.NewIno = ino
	}
	opKey := v.k.op(cid, ep, req.ID)
	if v.sharedGroupOn() {
		return v.sharedGroupDo(cid, ep, req, opKey)
	}
	r, stamp, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		// Idempotency: a retry after an unknown commit returns the stored result.
		if prev := must(tx.Get(opKey)); prev != nil {
			var pr wire2.Resp
			if json.Unmarshal(prev[stampLen:], &pr) != nil {
				return nil, fail(wire2.EIO, "bad op record")
			}
			pr.Stamp = stampHex(prev[:stampLen])
			return nil, noop(&pr)
		}
		if fr := v.k.forgotten(tx, req); fr != nil {
			return nil, &errnoErr{r: fr}
		}
		// the client gave up at Dl: never commit after it (every attempt,
		// FDB retries included, checks; an attempt that starts before it
		// commits or aborts within FDB's 5 s transaction limit)
		if req.Dl != 0 && time.Now().UnixNano() > req.Dl {
			return nil, fail(wire2.ETIMEDOUT, "client deadline passed: not applied")
		}
		c := &txc{v: v, k: v.k, tx: tx, req: req, cid: cid, ep: ep, now: time.Now().UnixNano()}
		c.deferUncollapse()
		res, err := c.mutate()
		if err != nil {
			// nothing commits, but the answer (EEXIST, ENOENT, ENOTEMPTY, an
			// existing file's inode...) states facts about names: say as of
			// which log position, so the client can tell whether its stream
			// has caught up with them (snapshot read: no conflict on head)
			stampAt(nil, err, must(tx.SnapGet(v.k.head())))
			return nil, err
		}
		c.finishUncollapse()
		b, _ := json.Marshal(res)
		tx.SetVersionstampedValue(opKey, cat(make([]byte, stampLen), b), 0)
		return res, nil
	})
	if errors.As(err, &le) {
		return nil, n, le
	}
	resp := kvr(result(r, err), err)
	if err == nil && stamp != nil {
		resp.Stamp = stampHex(stamp)
	}
	if err == nil {
		v.afterCommit(req, &resp.Resp)
	}
	return resp, n, nil
}

// stampAt sets Resp.At on a read result or an aborted mutation's answer:
// the volume log head the transaction saw (every log entry <= At was
// visible to it, none after it). Time-travel reads and committed mutations
// (which carry Stamp) have none.
func stampAt(res any, err error, head []byte) {
	if head == nil {
		return
	}
	var ee *errnoErr
	if errors.As(err, &ee) {
		ee.r.At = stampHex(head)
	} else if r, ok := res.(*wire2.Resp); ok && err == nil && r != nil {
		r.At = stampHex(head)
	}
}

func result(r any, err error) *wire2.Resp {
	var ee *errnoErr
	if errors.As(err, &ee) {
		cp := *ee.r
		return &cp
	}
	if err != nil {
		return &wire2.Resp{Errno: kvErrno(err), Detail: err.Error()}
	}
	if r == nil {
		return &wire2.Resp{}
	}
	return r.(*wire2.Resp)
}

// famKey: the inode counter of the volume's fork family (the root volume's).
// Every volume of the family allocates from it, so an inode number is
// handed out once across all forks of one root: sibling forks never share
// one, and land keeps a fork's numbers.
func (v *Volume) famKey() []byte { return v.chain[len(v.chain)-1].k.ialloc() }

// allocInos reserves [first, first+n) from the family counter. A volume's
// own counter (the only one before family allocation; a fork made before it
// started its own above its parent's) is a floor: nothing it handed out is
// handed out again.
func (v *Volume) allocInos(tx Tx, n uint64) (uint64, error) {
	fk := v.famKey()
	if testLegacyFork && !v.famIno {
		fk = v.k.ialloc() // a pre-family build: the volume's own counter only
	}
	first := uint64(leInt(must(tx.Get(fk))))
	if ok := v.k.ialloc(); !bytes.Equal(ok, fk) {
		if o := uint64(leInt(must(tx.Get(ok)))); o > first {
			first = o
		}
	}
	if first == 0 {
		return 0, fail(wire2.ENOENT, "volume not initialized")
	}
	tx.Set(fk, leBytes(int64(first+n)))
	return first, nil
}

func (v *Volume) allocIno() (uint64, error) {
	v.inoMu.Lock()
	defer v.inoMu.Unlock()
	if v.inoNext == 0 || v.inoNext >= v.inoEnd {
		r, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			return v.allocInos(tx, wire2.InoRange)
		})
		if err != nil {
			return 0, err
		}
		v.inoNext, v.inoEnd = r.(uint64), r.(uint64)+wire2.InoRange
	}
	v.inoNext++
	return v.inoNext - 1, nil
}

// ---------------- reads ----------------

func (c *txc) read() (any, error) {
	r := c.req
	if err := c.checkFloor(true); err != nil {
		return nil, err
	}
	switch r.Op {
	case wire2.OGetattr:
		in := c.inode(r.Ino)
		if in == nil {
			return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
		}
		return &wire2.Resp{Inode: c.withSmallTx(in)}, nil
	case wire2.OLookup:
		ino, _, ok := c.dent(c.vget(kD, r.Parent, r.Name))
		if !ok {
			return nil, fail(wire2.ENOENT, "%d/%s", r.Parent, r.Name)
		}
		in := c.inode(ino)
		if in == nil {
			return nil, fail(wire2.EIO, "dangling dentry %d/%s → %d", r.Parent, r.Name, ino)
		}
		return &wire2.Resp{Inode: c.withSmallTx(in)}, nil
	case wire2.OReaddir:
		limit := r.Limit
		if limit <= 0 {
			limit = 1024
		}
		if limit > 10000 {
			limit = 10000
		}
		inF := c.vget(kI, r.Ino)
		if _, err := c.dirInode(inF, r.Ino); err != nil {
			return nil, err
		}
		ents, next, err := c.dirList(r.Ino, r.Cursor, limit)
		if err != nil {
			return nil, err
		}
		return &wire2.Resp{Dirents: ents, Cursor: next}, nil
	case wire2.OGetChunks:
		in := c.inode(r.Ino)
		ver := r.Ver
		if ver != 0 && (in == nil || ver != in.Ver) {
			in = c.histInode(r.Ino, ver)
		}
		if in == nil {
			return nil, fail(wire2.ENOENT, "ino %d ver %d", r.Ino, ver)
		}
		ver = in.Ver
		limit := r.Limit
		if limit <= 0 || limit > 10000 {
			limit = 10000
		}
		if r.Leaves {
			var out []string
			if in.LR != "" {
				root, err := clist.Parse(in.LR)
				if err != nil {
					return nil, fail(wire2.EIO, "getchunks: %v", err)
				}
				ls, err := clist.Leaves(c.lbGet(), root, in.NChunks)
				if err != nil {
					return nil, fail(wire2.EIO, "getchunks: %v", err)
				}
				for _, h := range ls {
					out = append(out, h.String())
				}
			}
			return &wire2.Resp{Chunks: out, Inode: in}, nil
		}
		from := r.From
		n := in.NChunks - from
		if n > limit {
			n = limit
		}
		if n < 0 {
			n = 0
		}
		out, err := c.listRange(in, from, from+n)
		if err != nil {
			return nil, fail(wire2.EIO, "getchunks: %v", err)
		}
		if cs, err := c.v.chunks(); err == nil {
			cs.noteOrder(from, out) // read-ahead along the file (fileahead.go)
		}
		return &wire2.Resp{Chunks: out, Inode: in}, nil
	case wire2.OGetxattrs:
		return c.getxattrs()
	case wire2.OStatfs:
		f := c.tx.Get(c.k.stat("files"))
		b := c.tx.Get(c.k.stat("bytes"))
		q := c.tx.SnapGet(quotaKey(c.v.srv.cfg.Prefix, c.v.name))
		// never below 0: a volume's xattrs written before they were counted
		// take off bytes that were never put on when removed (xattr.go)
		return &wire2.Resp{Statfs: &wire2.Statfs{Files: leInt(must(f)), Bytes: max(0, leInt(must(b))), Max: max(0, quotaOf(must(q)))}}, nil
	}
	return nil, fail(wire2.EINVAL, "op %s", r.Op)
}

// ---------------- mutations ----------------

func (c *txc) mutate() (*wire2.Resp, error) {
	r := c.req
	if err := c.roCheck(); err != nil {
		return nil, err
	}
	c.mut = true
	if err := c.fenceOp(); err != nil {
		return nil, err
	}
	switch r.Op {
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OMknod:
		return c.create()
	case wire2.OSetxattr:
		return c.setxattr()
	case wire2.ORemovexattr:
		return c.removexattr()
	case wire2.OLink:
		return c.link()
	case wire2.OUnlink:
		return c.unlink()
	case wire2.ORmdir:
		return c.rmdir()
	case wire2.ORename:
		return c.rename()
	case wire2.OSetattr:
		return c.setattr()
	case wire2.OPublish:
		return c.publish()
	case wire2.OAppend:
		return c.appendOne()
	}
	return nil, fail(wire2.EINVAL, "op %s", r.Op)
}

func (c *txc) create() (*wire2.Resp, error) {
	r := c.req
	if !validName(r.Name) {
		return nil, fail(wire2.EINVAL, "bad name %q", r.Name)
	}
	if r.NewIno <= wire2.RootIno {
		return nil, fail(wire2.EINVAL, "bad new ino %d", r.NewIno)
	}
	pF := c.vget(kI, r.Parent)
	dF := c.vget(kD, r.Parent, r.Name)
	nF := c.vget(kI, r.NewIno)
	if _, err := c.dirInode(pF, r.Parent); err != nil {
		return nil, err
	}
	if ino, _, ok := c.dent(dF); ok {
		if r.Op == wire2.OCreate && !r.Excl {
			in := c.inode(ino)
			if in == nil {
				return nil, fail(wire2.EIO, "dangling dentry")
			}
			if in.Type == "d" {
				return nil, fail(wire2.EISDIR, "%s is a dir", r.Name)
			}
			return nil, noop(&wire2.Resp{Inode: in, Existed: true})
		}
		return nil, fail(wire2.EEXIST, "%s exists", r.Name)
	}
	if must(nF) != nil {
		return nil, fail(wire2.EINVAL, "ino %d already in use", r.NewIno)
	}
	mt := c.now
	if r.Mtime != 0 {
		mt = r.Mtime
	}
	in := &wire2.Inode{Ino: r.NewIno, Mode: r.Mode & 0o7777, Uid: r.Uid, Gid: r.Gid, Mtime: mt, Ctime: writeTime(c.now, r.Mtime), Nlink: 1}
	ev := &wire2.Event{Parent: r.Parent, Name: r.Name, Ino: in.Ino, Inode: in}
	switch r.Op {
	case wire2.OCreate:
		in.Type, ev.Kind, in.Ver = "f", wire2.EvCreate, 1
		if in.Mode == 0 && r.Set&wire2.SetMode == 0 {
			in.Mode = 0o644
		}
		if len(r.Data) > 0 { // create + first publish in one txn
			if int64(len(r.Data)) != r.Size || r.Size > wire2.InlineMax {
				return nil, fail(wire2.EINVAL, "create with data: size %d, data %d (max %d)", r.Size, len(r.Data), wire2.InlineMax)
			}
			in.Ver, in.Size, in.Inline = 2, r.Size, append([]byte(nil), r.Data...)
			if sha := c.smallChunk(r.Data); sha != "" {
				c.setSmall(in, sha)
			}
			c.statAdd("bytes", r.Size)
			in.Writer = c.cid
		}
	case wire2.OMkdir:
		in.Type, in.Nlink, ev.Kind = "d", 2, wire2.EvMkdir
		if in.Mode == 0 && r.Set&wire2.SetMode == 0 {
			in.Mode = 0o755
		}
	case wire2.OSymlink:
		in.Type, in.Target, in.Size, in.Mode, ev.Kind = "l", r.Target, int64(len(r.Target)), 0o777, wire2.EvSymlink
	case wire2.OMknod: // special files (posix.go): fifo and socket only
		switch r.Mode & 0o170000 {
		case 0o010000:
			in.Type = "p"
		case 0o140000:
			in.Type = "s"
		default:
			return nil, fail(EPERM, "mknod: only fifos and sockets")
		}
		in.Mode, ev.Kind = r.Mode&0o7777, wire2.EvCreate
	}
	c.markTrash(r.Parent, false)
	c.vset(kD, encDent(in.Ino, in.Type), r.Parent, r.Name)
	c.vset(kPA, leBytes(int64(r.Parent)), in.Ino)
	c.putInode(in)
	c.statAdd("files", 1)
	c.logEvent(ev)
	return &wire2.Resp{Inode: in}, nil
}

func (c *txc) link() (*wire2.Resp, error) {
	r := c.req
	if !validName(r.Name) {
		return nil, fail(wire2.EINVAL, "bad name")
	}
	iF := c.vget(kI, r.Ino)
	pF := c.vget(kI, r.Parent)
	dF := c.vget(kD, r.Parent, r.Name)
	if _, err := c.dirInode(pF, r.Parent); err != nil {
		return nil, err
	}
	in := c.inodeF(iF)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	if in.Type == "d" {
		return nil, fail(EPERM, "hard link to dir")
	}
	if _, _, ok := c.dent(dF); ok {
		return nil, fail(wire2.EEXIST, "%s exists", r.Name)
	}
	in.Nlink++
	in.Ctime = c.now
	c.putInode(in)
	c.markTrash(r.Parent, false)
	c.vset(kD, encDent(in.Ino, in.Type), r.Parent, r.Name)
	if c.paOf(in.Ino) == 0 { // no known name (pointer dropped when its name went): this one is live
		c.vset(kPA, leBytes(int64(r.Parent)), in.Ino)
	}
	c.logEvent(&wire2.Event{Kind: wire2.EvLink, Parent: r.Parent, Name: r.Name, Ino: in.Ino, Inode: in})
	return &wire2.Resp{Inode: in}, nil
}

func (c *txc) unlink() (*wire2.Resp, error) {
	r := c.req
	if err := c.trashFence(); err != nil {
		return nil, err
	}
	ino, typ, ok := c.dent(c.vget(kD, r.Parent, r.Name))
	if !ok {
		return nil, fail(wire2.ENOENT, "%d/%s", r.Parent, r.Name)
	}
	if r.IfIno != 0 && ino != r.IfIno {
		return nil, fail(wire2.ESTALE, "%s names ino %d, not %d", r.Name, ino, r.IfIno)
	}
	if typ == "d" {
		return nil, fail(wire2.EISDIR, "%s is a dir", r.Name)
	}
	in := c.inode(ino)
	if in == nil {
		return nil, fail(wire2.EIO, "dangling dentry")
	}
	if r.IfDest != "" && fmt.Sprintf("%d.%d", in.Ino, in.Ver) != r.IfDest {
		return nil, fail(wire2.ESTALE, "file changed before unlink")
	}
	c.vclear(kD, r.Parent, r.Name)
	ev := &wire2.Event{Kind: wire2.EvUnlink, Parent: r.Parent, Name: r.Name, Ino: ino}
	resp := &wire2.Resp{}
	if in.Nlink > 1 {
		in.Nlink--
		in.Ctime = c.now
		c.putInode(in)
		c.nameGone(ino, r.Parent)
		ev.Inode, resp.Inode = in, in
	} else {
		c.reapInode(in)
	}
	c.trashSettleIn(r.Parent)
	c.logEvent(ev)
	return resp, nil
}

// nameGone: a name of ino in parent was removed while ino lives on (other
// links). The parent pointer must not keep naming it; the other names are not
// indexed, so the pointer is dropped (0 = unknown) and the next link or
// rename of the inode sets it to a live name again.
func (c *txc) nameGone(ino, parent uint64) {
	if c.paOf(ino) == parent {
		c.vclear(kPA, ino)
	}
}

func (c *txc) rmdir() (*wire2.Resp, error) {
	r := c.req
	if err := guardTrash(r.Parent, r.Name); err != nil {
		return nil, err
	}
	if err := c.trashFence(); err != nil {
		return nil, err
	}
	ino, typ, ok := c.dent(c.vget(kD, r.Parent, r.Name))
	if !ok {
		return nil, fail(wire2.ENOENT, "%d/%s", r.Parent, r.Name)
	}
	if typ != "d" {
		return nil, fail(wire2.ENOTDIR, "%s is not a dir", r.Name)
	}
	if err := c.checkEmpty(ino); err != nil {
		return nil, err
	}
	in := c.inode(ino)
	c.vclear(kD, r.Parent, r.Name)
	if in != nil {
		c.reapInode(in)
	}
	c.trashSettleIn(r.Parent)
	c.logEvent(&wire2.Event{Kind: wire2.EvRmdir, Parent: r.Parent, Name: r.Name, Ino: ino})
	return &wire2.Resp{}, nil
}

// checkEmpty: the range read puts the whole dir in the read conflict set, so
// a concurrent create in it makes one of the two transactions retry.
func (c *txc) checkEmpty(dir uint64) error {
	if c.dirNonEmpty(dir) {
		// name the dir: the client drops its listing of it (client2/proof.go)
		return &errnoErr{r: &wire2.Resp{Errno: wire2.ENOTEMPTY, Detail: fmt.Sprintf("dir %d not empty", dir), Inode: &wire2.Inode{Ino: dir, Type: "d"}}}
	}
	return nil
}

// isAncestor reports whether anc is dir or an ancestor of dir (walks "pa").
func (c *txc) isAncestor(anc, dir uint64) bool {
	for d, n := dir, 0; d != 0 && n < 4096; n++ {
		if d == anc {
			return true
		}
		if d == wire2.RootIno {
			return false
		}
		d = c.paOf(d)
	}
	return false
}

const (
	renameNoReplace = 1
	renameExchange  = 2
)

func (c *txc) rename() (*wire2.Resp, error) {
	r := c.req
	if !validName(r.Name) || !validName(r.Name2) {
		return nil, fail(wire2.EINVAL, "bad name")
	}
	if r.Flags&renameNoReplace != 0 && r.Flags&renameExchange != 0 {
		return nil, fail(wire2.EINVAL, "NOREPLACE|EXCHANGE")
	}
	if err := guardTrash(r.Parent, r.Name); err != nil {
		return nil, err
	}
	sF := c.vget(kD, r.Parent, r.Name)
	dF := c.vget(kD, r.Parent2, r.Name2)
	p2F := c.vget(kI, r.Parent2)
	sIno, sTyp, ok := c.dent(sF)
	if !ok {
		return nil, fail(wire2.ENOENT, "%d/%s", r.Parent, r.Name)
	}
	if r.IfIno != 0 && sIno != r.IfIno {
		return nil, fail(wire2.ESTALE, "%s names ino %d, not %d", r.Name, sIno, r.IfIno)
	}
	if _, err := c.dirInode(p2F, r.Parent2); err != nil {
		return nil, err
	}
	dIno, dTyp, dOk := c.dent(dF)
	if r.IfDest != "" {
		if !dOk {
			return nil, fail(wire2.ESTALE, "%d/%s does not exist", r.Parent2, r.Name2)
		}
		if r.IfDest != "*" {
			if in := c.inode(dIno); in == nil || fmt.Sprintf("%d.%d", in.Ino, in.Ver) != r.IfDest {
				return nil, fail(wire2.ESTALE, "%d/%s is not at %s", r.Parent2, r.Name2, r.IfDest)
			}
		}
	}
	if r.Parent == r.Parent2 && r.Name == r.Name2 {
		return nil, noop(&wire2.Resp{})
	}
	if sTyp == "d" && r.Parent != r.Parent2 && c.isAncestor(sIno, r.Parent2) {
		return nil, fail(wire2.EINVAL, "rename dir into its own subtree")
	}
	if dOk {
		if err := guardTrash(r.Parent2, r.Name2); err != nil {
			return nil, err
		}
	}
	if r.Parent != r.Parent2 {
		c.markTrash(r.Parent2, sTyp == "d")
	}
	ev := &wire2.Event{Kind: wire2.EvRename, Parent: r.Parent, Name: r.Name, Parent2: r.Parent2, Name2: r.Name2,
		Ino: sIno, Flags: r.Flags}
	resp := &wire2.Resp{}
	if r.Flags&renameExchange != 0 {
		if !dOk {
			return nil, fail(wire2.ENOENT, "exchange target missing")
		}
		if dTyp == "d" && r.Parent != r.Parent2 && c.isAncestor(dIno, r.Parent) {
			return nil, fail(wire2.EINVAL, "exchange dir into its own subtree")
		}
		if r.Parent != r.Parent2 {
			c.markTrash(r.Parent, dTyp == "d")
		}
		c.vset(kD, encDent(dIno, dTyp), r.Parent, r.Name)
		c.vset(kD, encDent(sIno, sTyp), r.Parent2, r.Name2)
		if r.Parent != r.Parent2 {
			if sTyp == "d" {
				c.moveLeaseIndex(sIno, r.Parent, r.Parent2)
				c.moveLeaseIndex(dIno, r.Parent2, r.Parent)
			}
			c.repoint(sIno, r.Parent, r.Parent2)
			c.repoint(dIno, r.Parent2, r.Parent)
		}
		ev.Ino2 = dIno
		resp.Inode2 = c.inode(dIno)
		c.logEvent(ev)
		return resp, nil
	}
	if dOk {
		if r.Flags&renameNoReplace != 0 {
			return nil, fail(wire2.EEXIST, "%s exists", r.Name2)
		}
		if dIno == sIno {
			return nil, noop(&wire2.Resp{}) // two links to one inode: POSIX no-op
		}
		din := c.inode(dIno)
		switch {
		case sTyp == "d" && dTyp != "d":
			return nil, fail(wire2.ENOTDIR, "%s is not a dir", r.Name2)
		case sTyp != "d" && dTyp == "d":
			return nil, fail(wire2.EISDIR, "%s is a dir", r.Name2)
		case dTyp == "d":
			if err := c.checkEmpty(dIno); err != nil {
				return nil, err
			}
			if din != nil {
				c.reapInode(din)
			}
		default:
			if din != nil {
				if din.Nlink > 1 {
					din.Nlink--
					din.Ctime = c.now
					c.putInode(din)
					c.nameGone(dIno, r.Parent2)
				} else {
					c.reapInode(din)
					din.Nlink = 0
				}
			}
		}
		ev.Ino2 = dIno
		resp.Inode2 = din
	}
	c.vclear(kD, r.Parent, r.Name)
	c.vset(kD, encDent(sIno, sTyp), r.Parent2, r.Name2)
	if r.Parent != r.Parent2 {
		if sTyp == "d" {
			c.moveLeaseIndex(sIno, r.Parent, r.Parent2)
		}
		c.repoint(sIno, r.Parent, r.Parent2)
	}
	c.logEvent(ev)
	return resp, nil
}

// repoint moves ino's ("pa") from old to new parent. Dirs always follow;
// a hard-linked file keeps its first parent unless that link moved.
func (c *txc) repoint(ino, oldP, newP uint64) {
	if p := c.paOf(ino); p == oldP || p == 0 {
		c.vset(kPA, leBytes(int64(newP)), ino)
	}
}

// newVersion moves the current record to history and bumps Ver.
func (c *txc) newVersion(in *wire2.Inode) {
	c.putHist(in)
	in.Ver++
}

func nchunks(size int64) int { return int((size + wire2.ChunkSize - 1) / wire2.ChunkSize) }

func (c *txc) setattr() (*wire2.Resp, error) {
	r := c.req
	in := c.inode(r.Ino)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	if r.Set&wire2.SetMode != 0 {
		in.Mode = r.Mode & 0o7777
	}
	if r.Set&wire2.SetUid != 0 {
		in.Uid = r.Uid
	}
	if r.Set&wire2.SetGid != 0 {
		in.Gid = r.Gid
	}
	if r.Set&wire2.SetSize != 0 && r.Size != in.Size {
		if in.Type != "f" {
			return nil, fail(wire2.EISDIR, "truncate of non-file")
		}
		if r.Size < 0 || nchunks(r.Size) > maxListChunks {
			return nil, fail(wire2.EINVAL, "bad size %d", r.Size)
		}
		if err := c.truncate(in, r.Size); err != nil {
			return nil, err
		}
		if r.Set&wire2.SetMtime == 0 {
			in.Mtime = c.now
		}
	}
	if r.Set&wire2.SetMtime != 0 {
		in.Mtime = r.Mtime
	}
	in.Ctime = c.now
	c.putInode(in)
	c.logEvent(&wire2.Event{Kind: wire2.EvAttr, Ino: in.Ino, Inode: in})
	return &wire2.Resp{Inode: in}, nil
}

// truncate publishes a new version of size n. Chunk rows: content is chunk i
// at offset i*ChunkSize; absent rows and bytes past a chunk's end read as zero
// up to Size.
func (c *txc) truncate(in *wire2.Inode, n int64) error {
	old := *in
	c.statAdd("bytes", n-in.Size)
	c.newVersion(in)
	in.Writer = c.cid // as a publish (lockHeld)
	in.Size = n
	in.C1 = ""
	if old.NChunks == 0 {
		data := old.Inline
		if n <= wire2.InlineMax {
			nb := make([]byte, n)
			copy(nb, data)
			in.Inline, in.NChunks = nb, 0
			return nil
		}
		if int64(len(data)) > n {
			data = data[:n]
		}
		var ents []clist.Ent
		if len(data) > 0 {
			sha := shaHex(data)
			cs, err := c.v.chunks()
			if err == nil {
				err = cs.putRaw(sha, data)
			}
			if err != nil {
				return fail(wire2.EIO, "store inline as chunk: %v", err)
			}
			h, _ := clist.Parse(sha)
			ents = []clist.Ent{{I: 0, H: h}}
		}
		return c.setList(in, nil, nchunks(n), ents, false)
	}
	// the new list: the old one cut or extended with holes; a shrink into
	// the middle of a chunk re-cuts that chunk so a later extension reads
	// zeros, not stale bytes
	nn := nchunks(n)
	var ents []clist.Ent
	if nn > 0 && nn <= old.NChunks && n < old.Size && n%wire2.ChunkSize != 0 {
		l, err := c.listRange(&old, nn-1, nn)
		if err != nil {
			return fail(wire2.EIO, "truncate: %v", err)
		}
		if len(l) == 1 && l[0] != "" {
			b, err := c.chunkRaw(l[0])
			if err != nil {
				return fail(wire2.EIO, "truncate: chunk: %v", err)
			}
			if cut := int(n % wire2.ChunkSize); cut < len(b) {
				b = b[:cut]
			}
			sha := shaHex(b)
			cs, err := c.v.chunks()
			if err == nil {
				err = cs.putRaw(sha, b)
			}
			if err != nil {
				return fail(wire2.EIO, "truncate: store: %v", err)
			}
			h, _ := clist.Parse(sha)
			ents = []clist.Ent{{I: nn - 1, H: h}}
		}
	}
	return c.setList(in, &old, nn, ents, false)
}

func (c *txc) setChunk(ino, ver uint64, idx int, sha string) {
	b, _ := hex.DecodeString(sha)
	c.tx.Set(c.k.chunk(ino, ver, idx), b)
}

func (c *txc) publish() (*wire2.Resp, error) {
	r := c.req
	if r.Merge {
		return c.mergeOne() // applies to the current version (merge.go)
	}
	iF, lF := c.vget(kI, r.Ino), c.heldF()
	in := c.inodeF(iF)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	if in.Type != "f" {
		return nil, fail(wire2.EISDIR, "publish to non-file")
	}
	if r.Void { // no record of the request it asks for: this is the record
		return &wire2.Resp{Errno: wire2.ESTALE, Detail: "not done, and never will be", Void: true}, nil
	}
	if err := c.lockHeld(in, lF); err != nil {
		return nil, err
	}
	if r.BaseVer != 0 && r.BaseVer != in.Ver {
		// the loser's next try needs the current value: answer it (no
		// getattr round trip, no second read of a hot inode)
		return nil, &errnoErr{r: &wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("base ver %d, current %d", r.BaseVer, in.Ver), Inode: c.withBytes(in)}}
	}
	if r.Size < 0 {
		return nil, fail(wire2.EINVAL, "size")
	}
	var ents []clist.Ent
	var base *wire2.Inode // patch: the version the patch applies to
	switch {
	case r.BaseRoot != "":
		if r.Size <= 0 || nchunks(r.Size) > maxListChunks || len(r.Chunks) > 0 || len(r.Data) > 0 {
			return nil, fail(wire2.EINVAL, "patch publish: size %d", r.Size)
		}
		cur, ok, err := c.listRoot(in)
		if err != nil {
			return nil, fail(wire2.EIO, "patch base: %v", err)
		}
		if !ok || cur.String() != r.BaseRoot {
			// another writer published since the client's base: nothing
			// done; the answer carries the current inode to rebase onto
			return nil, &errnoErr{r: &wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("patch base %.12s, current list %.12s", r.BaseRoot, in.LR), Inode: c.withBytes(in)}}
		}
		if ents, err = patchEnts(r.Patch); err != nil {
			return nil, err
		}
		cp := *in
		base = &cp
	case len(r.Chunks) == 0:
		if int64(len(r.Data)) != r.Size || r.Size > wire2.InlineMax {
			return nil, fail(wire2.EINVAL, "inline publish: size %d, data %d (max %d)", r.Size, len(r.Data), wire2.InlineMax)
		}
	default:
		if len(r.Chunks) != nchunks(r.Size) || len(r.Chunks) > maxListChunks {
			return nil, fail(wire2.EINVAL, "chunks %d for size %d", len(r.Chunks), r.Size)
		}
		var err error
		if ents, err = fullEnts(r.Chunks); err != nil {
			return nil, err
		}
	}
	prevWriter := in.Writer
	if prevWriter == "" && in.Ver > 1 {
		// records written before the writer moved into the inode. Not for
		// a file nothing published yet (version 1, as created): it has no
		// writer, and asking cost a store round trip per new file, one
		// after another through a lease batch of creates.
		prevWriter = string(c.cget(func(k *keys) []byte { return k.writer(r.Ino) }))
	}
	prev := in.Ver
	c.statAdd("bytes", r.Size-in.Size)
	c.newVersion(in)
	in.Size = r.Size
	if r.Mtime != 0 {
		in.Mtime = r.Mtime
	} else {
		in.Mtime = c.now
	}
	// The write's time, as the writer showed it while the file was open:
	// the publish itself changes no attribute (never back in time).
	if ct := writeTime(c.now, r.Mtime); ct > in.Ctime {
		in.Ctime = ct
	} else if r.Mtime == 0 {
		in.Ctime = c.now
	}
	if len(r.Chunks) == 0 && r.BaseRoot == "" {
		in.Inline, in.NChunks, in.C1, in.LR = append([]byte(nil), r.Data...), 0, "", ""
		if sha := c.smallChunk(r.Data); sha != "" {
			c.setSmall(in, sha)
		}
	} else if err := c.setList(in, base, nchunks(r.Size), ents, true); err != nil {
		return nil, err
	}
	in.Writer = c.cid
	c.putInode(in)
	ev := &wire2.Event{Kind: wire2.EvPublish, Ino: in.Ino, Inode: in, Prev: prev}
	if prev > 0 && prevWriter != "" && prevWriter != c.cid && r.BaseVer == 0 {
		ev.Overwrote = prevWriter
		c.v.srv.stats.overwrites.Add(1)
	}
	c.logEvent(ev)
	return &wire2.Resp{Inode: in}, nil
}

// withBytes: a copy of a file inode carrying its bytes when they are small
// (inline, or a small one-chunk version's blob row), for answers that let a
// client continue without another read.
func (c *txc) withBytes(in *wire2.Inode) *wire2.Inode {
	cp := *in
	if c1Only(in) && in.Size <= wire2.InlineMax {
		if raw, err := hex.DecodeString(in.C1); err == nil && len(raw) == 32 {
			if b := c.blobSnap(raw); b != nil {
				if data, err := dedupe.Verify(in.C1, b); err == nil && int64(len(data)) == in.Size {
					cp.Inline = data
				}
			}
		}
	}
	return &cp
}

// errNoVolume: the volume record does not exist (and was not to be created).
var errNoVolume = errors.New("no such volume")

// ensureVolume creates the volume record + root inode if missing.
func (v *Volume) ensure(create bool) (*wire2.Inode, error) { return v.ensureOpt(create, false) }

func (v *Volume) ensureOpt(create, noHist bool) (*wire2.Inode, error) {
	r, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		if must(tx.Get(v.k.vol())) != nil {
			return nil, noop(&wire2.Resp{})
		}
		if !create {
			return nil, fail(wire2.ENOENT, "no such volume")
		}
		now := time.Now().UnixNano()
		rec, _ := json.Marshal(volRec{Root: wire2.RootIno, Created: now, MVCC: !noHist, HistBase: !noHist})
		v.initMu.Lock()
		v.mvcc, v.hb = !noHist, !noHist
		v.initMu.Unlock()
		tx.Set(v.k.vol(), rec)
		root := &wire2.Inode{Ino: wire2.RootIno, Type: "d", Mode: 0o755, Mtime: now, Ctime: now, Nlink: 2}
		c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, cid: "metad", ls: []layer{{k: v.k}}}
		c.putInode(root)
		tx.Set(v.k.ialloc(), leBytes(1024))
		c.logEvent(&wire2.Event{Kind: wire2.EvMkdir, Ino: root.Ino, Inode: root, Name: ""})
		return &wire2.Resp{Inode: root}, nil
	})
	if res := result(r, err); res.Errno != 0 {
		if res.Errno == wire2.ENOENT {
			return nil, errNoVolume
		}
		var ee *errnoErr
		if err != nil && !errors.As(err, &ee) {
			return nil, err // a store error: keep it (callers map it with kvErrno)
		}
		return nil, fmt.Errorf("%s", res.Detail)
	}
	if err := v.loadChain(); err != nil {
		return nil, err
	}
	return v.rootAt(nil)
}

func (v *Volume) rootAt(at []byte) (*wire2.Inode, error) {
	rr, err := v.srv.kv.Read(func(tx Tx) (any, error) {
		c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, at: at}
		if err := c.checkFloor(true); err != nil {
			return nil, err
		}
		return c.inode(wire2.RootIno), nil
	})
	if err != nil {
		return nil, err
	}
	if rr.(*wire2.Inode) == nil {
		return nil, errors.New("root inode missing")
	}
	return rr.(*wire2.Inode), nil
}

func (v *Volume) head() ([]byte, error) {
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(v.k.head())), nil })
	if err != nil {
		return nil, err
	}
	b, _ := r.([]byte)
	return b, nil
}

// Wipe deletes every key of a volume (tests, bench cleanup).
func Wipe(kv KV, prefix, vol string) error {
	k := existingKeys(kv, prefix, vol)
	b, e := k.all()
	_, _, _, err := kv.Update(func(tx Tx) (any, error) {
		tx.ClearRange(b, e)
		tx.Clear(vidRegKey(prefix, vol))
		tx.Clear(trashPendKey(prefix, vol))
		tx.Clear(trashClaimKey(prefix, vol))
		return nil, nil
	})
	return err
}

// writeTimeSkew bounds how far a client's time may be from metad's to be
// taken as a change time.
const writeTimeSkew = int64(10 * time.Second)

// writeTime is the change time of a create or publish that carries the
// client's time t (its Mtime: when it wrote): t, the time the client
// showed for the file while it wrote, unless it is unset or far from now
// (a set mtime, a skewed clock, a batch held for long), then now.
func writeTime(now, t int64) int64 {
	if t == 0 || t-now > writeTimeSkew || now-t > writeTimeSkew {
		return now
	}
	return t
}
