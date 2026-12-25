package main

// Group commit of new TAPs' egress meter bindings (flags.meter_bind_group_commit).
//
// Every VM start gives its TAP a new counter and points its addresses at it
// (meterBindTap): under the host-wide meter lock, one nftables transaction per
// start (NEWOBJ counter + NEWSETELEM m4 [+ m6]), after two schema reads. The
// kernel commits one transaction at a time, so a burst's starts bind one after
// another behind one lock: prod us-east OVH, 2026-12-25 09:02Z, 50 restores at
// once, the attach-steps meter= step was p50 30 / p90 370 ms (max 589).
//
// With the flag a start queues its request and the lock holder is the batch:
// whoever holds the meter lock takes every request queued at that moment,
// prepares each binding exactly as before (a recycled TAP name's old binding
// finalized first, a fresh epoch and counter name), creates every counter and
// element in ONE transaction (the maps' schemas read once), publishes each
// binding, then wakes its start. Requests that queue meanwhile go in the next
// round, led by the first of them. So:
//
//   - a start returns only once its binding is created and published, in one
//     meter critical section, as before: still before the TAP joins the bridge,
//     so no guest sends a frame unmetered that it could not before;
//   - one request alone, a second request for a TAP name already in the round,
//     and every request of a round whose transaction fails (nf_tables batches are
//     atomic: nothing was created) take today's path with the SAME binding:
//     native, then the nft script, with the steal retry. Replaying an add of a
//     counter or element that an ambiguous ACK may have created is a no-op;
//   - the reconciler (netMeterReconcile) and teardowns take the meter lock as
//     before.

import (
	"encoding/binary"
	"fmt"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/nftables"
	"github.com/mdlayher/netlink"
)

// meterBindGroupCommit is the CP's flags.meter_bind_group_commit, as the last
// heartbeat answer carried it. Off until a CP says otherwise.
var meterBindGroupCommit atomic.Bool

// noteMeterBindGroupCommit applies the heartbeat's field. nil: the CP did not
// send it, and the setting stays as it was.
func noteMeterBindGroupCommit(v *bool) {
	if v == nil {
		return
	}
	if old := meterBindGroupCommit.Swap(*v); old != *v {
		log.Printf("[netmeter] new TAPs' meter bindings committed as one batch per round = %v (flags.meter_bind_group_commit)", *v)
	}
}

type meterBindReq struct {
	sandboxID, tap, ip string
	counted            bool          // counted as a queued start on the meter lock (netlocks_create_first.go)
	done               chan struct{} // closed once its binding is created and published (or tried, as before)
	lead               chan struct{} // closed when it is to lead the next round
}

// A round binds at most meterBindRoundMaxReqs starts; the rest wait for the
// next round. The limit is the RECEIVE side: the kernel commits the whole
// batch, then queues one success ACK per operation (NEWOBJ, m4, m6: three per
// dual-stack binding), each ~940 bytes of receive buffer (skb truesize, kernel
// 6.8). On the default 212,992-byte buffer 74 bindings fit and 76 fail with
// ENOBUFS after the commit (review of #4967). 64 bindings is 192 ACKs, ~180 KB:
// inside the default buffer, and the batch socket asks for
// meterBatchReadBuffer on top (the kernel grants up to 2 x net.core.rmem_max,
// 425,984 bytes by default).
const (
	meterBindRoundMaxReqs = 64
	meterBatchReadBuffer  = 1 << 20
)

var meterBindQ struct {
	sync.Mutex
	pending []*meterBindReq
	leading bool
}

// meterBindRounds and meterBindBatched count rounds and the requests they took.
var meterBindRounds, meterBindBatched atomic.Int64

func meterBindTapGrouped(sandboxID, tapName, ip string) {
	r := &meterBindReq{sandboxID: sandboxID, tap: tapName, ip: ip, done: make(chan struct{}), lead: make(chan struct{})}
	// Counted as a start from now until its round holds the meter lock, so a
	// teardown cannot slip in at a round boundary ahead of it.
	r.counted = meter.queueStart()
	meterBindQ.Lock()
	meterBindQ.pending = append(meterBindQ.pending, r)
	leadNow := !meterBindQ.leading
	meterBindQ.leading = true
	meterBindQ.Unlock()
	if !leadNow {
		select {
		case <-r.done:
			return
		case <-r.lead:
		}
	}
	meterBindRound()
	<-r.done
}

// meterBindRound is one round under the meter lock, then the hand-off.
func meterBindRound() {
	// Its requests are counted starts already (queueStart): a plain Lock, then
	// the round's requests stop counting.
	meter.Lock()
	t0 := time.Now()
	meterBindQ.Lock()
	n := len(meterBindQ.pending)
	if n > meterBindRoundMaxReqs {
		n = meterBindRoundMaxReqs
	}
	// From the front: the leader is pending[0].
	batch := append([]*meterBindReq(nil), meterBindQ.pending[:n]...)
	meterBindQ.pending = append([]*meterBindReq(nil), meterBindQ.pending[n:]...)
	meterBindQ.Unlock()
	counted := 0
	for _, r := range batch {
		if r.counted {
			counted++
		}
	}
	meter.unqueueStarts(counted)
	func() {
		// A panic in the commit must not leave the meter lock held by a dead goroutine.
		defer func() {
			if p := recover(); p != nil {
				meter.Unlock()
				panic(p)
			}
		}()
		meterCommitRoundLocked(batch)
	}()
	meter.Unlock()
	meterBindRounds.Add(1)
	meterBindBatched.Add(int64(len(batch)))
	if len(batch) > 1 {
		ids := make([]string, len(batch))
		for i, r := range batch {
			ids[i] = r.sandboxID
		}
		log.Printf("[perf] netmeter bind-round taps=%d took=%dms sandboxes=%s", len(batch), time.Since(t0).Milliseconds(), strings.Join(ids, ","))
	}
	for _, r := range batch {
		close(r.done)
	}
	meterBindQ.Lock()
	if len(meterBindQ.pending) > 0 {
		close(meterBindQ.pending[0].lead)
	} else {
		meterBindQ.leading = false
	}
	meterBindQ.Unlock()
}

// meterCommitRoundLocked binds a round's requests. meter held.
func meterCommitRoundLocked(batch []*meterBindReq) {
	if len(batch) == 1 {
		meterBindLocked(batch[0].sandboxID, batch[0].tap, batch[0].ip, true)
		return
	}
	type one struct {
		tap string
		b   *meterBinding
	}
	var together, later []one
	var laterReqs []*meterBindReq
	seen := map[string]bool{}
	for _, r := range batch {
		if seen[r.tap] {
			// The same TAP name twice in a round: the second binds after the first
			// is published, the way it always would (its prepare finalizes the first).
			laterReqs = append(laterReqs, r)
			continue
		}
		seen[r.tap] = true
		if b := meterPrepareLocked(r.sandboxID, r.tap, r.ip); b != nil {
			together = append(together, one{r.tap, b})
		}
	}
	if len(together) > 1 {
		bs := make([]*meterBinding, len(together))
		for i, o := range together {
			bs[i] = o.b
		}
		if err := tryNativeMeterBindBatch(bs); err != nil {
			log.Printf("[netmeter] batched bindings of %d TAPs failed (%v); binding each on its own: %s", len(bs), err, meterRoundIDs(bs))
			later = together
		} else {
			for _, o := range together {
				meterPublishLocked(o.tap, o.b)
			}
		}
	} else {
		later = together
	}
	for _, o := range later {
		meterCommitLocked(o.tap, o.b, true)
	}
	for _, r := range laterReqs {
		meterBindLocked(r.sandboxID, r.tap, r.ip, true)
	}
}

// meterRoundIDs lists a round's sandboxes for its log lines.
func meterRoundIDs(bs []*meterBinding) string {
	ids := make([]string, len(bs))
	for i, b := range bs {
		ids[i] = b.sandboxID
	}
	return strings.Join(ids, ",")
}

// tryNativeMeterBindBatch creates several bindings in one transaction. A var
// for tests.
var tryNativeMeterBindBatch = bindMeterNativeBatch

// bindMeterNativeBatch is bindMeterNative for several bindings: the maps'
// schemas read once, then one batch (BEGIN, each binding's NEWOBJ and
// NEWSETELEMs, END) with one ACK required per operation.
func bindMeterNativeBatch(bs []*meterBinding) error {
	if len(bs) == 0 {
		return nil
	}
	var ops []netlink.Message
	need6 := false
	for _, b := range bs {
		msgs, err := meterBindMessages(b)
		if err != nil {
			return err
		}
		if len(msgs) < 3 {
			return fmt.Errorf("short meter messages")
		}
		ops = append(ops, msgs[1:len(msgs)-1]...) // without this binding's own BEGIN and END
		need6 = need6 || b.ip6 != ""
	}
	first, _ := meterBindMessages(bs[0])
	msgs := append(append([]netlink.Message{first[0]}, ops...), first[len(first)-1])
	c, err := openMeterNetlink()
	if err != nil {
		return err
	}
	defer c.Close()
	// Room for the round's ACKs (meterBindRoundMaxReqs). Best effort: the cap
	// alone fits the default buffer.
	if rb, ok := c.(interface{ SetReadBuffer(int) error }); ok {
		_ = rb.SetReadBuffer(meterBatchReadBuffer)
	}
	if err := validateMeterMap(c, "m4", nftables.TypeIPAddr.GetNFTMagic(), 4); err != nil {
		return err
	}
	if need6 {
		if err := validateMeterMap(c, "m6", nftables.TypeIP6Addr.GetNFTMagic(), 16); err != nil {
			return err
		}
	}
	sent, err := c.SendMessages(msgs)
	if err != nil {
		return err
	}
	if len(sent) != len(msgs) {
		return fmt.Errorf("short meter batch")
	}
	pending := map[uint32]bool{}
	for _, m := range sent {
		if m.Header.Flags&netlink.Acknowledge != 0 {
			pending[m.Header.Sequence] = true
		}
	}
	for len(pending) > 0 {
		replies, err := c.Receive()
		if err != nil {
			return err
		}
		if len(replies) == 0 {
			return fmt.Errorf("empty meter ACK")
		}
		for _, r := range replies {
			if r.Header.Type != netlink.Error || len(r.Data) < 4 || binary.NativeEndian.Uint32(r.Data[:4]) != 0 || !pending[r.Header.Sequence] {
				return fmt.Errorf("unexpected meter ACK")
			}
			delete(pending, r.Header.Sequence)
		}
	}
	return nil
}
