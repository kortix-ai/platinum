package client2

// Connection health and request deadlines (the other half lives in conn.go:
// doLD). A partition that drops packets leaves the TCP connection "up" for
// many minutes, so the client probes it: after pingAfter without any frame
// from metad it sends a ping (answered without a transaction), and after
// deadAfter of silence it drops the connection; the reconnect loop then
// resends every pending request with its original id. Meanwhile the stream
// counts as down, so caches are not trusted (shared mode asks metad, and
// fails at the request deadline while metad stays unreachable).

import (
	"errors"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// silence limits, from the request deadline: 15 s → ping after 1.5 s of
// silence, drop the connection after 6 s
func (k *conn) silence() (pingAfter, deadAfter time.Duration) {
	dead := min(max(k.c.cfg.ReqTimeout*2/5, time.Second), 6*time.Second)
	return dead / 4, dead
}

// alive: metad answered something on this connection lately (any frame;
// a ping is answered without a transaction, so a metad whose store is
// stalled still counts as alive, a partitioned or dead one does not).
func (k *conn) alive() bool {
	pingAfter, _ := k.silence()
	return time.Since(time.Unix(0, k.lastRecv.Load())) < 2*pingAfter
}

// errStopped: the client is shutting down (a batch stays in the journal).
const errStopped = syscall.ESHUTDOWN

func reqErrno(err error) syscall.Errno {
	switch {
	case errors.Is(err, errTimeout):
		return syscall.ETIMEDOUT
	case errors.Is(err, errClosed):
		return errStopped
	case errors.Is(err, errGone):
		return errnoGone
	}
	return syscall.EIO
}

// health judges metad by what metad did, not by what this process got
// round to: a client whose CPU is saturated (its own upload's putWidth
// PUTs) runs this loop, the ping and the reader late, by seconds under
// load. So silence counts from the last data the kernel took from metad
// (a reply that sits unread in the socket is an answer), and metad is
// only dead once a ping written after it was last heard from went
// unanswered for its whole window (deadAfter - pingAfter) from the moment
// it was written (pingOut), however late this process got to write it.
func (k *conn) health(stop chan struct{}) {
	t := time.NewTicker(250 * time.Millisecond)
	defer t.Stop()
	var asked time.Time // the last ping was asked for (pingOut: written)
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		k.wmu.Lock()
		up, gen, since, idx, nc := k.up, k.gen, k.upSince, k.curIdx, k.nc
		k.wmu.Unlock()
		if !up {
			continue
		}
		last := time.Unix(0, k.lastRecv.Load())
		if since.After(last) {
			last = since
		}
		pingAfter, deadAfter := k.silence()
		if time.Since(last) >= pingAfter {
			if at, ok := lastDataRecv(nc); ok && at.After(last) {
				last = at
			}
		}
		idle := time.Since(last)
		out := time.Unix(0, k.pingOut.Load())
		if idle >= deadAfter && out.After(last) && time.Since(out) >= deadAfter-pingAfter {
			k.c.stats.deadConns.Add(1)
			why := errors.New("metad silent for " + idle.Round(time.Millisecond).String() + " (no reply to pings)")
			// hung or cut off, not refusing: its chunk HTTP is too (same
			// process); the chunk requests in flight to it move on now
			// instead of waiting out their deadlines
			k.c.st.lost(idx, len(wire.Addrs(k.c.cfg.Metad)), why)
			k.broken(gen, why)
			continue
		}
		// one ping per silence: a new one once metad was heard from after
		// the last (at most deadAfter/pingAfter in flight)
		if idle >= pingAfter && !asked.After(last) {
			asked = time.Now()
			k.c.stats.pings.Add(1)
			go k.doLD(wire2.ReqL{Req: wire2.Req{Op: wire2.OPing}}, asked.Add(deadAfter))
		}
	}
}

// abandon: a request timed out. If metad still applies it, its event comes
// back as an own event; remember the inodes so that event also reaches the
// kernel (the FUSE op that would have told it failed instead).
func (c *Client) abandon(r *wire2.Req) {
	if r.Op == wire2.OPing || r.Op == wire2.ORenew {
		return
	}
	c.stats.timeouts.Add(1)
	c.amuAb.Lock()
	if c.abandoned == nil || len(c.abandoned) > 10000 {
		c.abandoned = map[uint64]time.Time{}
	}
	now := time.Now()
	for _, ino := range []uint64{r.Parent, r.Parent2, r.Ino} {
		if ino != 0 {
			c.abandoned[ino] = now
		}
	}
	c.amuAb.Unlock()
}

// wasAbandoned: an own event that may belong to a timed-out request.
func (c *Client) wasAbandoned(e *wire2.Event) bool {
	c.amuAb.Lock()
	defer c.amuAb.Unlock()
	if len(c.abandoned) == 0 {
		return false
	}
	for _, ino := range []uint64{e.Parent, e.Parent2, e.Ino} {
		if t, ok := c.abandoned[ino]; ok && ino != 0 {
			if time.Since(t) > 10*time.Minute {
				delete(c.abandoned, ino)
				continue
			}
			return true
		}
	}
	return false
}
