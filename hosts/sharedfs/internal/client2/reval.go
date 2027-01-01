package client2

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Retry-scoped revalidation of a FUSE open.
//
// A FUSE OPEN carries no name: the kernel sends LOOKUP (or uses a cached
// dentry) and then OPEN on the node, and the OPEN checks freshness with a
// getattr. If the file was replaced by rename between the two, that getattr
// finds the inode gone and the OPEN answers ESTALE; the kernel then repeats
// the path walk once inside the same open(2): LOOKUP (revalidating) and OPEN
// again, from the same calling thread. The repeated OPEN can meet the same
// race. So for exactly that retry:
//
//   - arm: we answer ESTALE to an OPEN of node N (name m in directory P) on
//     behalf of thread T (the FUSE header's pid, a thread id): T is armed for
//     (P, m);
//   - record: T's next LOOKUP of (P, m) is answered by metad (one read
//     transaction: the dentry and the inode's attrs, stamped At), and that
//     reply's record is kept for T. The retry walks the whole path again
//     with revalidation, so before it T sends LOOKUPs of the path's other
//     components and GETATTRs of directories: those keep the armed state
//     only if they name a directory (observed sequence on Linux 6.x: OPEN
//     -> ESTALE, LOOKUP of each directory component, LOOKUP of (P, m),
//     sometimes GETATTR or ACCESS of it or, with O_CREAT, of P, OPEN);
//   - use: T's next request is an OPEN of the node that LOOKUP returned (a
//     GETATTR of that node may come first; it leaves the record in place):
//     the OPEN takes the record's binding of the name to that inode, and
//     runs its close-to-open getattr on that inode (fs.go revalCheck). If
//     the inode is gone by then, the handle opens the record's version
//     (open-unlinked semantics).
//
// The record alone is not a close-to-open check: that LOOKUP is a plain
// metad read, not fenced by another mount's lease, so a close that mount
// acknowledged under its lease (its batch not committed yet) is missing
// from it. The getattr with CTO recalls or waits for that lease.
//
// Guards: a request with thread id 0 (a caller in another pid namespace, a
// kernel-originated request) never arms, records or uses; any other request
// from T (any other opcode; a LOOKUP or GETATTR of a non-directory other
// than the ones above; an OPEN of another node) drops T's state; the state
// expires revalBound after this client last answered T (the ESTALE, a
// path component, the record): a thread that died on a signal, a reused
// thread id, a syscall that gave up. A request of the retry that waits at
// metad (a recall, a busy store) does not use up the bound, since the
// kernel sends the next one as soon as it is answered. Without an armed
// state nothing changes: OPEN does its getattr as before.

const revalBound = time.Second

type revalState struct {
	stage   int  // 1: armed for (parent, name); 2: record for ino
	pendDir bool // stage 1: a LOOKUP of another name is in flight (revalPassDir)
	parent  uint64
	name    string
	ino     uint64
	rec     *wire2.Inode
	at      time.Time
}

type revals struct {
	mu sync.Mutex
	m  map[uint32]*revalState
}

// revalTestOps: tests only: the ops seen from an armed thread between the
// ESTALE and the retry's OPEN (to list what the kernel interleaves).
var revalTestOps func(op string)

func callerTID(ctx context.Context) uint32 {
	if ctx == nil {
		return 0
	}
	if cl, ok := fuse.FromContext(ctx); ok {
		return cl.Pid
	}
	return 0
}

func (r *revals) take(t uint32) *revalState {
	s := r.m[t]
	if s != nil && time.Since(s.at) > revalBound {
		delete(r.m, t)
		if h := revalTestOps; h != nil {
			h("drop:expired")
		}
		return nil
	}
	return s
}

// revalArm: we are answering ESTALE to an OPEN of (parent, name) for ctx's thread.
func (c *Client) revalArm(ctx context.Context, parent uint64, name string) {
	t := callerTID(ctx)
	if h := revalTestOps; h != nil {
		h(fmt.Sprintf("arm(tid0=%v)", t == 0))
	}
	if t == 0 || parent == 0 || name == "" {
		return
	}
	c.rv.mu.Lock()
	if c.rv.m == nil {
		c.rv.m = map[uint32]*revalState{}
	}
	c.rv.m[t] = &revalState{stage: 1, parent: parent, name: name, at: time.Now()}
	c.rv.mu.Unlock()
}

// revalLookup: a LOOKUP of (parent, name): true when it is the armed retry
// (the caller then asks metad and passes the reply to revalRecord).
// Anything else drops the thread's state.
func (c *Client) revalLookup(ctx context.Context, parent uint64, name string) bool {
	t := callerTID(ctx)
	if t == 0 {
		return false
	}
	c.rv.mu.Lock()
	defer c.rv.mu.Unlock()
	s := c.rv.take(t)
	if s == nil {
		return false
	}
	if h := revalTestOps; h != nil {
		h("lookup")
	}
	if s.parent == parent && s.name == name {
		// the retry's LOOKUP of the name, or a repeat of it inside the same
		// walk (the kernel looks the name up again after our invalidation
		// dropped the dentry it just made): metad answers again
		return true
	}
	if s.stage == 1 {
		// the retry revalidates every component of the path: a LOOKUP of
		// another name keeps the state if it names a directory
		// (revalPassDir, after the lookup)
		s.pendDir = true
		return false
	}
	if h := revalTestOps; h != nil {
		h("drop:lookup-other")
	}
	delete(c.rv.m, t)
	return false
}

// revalPassDir: the result of a LOOKUP revalLookup did not take: the armed
// state survives only if that LOOKUP named a directory (a path component).
func (c *Client) revalPassDir(ctx context.Context, in *wire2.Inode) {
	t := callerTID(ctx)
	if t == 0 {
		return
	}
	c.rv.mu.Lock()
	defer c.rv.mu.Unlock()
	s := c.rv.m[t]
	if s == nil || !s.pendDir {
		return
	}
	s.pendDir = false
	if in == nil || in.Type != "d" {
		if h := revalTestOps; h != nil {
			h(fmt.Sprintf("drop:lookup-nondir(nil=%v)", in == nil))
		}
		delete(c.rv.m, t)
		return
	}
	s.at = time.Now() // answered: the bound counts from here
	if h := revalTestOps; h != nil {
		h("lookup-dir")
	}
}

// revalRecord: the armed retry's LOOKUP was answered by metad with rec (nil:
// it was not, drop the state).
func (c *Client) revalRecord(ctx context.Context, rec *wire2.Inode) {
	t := callerTID(ctx)
	c.rv.mu.Lock()
	defer c.rv.mu.Unlock()
	if h := revalTestOps; h != nil {
		h(fmt.Sprintf("record(nil=%v)", rec == nil))
	}
	if rec == nil {
		delete(c.rv.m, t)
		return
	}
	cp := *rec
	s := c.rv.m[t]
	// the bound counts from this answer: the LOOKUP itself may have waited
	// at metad (a recall, a busy store) longer than the bound, and the
	// kernel sends the retry's OPEN right after it; a thread whose
	// request was just answered is alive and inside the same open(2)
	at := time.Now()
	var parent uint64
	var name string
	if s != nil {
		parent, name = s.parent, s.name
	}
	c.rv.m[t] = &revalState{stage: 2, parent: parent, name: name, ino: rec.Ino, rec: &cp, at: at}
}

// revalOpen: an OPEN of ino: the retry's record when this is its OPEN
// (consumed), nil otherwise (state dropped).
func (c *Client) revalOpen(ctx context.Context, ino uint64) *wire2.Inode {
	t := callerTID(ctx)
	if t == 0 {
		return nil
	}
	c.rv.mu.Lock()
	defer c.rv.mu.Unlock()
	s := c.rv.take(t)
	if s == nil {
		if h := revalTestOps; h != nil && len(c.rv.m) > 0 {
			h("open-other-thread")
		}
		return nil
	}
	if h := revalTestOps; h != nil {
		h(fmt.Sprintf("open(stage=%d,same=%v)", s.stage, s.ino == ino))
	}
	delete(c.rv.m, t)
	if s.stage == 2 && s.ino == ino {
		return s.rec
	}
	return nil
}

// revalGetattr: a GETATTR of ino between the retry's LOOKUP and its OPEN
// keeps the record; any other GETATTR drops the state.
func (c *Client) revalGetattr(ctx context.Context, ino uint64) {
	c.revalOther(ctx, "getattr", ino)
}

// revalOther: any request other than the retry's LOOKUP and OPEN (op names
// it for tests); only a GETATTR of the recorded node keeps the state.
func (c *Client) revalOther(ctx context.Context, op string, ino uint64) {
	t := callerTID(ctx)
	if t == 0 {
		return
	}
	c.rv.mu.Lock()
	defer c.rv.mu.Unlock()
	s := c.rv.take(t)
	if s == nil {
		return
	}
	if h := revalTestOps; h != nil {
		h(op)
	}
	if (op == "getattr" || op == "access") && (s.stage == 2 && (s.ino == ino || s.parent == ino) || s.stage == 1 && c.isDirIno(ino)) {
		// the recorded node's GETATTR/ACCESS, or a path component's (the
		// daemon checks permissions with nodefperm), or, after the record,
		// the parent's: an open with O_CREAT checks it may create there
		// (may_o_create) between its LOOKUP and its OPEN
		s.at = time.Now() // answered: the bound counts from here
		return
	}
	if h := revalTestOps; h != nil {
		h(fmt.Sprintf("drop:%s(stage=%d)", op, s.stage))
	}
	delete(c.rv.m, t)
}

func (c *Client) isDirIno(ino uint64) bool {
	if ino == wire2.RootIno {
		return true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	in := c.inodes[ino]
	return in != nil && in.Type == "d"
}
