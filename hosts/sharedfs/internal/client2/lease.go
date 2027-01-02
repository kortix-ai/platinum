package client2

// P3 delegations, client side (wire2/lease.go).
//
// While this mount holds a lease on dir D, namespace and data ops whose dirs
// are inside D's subtree and "loaded" (listing + attrs read from metad after
// the grant, or created under the lease) apply to the local cache at once,
// are written to the lease's journal (journal.go) and only then
// acknowledged, and queue into an OBatch (≤5 ms / ≤1000 ops / ≤2 MiB; at
// once on fsync, recall, release, or before a shared op that depends on the
// subtree). Everything else stays in shared mode.
//
// Durability contract (what an application can rely on):
//   - fsync(file) or fsync(dir) returns 0 only after every op this mount
//     acknowledged in that lease's subtree before the call is committed in
//     metad (and the file's chunks are stored at the configured durability);
//     it returns ETIMEDOUT after the request deadline otherwise, and the ops
//     stay queued. Batches commit in order, so a durable op implies every
//     earlier op of the same lease is durable.
//   - create/mkdir/unlink/rename/link/setattr and close (which publishes the
//     file) succeed under a lease once applied locally and journaled; they
//     become durable within ~5 ms while metad is reachable. Outside a lease
//     every op is synchronous: success = committed.
//   - Atomic create: a regular file created under a lease commits together
//     with its first content publish (the close), in one batch, or not at
//     all. Inline data rides in the create op itself; a chunked publish is
//     the next op of the same batch (a batch cut by size or split as too
//     large never separates them). So other clients never see the name
//     before its content, and a conflict that rejects the content rejects
//     the create too: no empty placeholder of an acknowledged write is left
//     behind. Mechanism: timed batches stop at the create of a file that
//     is still open, until its first publish is queued, at most createHold
//     (1 s); the ops queued behind it wait with it. fsync (file or dir),
//     recall, release, a dependent shared op and backpressure send it at
//     once; then, or when the file stays open longer than 1 s, the create
//     commits alone and others may see the file empty while it is being
//     written (as on a local fs); if its later content is lost, that empty
//     file stays and the loss report names the publish. On restart, a file
//     whose first publish lost its chunks (bytes only in the dead process)
//     is dropped with its create and every later op naming it, all reported.
//   - A lease that metad has stopped hearing from is NOT dropped: it expires
//     only in the sense that other clients may then proceed. If nobody else
//     changes the subtree, the holder's queued batch still commits when it
//     comes back (sticky leases, metad/lease.go), so a partition of any
//     length loses nothing. If another client changed the subtree in the
//     meantime, the server state wins: every op not applied is reported
//     (reportLoss: log, stats, <cache>/lost/*.jsonl, Config.OnLoss), open
//     files of the affected inodes return EIO until closed, and the cached
//     subtree is dropped and revalidated (nothing stays broken).
//   - Visibility to other clients: an op acknowledged under a lease becomes
//     visible to everyone else when its batch commits, not when it is
//     acknowledged. Bound: the batch timer starts at the first queued op
//     (batchInterval, 5 ms), one batch per lease is in flight, metad's group
//     window adds at most min(commit/2, 2 ms), so a change is committed
//     within about 5 ms + 2 commits while metad is reachable; a reader then
//     sees it from the commit on (metad serves each read at a read version
//     requested after the read arrived, metad/readver.go: linearizable). Until then
//     other clients see the last committed state, and reading never takes
//     the lease away (metad does not recall on reads: lookup, getattr,
//     readdir, read, statfs, open for read). Consequences: a name created
//     here but not yet flushed is absent to others (ENOENT is correct), an
//     unlink or rename not yet flushed still shows the old name, and a file
//     closed here but not yet flushed opens elsewhere at its previous
//     committed version (close-to-open across clients holds from the commit
//     on). To hand a change to another client out of band ("write tmp,
//     rename, then signal"), fsync the file or the directory first: fsync
//     returns only after the batch holding it committed, and a reader that
//     starts after that sees it. Writes by others into the subtree (create,
//     unlink, rename into or out of it, setattr incl. O_TRUNC, O_APPEND
//     writes, xattrs) still recall the lease: this mount flushes, releases,
//     and the writer's op then applies to the flushed state.
//   - Window of acknowledged-but-not-durable work: the self-fence stops local
//     apply when no renew or batch was confirmed for TTL/2 (5 s), or for
//     TTL - TTL/5 (8 s) while a renew is in flight and metad answers on the
//     connection (a slow store, not a lost lease: see fenceAfter), and local
//     apply waits for a flush once 10,000 ops or 64 MiB are unflushed. A new
//     op in a fenced subtree goes to metad in shared mode at once, after the
//     lease's queued ops (shared), instead of waiting for the lease.
//   - Read-your-writes: a read by this mount never shows a state older than
//     an op it acknowledged under a lease. While the lease is readable, its
//     loaded subtree is answered from the local cache; a read this mount
//     sends to metad for a subtree whose lease is not readable (being
//     released, self-fenced) waits until that lease's acknowledged ops have
//     committed (readBarrier; ETIMEDOUT after the request deadline). metad
//     does not order a read after the session's in-flight batches.
//   - A crash of this client process loses nothing it acknowledged: the
//     journal is replayed on restart under the same rule (metad applies it
//     iff the lease is still intact). Chunk bytes of large files published
//     under a lease live in memory until uploaded; if the process dies before
//     that, those publishes are reported lost on restart. A host crash may
//     additionally lose (unreported) the journal lines written in the last
//     JournalSync interval (1 s) that never reached metad.

import (
	"fmt"
	"math/rand/v2"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const (
	leaseTTL      = 10 * time.Second
	batchInterval = 5 * time.Millisecond
	batchMaxOps   = 1000
	// The spec allows 8 MiB, but one FDB txn is capped at 10 MB and every
	// inline byte is written ~3x (inode, history, event): keep batches small.
	batchMaxBytes = 2 << 20
	// unflushed ops (bytes) before local apply waits for a flush: bounds the
	// window of acknowledged-but-not-durable work and what a recall waits for
	backlogMax      = 10 * batchMaxOps
	backlogMaxBytes = 64 << 20
	autoLeaseOps    = 32
	autoLeaseWin    = time.Second
	autoLeaseUp     = 3 // also count ops on this many ancestors (never the root)
	// a file created under a lease is held out of timed batches until its
	// first publish (close) is queued, at most this long (atomic create)
	createHold = time.Second
)

type lease struct {
	c         *Client
	dir       uint64
	gen       uint64
	ttl       time.Duration
	grantedAt time.Time

	mu          sync.Mutex // local apply vs. batch swap
	cond        *sync.Cond // renewed, committed, lost, released
	active      bool       // ops may apply locally (cleared by release and loss)
	lost        bool       // broken at metad: the queue was reported lost
	finished    bool       // released and deregistered
	fenceLogged bool
	pendingLoss string // renew said lost while a batch was in flight
	renewedAt   time.Time
	loaded      map[uint64]bool     // dirs authoritative in the local cache
	negs        map[negKey]struct{} // negative entries given to the kernel with a lease-long TTL (fastpaths.go)
	subUntil    time.Time           // a guest relies on the lease until then (sublease.go)
	subSeq      uint64              // terms given (sublease.go)
	// readEarned: granted for reads alone (noteRead), never a change in its
	// subtree. firstLen: entries in its dir's first listing (loadDir1).
	readEarned bool
	firstLen   int
	// tree delete (rmtree.go): dir ino → absolute queue positions of queued
	// ops naming it as a parent; queued ops that are removals; the trash dir
	byParent   map[uint64][]int
	removal    map[int]bool
	trash      uint64
	trashName  string     // its name in the lease root (unique per trash dir)
	trashSince time.Time  // when it was made (rotateTrash)
	trashBusy  bool       // a rotation is running
	oldTrash   []trashRef // rotated out but not yet retired (retried at release)
	// dead: inodes whose last link this lease removed. A later setattr of
	// one (the kernel flushing cached times of an evicted inode, after a
	// permission check re-read the stale record from metad) is refused
	// locally: queued, metad would answer ENOENT and reject the whole
	// batch, losing every acknowledged op after it.
	dead        map[uint64]bool
	ops         []wire2.Req
	seqs        []uint64 // journal seq of each queued op (parallel to ops)
	touched     []uint64
	bytes       int
	timer       *time.Timer
	j           *journal
	jseq        uint64 // last journaled op
	sentThrough uint64 // ops with seq ≤ this have been taken into a batch
	committed   uint64 // ops with seq ≤ this are committed in metad
	inflight    []wire2.Req
	inflightSeq []uint64
	base        int                // ops removed from the queue front so far
	pend        map[uint64][]int   // ino → absolute queue positions of its pending ops
	created     map[uint64]bool    // ino created in the pending queue
	unsafe      map[uint64]bool    // ino has ops with side effects on others (no cancel)
	waitUp      map[int]chan error // absolute queue position → background chunk upload
	waitNeeds   map[int][]string   // of those, the chunks an upload PUTs (all of them, without asking first)
	// the uploads the batch in flight has not waited for (its Needs name
	// their chunks; fmu): any answer but success waits for them (sendBatch)
	upsOpen   []chan error
	needs     []string             // the Needs of the batch in flight (fmu)
	held      map[uint64]time.Time // created file not closed yet → hold deadline (atomic create)
	firstPub  map[uint64]int       // created ino → absolute queue position of its first publish
	blockedOn uint64               // the held create a timed flush stopped at
	force     uint64               // ops with seq ≤ force are sent regardless of holds
	kick      chan struct{}
	done      chan struct{}
	lastStamp string

	fmu sync.Mutex // one batch in flight per lease, in order

	// dlEnded: the locks served under it went to metad or were lost; none
	// is served under it again (c.dlocks.mu; dlocks.go)
	dlEnded bool
}

type deleg struct {
	lmu     sync.RWMutex // read-locked by the per-op lookups (leaseFor, parentOf)
	leases  map[uint64]*lease
	pending map[uint64]chan struct{} // lease requests in flight; closed when answered
	backoff map[uint64]time.Time     // EBUSY → retry after
	counts  map[uint64]*opCount
	parent  map[uint64]uint64 // ino → parent dir (last seen)
	// recalled while the grant was in flight → never activate it
	recalled map[uint64]bool
	// contended subtrees (recalled recently): no lease requests at or below
	hot map[uint64]time.Time

	bmu      sync.Mutex
	bcond    *sync.Cond
	inflight map[uint64]bool     // batch request seq → in flight
	bstamps  map[string]struct{} // committed batch txn stamps (own events to skip)
	bseq     uint64
}

type opCount struct {
	n     int
	w     int // of n, the namespace changes (noteOp); the rest are reads (noteRead)
	since time.Time
}

func newDeleg() *deleg {
	d := &deleg{leases: map[uint64]*lease{}, pending: map[uint64]chan struct{}{}, backoff: map[uint64]time.Time{},
		counts: map[uint64]*opCount{}, parent: map[uint64]uint64{},
		recalled: map[uint64]bool{}, hot: map[uint64]time.Time{},
		inflight: map[uint64]bool{}, bstamps: map[string]struct{}{}}
	d.bcond = sync.NewCond(&d.bmu)
	return d
}

// usableNow: usable, for a caller that does not hold l.mu.
func (l *lease) usableNow() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.usable()
}

// usable: local apply allowed (renewed within fenceAfter: the self-fence). l.mu held.
func (l *lease) usable() bool {
	return l.active && !l.lost && (l.c.testNoFence || time.Since(l.renewedAt) < l.fenceAfter())
}

// fenceAfter: how long after its last confirmed renewal (renewedAt, the send
// time of the renew or batch metad confirmed) the lease still applies ops
// locally. metad keeps every other client out until at least renewedAt +
// TTL (its expiry is set from its own clock when the renew commits, which
// is after the send), so any bound below TTL acts only on a lease this
// client provably holds; the bound sets how much time an op acknowledged
// last has to commit before someone else may break the lease.
//
// Normally TTL/2. While a renew is in flight and metad answers on the
// connection, the silence is a slow store (renews and batches queued
// behind it), not a lost lease: the bound is TTL - TTL/5, leaving the
// renew bound (renewBound in metad, TTL/5) for the queued renew, which
// metad runs ahead of other work, to land. A partition or a dead metad
// (no frame for 2 ping intervals) gets TTL/2 as before.
func (l *lease) fenceAfter() time.Duration {
	if l.c.renewOut.Load() > 0 && l.c.k.alive() {
		return l.ttl - l.ttl/5
	}
	return l.ttl / 2
}

// readable: the cached subtree is still authoritative for reads (metad
// fences every other client until at least renewedAt + TTL).
func (l *lease) readable() bool {
	return l.active && !l.lost && (l.c.testNoFence || time.Since(l.renewedAt) < l.ttl)
}

// heldTill: until when metad keeps every other client out for sure, and with
// that from the locks served under the lease. Zero: the lease is gone.
func (l *lease) heldTill() time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.active || l.lost {
		return time.Time{}
	}
	return l.renewedAt.Add(l.ttl)
}

// progressed: a wait for this lease's commits reached its deadline. If the
// lease committed anything since *mark, the store is slow, not stalled: the
// wait gets another request deadline from now (*deadline, *mark updated) and
// this returns true. Only a full request deadline without a single commit
// fails the wait with ETIMEDOUT. A backlog may hold more than one deadline's
// worth of batches (backlogMax) when metad is far away or loaded, and an
// fsync, a lock file's create or a read behind it must not fail while every
// batch of it is still being committed. l.mu held.
func (l *lease) progressed(mark *uint64, deadline *time.Time) bool {
	if l.committed == *mark {
		return false
	}
	*mark = l.committed
	*deadline = l.c.deadline()
	return true
}

// waitUntil waits on l.cond until woken or the deadline (l.mu held).
func (l *lease) waitUntil(deadline time.Time) {
	t := time.AfterFunc(time.Until(deadline), func() { l.mu.Lock(); l.cond.Broadcast(); l.mu.Unlock() })
	l.cond.Wait()
	t.Stop()
}

// ---- parent tracking ----

func (c *Client) setParent(ino, parent uint64) {
	if ino == 0 || parent == 0 || ino == wire2.RootIno {
		return
	}
	c.dl.lmu.Lock()
	c.dl.parent[ino] = parent
	c.dl.lmu.Unlock()
}

// leaseFor returns the lease covering dir (nearest leased ancestor), or nil.
func (c *Client) leaseFor(dir uint64) *lease {
	d := c.dl
	d.lmu.RLock()
	defer d.lmu.RUnlock()
	if len(d.leases) == 0 {
		return nil
	}
	for cur, steps := dir, 0; cur != 0 && steps < 512; steps++ {
		if l := d.leases[cur]; l != nil {
			return l
		}
		if cur == wire2.RootIno {
			return nil
		}
		cur = d.parent[cur]
	}
	return nil
}

// readBarrier: a read of dir (or of an inode in it) is about to go to metad.
// metad does not order a read after the session's in-flight lease batches
// (metad/conn.go mustWait), so if dir is in a subtree this client holds a
// lease on that is not readable now (being released, self-fenced) and that
// lease has acknowledged ops not yet committed, the read waits until they
// are (or the lease is lost or released): a read never shows this client a
// state older than an op it acknowledged. A readable lease answers reads of
// its loaded dirs locally and queues ops only in those, so a read of a dir
// it has not loaded needs no wait.
//
// Once the wait starts it lasts until those ops have committed, even if the
// lease turns readable again meanwhile (a late renew lands): the caller has
// already chosen metad, and metad does not have them yet. A create held for
// its first publish (createHold) is not in any batch at all: a getattr of
// it answered ENOENT, failing the create+write that had just succeeded. The
// same holds for a loaded dir of a readable lease: the caller saw the lease
// unreadable (or missed the cache) a moment earlier, so it waits too. The
// wait sends the held creates at once (force) instead of after their hold.
func (c *Client) readBarrier(dir uint64, deadline time.Time) syscall.Errno {
	if dir == 0 {
		return 0
	}
	l := c.leaseFor(dir)
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	target := l.jseq
	if l.committed >= target || (l.readable() && !l.loaded[dir]) {
		return 0
	}
	l.force = max(l.force, target)
	l.kickFlush()
	waited := false
	mark := l.committed
	for l.committed < target && !l.lost && !l.finished {
		if !waited {
			waited = true
			c.stats.readBarriers.Add(1)
		}
		if time.Now().After(deadline) {
			if !l.progressed(&mark, &deadline) {
				return syscall.ETIMEDOUT
			}
			continue
		}
		l.waitUntil(deadline)
	}
	return 0
}

// isLoaded: dir is authoritative locally under a live lease.
func (c *Client) isLoaded(dir uint64) bool {
	l := c.leaseFor(dir)
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.readable() && l.loaded[dir]
}

func (c *Client) inoLoaded(ino uint64) bool {
	c.dl.lmu.RLock()
	p := c.dl.parent[ino]
	c.dl.lmu.RUnlock()
	return p != 0 && c.isLoaded(p)
}

// ---- auto lease policy ----

// noteOp counts a shared-mode namespace op in dir (and a few ancestors); a
// dir that sees ≥32 within 1 s gets a lease request: the highest such dir
// whose last request was not refused (an ancestor of dirs another mount
// leases answers EBUSY; the dir itself can still be had, e.g. by rm -rf
// once its op recalled that mount's lease).
func (c *Client) noteOp(dir uint64) { c.noteOps(dir, true) }

// noteOps counts one op in dir and its ancestors; write: a namespace change
// (noteOp), else a read (noteRead).
func (c *Client) noteOps(dir uint64, write bool) {
	if c.cfg.NoLeases {
		return
	}
	d := c.dl
	now := time.Now()
	var want uint64
	readOnly := false
	d.lmu.Lock()
	cur := dir
	for i := 0; i <= autoLeaseUp && cur != 0 && cur != wire2.RootIno; i++ {
		oc := d.counts[cur]
		if oc == nil || now.Sub(oc.since) > autoLeaseWin {
			oc = &opCount{since: now}
			d.counts[cur] = oc
		}
		oc.n++
		if write {
			oc.w++
		}
		if oc.n >= autoLeaseOps && !now.Before(d.backoff[cur]) {
			want = cur // keep going: prefer the highest qualifying ancestor
			readOnly = oc.w == 0
		}
		cur = d.parent[cur]
	}
	if len(d.counts) > 100000 {
		d.counts = map[uint64]*opCount{}
	}
	d.lmu.Unlock()
	if want != 0 {
		why := "busy"
		if readOnly {
			why = whyBusyRead
		}
		c.requestLease(want, why)
	}
}

// whyBusyRead: a lease asked for because this mount reads a subtree busily
// and changes nothing in it (noteRead).
const whyBusyRead = "busy-read"

// readLeaseFitsL: a lease earned by reads alone pins its loaded dirs' records
// against the cache budget (keepInodeL), as any lease does. Only the writes
// of a lease need those pins; reads are served as well from a cache that
// keeps its budget. So a read-earned lease is kept, and a dir loaded under
// it, only while the listing takes at most a quarter of the inode budget:
// a busy reader of a larger dir reads through the cache instead.
func (c *Client) readLeaseFitsL(n int) bool { // c.mu held
	max := c.bud.maxInodes
	return max <= 0 || n <= max/4
}

// noteRead counts a read this mount had to send to metad for an entry of
// dir (an open's close-to-open check, a lookup) like a namespace op
// (noteOp): a subtree read busily by this mount earns a lease as one
// written busily does. Under its own lease the mount answers the opens and
// lookups of a loaded dir from its cache (no round trip each). Reads never
// recall anyone (metad/lease.go): a lease held by another mount answers
// the request EBUSY (30 s backoff), and a lease of ours is recalled by
// another mount's write or open as any lease is, after which the subtree
// is hot here (no new request for 30 s).
func (c *Client) noteRead(dir uint64) {
	if dir != 0 {
		c.noteOps(dir, false)
	}
}

// readLoadMin: reads of a dir (noteRead, within autoLeaseWin) before an open
// or lookup in it loads the whole dir under our covering lease, so a single
// open of one name in a large dir does not read its full listing.
const readLoadMin = 4

// readLoad: dir is inside a subtree we hold a usable lease on but has not
// been loaded; if this mount is reading it busily, load it now (one listing
// with attrs, as a readdir under the lease does) so the reads that follow
// are answered locally. Reports whether dir is loaded.
func (c *Client) readLoad(dir uint64) bool {
	if dir == 0 {
		return false
	}
	l := c.leaseFor(dir)
	if l == nil || !l.usableNow() {
		return false
	}
	l.mu.Lock()
	done := l.loaded[dir]
	l.mu.Unlock()
	if done {
		return true
	}
	d := c.dl
	d.lmu.RLock()
	oc := d.counts[dir]
	busy := oc != nil && oc.n >= readLoadMin && time.Since(oc.since) <= autoLeaseWin
	d.lmu.RUnlock()
	if !busy {
		return false
	}
	l.mu.Lock()
	readEarned := l.readEarned
	l.mu.Unlock()
	if readEarned {
		c.mu.Lock()
		dc := c.dirs[dir]
		large := dc != nil && dc.complete && !c.readLeaseFitsL(len(dc.ents))
		c.mu.Unlock()
		if large {
			return false
		}
	}
	c.stats.readLoads.Add(1)
	return c.loadDir(l, dir) == 0
}

// requestLease asks for a lease on dir asynchronously.
func (c *Client) requestLease(dir uint64, why string) {
	if c.cfg.NoLeases || dir == 0 || dir == wire2.RootIno {
		return
	}
	d := c.dl
	d.lmu.Lock()
	if d.pending[dir] != nil || d.leases[dir] != nil || time.Now().Before(d.backoff[dir]) {
		d.lmu.Unlock()
		return
	}
	// covered by one of ours already, or inside a contended subtree?
	now := time.Now()
	for cur, steps := dir, 0; cur != 0 && steps < 512; steps++ {
		if d.leases[cur] != nil || now.Before(d.hot[cur]) {
			d.lmu.Unlock()
			return
		}
		if cur == wire2.RootIno {
			break
		}
		cur = d.parent[cur]
	}
	d.pending[dir] = make(chan struct{})
	delete(d.recalled, dir)
	d.lmu.Unlock()
	go c.grant(dir, why)
}

// grantWait bounds how long a file create waits for a lease request on its
// dir that is already in flight (awaitGrant).
const grantWait = time.Second

// awaitGrant: a lease request on dir is in flight (a dir just made asks for
// one at once): wait for its answer, at most grantWait. A file created in
// shared mode commits empty and is visible so to every mount and snapshot
// until its content is published; created under the lease, it commits
// together with its first publish (atomic create). Without a request in
// flight it returns at once.
func (c *Client) awaitGrant(dir uint64) {
	d := c.dl
	d.lmu.RLock()
	ch := d.pending[dir]
	d.lmu.RUnlock()
	if ch == nil {
		return
	}
	t := time.NewTimer(grantWait)
	defer t.Stop()
	select {
	case <-ch:
	case <-t.C:
	case <-c.stop:
	}
}

func (c *Client) grant(dir uint64, why string) {
	d := c.dl
	defer func() {
		d.lmu.Lock()
		if ch := d.pending[dir]; ch != nil {
			close(ch)
		}
		delete(d.pending, dir)
		d.lmu.Unlock()
	}()
	t0 := time.Now()
	r, errno := c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: dir}})
	if errno != 0 {
		d.lmu.Lock()
		d.backoff[dir] = time.Now().Add(30 * time.Second)
		d.lmu.Unlock()
		c.vlogf("lease dir=%d (%s): %v %s", dir, why, errno, detail(respOf(r)))
		return
	}
	ttl := leaseTTL
	if r.Expires > 0 {
		if d := time.Duration(r.Expires - t0.UnixNano()); d > time.Second && d < time.Minute {
			ttl = d
		}
	}
	l := &lease{c: c, dir: dir, gen: r.Gen, renewedAt: t0, grantedAt: t0, ttl: ttl, loaded: map[uint64]bool{}}
	l.cond = sync.NewCond(&l.mu)
	l.pend, l.created, l.unsafe = map[uint64][]int{}, map[uint64]bool{}, map[uint64]bool{}
	l.waitUp, l.waitNeeds = map[int]chan error{}, map[int][]string{}
	l.held, l.firstPub = map[uint64]time.Time{}, map[uint64]int{}
	l.kick, l.done = make(chan struct{}, 1), make(chan struct{})
	// Stop shared mutations while we load the leased dir: everything that
	// committed before the grant must be in the cache we start from.
	c.opmu.Lock()
	j, jerr := openJournal(c.cfg.Cache, jheader{Vol: c.cfg.Vol, Cid: c.cfg.ID, Ep: c.epoch, Dir: dir, Gen: r.Gen}, c.exp("mmapjournal"))
	ok := jerr == nil
	if !ok {
		c.logf("lease dir=%d: journal: %v (lease not used)", dir, jerr)
	}
	l.j = j
	if ok {
		ok = c.loadDir(l, dir) == 0
	}
	if ok && why == whyBusyRead {
		l.mu.Lock()
		l.readEarned = true
		n := l.firstLen
		l.mu.Unlock()
		c.mu.Lock()
		fits := c.readLeaseFitsL(n)
		c.mu.Unlock()
		if !fits {
			// too large to pin for reads (readLeaseFitsL): give it back,
			// and read through the cache for a while
			ok = false
			d.lmu.Lock()
			d.backoff[dir] = time.Now().Add(30 * time.Second)
			d.lmu.Unlock()
			c.vlogf("lease dir=%d (%s): %d entries, over a read lease's share of the cache budget; given back", dir, why, n)
		}
	}
	if ok {
		if h := testGrantHook.Load(); h != nil {
			(*h)(c, dir)
		}
		go c.flusher(l)
		d.lmu.Lock()
		if d.recalled[dir] { // recalled before we could register it
			ok = false
		} else {
			l.active = true
			d.leases[dir] = l
		}
		d.lmu.Unlock()
	}
	if ok {
		// The cache budget's evictor keeps what a registered lease covers
		// (cachebudget.go keepInodeL); until the registration above, the
		// listing loadDir installed was not covered, and an eviction then
		// dropped it. A loaded dir whose listing is gone would answer every
		// lookup in it ENOENT: it is not authoritative, and loads again on
		// its next use under the lease.
		l.mu.Lock()
		c.mu.Lock()
		if dc := c.dirs[dir]; dc == nil || !dc.complete {
			delete(l.loaded, dir)
		}
		c.mu.Unlock()
		l.mu.Unlock()
	}
	if !ok {
		close(l.done)
		if l.j != nil {
			l.j.close(true)
		}
	}
	c.opmu.Unlock()
	if !ok {
		c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: dir}, Gen: l.gen})
		return
	}
	c.stats.leases.Add(1)
	c.logf("lease granted dir=%d gen=%d (%s) in %v", dir, l.gen, why, time.Since(t0).Round(time.Microsecond))
}

func respOf(r *wire2.RespL) *wire2.Resp {
	if r == nil {
		return nil
	}
	return &r.Resp
}

// loadDir makes dir authoritative under l: flush pending ops, then read its
// listing and every child's attrs from metad (our lease keeps them stable).
// testLoadHook: tests only: runs in a lease load between its listing read
// and its install.
var testLoadHook atomic.Pointer[func(c *Client, dir uint64)]

// testGrantHook, if set, runs between a granted lease's first load of its dir
// and the lease's registration (requestLease).
var testGrantHook atomic.Pointer[func(c *Client, dir uint64)]

func (c *Client) loadDir(l *lease, dir uint64) syscall.Errno {
	l.mu.Lock()
	done := l.loaded[dir]
	l.mu.Unlock()
	if done {
		return 0
	}
	if errno := c.syncLease(l, c.deadline()); errno != 0 {
		return errno
	}
	for try := 0; ; try++ {
		errno := c.loadDir1(l, dir)
		if errno == 0 {
			l.mu.Lock()
			l.loaded[dir] = true
			l.mu.Unlock()
			return 0
		}
		if errno != syscall.EAGAIN || try == 2 {
			if errno == syscall.EAGAIN {
				c.vlogf("lease dir=%d: its entries kept changing while it loaded", dir)
			}
			return errno // EAGAIN: not loaded, callers stay in shared mode
		}
	}
}

// loadDir1: one read of dir's image from metad, written into the cache
// unless a change to dir was applied meanwhile (EAGAIN: read it again), or
// unless another load of dir under l finished meanwhile: from then on the
// cache is authoritative and may hold ops of l that metad has not committed
// (a mkdir applied locally, its batch in flight), which this older listing
// lacks. Installing it then wiped them for good: their events, being our
// batch's, are skipped (ownBatchSkip).
func (c *Client) loadDir1(l *lease, dir uint64) syscall.Errno {
	v0 := c.dvers.get(dir) // an event in dir applied after this point makes the listing stale
	gen := c.evGen.Load()
	all, plus, noXa, errno := c.readdirPlus(dir)
	if errno != 0 {
		return errno
	}
	c.cacheRead(gen, func() { c.xc.put(nil, noXa...) })
	din, errno := c.getattr(dir, true)
	if errno != 0 {
		return errno
	}
	inodes := make([]*wire2.Inode, len(all))
	for i := range plus {
		if plus[i] != nil {
			inodes[i] = plus[i]
		}
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, 128)
	var emu sync.Mutex
	var ferr syscall.Errno
	for i, e := range all {
		if inodes[i] != nil {
			continue
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(i int, ino uint64) {
			defer func() { <-sem; wg.Done() }()
			r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
			if errno != 0 {
				emu.Lock()
				ferr = errno
				emu.Unlock()
				return
			}
			inodes[i] = r.Inode
		}(i, e.Ino)
	}
	wg.Wait()
	if ferr != 0 {
		return ferr
	}
	if h := testLoadHook.Load(); h != nil {
		(*h)(c, dir)
	}
	dc := &dirc{ents: make(map[string]wire2.Dirent, len(all)), complete: true}
	// Install only if no event in dir was applied since the listing was
	// read (fillMu: none lands between this check and the install). A
	// recall can end the grant while it loads; the recalling client's
	// change then commits and its event can be applied before this
	// install, which would put the older listing back for good.
	if !c.fillMu.TryRLock() {
		return syscall.EAGAIN // an event is being applied right now
	}
	if c.dvers.get(dir) != v0 {
		c.fillMu.RUnlock()
		return syscall.EAGAIN
	}
	l.mu.Lock() // (lock order: l.mu before c.mu, as withLease)
	if l.loaded[dir] {
		l.mu.Unlock()
		c.fillMu.RUnlock()
		return 0 // loaded by a concurrent load: keep its (newer) state
	}
	l.loaded[dir] = true
	if dir == l.dir {
		l.firstLen = len(all)
	}
	c.mu.Lock()
	if old := c.inodes[dir]; old == nil || old.Ver <= din.Ver {
		cp := *din
		c.putInodeL(dir, &cp)
	}
	for i, e := range all {
		dc.set(e.Name, e)
		if old := c.inodes[e.Ino]; old == nil || old.Ver <= inodes[i].Ver { // never an older record over a newer one
			in := *inodes[i]
			c.putInodeL(e.Ino, &in)
		}
	}
	c.putDirL(dir, dc)
	if h := testDirentHook.Load(); h != nil {
		for n, e := range dc.ents {
			(*h)(c, dir, n, e.Ino, "lease-load")
		}
	}
	c.mu.Unlock()
	l.mu.Unlock()
	c.fillMu.RUnlock()
	c.dirLoaded(dir)
	c.dl.lmu.Lock()
	for _, e := range all {
		c.dl.parent[e.Ino] = dir
	}
	c.dl.lmu.Unlock()
	for _, in := range inodes {
		if fd := c.fileIf(in.Ino); fd != nil {
			fd.observe(in)
		}
	}
	return 0
}

// withLease runs fn under the lease covering every dir in dirs, after making
// those dirs authoritative. handled=false → caller uses shared mode. While
// the lease is self-fenced (no renew confirmed for fenceAfter) the op goes
// to shared mode at once: the caller's shared() first waits for the
// lease's queued ops to commit (order), then metad applies the op
// synchronously (metad fences only other clients' ops by our lease).
func (c *Client) withLease(dirs []uint64, fn func(l *lease) syscall.Errno) (bool, syscall.Errno) {
	defer track("c:lease_apply").done()
	if len(dirs) == 0 {
		return false, 0
	}
	if c.isGone() {
		// the volume was deleted: nothing more is acknowledged from a lease
		// (its queued ops can never commit), every call fails (gone.go)
		return true, errnoGone
	}
	l := c.leaseFor(dirs[0])
	if l == nil {
		return false, 0
	}
	for _, d := range dirs[1:] {
		if c.leaseFor(d) != l {
			return false, 0
		}
	}
	deadline := c.deadline()
	for loads := 0; loads < 4; {
		l.mu.Lock()
		if l.active && !l.lost && !l.usable() {
			l.mu.Unlock()
			c.stats.fenceShared.Add(1)
			return false, 0
		}
		if !l.active || l.lost {
			l.mu.Unlock()
			return false, 0
		}
		var missing []uint64
		for _, d := range dirs {
			if !l.loaded[d] {
				missing = append(missing, d)
			}
		}
		if len(missing) == 0 && (len(l.ops) >= backlogMax || l.bytes >= backlogMaxBytes) {
			// backpressure: bound the unflushed window and what a recall waits for
			l.force = max(l.force, l.jseq) // held creates go too
			l.mu.Unlock()
			c.stats.backpressure.Add(1)
			bp := track("c:backpressure")
			l.kickFlush()
			l.mu.Lock()
			mark := l.committed
			for l.active && !l.lost && (len(l.ops) >= backlogMax || l.bytes >= backlogMaxBytes) {
				if time.Now().After(deadline) && !l.progressed(&mark, &deadline) {
					l.mu.Unlock()
					return true, syscall.ETIMEDOUT
				}
				l.waitUntil(deadline)
			}
			l.mu.Unlock()
			bp.done()
			continue
		}
		if len(missing) == 0 {
			errno := fn(l)
			l.mu.Unlock()
			return true, errno
		}
		l.mu.Unlock()
		loads++
		for _, d := range missing {
			if errno := c.loadDir(l, d); errno != 0 {
				if errno == syscall.ETIMEDOUT {
					return true, errno
				}
				return false, 0
			}
		}
	}
	return false, 0
}

// enqueue journals an op and adds it to l's next batch (l.mu held). The op
// is acknowledged only if this returns 0.
func (l *lease) enqueue(req wire2.Req, touched ...uint64) syscall.Errno {
	c := l.c
	req.WallNs = WallNow()
	if i, amended, ok := l.coalesce(req); ok {
		if l.j != nil {
			line := jline{S: l.seqs[i], Op: &amended, D: amended.Data}
			if req.Op != wire2.OPublish && len(amended.Data) > 0 {
				// an attr change folded into a create: the data the earlier
				// line of this seq carries stays (replay keeps it)
				slim := amended
				slim.Data, slim.DataLen = nil, len(amended.Data)
				line = jline{S: l.seqs[i], Op: &slim}
			}
			if err := l.j.write(line); err != nil {
				c.logf("lease dir=%d: journal write: %v", l.dir, err)
				return syscall.EIO
			}
		}
		l.bytes += len(amended.Data) - len(l.ops[i].Data)
		l.ops[i] = amended
		if req.Op == wire2.OPublish {
			l.unhold(req.Ino) // the create carries its content now
		}
		c.stats.localOps.Add(1)
		c.stats.coalesced.Add(1)
		return 0
	}
	seq := l.jseq + 1
	if l.j != nil {
		if err := l.j.write(jline{S: seq, Op: &req, D: req.Data}); err != nil {
			c.logf("lease dir=%d: journal write: %v", l.dir, err)
			return syscall.EIO
		}
	}
	l.jseq = seq
	abs := l.base + len(l.ops)
	l.ops = append(l.ops, req)
	l.seqs = append(l.seqs, seq)
	l.touched = append(l.touched, touched...)
	l.bytes += len(req.Data)
	l.noteQueued(&req, abs)
	switch req.Op {
	case wire2.OCreate, wire2.OSymlink:
		l.pend[req.NewIno] = append(l.pend[req.NewIno], abs)
		l.created[req.NewIno] = true
		if req.Op == wire2.OCreate {
			l.held[req.NewIno] = time.Now().Add(createHold)
		}
	case wire2.OPublish, wire2.OSetattr:
		l.pend[req.Ino] = append(l.pend[req.Ino], abs)
		if req.Op == wire2.OPublish && l.created[req.Ino] {
			if _, ok := l.firstPub[req.Ino]; !ok {
				l.firstPub[req.Ino] = abs
			}
			l.unhold(req.Ino)
		}
	case wire2.OLink:
		l.unsafe[req.Ino] = true
	}
	c.stats.localOps.Add(1)
	if len(l.ops) >= batchMaxOps || l.bytes >= batchMaxBytes {
		l.kickFlush()
		return 0
	}
	if l.timer == nil {
		l.timer = time.AfterFunc(batchInterval, l.kickFlush)
	}
	return 0
}

// coalesce folds an inline publish or a plain attr setattr of an inode whose
// create is still queued into that create (metad: create + first publish in
// one op). bun/npm/git write-close-chmod patterns become one op per file.
// Returns the queue index and the amended create. l.mu held.
func (l *lease) coalesce(req wire2.Req) (int, wire2.Req, bool) {
	switch req.Op {
	case wire2.OPublish:
		if len(req.Chunks) > 0 || req.BaseVer != 0 || len(req.Data) > wire2.InlineMax || int64(len(req.Data)) != req.Size {
			return 0, req, false
		}
	case wire2.OSetattr:
		if req.Set&^(wire2.SetMode|wire2.SetUid|wire2.SetGid|wire2.SetMtime) != 0 {
			return 0, req, false
		}
	default:
		return 0, req, false
	}
	ino := req.Ino
	// only into a create that is the inode's last queued op: folding into
	// the create a setattr that came after a queued (chunked) publish would
	// apply it before that publish, which then sets the mtime again
	if !l.created[ino] || len(l.pend[ino]) != 1 {
		return 0, req, false
	}
	i := l.pend[ino][0] - l.base
	if i < 0 || i >= len(l.ops) || l.ops[i].Op != wire2.OCreate || l.ops[i].NewIno != ino {
		return 0, req, false
	}
	cr := l.ops[i]
	if req.Op == wire2.OPublish {
		cr.Data = req.Data // the publisher's fresh buffer (publishOnce): read only from here on
		cr.Size = req.Size
		if len(cr.Data) == 0 {
			cr.Data, cr.Size = nil, 0
		}
		cr.Mtime = req.Mtime
		return i, cr, true
	}
	if req.Set&wire2.SetMode != 0 {
		cr.Mode = req.Mode
		cr.Set |= wire2.SetMode
	}
	if req.Set&wire2.SetUid != 0 {
		cr.Uid = req.Uid
	}
	if req.Set&wire2.SetGid != 0 {
		cr.Gid = req.Gid
	}
	if req.Set&wire2.SetMtime != 0 {
		cr.Mtime = req.Mtime
	}
	return i, cr, true
}

func (l *lease) kickFlush() {
	select {
	case l.kick <- struct{}{}:
	default:
	}
}

// unhold: ino's first publish is queued behind its create (or the file was
// closed without data, or its create was cancelled): timed batches may take
// the create now. l.mu held.
func (l *lease) unhold(ino uint64) {
	if _, ok := l.held[ino]; !ok {
		return
	}
	delete(l.held, ino)
	if l.blockedOn == ino { // a timed flush stopped here: a new batch window
		l.blockedOn = 0
		if l.timer != nil {
			l.timer.Stop()
		}
		l.timer = time.AfterFunc(batchInterval, l.kickFlush)
	}
}

// unholdCreate: a close of ino that queued no publish (nothing written,
// or unlinked meanwhile).
func (c *Client) unholdCreate(ino uint64) {
	l := c.leaseFor(c.parentOf(ino))
	if l == nil {
		return
	}
	l.mu.Lock()
	l.unhold(ino)
	l.mu.Unlock()
}

func (c *Client) flusher(l *lease) {
	for {
		select {
		case <-l.done:
			return
		case <-c.stop:
			return
		case <-l.kick:
			c.flush(l)
		}
	}
}

// track a rename of a pending inode: harmless to cancel unless it replaced
// another entry (then it has a side effect we must keep). l.mu held.
func (l *lease) noteRename(ino uint64, replaced bool) {
	if replaced {
		l.unsafe[ino] = true
		return
	}
	l.pend[ino] = append(l.pend[ino], l.base+len(l.ops)-1)
}

// cancelPending: the last link of ino goes away while its create is still
// queued: drop the create and every queued op of ino instead of sending a
// create+…+unlink pair. cancelled=true: the unlink must not be queued. l.mu held.
func (l *lease) cancelPending(ino uint64) (bool, syscall.Errno) {
	if !l.created[ino] || l.unsafe[ino] {
		return false, 0
	}
	pos := l.pend[ino]
	for _, a := range pos {
		if a-l.base < 0 { // already flushed: can't cancel
			return false, 0
		}
	}
	var seqs []uint64
	for _, a := range pos {
		if i := a - l.base; i < len(l.ops) {
			seqs = append(seqs, l.seqs[i])
		}
	}
	if l.j != nil {
		if err := l.j.write(jline{X: seqs}); err != nil {
			return false, syscall.EIO
		}
	}
	for _, a := range pos {
		if i := a - l.base; i < len(l.ops) {
			l.bytes -= len(l.ops[i].Data)
			l.ops[i] = wire2.Req{} // tombstone, skipped by flush
		}
	}
	delete(l.pend, ino)
	delete(l.created, ino)
	delete(l.firstPub, ino)
	l.unhold(ino)
	l.c.stats.cancelled.Add(int64(len(seqs) + 1))
	return true, 0
}

// syncLease waits until every op journaled in l before the call is committed
// in metad (fsync, a dependent shared op, release). ETIMEDOUT after the
// deadline (the ops stay queued); EIO if they were lost.
func (c *Client) syncLease(l *lease, deadline time.Time) syscall.Errno {
	return c.syncLeaseBy(l, deadline, true)
}

// syncLeaseBy: syncLease; extend = a deadline reached while the lease keeps
// committing is extended (progressed). release passes false: its deadline
// is the lease TTL, and past it the flush finishes in the background.
func (c *Client) syncLeaseBy(l *lease, deadline time.Time, extend bool) syscall.Errno {
	l.mu.Lock()
	defer l.mu.Unlock()
	target := l.jseq
	l.force = max(l.force, target) // fsync, release, recall: held creates go too
	mark := l.committed
	for l.committed < target && !l.lost {
		l.kickFlush()
		if !deadline.IsZero() && time.Now().After(deadline) {
			if !extend || !l.progressed(&mark, &deadline) {
				return syscall.ETIMEDOUT
			}
			continue
		}
		if deadline.IsZero() {
			l.cond.Wait()
		} else {
			l.waitUntil(deadline)
		}
	}
	if l.committed < target {
		return syscall.EIO
	}
	return 0
}

// flush sends every queued op of l in order (≤1000-op / ≤2 MiB batches)
// and returns once the queue is empty, the lease is lost, or the client
// stops. A batch is retried (same request id) until metad answers it.
func (c *Client) flush(l *lease) syscall.Errno {
	l.fmu.Lock()
	defer l.fmu.Unlock()
	for {
		l.mu.Lock()
		if l.timer != nil {
			l.timer.Stop()
			l.timer = nil
		}
		if l.lost {
			l.mu.Unlock()
			return syscall.EIO
		}
		n, b, cnt := 0, 0, 0
		var holdUntil time.Time
		l.blockedOn = 0
		now := time.Now()
		for n < len(l.ops) && cnt < batchMaxOps {
			op := &l.ops[n]
			if op.Op == "" { // cancelled
				n++
				continue
			}
			if cnt > 0 && b+len(op.Data) > batchMaxBytes {
				break
			}
			if op.Op == wire2.OCreate && l.seqs[n] > l.force {
				if until, ok := l.held[op.NewIno]; ok {
					if now.Before(until) { // still open: wait for its content
						holdUntil, l.blockedOn = until, op.NewIno
						break
					}
					delete(l.held, op.NewIno) // open too long: the create goes alone
				}
			}
			b += len(op.Data)
			cnt++
			n++
		}
		if holdUntil.IsZero() && n < len(l.ops) {
			// cut by a batch limit: never between a create and its first publish
			for i := 1; i < n; i++ {
				if op := &l.ops[i]; op.Op == wire2.OCreate {
					if fp, ok := l.firstPub[op.NewIno]; ok && fp-l.base >= n {
						n = i
						break
					}
				}
			}
		}
		var ops []wire2.Req
		var seqs []uint64
		b = 0
		for i := 0; i < n; i++ {
			op := l.ops[i]
			if op.Op == "" {
				continue
			}
			if op.Op == wire2.OCreate {
				delete(l.held, op.NewIno)
				delete(l.firstPub, op.NewIno)
			}
			ops = append(ops, op)
			seqs = append(seqs, l.seqs[i])
			b += len(op.Data)
		}
		if n == 0 {
			if !holdUntil.IsZero() && l.timer == nil {
				l.timer = time.AfterFunc(time.Until(holdUntil), l.kickFlush)
			}
			l.mu.Unlock()
			return 0
		}
		lastSeq := l.seqs[n-1]
		from := l.sentThrough
		var ups []chan error
		var needs []string
		allNamed := true
		for abs, ch := range l.waitUp {
			if abs < l.base+n {
				ups = append(ups, ch)
				delete(l.waitUp, abs)
				if nd, ok := l.waitNeeds[abs]; ok {
					needs = append(needs, nd...)
					delete(l.waitNeeds, abs)
				} else {
					allNamed = false
				}
			}
		}
		if n == len(l.ops) {
			// reuse the queue's arrays (the batch holds its own copies)
			clear(l.ops)
			l.ops, l.seqs = l.ops[:0], l.seqs[:0]
		} else {
			// keep the backing arrays: slide the rest to the front (the
			// taken ops were copied into ops; positions are relative to base)
			m := copy(l.ops, l.ops[n:])
			clear(l.ops[m:])
			l.ops = l.ops[:m]
			l.seqs = l.seqs[:copy(l.seqs, l.seqs[n:])]
		}
		l.base += n
		l.bytes -= b
		l.sentThrough = lastSeq
		if len(l.ops) == 0 {
			l.pend, l.created, l.unsafe = map[uint64][]int{}, map[uint64]bool{}, map[uint64]bool{}
			l.held, l.firstPub = map[uint64]time.Time{}, map[uint64]int{}
			l.byParent, l.removal = nil, nil
		}
		var touched []uint64
		if len(l.ops) == 0 {
			touched = l.touched
			l.touched = nil
		} else {
			touched = append([]uint64(nil), l.touched...)
		}
		if len(ops) == 0 { // all cancelled
			l.committed = lastSeq
			if l.j != nil {
				l.j.write(jline{C: lastSeq})
			}
			c.closeThrough(l, lastSeq)
			l.cond.Broadcast()
			l.mu.Unlock()
			continue
		}
		id := c.newOpenID(l, lastSeq)
		if l.j != nil {
			l.j.write(jline{Send: &jsend{ID: id, A: from, B: lastSeq}})
		}
		l.inflight, l.inflightSeq = ops, seqs
		l.cond.Broadcast() // backpressure waiters
		l.mu.Unlock()
		// chunks first, then the batch that names them. uploadAsync retries
		// until it succeeds or the client stops; stopped, the chunks are not
		// on metad, so the batch must not go either (sent on the closing
		// connection, metad could commit a publish without its content, and
		// with it the create the publish makes atomic): the journal keeps it
		// for the next start, which reports what cannot be replayed.
		//
		// Unless metad waits for them (ChunkWait): then the batch names
		// every chunk the uploads PUT (Needs) and goes now; metad commits
		// it only once those PUTs are stored. sendBatch waits for the
		// uploads before anything but a plain success (a resend, a split,
		// an op sent alone in shared mode, which names no chunks).
		l.upsOpen = nil
		if len(ups) > 0 && allNamed && len(needs) > 0 && c.k.chunkWait.Load() {
			l.upsOpen, l.needs = ups, needs
			c.stats.needBatches.Add(1)
		} else {
			l.needs = nil
			var upErr error
			tu := track("c:up_wait")
			for _, ch := range ups {
				if err := <-ch; err != nil && upErr == nil {
					upErr = err
				}
			}
			tu.done()
			if upErr != nil {
				return syscall.EIO
			}
		}
		errno := c.sendBatch(l, id, ops, seqs, touched, from, lastSeq)
		l.upsOpen, l.needs = nil, nil
		if errno != 0 {
			return errno
		}
	}
}

// sendBatch commits one batch (ops = journal range (from, to]). It retries
// transport and KV failures with the same request id (metad's idempotency
// record answers a resend of a batch that already committed); ESTALE (lease
// broken) or a failing op reports the batch and the rest of the queue lost.
func (c *Client) sendBatch(l *lease, id uint64, ops []wire2.Req, seqs, touched []uint64, from, to uint64) syscall.Errno {
	d := c.dl
	for try := 0; ; try++ {
		d.bmu.Lock()
		d.bseq++
		bs := d.bseq
		d.inflight[bs] = true
		d.bmu.Unlock()
		t0 := time.Now()
		r, errno := c.callLD(wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: id}, Lease: l.dir, Gen: l.gen, Ops: ops, Needs: l.needs}, time.Time{})
		d.bmu.Lock()
		delete(d.inflight, bs)
		if errno == 0 && r.Stamp != "" {
			d.bstamps[r.Stamp] = struct{}{}
		}
		d.bcond.Broadcast()
		d.bmu.Unlock()
		if errno == 0 {
			c.stats.batches.Add(1)
			c.stats.batchLat.add(time.Since(t0))
			l.mu.Lock()
			l.lastStamp = r.Stamp
			if to > l.committed {
				l.committed = to
			}
			l.inflight, l.inflightSeq = nil, nil
			if r.Expires > 0 && t0.After(l.renewedAt) {
				l.renewedAt = t0 // the batch renewed the lease
			}
			if l.j != nil {
				l.j.write(jline{C: to})
				if len(l.ops) == 0 && l.committed == l.jseq {
					l.j.reset()
				}
			}
			c.closeThrough(l, to)
			pl := l.pendingLoss
			l.cond.Broadcast()
			l.mu.Unlock()
			if h := c.testAfterBatch.Load(); h != nil {
				(*h)(ops)
			}
			if pl != "" {
				c.leaseLost(l, pl, true)
				return syscall.EIO
			}
			return 0
		}
		if errno == errStopped {
			return syscall.EIO // the journal keeps the batch for the next start
		}
		// not committed (or not known to be): the uploads its Needs name
		// are done before anything else is tried (flush)
		if e := c.waitOpenUploads(l); e != 0 {
			return e
		}
		if errno == syscall.EIO && len(ops) > 1 && r != nil && tooBig(r.Detail) {
			// all-or-nothing and nothing committed: split and send in order
			c.stats.batchSplits.Add(1)
			h := atomicSplit(ops, len(ops)/2)
			mid := seqs[h-1]
			id1, id2 := c.newOpenID(l, mid), c.newOpenID(l, to)
			l.mu.Lock()
			if l.j != nil {
				l.j.write(jline{Send: &jsend{ID: id1, A: from, B: mid}})
				l.j.write(jline{Send: &jsend{ID: id2, A: mid, B: to}})
			}
			l.mu.Unlock()
			if e := c.sendBatch(l, id1, ops[:h], seqs[:h], nil, from, mid); e != 0 {
				return e
			}
			return c.sendBatch(l, id2, ops[h:], seqs[h:], touched, mid, to)
		}
		lostWhy := ""
		switch {
		case errno == errnoGone && c.isGone():
			lostWhy = "volume deleted: metad dropped the volume before this batch committed"
		case errno == syscall.ESTALE:
			lostWhy = "lease broken: another client changed the subtree (or leased over it) after this client's lease expired; server state wins"
		case r != nil && strings.HasPrefix(r.Detail, "batch op "):
			lostWhy = fmt.Sprintf("batch rejected by metad: errno %d %s", errno, r.Detail)
		case r != nil && r.Errno == wire2.EINVAL:
			lostWhy = fmt.Sprintf("batch rejected by metad: errno %d %s", errno, r.Detail)
		}
		if errno != syscall.ESTALE && r != nil && r.FailOutside && r.FailAt >= 0 && r.FailAt < len(ops) {
			// op FailAt is valid, only not under this lease (an inode whose
			// stored parent is outside the subtree: a hard link). Nothing
			// committed: send the ops before it as a batch, it alone as a
			// shared-mode request, then the rest as a batch: same order,
			// nothing dropped.
			return c.sendAround(l, id, ops, seqs, touched, from, to, r.FailAt)
		}
		if lostWhy != "" && errno != syscall.ESTALE && r != nil && strings.HasPrefix(r.Detail, "batch op ") && r.FailAt >= 0 && r.FailAt < len(ops) {
			// metad refused op FailAt itself and, the batch being atomic,
			// committed none: drop only that op and the ops that build on
			// it; everything else commits, in order, under the lease.
			return c.dropAround(l, id, ops, seqs, touched, from, to, r.FailAt, errno, lostWhy)
		}
		if lostWhy != "" {
			c.stats.batchFails.Add(1)
			c.leaseLost(l, lostWhy, true)
			return errno
		}
		// transient (KV trouble, request deadline): same id again
		back := time.Duration(1<<min(try, 4)) * 100 * time.Millisecond
		c.logf("lease dir=%d gen=%d: batch of %d ops: errno %d %s; retrying in %v", l.dir, l.gen, len(ops), errno, detail(respOf(r)), back)
		select {
		case <-c.stop:
			return syscall.EIO
		case <-time.After(back):
		}
	}
}

// waitOpenUploads waits for the uploads the batch in flight named in its
// Needs instead of waiting for them (flush). EIO: one failed (the client
// is stopping: the journal keeps the batch).
func (c *Client) waitOpenUploads(l *lease) syscall.Errno {
	ups := l.upsOpen
	l.upsOpen = nil
	var upErr error
	for _, ch := range ups {
		if err := <-ch; err != nil && upErr == nil {
			upErr = err
		}
	}
	if upErr != nil {
		return syscall.EIO
	}
	return 0
}

// stillHeld asks metad whether l is held: nil if it has been since its grant,
// errStopped if there is no answer.
func (c *Client) stillHeld(l *lease) error {
	t0 := time.Now()
	c.renewOnce([]*lease{l}, c.cfg.ReqTimeout)
	l.mu.Lock()
	defer l.mu.Unlock()
	switch {
	case l.lost || l.pendingLoss != "":
		return syscall.ESTALE
	case l.renewedAt.Before(t0):
		return errStopped
	}
	return nil
}

// sendAround commits ops[:k] as a batch under id, ops[k] in shared mode,
// and ops[k+1:] as a new batch, in that order (see sendBatch).
func (c *Client) sendAround(l *lease, id uint64, ops []wire2.Req, seqs, touched []uint64, from, to uint64, k int) syscall.Errno {
	c.stats.batchSplits.Add(1)
	at := from
	if k > 0 {
		at = seqs[k-1]
		l.mu.Lock()
		if l.j != nil {
			l.j.write(jline{Send: &jsend{ID: id, A: from, B: at}})
			l.j.write(jline{Send: &jsend{ID: 0, A: at, B: to}})
		}
		l.mu.Unlock()
		if e := c.sendBatch(l, id, ops[:k], seqs[:k], nil, from, at); e != 0 {
			return e
		}
		c.stats.salvaged.Add(int64(k))
		if testSalvageStop.Load() {
			return syscall.EIO // tests: the process dies here (the journal stays)
		}
	}
	op := ops[k]
	op.ID, op.DataLen = c.newOpenID(l, 0), 0 // one id for every resend (metad's op record answers a copy that committed)
	// ordered by metad after every batch of the session in flight (no SO):
	// the op is outside l because its inode's parent at metad is elsewhere
	// (a hard link, a stale link count), possibly under another lease of
	// ours with a batch in flight, which shared() does not see from here
	c.metadOrdered.Store(op.ID, struct{}{})
	defer c.metadOrdered.Delete(op.ID)
	op.First = c.knownHead()
	var r *wire2.Resp
	var errno syscall.Errno
	for try := 0; ; try++ {
		r, errno = c.call(op)
		op.Since = op.First
		if forgot(r) {
			// The records of a lease holder are kept (metad TrimOps): if l has been
			// ours all the time, there never was one, and the op was not applied.
			switch c.stillHeld(l) {
			case nil:
				op.First, op.Since = c.knownHead(), ""
				continue
			case errStopped:
				r = nil // not known: asked again below
			}
		}
		if !(errno == syscall.ETIMEDOUT || errno == syscall.EBUSY || (errno != 0 && r == nil)) {
			break
		}
		// transient (metad away, a foreign lease on the inode's parent
		// slow to recall): never a reason to drop the op
		back := time.Duration(1<<min(try, 4)) * 100 * time.Millisecond
		c.logf("lease dir=%d gen=%d: shared %s ino=%d: errno %d; retrying in %v", l.dir, l.gen, op.Op, op.Ino, errno, back)
		select {
		case <-c.stop:
			return syscall.EIO // the journal keeps it for the next start
		case <-time.After(back):
		}
	}
	c.closeID(op.ID) // answered: never sent again (a replay sends it under a new id)
	if errno != 0 && !(op.Op == wire2.OLink && errno == syscall.EEXIST && r != nil && r.Inode != nil && r.Inode.Ino == op.Ino) {
		// a real failure of the op itself, not of where it was sent
		c.stats.batchFails.Add(1)
		l.mu.Lock()
		l.inflight, l.inflightSeq = ops[k:], seqs[k:]
		l.mu.Unlock()
		c.leaseLost(l, fmt.Sprintf("op %s ino=%d outside the lease failed in shared mode too: errno %d %s", op.Op, op.Ino, errno, detail(r)), true)
		return errno
	}
	c.stats.sharedOutside.Add(1)
	if r != nil && r.Stamp != "" {
		c.settle(r.Stamp)
	}
	at = seqs[k]
	l.mu.Lock()
	if at > l.committed {
		l.committed = at
	}
	if l.j != nil {
		l.j.write(jline{C: at})
	}
	c.closeThrough(l, at)
	l.mu.Unlock()
	if k+1 == len(ops) {
		l.mu.Lock()
		l.inflight, l.inflightSeq = nil, nil
		if l.j != nil && len(l.ops) == 0 && l.committed == l.jseq {
			l.j.reset()
		}
		pl := l.pendingLoss
		l.cond.Broadcast()
		l.mu.Unlock()
		if pl != "" {
			c.leaseLost(l, pl, true)
			return syscall.EIO
		}
		return 0
	}
	id2 := c.newOpenID(l, to)
	l.mu.Lock()
	if l.j != nil {
		l.j.write(jline{Send: &jsend{ID: id2, A: at, B: to}})
	}
	l.mu.Unlock()
	return c.sendBatch(l, id2, ops[k+1:], seqs[k+1:], touched, at, to)
}

// opInos: the inodes an op acts on or names as a parent, and the one it creates.
func opInos(op *wire2.Req) (uses []uint64, creates uint64) {
	for _, x := range []uint64{op.Ino, op.Parent, op.Parent2} {
		if x != 0 {
			uses = append(uses, x)
		}
	}
	return uses, op.NewIno
}

// staleTarget: metad refused op because the inode it changes is gone (the
// kernel flushing the times of a file another op of this queue unlinked):
// the op and the ops on that inode have nothing left to change.
func staleTarget(op *wire2.Req, errno syscall.Errno) bool {
	if errno != syscall.ENOENT || op.Ino == 0 {
		return false
	}
	switch op.Op {
	case wire2.OSetattr, wire2.OPublish, wire2.OSetxattr, wire2.ORemovexattr, wire2.OAppend:
		return true
	}
	return false
}

// dropDeps follows the ops that build on refused ones: an op naming an
// inode a refused op would have created (or, for a stale target or a link,
// the inode it changes), or one such an op creates.
type dropDeps struct {
	dep map[uint64]uint64 // inode → journal seq of the refused op it goes with
}

// seed: op (journal seq) was refused (stale: its inode is gone, staleTarget).
func (d *dropDeps) seed(op *wire2.Req, seq uint64, stale bool) {
	if d.dep == nil {
		d.dep = map[uint64]uint64{}
	}
	if _, cr := opInos(op); cr != 0 {
		d.dep[cr] = seq
	}
	if op.Ino != 0 && (stale || op.Op == wire2.OLink) {
		d.dep[op.Ino] = seq
	}
}

// buildsOn: op builds on the refused op with journal seq root (and what it
// creates does too).
func (d *dropDeps) buildsOn(op *wire2.Req) (root uint64, hit bool) {
	if len(d.dep) == 0 {
		return 0, false
	}
	u, cr := opInos(op)
	for _, x := range u {
		if r, ok := d.dep[x]; ok && !hit {
			root, hit = r, true
		}
	}
	if hit && cr != 0 {
		d.dep[cr] = root
	}
	return root, hit
}

func (d *dropDeps) builds(op *wire2.Req) bool {
	_, hit := d.buildsOn(op)
	return hit
}

// dropAround handles a batch metad refused at op k (nothing committed): the
// ops before k commit as a batch under id; op k and every later op (sent in
// this batch or still queued) that builds on it, i.e. names an inode op k
// would have created or changed, or one such an op creates, are dropped and
// reported one by one; the rest goes on as a new batch. The caches of the
// dirs and inodes those ops touched are dropped and read again from metad.
func (c *Client) dropAround(l *lease, id uint64, ops []wire2.Req, seqs, touched []uint64, from, to uint64, k int, errno syscall.Errno, why string) syscall.Errno {
	at := from
	if k > 0 {
		at = seqs[k-1]
		l.mu.Lock()
		if l.j != nil {
			// the prefix keeps the id; the rest is in no sent batch until
			// it is sent below (id 0: a replay sends it as its own batch)
			l.j.write(jline{Send: &jsend{ID: id, A: from, B: at}})
			l.j.write(jline{Send: &jsend{ID: 0, A: at, B: to}})
		}
		l.mu.Unlock()
		if e := c.sendBatch(l, id, ops[:k], seqs[:k], nil, from, at); e != 0 {
			return e
		}
		c.stats.salvaged.Add(int64(k))
		if testSalvageStop.Load() {
			return syscall.EIO // tests: the process dies here (the journal stays)
		}
	}
	stale := staleTarget(&ops[k], errno)
	var deps dropDeps
	deps.seed(&ops[k], seqs[k], stale)
	builds := deps.builds
	var dropped []lostEntry
	dropped = append(dropped, lostEntry{seqs[k], ops[k]})
	var rest []wire2.Req
	var restSeqs []uint64
	for i := k + 1; i < len(ops); i++ {
		if builds(&ops[i]) {
			dropped = append(dropped, lostEntry{seqs[i], ops[i]})
			continue
		}
		rest = append(rest, ops[i])
		restSeqs = append(restSeqs, seqs[i])
	}
	l.mu.Lock()
	for i := range l.ops { // queued after this batch
		if l.ops[i].Op != "" && builds(&l.ops[i]) {
			dropped = append(dropped, lostEntry{l.seqs[i], l.ops[i]})
			l.bytes -= len(l.ops[i].Data)
			l.ops[i] = wire2.Req{} // tombstone, skipped by flush
		}
	}
	var xs []uint64
	for _, e := range dropped {
		xs = append(xs, e.seq)
	}
	if l.j != nil {
		l.j.write(jline{X: xs})
	}
	dirs := map[uint64]bool{}
	inos := map[uint64]bool{}
	for _, e := range dropped {
		u, cr := opInos(&e.op)
		for _, x := range u {
			inos[x] = true
		}
		if cr != 0 {
			inos[cr] = true
		}
		for _, d := range []uint64{e.op.Parent, e.op.Parent2} {
			if d != 0 {
				dirs[d] = true
				delete(l.loaded, d) // read again (after the queue commits) before the lease answers for it
			}
		}
	}
	l.mu.Unlock()
	if stale {
		c.stats.droppedStale.Add(int64(len(dropped)))
		for _, e := range dropped {
			c.logf("lease dir=%d gen=%d: dropped %s ino=%d (parent %d name %q): its inode is gone (metad: %s)", l.dir, l.gen, e.op.Op, e.op.Ino, e.op.Parent, e.op.Name, why)
		}
	} else {
		c.stats.batchFails.Add(1)
		c.reportLoss(l.dir, l.gen, dropped, why+" (only this op and the ops building on it; the rest of the queue committed)")
	}
	c.mu.Lock()
	for x := range inos {
		if dirs[x] {
			continue
		}
		delete(c.inodes, x)
	}
	for d := range dirs {
		delete(c.dirs, d)
		delete(c.inodes, d)
	}
	c.mu.Unlock()
	for d := range dirs {
		c.dirChanged(d)
		c.notif.allEntries(d)
		c.notif.content(d)
	}
	for x := range inos {
		c.notif.attrs(x)
	}
	if len(rest) == 0 {
		l.mu.Lock()
		if to > l.committed {
			l.committed = to
		}
		if l.j != nil {
			l.j.write(jline{C: to})
			if len(l.ops) == 0 && l.committed == l.jseq {
				l.j.reset()
			}
		}
		c.closeThrough(l, to)
		l.inflight, l.inflightSeq = nil, nil
		pl := l.pendingLoss
		l.cond.Broadcast()
		l.mu.Unlock()
		if pl != "" {
			c.leaseLost(l, pl, true)
			return syscall.EIO
		}
		return 0
	}
	id2 := c.newOpenID(l, to)
	l.mu.Lock()
	if l.j != nil {
		l.j.write(jline{Send: &jsend{ID: id2, A: seqs[k], B: to}})
	}
	l.mu.Unlock()
	return c.sendBatch(l, id2, rest, restSeqs, touched, seqs[k], to)
}

// atomicSplit moves the split point h of a batch so that no file's create
// lands in the first half while its first publish lands in the second.
func atomicSplit(ops []wire2.Req, h int) int {
	created := map[uint64]int{} // created in ops[:h], not yet published there
	for i := 0; i < h; i++ {
		switch ops[i].Op {
		case wire2.OCreate:
			created[ops[i].NewIno] = i
		case wire2.OPublish:
			delete(created, ops[i].Ino)
		}
	}
	cut := h
	for i := h; i < len(ops) && len(created) > 0; i++ {
		if ops[i].Op == wire2.OPublish {
			if j, ok := created[ops[i].Ino]; ok {
				cut = min(cut, j)
				delete(created, ops[i].Ino)
			}
		}
	}
	if cut == 0 { // the first op itself: nothing to keep together with
		return h
	}
	return cut
}

// testSalvageStop: tests only: stop right after a rejected batch's prefix
// committed, before the rest is reported (a crash at that point).
var testSalvageStop atomic.Bool

func tooBig(detail string) bool {
	return strings.Contains(detail, "2101") || strings.Contains(detail, "byte limit") ||
		strings.Contains(detail, "2103") || strings.Contains(detail, "too large")
}

// release: stop local apply, flush everything, unlease, back to shared mode.
// If the flush cannot finish by the deadline (metad unreachable) the lease
// stays registered (inactive: new ops in the subtree wait for it in shared
// mode) and a background flush finishes the release later; on exit the
// journal stays for replay on the next start.
func (c *Client) release(l *lease, why string, deadline time.Time) syscall.Errno {
	l.mu.Lock()
	if l.finished || l.lost {
		l.mu.Unlock()
		return 0
	}
	l.mu.Unlock()
	// the locks served under it move to metad while it is still active:
	// what was written under them goes in its queue (dlocks.go)
	c.endDeleg(l, false, why == "recall")
	l.mu.Lock()
	if l.finished || l.lost {
		l.mu.Unlock()
		return 0
	}
	first := l.active
	l.active = false
	if first {
		l.subRecalled()
	}
	l.cond.Broadcast()
	l.mu.Unlock()
	errno := c.syncLeaseBy(l, deadline, false)
	if errno == syscall.ETIMEDOUT {
		if first {
			c.logf("lease dir=%d gen=%d (%s): flush not done by the deadline; finishing in the background", l.dir, l.gen, why)
			go func() {
				if c.syncLease(l, time.Time{}) == 0 {
					c.finishRelease(l, why)
				}
			}()
		}
		return errno
	}
	if errno != 0 {
		return errno // lost: leaseLost cleaned up
	}
	c.finishRelease(l, why)
	return 0
}

func (c *Client) finishRelease(l *lease, why string) {
	l.mu.Lock()
	if l.finished || l.lost {
		l.mu.Unlock()
		return
	}
	// A guest's relay may still answer lookups from the lease (sublease.go):
	// metad must not hand the subtree on before it has stopped.
	l.subleaseWait()
	if l.finished || l.lost {
		l.mu.Unlock()
		return
	}
	l.finished = true
	st := l.lastStamp
	loaded := make(map[uint64]bool, len(l.loaded))
	for d := range l.loaded {
		loaded[d] = true
	}
	l.cond.Broadcast()
	l.mu.Unlock()
	defer c.invalidateLoaded(l, loaded)
	c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: l.dir}, Gen: l.gen})
	if st != "" {
		c.settle(st) // our batches' events are behind us before shared mode
	}
	if l.trash != 0 {
		c.retireTrash(l) // metad reclaims the global trash
	}
	c.dl.lmu.Lock()
	if c.dl.leases[l.dir] == l {
		delete(c.dl.leases, l.dir)
	}
	c.dl.lmu.Unlock()
	select {
	case <-l.done:
	default:
		close(l.done)
	}
	l.mu.Lock()
	if l.j != nil {
		l.j.close(true)
		l.j = nil
	}
	l.mu.Unlock()
	c.closeLease(l)
	c.stats.releases.Add(1)
	c.logf("lease released dir=%d gen=%d (%s)", l.dir, l.gen, why)
}

func (c *Client) onRecall(rc wire2.Recall) {
	c.stats.recalls.Add(1)
	t0 := time.Now()
	defer func() { c.stats.recallLat.add(time.Since(t0)) }()
	d := c.dl
	d.lmu.Lock()
	d.hot[rc.Ino] = time.Now().Add(30 * time.Second) // someone else works here
	l := d.leases[rc.Ino]
	if l == nil || (rc.Gen != 0 && l.gen != rc.Gen) {
		if d.pending[rc.Ino] != nil {
			d.recalled[rc.Ino] = true // the grant in flight must not activate
		}
		d.lmu.Unlock()
		c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: rc.Ino}, Gen: rc.Gen})
		return
	}
	d.lmu.Unlock()
	c.release(l, "recall", time.Now().Add(l.ttl))
}

// flushCovering waits until the leases covering any of dirs have committed
// what they queued (before a shared op that depends on their subtree).
func (c *Client) flushCovering(deadline time.Time, dirs ...uint64) syscall.Errno {
	var ls []*lease
	seen := map[*lease]bool{}
	for _, d := range dirs {
		if d == 0 {
			continue
		}
		if l := c.leaseFor(d); l != nil && !seen[l] {
			seen[l] = true
			ls = append(ls, l)
		}
	}
	if len(ls) == 1 {
		if errno := c.syncLease(ls[0], deadline); errno == syscall.ETIMEDOUT {
			return errno
		}
		return 0
	}
	// several leases: their flushes run at once, the wait is the slowest
	var timedOut atomic.Bool
	var wg sync.WaitGroup
	for _, l := range ls {
		wg.Add(1)
		go func(l *lease) {
			defer wg.Done()
			if c.syncLease(l, deadline) == syscall.ETIMEDOUT {
				timedOut.Store(true)
			}
		}(l)
	}
	wg.Wait()
	if timedOut.Load() {
		return syscall.ETIMEDOUT
	}
	return 0
}

// leaseRootsIn: the dirs of this client's leases whose parent is dir.
func (c *Client) leaseRootsIn(dir uint64) []uint64 {
	c.dl.lmu.RLock()
	defer c.dl.lmu.RUnlock()
	var out []uint64
	for d := range c.dl.leases {
		if c.dl.parent[d] == dir {
			out = append(out, d)
		}
	}
	return out
}

func (c *Client) allLeases() []*lease {
	c.dl.lmu.Lock()
	defer c.dl.lmu.Unlock()
	ls := make([]*lease, 0, len(c.dl.leases))
	for _, l := range c.dl.leases {
		ls = append(ls, l)
	}
	return ls
}

func (c *Client) releaseAll(why string, deadline time.Time) {
	var wg sync.WaitGroup
	for _, l := range c.allLeases() {
		wg.Add(1)
		go func(l *lease) { defer wg.Done(); c.release(l, why, deadline) }(l)
	}
	wg.Wait()
}

// renewer: one ORenew for all leases (and locks) every 2 s (every 0.5 s
// while one is fenced), never blocking the self-fence bookkeeping; journal
// syncs every JournalSync.
//
// A slow store must not look like a lost lease. A renew waits for its
// answer up to a TTL (a late answer still proves the lease to its send
// time + TTL; with the old TTL/4 deadline every renew metad committed in
// more than 2.5 s was thrown away and the leases fenced although metad had
// renewed them). While renews are unanswered the next one is spaced out
// (doubling per renew in flight, at most renewMaxOut in flight, ±10%
// jitter) so a stalled store is not flooded by every client at once.
func (c *Client) renewer() {
	t := time.NewTicker(250 * time.Millisecond)
	defer t.Stop()
	var last, lastSync, lastFenceLog time.Time
	for {
		select {
		case <-c.stop:
			return
		case <-c.gone.ch:
			return // the volume was deleted: nothing to renew (gone.go)
		case <-t.C:
		}
		ls := c.allLeases()
		fenced := false
		var newly []uint64
		var oldest time.Duration
		for _, l := range ls {
			l.mu.Lock()
			f := l.active && !l.lost && !c.testNoFence && !l.usable()
			if f && !l.fenceLogged {
				newly = append(newly, l.dir)
				oldest = max(oldest, time.Since(l.renewedAt))
			}
			l.fenceLogged = f
			fenced = fenced || f
			l.mu.Unlock()
		}
		if len(newly) > 0 {
			// one line per tick, not one per lease (a store stall fences
			// every lease of the mount within the same tick)
			c.stats.leaseFences.Add(int64(len(newly)))
			if time.Since(lastFenceLog) >= time.Second {
				lastFenceLog = time.Now()
				c.logf("leases self-fenced: %d (dirs %s), no renew confirmed for %v (renews in flight %d, metad answering %v, fences so far %d): new ops in them go to metad in shared mode",
					len(newly), dirList(newly), oldest.Round(time.Millisecond), c.renewOut.Load(), c.k.alive(), c.stats.leaseFences.Load())
			}
		}
		if time.Since(lastSync) >= c.cfg.JournalSync {
			lastSync = time.Now()
			for _, l := range ls {
				l.syncJournal()
			}
		}
		for _, l := range ls {
			c.maybeRotateTrash(l)
		}
		every, minTTL := 2*time.Second, leaseTTL
		for _, l := range ls {
			minTTL = min(minTTL, l.ttl)
		}
		if lt := time.Duration(c.lockTTL.Load()); lt > 0 && c.locksHeld() > 0 {
			minTTL = min(minTTL, lt) // locks expire with metad's lease TTL too
		}
		every = min(every, minTTL/5)
		if fenced {
			every = min(500*time.Millisecond, minTTL/8)
		}
		out := c.renewOut.Load()
		if out >= renewMaxOut {
			continue // metad has not answered the ones in flight yet
		}
		every <<= out // back off while renews are unanswered
		every = time.Duration(float64(every) * (0.9 + 0.2*rand.Float64()))
		if (len(ls) == 0 && c.locksHeld() == 0) || c.testNoRenew || time.Since(last) < every {
			continue
		}
		last = time.Now()
		c.renewOut.Add(1)
		go func() {
			defer c.renewOut.Add(-1)
			c.renewOnce(ls, minTTL)
		}()
	}
}

// renewMaxOut: renew requests in flight at once (a late answer of an
// earlier one still counts; a newer one may be answered first).
const renewMaxOut = 2

// renewSlowAfter: a renew answered later than this is counted and logged.
const renewSlowAfter = 2 * time.Second

func dirList(ds []uint64) string {
	var b strings.Builder
	for i, d := range ds {
		if i == 8 {
			fmt.Fprintf(&b, " +%d", len(ds)-i)
			break
		}
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprint(&b, d)
	}
	return b.String()
}

// syncJournal fsyncs the lease journal if it was written since the last
// sync. Once a sync failed, this and every later call return that error
// (journal.syncErr) and the journal no longer bounds the host-crash window.
func (l *lease) syncJournal() error {
	l.mu.Lock()
	j := l.j
	if j == nil {
		l.mu.Unlock()
		return nil
	}
	due, err := j.takeSync()
	l.mu.Unlock()
	if !due {
		return err
	}
	serr := j.doSync()
	l.mu.Lock()
	first := serr != nil && j.syncErr == nil
	err = j.syncDone(serr)
	l.mu.Unlock()
	if first {
		l.c.logf("lease dir=%d gen=%d: journal fsync failed: %v (journal no longer durable against a host crash)", l.dir, l.gen, serr)
	}
	return err
}

func (c *Client) renewOnce(ls []*lease, timeout time.Duration) {
	seq0 := c.lockSeq() // before t0: a lock noted after it may be newer than the renew
	t0 := time.Now()
	r, errno := c.callLD(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew, Done: c.doneBelow()}, LockReport: true}, t0.Add(timeout))
	took := time.Since(t0)
	if errno != 0 {
		c.stats.renewFails.Add(1)
		c.vlogf("renew: %v after %v", errno, took.Round(time.Millisecond))
		return
	}
	c.locksRenewed(seq0, t0, r) // which locks it renewed (locks.go)
	if us := took.Microseconds(); us > c.stats.renewMaxUs.Load() {
		c.stats.renewMaxUs.Store(us) // (racy max: a statistic)
	}
	if took > renewSlowAfter {
		c.stats.renewSlow.Add(1)
		if took > timeout/4 {
			c.stats.renewLate.Add(1)
		}
		c.logf("renew answered after %v (slow store at metad; slow renews so far %d)", took.Round(time.Millisecond), c.stats.renewSlow.Load())
	}
	got := map[uint64]wire2.LeaseInfo{}
	for _, li := range r.Leases {
		got[li.Ino] = li
	}
	var back []uint64
	var gap time.Duration
	for _, l := range ls {
		li, ok := got[l.dir]
		if !ok || li.Gen != l.gen || li.Lost {
			l.mu.Lock()
			idle := l.finished || (!l.active && len(l.ops) == 0 && l.inflight == nil)
			l.mu.Unlock()
			if !idle {
				c.leaseLost(l, "lease broken: another client changed the subtree (or leased over it) after this client's lease expired; server state wins", false)
			}
			continue
		}
		l.mu.Lock()
		if t0.After(l.renewedAt) {
			if l.fenceLogged || li.Reclaimed {
				back = append(back, l.dir)
				gap = max(gap, time.Since(l.renewedAt))
			}
			l.renewedAt = t0
		}
		if li.Reclaimed {
			c.stats.reclaims.Add(1)
		}
		l.cond.Broadcast()
		l.mu.Unlock()
		l.kickFlush()
	}
	if len(back) > 0 {
		c.logf("leases back after a self-fence: %d (dirs %s), renewed after %v without one (reclaimed so far %d)", len(back), dirList(back), gap.Round(time.Millisecond), c.stats.reclaims.Load())
	}
}

// ownBatchSkip: an own event that came from one of our lease batches was
// applied locally already (and may be superseded by newer local ops): skip
// it. A server that marks batch events (HelloOK.BatchMark) says so in the
// event itself; otherwise ownBatchEvent matches it against the committed
// batch stamps.
func (c *Client) ownBatchSkip(e *wire2.Event) bool {
	if c.k.batchMark.Load() {
		return e.Batch
	}
	return c.ownBatchEvent(e.Stamp)
}

// ownBatchEvent: an own event that came from one of our batches (already
// applied locally, possibly superseded by newer local ops) → skip it. Waits
// for in-flight batch responses so the decision never races the response:
// with a lease batch of one of 100 leases nearly always in flight, the
// applier waited about one batch round trip per own event, so a host
// client's stream fell seconds behind (every read then went to metad).
// Only for a server that does not mark batch events.
func (c *Client) ownBatchEvent(stamp string) bool {
	d := c.dl
	d.bmu.Lock()
	defer d.bmu.Unlock()
	snap := make([]uint64, 0, len(d.inflight))
	for s := range d.inflight {
		snap = append(snap, s)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		still := false
		for _, s := range snap {
			if d.inflight[s] {
				still = true
			}
		}
		if !still || time.Now().After(deadline) {
			break
		}
		t := time.AfterFunc(10*time.Millisecond, func() { d.bmu.Lock(); d.bcond.Broadcast(); d.bmu.Unlock() })
		d.bcond.Wait()
		t.Stop()
	}
	_, ok := d.bstamps[stamp]
	if len(d.bstamps) > 4096 {
		cur := c.appliedStampNow()
		for s := range d.bstamps {
			if s < cur {
				delete(d.bstamps, s)
			}
		}
	}
	return ok
}

func (c *Client) appliedStampNow() string {
	c.smu.Lock()
	defer c.smu.Unlock()
	return c.appliedStamp
}

var _ = os.Remove
