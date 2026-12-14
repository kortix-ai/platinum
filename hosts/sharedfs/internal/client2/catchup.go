package client2

// Catch-up after a lost stream. A FResync (head H) says this client's
// stream skipped from its position to H: it lagged past the server's cap,
// fell off a hostd ring, or resumed from before the log floor. Instead of
// dropping every cache, the applier reads the events between the last
// stamp it applied and H from the volume's log over a short-lived
// connection (Hello.Catchup: never resynced for lag) and applies them like
// stream events, so cached records, listings and kernel inodes stay valid
// and only what changed is invalidated. Only if the log no longer reaches
// back that far (trimmed: the catch-up gets FResync itself), the gap is
// bigger than what refetching the caches would cost (catchupCap), or the
// read fails does the client fall back to dropping every cache (resync).

import (
	"bufio"
	"encoding/json"
	"errors"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var catchupTimeout = 30 * time.Second

var errCatchupTrimmed = errors.New("log trimmed past the client's position")

var errCatchupTooBig = errors.New("the gap costs more to read than the caches to refetch")

// catchupMinCap: a catch-up may always read this much of the log.
var catchupMinCap int64 = 1 << 20

// catchupCap: the most log bytes a catch-up reads before giving up: about
// what refetching everything cached would cost (a client that lagged by
// far more than its working set is cheaper to resync).
func (c *Client) catchupCap() int64 {
	c.mu.Lock()
	n := int64(len(c.inodes)) * inodeCost
	for _, d := range c.dirs {
		n += int64(len(d.ents)) * direntCost
	}
	c.mu.Unlock()
	return max(n, catchupMinCap)
}

// testCatchupBefore: tests only: runs before a catch-up dials.
var testCatchupBefore func(from, head string)

// recover handles a resync to head: catch up by diff, else drop all.
func (c *Client) recoverStream(head string) {
	from := c.k.stamp.Load().(string)
	c.k.wmu.Lock()
	filtered := c.k.hello.Filtered // a hostd's filtered stream: see wire2.HelloOK.Filtered
	c.k.wmu.Unlock()
	if from != "" && head != "" && from < head && !filtered {
		if testCatchupBefore != nil {
			testCatchupBefore(from, head)
		}
		t0 := time.Now()
		n, err := c.catchUp(from, head, c.catchupCap())
		if err == nil {
			c.k.stamp.Store(head)
			c.setApplied(head)
			c.setDone(head)
			c.setCaught(head)
			c.resyncing.Store(false)
			c.stats.catchups.Add(1)
			c.stats.catchupEvents.Add(int64(n))
			c.logf("CATCHUP: applied %d events %s..%s in %v (caches kept)", n, from, head, time.Since(t0).Round(time.Millisecond))
			return
		}
		c.stats.catchupFails.Add(1)
		c.logf("catch-up %s..%s failed after %d events: %v; dropping caches", from, head, n, err)
	}
	c.fillMu.Lock()
	c.resync(head)
	c.fillMu.Unlock()
}

// catchUp reads the log after from through head and applies it. Returns
// the number of events applied.
func (c *Client) catchUp(from, head string, capBytes int64) (int, error) {
	addrs := wire.Addrs(c.cfg.Metad)
	addr := addrs[int(c.k.ai.Load()%int64(len(addrs)))]
	nc, err := wire.Dial(addr, 5*time.Second, c.cfg.TLS)
	if err != nil {
		return 0, err
	}
	defer nc.Close()
	nc.SetDeadline(time.Now().Add(catchupTimeout))
	bw := bufio.NewWriter(nc)
	h := wire2.Hello{Volume: c.cfg.Vol, Org: c.cfg.Org, ClientID: c.cfg.ID + "/catchup", Epoch: newEpoch(), Subscribe: true,
		FromStamp: from, All: true, Catchup: true, Cred: c.cred()}
	if err := wire.WriteFrame(bw, wire2.FHello, h); err != nil {
		return 0, err
	}
	if err := bw.Flush(); err != nil {
		return 0, err
	}
	br := bufio.NewReaderSize(nc, 1<<20)
	n := 0
	var read int64
	for {
		typ, js, _, err := wire.ReadFrame(br)
		if err != nil {
			return n, err
		}
		c.stats.catchupBytes.Add(int64(len(js)))
		if read += int64(len(js)); read > capBytes {
			return n, errCatchupTooBig
		}
		switch typ {
		case wire2.FHelloOK:
		case wire2.FError:
			var em wire.ErrorMsg
			json.Unmarshal(js, &em)
			return n, errors.New(em.Error)
		case wire2.FResync:
			return n, errCatchupTrimmed
		case wire2.FEvents:
			var es wire2.Events
			if err := json.Unmarshal(js, &es); err != nil {
				return n, err
			}
			done := es.Head >= head
			var mine []wire2.Event
			for i := range es.Events {
				if es.Events[i].Stamp > head {
					done = true // the live stream (after the resync frame) has these
					break
				}
				mine = append(mine, es.Events[i])
			}
			if hk := c.cfg.OnEvents; hk != nil && len(mine) > 0 {
				hk(mine, WallNow())
			}
			for i := range mine {
				e := &mine[i]
				if c.olderThanApplied(e.Stamp) {
					continue
				}
				c.evGen.Add(1)
				c.fillMu.Lock()
				c.applyEvent(e)
				c.setApplied(e.Stamp)
				if lastOfStamp(mine, i) {
					c.setDone(e.Stamp)
				}
				c.fillMu.Unlock()
				n++
			}
			if done {
				return n, nil
			}
		}
	}
}
