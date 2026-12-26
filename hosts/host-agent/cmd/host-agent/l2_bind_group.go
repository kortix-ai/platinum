package main

// Group commit of new TAPs' anti-spoof bindings (flags.l2_bind_group_commit).
//
// Every VM start declares its TAP (managedTaps) and commits its three source
// bindings (tap_ip, tap_mac, tap_ip6) under the host-wide l2Mu, one nftables
// transaction per start, before the TAP joins the bridge (stageTapBindings).
// The kernel commits one transaction at a time, so a burst's starts commit one
// after another behind one lock: prod us-east OVH, 2026-12-25 09:02:27Z, 50
// restores at once, the attach-steps l2= step was p90 681 ms (max 853) of an
// attach p90 of 814 ms.
//
// With the flag a start queues its request and the lock holder is the batch:
// whoever holds l2Mu takes every request queued at that moment, declares all
// their TAPs and commits all their elements in ONE transaction, in the same
// critical section, then wakes each of them. Requests that queue meanwhile go
// in the next round, led by the first of them. So:
//
//   - a TAP is declared and bound in one l2Mu critical section, and its start
//     returns only after that, so before it joins the bridge: the reconciler
//     (reconcileL2Sets, under l2Mu) never sees a declared TAP without its
//     elements, exactly as before;
//   - one request alone takes today's path (addTapBindingAdds);
//   - a round whose batched transaction fails commits nothing (one netlink
//     batch), and each of its requests then takes today's path: native, one
//     nft script, element by element;
//   - teardowns (releaseTapBindings*) take l2Mu as before.

import (
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/nftables"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// l2BindGroupCommit is the CP's flags.l2_bind_group_commit, as the last
// heartbeat answer carried it. Off until a CP says otherwise.
var l2BindGroupCommit atomic.Bool

// noteL2BindGroupCommit applies the heartbeat's field. nil: the CP did not
// send it, and the setting stays as it was.
func noteL2BindGroupCommit(v *bool) {
	if v == nil {
		return
	}
	if old := l2BindGroupCommit.Swap(*v); old != *v {
		log.Printf("[host-agent] l2iso: new TAPs' bindings committed as one batch per round = %v (flags.l2_bind_group_commit)", *v)
	}
}

// l2BindReq is one start's staging, queued for a round.
type l2BindReq struct {
	tap     string
	binds   []l2iso.Binding
	adds    int           // its elements (tapBindingAdds), for the round's cap
	counted bool          // counted as a queued start on l2Mu (netlocks_create_first.go)
	done    chan struct{} // closed once its TAP is declared and its elements committed (or tried, as before)
	lead    chan struct{} // closed when it is to lead the next round
}

// A round takes at most l2BindRoundMaxReqs requests and l2BindRoundMaxAdds
// elements; the rest wait for the next round. A set's elements travel in one
// netlink attribute whose length is 16 bits: ~1,489 tap_ip6 elements fill it,
// and past that the kernel committed a silently short set (1,600 TAPs bound
// 110 tap_ip6, review of #4964). 512 elements in all is at most 512 in one set,
// ~22 KB at 44 bytes each: a third of the attribute.
const (
	l2BindRoundMaxReqs = 256
	l2BindRoundMaxAdds = 512
)

// l2BindQ holds the requests no round has taken yet, and whether a round is
// running or handed on (leading).
var l2BindQ struct {
	sync.Mutex
	pending []*l2BindReq
	leading bool
}

// l2BindRounds and l2BindBatched count rounds and the requests they took, for
// tests and the round's log.
var l2BindRounds, l2BindBatched atomic.Int64

func stageTapBindingsGrouped(tap string, binds []l2iso.Binding) {
	r := &l2BindReq{tap: tap, binds: binds, adds: len(tapBindingAdds(tap, binds)), done: make(chan struct{}), lead: make(chan struct{})}
	// Counted as a start from now until its round holds l2Mu, so a teardown
	// cannot slip in at a round boundary ahead of it.
	r.counted = l2Mu.queueStart()
	l2BindQ.Lock()
	l2BindQ.pending = append(l2BindQ.pending, r)
	leadNow := !l2BindQ.leading
	l2BindQ.leading = true
	l2BindQ.Unlock()
	if !leadNow {
		select {
		case <-r.done:
			return
		case <-r.lead:
		}
	}
	l2BindRound()
	<-r.done
}

// l2BindRound is one round: under l2Mu it takes every queued request, declares
// their TAPs and commits their elements, then hands the lead to the first
// request queued meanwhile, or stands down.
func l2BindRound() {
	// Its requests are counted starts already (queueStart): a plain Lock, then
	// the round's requests stop counting.
	l2Mu.Lock()
	t0 := time.Now()
	l2BindQ.Lock()
	batch := takeL2BindRound(&l2BindQ.pending)
	l2BindQ.Unlock()
	counted := 0
	for _, r := range batch {
		if r.counted {
			counted++
		}
	}
	l2Mu.unqueueStarts(counted)
	func() {
		// A panic in the commit must not leave l2Mu held by a dead goroutine.
		defer func() {
			if p := recover(); p != nil {
				l2Mu.Unlock()
				panic(p)
			}
		}()
		for _, r := range batch {
			managedTaps[r.tap] = struct{}{}
		}
		commitTapBindings(batch)
		// The new TAPs' addresses are pinned now: the flood guard can drop for them.
		wakeFloodPin()
	}()
	l2Mu.Unlock()
	l2BindRounds.Add(1)
	l2BindBatched.Add(int64(len(batch)))
	if len(batch) > 1 {
		log.Printf("[perf] l2iso bind-round taps=%d took=%dms", len(batch), time.Since(t0).Milliseconds())
	}
	for _, r := range batch {
		close(r.done)
	}
	l2BindQ.Lock()
	if len(l2BindQ.pending) > 0 {
		close(l2BindQ.pending[0].lead)
	} else {
		l2BindQ.leading = false
	}
	l2BindQ.Unlock()
}

// takeL2BindRound removes and returns the next round's requests from
// *pending: from the front (the leader is pending[0]), at most
// l2BindRoundMaxReqs of them and l2BindRoundMaxAdds elements, at least one.
func takeL2BindRound(pending *[]*l2BindReq) []*l2BindReq {
	q := *pending
	n, adds := 0, 0
	for n < len(q) && n < l2BindRoundMaxReqs && (n == 0 || adds+q[n].adds <= l2BindRoundMaxAdds) {
		adds += q[n].adds
		n++
	}
	batch := append([]*l2BindReq(nil), q[:n]...)
	*pending = append([]*l2BindReq(nil), q[n:]...)
	return batch
}

// commitTapBindings commits a round's elements: one request alone the way it
// always was; more as one native transaction, each request that cannot join
// it, or all of them when it fails, the way they always were. l2Mu held.
func commitTapBindings(batch []*l2BindReq) {
	type one struct {
		tap  string
		adds []tapBindingAdd
	}
	var reqs []one
	for _, r := range batch {
		if adds := tapBindingAdds(r.tap, r.binds); len(adds) > 0 {
			reqs = append(reqs, one{r.tap, adds})
		}
	}
	if len(reqs) == 1 {
		addTapBindingAdds(reqs[0].tap, reqs[0].adds)
		return
	}
	var together []nativeBindingGroup
	var alone []one
	for _, q := range reqs {
		groups, err := nativeBindingGroups(q.tap, q.adds)
		if err != nil {
			alone = append(alone, q)
			continue
		}
		together = mergeBindingGroups(together, groups)
	}
	if len(together) > 0 {
		if err := tryNativeTapBindingsBatch(together); err != nil {
			log.Printf("[host-agent] l2iso: batched bindings of %d TAPs failed (%v); committing each on its own", len(reqs)-len(alone), err)
			alone = reqs
		}
	}
	for _, q := range alone {
		addTapBindingAdds(q.tap, q.adds)
	}
}

// mergeBindingGroups adds groups' elements to into, one group per set.
func mergeBindingGroups(into, groups []nativeBindingGroup) []nativeBindingGroup {
	for _, g := range groups {
		i := 0
		for i < len(into) && into[i].name != g.name {
			i++
		}
		if i == len(into) {
			into = append(into, nativeBindingGroup{name: g.name, typ: g.typ})
		}
		into[i].elems = append(into[i].elems, g.elems...)
	}
	return into
}

// tryNativeTapBindingsBatch commits several TAPs' elements in one transaction.
// A var for tests.
var tryNativeTapBindingsBatch = addBindingGroupsNative

// addBindingGroupsNative is addTapBindingsNative for groups already built (by
// nativeBindingGroups, then merged): the same schema checks before anything is
// queued, one flush.
func addBindingGroupsNative(groups []nativeBindingGroup) error {
	if len(groups) == 0 {
		return nil
	}
	c, err := newBindingConn()
	if err != nil {
		return err
	}
	defer c.CloseLasting()
	table := &nftables.Table{Family: nftables.TableFamilyBridge, Name: l2iso.BridgeTable}
	sets := make([]*nftables.Set, len(groups))
	for i, g := range groups {
		s, err := c.GetSetByName(table, g.name)
		if err != nil {
			return err
		}
		if !bindingSchemaOK(s, table, g) {
			return fmt.Errorf("unexpected schema for %s", g.name)
		}
		sets[i] = s
	}
	for i, g := range groups {
		if err := c.SetAddElements(sets[i], g.elems); err != nil {
			return err
		}
	}
	return c.Flush()
}
