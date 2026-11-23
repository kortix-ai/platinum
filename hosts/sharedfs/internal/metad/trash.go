package metad

// Trash reclaim. A client's tree delete (client2/rmtree.go) moves a removed
// subtree into a hidden trash dir instead of deleting it entry by entry on
// the tool's path; a released lease's trash and retired lease roots end up
// in /.sfs-trash-global. reclaimTrash deletes what is there for real, one
// ordinary unlink/rmdir per entry through the normal op path (history,
// stats, events, chunk references all stay exact), bottom up, at most
// budget ops per pass.
//
// An idle volume costs nothing. The op that adds an entry to the global
// trash (a retire rename; a fork; a land) also bumps the volume's row in one
// shared keyspace, (prefix-trash, vol), in the same transaction, so "this
// volume may hold trash" is durable exactly when the trash is. Reclaim is
// driven by that row only:
//   - the metad that committed the op wakes its reclaimer in process;
//   - every metad reads the whole keyspace once per trashScanEvery (one
//     snapshot range read, whatever the number of volumes), which picks up
//     work a dead metad or another metad left;
//   - before working on a volume a metad takes a short claim on it,
//     (prefix-trashc, vol) = owner|expiry; every reclaim unlink/rmdir reads
//     the claim in its own transaction and fails unless it is still ours,
//     so two metads never both commit reclaim ops for one volume;
//   - the row is cleared in the transaction that removes the last entry of
//     the global trash (its emptiness check is a range read, so a retire
//     racing in conflicts with it), or, when a pass finds nothing, by a
//     settle transaction that checks the trash is empty.
// The global trash dir cannot be removed or replaced (EPERM), so its inode
// never changes once it exists and metad caches it per volume.

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var trashDebug func(name string, errno int, detail string) // tests

const globalTrashName = wire2.TrashPrefix + "global"

var (
	trashScanEvery = 5 * time.Second        // the keyspace scan (one range read per metad)
	trashClaimTTL  = 15 * time.Second       // a claim not renewed this long is free
	trashBudget    = 1000                   // ops per pass; the claim is renewed per pass
	trashPace      = 500 * time.Millisecond // at most one pass per volume per pace (~2,000 ops/s)
	trashWorkers   = 4
)

// The reclaimer's ops carry a client id unique to this server and a fresh
// request id each: metad's idempotency record answers a repeated (cid, id)
// with the first result, so reused ids would turn every delete into a no-op.
var (
	trashSeq   atomic.Uint64
	trashSrvNo atomic.Uint64
)

func newTrashCid() string {
	return fmt.Sprintf("metad/reclaim/%d-%d-%d", os.Getpid(), time.Now().UnixNano(), trashSrvNo.Add(1))
}

func trashReq(r wire2.Req) *wire2.Req {
	r.ID = trashSeq.Add(1)
	return &r
}

func trashPendKey(prefix, vol string) []byte  { return pack(prefix+"-trash", vol) }
func trashClaimKey(prefix, vol string) []byte { return pack(prefix+"-trashc", vol) }

func encClaim(owner string, exp int64) []byte {
	return []byte(owner + "|" + strconv.FormatInt(exp, 10))
}

func decClaim(b []byte) (string, int64) {
	i := bytes.LastIndexByte(b, '|')
	if i < 0 {
		return "", 0
	}
	exp, _ := strconv.ParseInt(string(b[i+1:]), 10, 64)
	return string(b[:i]), exp
}

// ---------------- in the op transaction ----------------

// globalTrashIno: the volume's global trash dir, cached once seen (it cannot
// be removed or replaced). When it is not known yet and the op moves a dir
// (how entries reach the trash), one dentry read finds out.
func (c *txc) globalTrashIno(look bool) uint64 {
	if g := c.v.gt.Load(); g != 0 {
		return g
	}
	if !look {
		return 0
	}
	ino, _, ok := c.dent(c.vget(kD, wire2.RootIno, globalTrashName))
	if !ok {
		return 0
	}
	if c.at == nil {
		c.v.gt.Store(ino)
	}
	return ino
}

// markTrash records "trash pending" for the volume in this transaction when
// the op adds an entry to dir and dir is the global trash.
func (c *txc) markTrash(dir uint64, dirSource bool) {
	if dir == 0 || dir == wire2.RootIno {
		return
	}
	if g := c.globalTrashIno(dirSource); g != 0 && g == dir {
		c.tx.Add(trashPendKey(c.v.srv.cfg.Prefix, c.v.name), 1)
	}
}

// guardTrash refuses removing or replacing the global trash dir.
func guardTrash(parent uint64, name string) error {
	if parent == wire2.RootIno && name == globalTrashName {
		return fail(EPERM, "%s cannot be removed or replaced", globalTrashName)
	}
	return nil
}

// trashFence: a reclaim op commits only while this server holds the
// volume's claim (the read puts the claim in the conflict set: a metad that
// takes the claim over aborts our in-flight op).
func (c *txc) trashFence() error {
	if c.cid != c.v.srv.trashCid {
		return nil
	}
	owner, exp := decClaim(must(c.tx.Get(trashClaimKey(c.v.srv.cfg.Prefix, c.v.name))))
	if owner != c.cid || exp <= c.now {
		return fail(wire2.EBUSY, "trash claim lost")
	}
	return nil
}

// trashSettleIn clears the pending row when a reclaim op just removed the
// last entry of the global trash.
func (c *txc) trashSettleIn(parent uint64) {
	if c.cid != c.v.srv.trashCid {
		return
	}
	if g := c.v.gt.Load(); g == 0 || g != parent || c.dirNonEmpty(g) {
		return
	}
	c.tx.Clear(trashPendKey(c.v.srv.cfg.Prefix, c.v.name))
}

// addsToTrash (after commit): did req add an entry to the known global trash?
func (v *Volume) addsToTrash(req *wire2.Req) bool {
	g := v.gt.Load()
	if g == 0 {
		return false
	}
	switch req.Op {
	case wire2.ORename:
		return req.Parent2 == g || (req.Flags&renameExchange != 0 && req.Parent == g)
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OMknod, wire2.OLink:
		return req.Parent == g
	}
	return false
}

// afterCommit wakes the reclaimer for an op that added trash, and caches the
// global trash dir when the op created it.
func (v *Volume) afterCommit(req *wire2.Req, resp *wire2.Resp) {
	if req.Op == wire2.OMkdir && req.Parent == wire2.RootIno && req.Name == globalTrashName && resp.Inode != nil {
		v.gt.CompareAndSwap(0, resp.Inode.Ino)
	}
	if v.addsToTrash(req) {
		v.srv.trash.wake(v.name)
	}
}

// ---------------- reclaim ----------------

type reclaimRun struct {
	n, budget int  // n: ops attempted (bounds the pass)
	done      int  // ops that removed an entry (the trash_reclaimed stat)
	lost      bool // the claim was lost: stop
}

// reclaimTrash deletes up to budget entries under /.sfs-trash-global.
// empty: the trash is (now) empty or absent.
func (v *Volume) reclaimTrash(run *reclaimRun) (empty bool) {
	cid := v.srv.trashCid
	r, _ := v.do(cid, "", nil, trashReq(wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: globalTrashName}))
	if r.Errno == wire2.ENOENT {
		return true
	}
	if r.Errno != 0 || r.Inode == nil || r.Inode.Type != "d" {
		return false
	}
	v.gt.CompareAndSwap(0, r.Inode.Ino)
	return v.reclaimDir(r.Inode.Ino, run, 0)
}

// reclaimDir empties dir (depth-first); true when it is empty.
func (v *Volume) reclaimDir(dir uint64, run *reclaimRun, depth int) bool {
	if depth > 4096 {
		return false
	}
	cid := v.srv.trashCid
	cursor := ""
	empty := true
	for run.n < run.budget && !run.lost {
		r, _ := v.do(cid, "", nil, trashReq(wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cursor, Limit: 512}))
		if r.Errno != 0 {
			return false
		}
		for _, e := range r.Dirents {
			if run.n >= run.budget || run.lost {
				return false
			}
			op := wire2.OUnlink
			if e.Type == "d" {
				if !v.reclaimDir(e.Ino, run, depth+1) {
					empty = false
					continue
				}
				op = wire2.ORmdir
			}
			rr, _ := v.do(cid, "", nil, trashReq(wire2.Req{Op: op, Parent: dir, Name: e.Name}))
			run.n++
			if rr.Errno == 0 {
				run.done++
			}
			if rr.Errno == wire2.EBUSY && rr.Detail == "trash claim lost" {
				run.lost = true
				return false
			}
			if rr.Errno != 0 && rr.Errno != wire2.ENOENT {
				empty = false
				if trashDebug != nil {
					trashDebug(e.Name, rr.Errno, rr.Detail)
				}
			}
		}
		if r.Cursor == "" {
			return empty
		}
		cursor = r.Cursor
	}
	return false
}

// ---------------- the reclaimer: queue, workers, scan ----------------

type trashQueue struct {
	s       *Server
	mu      sync.Mutex
	queued  map[string]bool
	running map[string]bool
	q       []string
	kick    chan struct{}
	started atomic.Bool
}

func (t *trashQueue) wake(vol string) {
	t.mu.Lock()
	if t.queued == nil {
		t.queued, t.running = map[string]bool{}, map[string]bool{}
	}
	if !t.queued[vol] {
		t.queued[vol] = true
		t.q = append(t.q, vol)
	}
	t.mu.Unlock()
	select {
	case t.kick <- struct{}{}:
	default:
	}
}

func (t *trashQueue) pop() (string, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, vol := range t.q {
		if t.running[vol] {
			continue
		}
		t.q = append(t.q[:i], t.q[i+1:]...)
		delete(t.queued, vol)
		t.running[vol] = true
		return vol, true
	}
	return "", false
}

func (t *trashQueue) done(vol string) {
	t.mu.Lock()
	delete(t.running, vol)
	t.mu.Unlock()
	select {
	case t.kick <- struct{}{}:
	default:
	}
}

// trashLoop runs the reclaimer (workers + keyspace scan) until the server stops.
func (s *Server) trashLoop() {
	if !s.trash.started.CompareAndSwap(false, true) {
		return
	}
	for i := 0; i < trashWorkers; i++ {
		go s.trashWorker()
	}
	t := time.NewTicker(trashScanEvery)
	defer t.Stop()
	for {
		s.trashScan()
		select {
		case <-s.quit:
			return
		case <-t.C:
		}
	}
}

// trashScan: one snapshot read of the pending and claim keyspaces; queues
// every pending volume nobody else holds a live claim on.
func (s *Server) trashScan() {
	p := s.cfg.Prefix
	pb, pe := prefixRange(pack(p + "-trash"))
	cb, ce := prefixRange(pack(p + "-trashc"))
	type row struct {
		vol   string
		owner string
		exp   int64
	}
	r, err := s.kv.Read(func(tx Tx) (any, error) {
		pf := tx.SnapGetRange(pb, pe, 0)
		cf := tx.SnapGetRange(cb, ce, 0)
		claims := map[string]row{}
		for _, kv := range mustRange(cf) {
			if vol, _, err := decodeStr(kv.Key[len(pack(p+"-trashc")):]); err == nil {
				o, e := decClaim(kv.Value)
				claims[vol] = row{vol, o, e}
			}
		}
		var out []row
		for _, kv := range mustRange(pf) {
			if vol, _, err := decodeStr(kv.Key[len(pack(p+"-trash")):]); err == nil {
				out = append(out, claims[vol])
				out[len(out)-1].vol = vol
			}
		}
		return out, nil
	})
	s.stats.trashScans.Add(1)
	if err != nil {
		return
	}
	now := time.Now().UnixNano()
	for _, x := range r.([]row) {
		if x.owner != "" && x.owner != s.trashCid && x.exp > now {
			continue // another metad is on it
		}
		s.trash.wake(x.vol)
	}
}

func (s *Server) trashWorker() {
	for {
		vol, ok := s.trash.pop()
		if !ok {
			select {
			case <-s.quit:
				return
			case <-s.trash.kick:
			}
			continue
		}
		t0 := time.Now()
		more := s.reclaimVol(vol)
		s.trash.done(vol)
		if more {
			if d := trashPace - time.Since(t0); d > 0 {
				time.AfterFunc(d, func() { s.trash.wake(vol) })
			} else {
				s.trash.wake(vol)
			}
		}
	}
}

// trashClaim takes or renews the claim on vol. false: nothing pending, or
// another metad holds a live claim.
func (s *Server) trashClaim(vol string) bool {
	pk, ck := trashPendKey(s.cfg.Prefix, vol), trashClaimKey(s.cfg.Prefix, vol)
	r, _, _, err := s.kv.Update(func(tx Tx) (any, error) {
		pf, cf := tx.Get(pk), tx.Get(ck)
		if must(pf) == nil {
			if c := must(cf); c != nil {
				if o, _ := decClaim(c); o == s.trashCid {
					tx.Clear(ck)
				}
			}
			return false, nil
		}
		now := time.Now().UnixNano()
		if o, exp := decClaim(must(cf)); o != "" && o != s.trashCid && exp > now {
			return false, nil
		}
		tx.Set(ck, encClaim(s.trashCid, now+int64(trashClaimTTL)))
		return true, nil
	})
	if err != nil {
		return false
	}
	s.stats.trashClaims.Add(1)
	return r.(bool)
}

func (s *Server) trashRelease(vol string) {
	ck := trashClaimKey(s.cfg.Prefix, vol)
	s.kv.Update(func(tx Tx) (any, error) {
		if o, _ := decClaim(must(tx.Get(ck))); o == s.trashCid {
			tx.Clear(ck)
		}
		return nil, nil
	})
}

// reclaimVol runs one claimed pass on vol; true: more to do (requeue).
func (s *Server) reclaimVol(name string) bool {
	if !s.trashClaim(name) {
		return false
	}
	v, _, err := s.volume(name, false)
	if errors.Is(err, errNoVolume) {
		pk, ck := trashPendKey(s.cfg.Prefix, name), trashClaimKey(s.cfg.Prefix, name)
		s.kv.Update(func(tx Tx) (any, error) { tx.Clear(pk); tx.Clear(ck); return nil, nil })
		return false
	}
	if err != nil {
		s.trashRelease(name) // the scan retries
		return false
	}
	run := &reclaimRun{budget: trashBudget}
	empty := v.reclaimTrash(run)
	if run.done > 0 {
		s.stats.trashReclaimed.Add(int64(run.done))
	}
	switch {
	case run.lost:
		return false
	case !empty && run.n >= run.budget:
		return true // keep the claim; the next pass renews it
	case empty:
		v.trashSettle()
	}
	s.trashRelease(name)
	return false
}

// trashSettle clears the pending row (and our claim) when the global trash is
// empty or absent; the emptiness check is a range read, so a retire that
// commits first makes this retry and see it.
func (v *Volume) trashSettle() {
	s := v.srv
	pk, ck := trashPendKey(s.cfg.Prefix, v.name), trashClaimKey(s.cfg.Prefix, v.name)
	v.srv.kv.Update(func(tx Tx) (any, error) {
		if must(tx.Get(pk)) == nil {
			return nil, nil
		}
		c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, now: time.Now().UnixNano()}
		ino, _, ok := c.dent(c.vget(kD, wire2.RootIno, globalTrashName))
		if ok && c.dirNonEmpty(ino) {
			return nil, nil
		}
		tx.Clear(pk)
		if o, _ := decClaim(must(tx.Get(ck))); o == s.trashCid {
			tx.Clear(ck)
		}
		return nil, nil
	})
}
