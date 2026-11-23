package client2

// The volume's byte quota on this mount. Growing a file (a write past its
// end, a truncate or fallocate up) consumes bytes from a budget metad grants
// this client (metad/quota.go, OQuota); a write never asks metad on its own.
// When the budget is spent the write asks for more, once per grant, and
// fails ENOSPC when metad has none to give: the volume is full.
//
//   - A volume without a quota costs one atomic load per growing write: the
//     client stops counting and asks again every quotaProbe, so a quota set
//     on a mounted volume holds on every mount within that (QuotaChanged:
//     at once, for a client in the same process as the setter).
//   - A grant is sized from this mount's recent growth (two renew periods'
//     worth, between minGrant and maxGrant; metad gives more while the
//     volume is far from its quota) and renewed when three quarters are
//     spent, or at a grantRenew tick when it would lapse before the next;
//     an idle mount renews at the next tick asking for nothing, which hands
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
)

type quota struct {
	off atomic.Bool // the volume has no quota (or it could not be read): nothing counted

	rmu sync.Mutex // one OQuota in flight
	mu  sync.Mutex
	// used: the growth this mount consumed, in total (never lowered);
	// limit: what used may reach under the current grant, until exp
	used, limit int64
	exp         time.Time
	lastUsed    int64       // used at the last grant (growth rate)
	max, vused  int64       // the volume's quota and logical bytes, as of the last grant
	ahead       atomic.Bool // a renewal ahead of need is in flight
	refusals    atomic.Int64
	openGrowth  atomic.Int64 // growth let through with no grant (metad unreachable)
}

// consume takes n bytes of growth from the budget: nil, or ENOSPC.
func (c *Client) consume(n int64) error {
	q := &c.q
	if n <= 0 || q.off.Load() {
		return nil
	}
	take := func() bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		if q.used+n <= q.limit && time.Now().Before(q.exp) {
			q.used += n
			// three quarters spent: the next grant is asked for now, off
			// the write path, so a steady writer never waits for one
			if (q.limit-q.used)*4 < q.limit-q.lastUsed && q.ahead.CompareAndSwap(false, true) {
				go func() {
					defer q.ahead.Store(false)
					c.quotaRenew(0)
				}()
			}
			return true
		}
		return false
	}
	if take() {
		return nil
	}
	if err := c.quotaRenew(n); err != nil {
		// metad away: let the write through, counted
		q.mu.Lock()
		q.used += n
		q.mu.Unlock()
		q.openGrowth.Add(n)
		return nil
	}
	if q.off.Load() || take() {
		return nil
	}
	q.refusals.Add(1)
	return syscall.ENOSPC
}

// quotaRenew asks metad for a new grant covering need more bytes (0: the
// periodic renewal).
func (c *Client) quotaRenew(need int64) error {
	q := &c.q
	q.rmu.Lock()
	defer q.rmu.Unlock()
	q.mu.Lock()
	used, rate := q.used, q.used-q.lastUsed
	if need > 0 && q.used+need <= q.limit && time.Now().Before(q.exp) {
		q.mu.Unlock()
		return nil // another write renewed meanwhile
	}
	q.mu.Unlock()
	want := min(max(2*rate, minGrant), maxGrant)
	if need == 0 && rate == 0 {
		want = 0 // idle: hand the unused budget back
	}
	want = max(want, need)
	sent := time.Now()
	r, errno := c.call(wire2.Req{Op: wire2.OQuota, QUsed: used, QWant: want})
	if errno == syscall.EINVAL {
		q.off.Store(true) // a metad without quotas
		return nil
	}
	if errno != 0 {
		return errors.New("quota: " + errno.Error())
	}
	if r.Quota == nil || r.Quota.Max <= 0 {
		q.off.Store(true)
		q.mu.Lock()
		q.max = 0
		q.mu.Unlock()
		return nil
	}
	ttl := time.Duration(r.Quota.TTLMs) * time.Millisecond
	q.mu.Lock()
	q.limit, q.lastUsed = r.Quota.Grant, used
	// the grant runs from metad's commit, after sent: expire it early
	q.exp = sent.Add(ttl - ttl/6)
	q.max, q.vused = r.Quota.Max, r.Quota.Used
	q.mu.Unlock()
	q.off.Store(false)
	return nil
}

// quotaLoop: renew the grant while the volume has a quota, probe for one
// while it has none.
func (c *Client) quotaLoop() {
	c.quotaRenew(0)
	last := time.Now()
	t := time.NewTicker(grantRenew)
	defer t.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-t.C:
		}
		if c.q.off.Load() && time.Since(last) < quotaProbe {
			continue
		}
		if !c.q.off.Load() && !c.q.renewDue() {
			continue
		}
		last = time.Now()
		if err := c.quotaRenew(0); err != nil {
			c.vlogf("quota renew: %v", err)
		}
	}
}

// renewDue: the periodic renewal is needed at this tick: the grant would
// lapse before the next one, or this mount went idle holding budget it
// can hand back. A grant that runs to the next tick waits for it (or for
// consume's renewal at three quarters spent): every renewal is a commit
// of the volume's grants on metad.
func (q *quota) renewDue() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if time.Until(q.exp) <= grantRenew+grantRenew/5 {
		return true
	}
	return q.used == q.lastUsed && q.limit > q.used
}

// QuotaChanged: the volume's quota was just set: ask metad now.
func (c *Client) QuotaChanged() {
	if err := c.quotaRenew(0); err != nil {
		c.vlogf("quota renew: %v", err)
	}
}

func (c *Client) quotaStats() map[string]any {
	q := &c.q
	q.mu.Lock()
	defer q.mu.Unlock()
	return map[string]any{"on": !q.off.Load(), "max": q.max, "volume_used": q.vused, "consumed": q.used,
		"limit": q.limit, "refusals": q.refusals.Load(), "ungranted_growth": q.openGrowth.Load()}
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
