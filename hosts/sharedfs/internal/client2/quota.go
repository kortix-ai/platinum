package client2

// The volume's byte quota on this mount. Growing a file (a write past its
// end, a truncate or fallocate up) consumes bytes from a budget metad grants
// this client (metad/quota.go, OQuota); a write never asks metad on its own.
// When the budget is spent the write asks for more, and fails ENOSPC only
// when metad has none to give and other mounts hold none unused: the
// volume is full (budget other mounts hold is waited for, consume).
//
//   - A volume without a quota costs one atomic load per growing write: the
//     client stops counting and asks again every quotaProbe, so a quota set
//     on a mounted volume holds on every mount within that (QuotaChanged:
//     at once, for a client in the same process as the setter).
//   - A grant is sized from this mount's recent growth (two renew periods'
//     worth, between minGrant and maxGrant; metad gives more while the
//     volume is far from its quota) and renewed when three quarters are
//     spent, or at a grantRenew tick when it would lapse before the next;
//     a mount idle for a whole tick renews asking for nothing, which hands
//     its unused budget back to the other mounts.
//   - Shrinking a file (truncate down, unlink) gives nothing back to this
//     mount's budget: metad's count drops, and the next grant sees it.
//   - metad unreachable, or too old to know OQuota: writes are not refused
//     (a sandbox's writes never fail because the quota service is away);
//     the growth is counted and reported at the next grant.

import (
	"errors"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var (
	minGrant   int64 = 16 << 20
	maxGrant   int64 = 1 << 30
	grantRenew       = 10 * time.Second
	quotaProbe       = 10 * time.Second
	// quotaWait: the longest a write waits for budget other mounts hold
	// unused to come back (an idle mount hands it back within two ticks,
	// a busy one's grant shrinks to its rate at its next renewal)
	quotaWait = 3 * grantRenew
)

type quota struct {
	off atomic.Bool // the volume has no quota (or it could not be read): nothing counted

	rmu sync.Mutex // one OQuota in flight
	mu  sync.Mutex
	// used: the growth this mount consumed, in total (never lowered once
	// a renewal reported it: consumeUndo);
	// limit: what used may reach under the current grant, until exp
	used, limit int64
	gen         uint64 // +1 each time a renewal reads used (consumeUndo)
	exp         time.Time
	lastUsed    int64       // used at the last grant (growth rate)
	max, vused  int64       // the volume's quota and logical bytes, as of the last grant
	ahead       atomic.Bool // a renewal ahead of need is in flight
	refusals    atomic.Int64
	waits       atomic.Int64  // waits for budget other mounts held (consume)
	every, wait time.Duration // grantRenew and quotaWait as of New
	openGrowth  atomic.Int64  // growth let through with no grant (metad unreachable)
}

// consume takes n bytes of growth from the budget: nil, or ENOSPC.
//
// ENOSPC only when the volume has no room for n: metad's answer gave less
// than n and the budget other clients hold unused (Held) cannot make up the
// rest. A shortfall Held covers is waited out (up to quotaWait): their
// renewals hand idle budget back. A grant another write of this mount took
// first is asked for again.
func (c *Client) consume(n int64) error {
	q := &c.q
	if n <= 0 || q.off.Load() {
		return nil
	}
	if q.take(c, n) {
		return nil
	}
	deadline := time.Now().Add(q.wait)
	back := 20 * time.Millisecond
	for {
		got, granted, held, err := c.renew(n, false)
		if err != nil {
			// metad away: let the write through, counted
			q.mu.Lock()
			q.used += n
			q.mu.Unlock()
			q.openGrowth.Add(n)
			return nil
		}
		if got || q.off.Load() {
			return nil
		}
		if granted < n && granted+held < n || time.Now().After(deadline) {
			q.refusals.Add(1)
			return syscall.ENOSPC
		}
		if granted < n {
			// the room is held by other mounts: wait for it to come back
			q.waits.Add(1)
			time.Sleep(back)
			back = min(2*back, time.Second)
		}
		// else metad gave n, and this mount's other writes spent it
		// before this one could: ask again
	}
}

// consumeUndo is consume, plus undo: give the n bytes back to the budget
// when the growth was not applied after all (a create with its content
// that metad refused: EEXIST). The bytes go back only if no renewal has
// reported the counter since (metad's view of it never goes down); else
// they stay counted, as for any write whose publish fails.
func (c *Client) consumeUndo(n int64) (undo func(), err error) {
	q := &c.q
	q.mu.Lock()
	g0 := q.gen
	q.mu.Unlock()
	counted := n > 0 && !q.off.Load()
	if err := c.consume(n); err != nil {
		return func() {}, err
	}
	return func() {
		if !counted {
			return
		}
		q.mu.Lock()
		if q.gen == g0 && q.used >= n {
			q.used -= n
		}
		q.mu.Unlock()
	}, nil
}

// take consumes n from the current grant if it covers it; at three
// quarters spent the next grant is asked for now, off the write path, so a
// steady writer never waits for one.
func (q *quota) take(c *Client, n int64) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.used+n > q.limit || !time.Now().Before(q.exp) {
		return false
	}
	q.used += n
	if (q.limit-q.used)*4 < q.limit-q.lastUsed && q.ahead.CompareAndSwap(false, true) {
		go func() {
			defer q.ahead.Store(false)
			c.renew(0, false)
		}()
	}
	return true
}

// quotaRenew asks metad for a new grant (the periodic renewal).
func (c *Client) quotaRenew(handBack bool) error {
	_, _, _, err := c.renew(0, handBack)
	return err
}

// renew asks metad for a new grant covering need more bytes, and takes
// them from it at once (got) so no other write of this mount spends them
// first. need 0: a renewal ahead of need or a periodic one; handBack: the
// mount was idle a whole tick, so it asks for nothing and its unused budget
// goes back to the other mounts. granted: the bytes past this mount's
// consumed counter metad's answer gave; held: what other clients hold
// unused (wire2.Quota.Held).
func (c *Client) renew(need int64, handBack bool) (got bool, granted, held int64, err error) {
	q := &c.q
	q.rmu.Lock()
	defer q.rmu.Unlock()
	q.mu.Lock()
	used, rate := q.used, q.used-q.lastUsed
	q.gen++
	if need > 0 && q.used+need <= q.limit && time.Now().Before(q.exp) {
		q.used += need // another write renewed meanwhile
		q.mu.Unlock()
		return true, need, 0, nil
	}
	q.mu.Unlock()
	want := min(max(2*rate, minGrant), maxGrant)
	if need == 0 && (rate == 0 || handBack) {
		want = 0 // idle: hand the unused budget back
	}
	want = max(want, need)
	sent := time.Now()
	r, errno := c.call(wire2.Req{Op: wire2.OQuota, QUsed: used, QWant: want})
	if errno == syscall.EINVAL {
		q.off.Store(true) // a metad without quotas
		return false, 0, 0, nil
	}
	if errno != 0 {
		return false, 0, 0, errors.New("quota: " + errno.Error())
	}
	if r.Quota == nil || (r.Quota.Max <= 0 && !r.Quota.NoRoom) {
		q.off.Store(true)
		q.mu.Lock()
		q.max = 0
		q.mu.Unlock()
		return false, 0, 0, nil
	}
	ttl := time.Duration(r.Quota.TTLMs) * time.Millisecond
	q.mu.Lock()
	q.limit, q.lastUsed = r.Quota.Grant, used
	// the grant runs from metad's commit, after sent: expire it early
	q.exp = sent.Add(ttl - ttl/6)
	q.max, q.vused = r.Quota.Max, r.Quota.Used
	if need > 0 && q.used+need <= q.limit {
		q.used += need
		got = true
	}
	q.mu.Unlock()
	q.off.Store(false)
	return got, r.Quota.Grant - used, r.Quota.Held, nil
}

// quotaLoop: renew the grant while the volume has a quota, probe for one
// while it has none.
func (c *Client) quotaLoop() {
	c.quotaRenew(false)
	last := time.Now()
	t := time.NewTicker(c.q.every)
	defer t.Stop()
	var tickUsed int64
	for {
		select {
		case <-c.stop:
			return
		case <-t.C:
		}
		c.q.mu.Lock()
		idle := c.q.used == tickUsed // nothing consumed since the last tick
		tickUsed = c.q.used
		c.q.mu.Unlock()
		if c.q.off.Load() && time.Since(last) < quotaProbe {
			continue
		}
		if !c.q.off.Load() && !c.q.renewDue(idle) {
			continue
		}
		last = time.Now()
		if err := c.quotaRenew(idle); err != nil {
			c.vlogf("quota renew: %v", err)
		}
	}
}

// renewDue: the periodic renewal is needed at this tick: the grant would
// lapse before the next one, or this mount went idle (nothing consumed
// since the last tick) holding budget it can hand back. A grant that runs
// to the next tick waits for it (or for take's renewal at three quarters
// spent): every renewal is a commit of the volume's grants on metad.
func (q *quota) renewDue(idle bool) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if time.Until(q.exp) <= q.every+q.every/5 {
		return true
	}
	return idle && q.limit > q.used
}

// QuotaChanged: the volume's quota was just set: ask metad now.
func (c *Client) QuotaChanged() {
	if err := c.quotaRenew(false); err != nil {
		c.vlogf("quota renew: %v", err)
	}
}

func (c *Client) quotaStats() map[string]any {
	q := &c.q
	q.mu.Lock()
	defer q.mu.Unlock()
	return map[string]any{"on": !q.off.Load(), "max": q.max, "volume_used": q.vused, "consumed": q.used,
		"limit": q.limit, "refusals": q.refusals.Load(), "waits": q.waits.Load(), "ungranted_growth": q.openGrowth.Load()}
}

// ioErrno: the errno a data-path error answers the application: ENOSPC
// passes through (the quota), anything else is EIO.
func ioErrno(err error) syscall.Errno {
	if errors.Is(err, syscall.ENOSPC) {
		return syscall.ENOSPC
	}
	if errors.Is(err, syscall.EFBIG) || errors.Is(err, syscall.EINVAL) {
		return err.(syscall.Errno)
	}
	return syscall.EIO
}
