//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// The regional L2 for volume blocks (policy.l2, from flags.vol_l2_enabled).
//
// The L2 is the regional cache node the template CAS already uses
// (cache-agent), reached through the same signed-grant client, under the
// volume admission class. Volume blocks never share its template keyspace:
// each block is keyed per org (regionalcache.VolKey) and stored as a frame
// the node can verify on its own, so an org can neither read nor probe
// another org's blocks through the cache.
//
// Three paths use it:
//   - Demand faults (a guest read or a commit's copy-up of a cold block) ask
//     the L2 first. If it has not answered within the hedge delay, the same
//     block is also requested from S3 and whichever arrives first wins. A
//     clean 404 goes to S3 at once and the block is filled behind the read.
//   - Commits write every new block through to the L2 once it is hashed
//     (fill-on-commit), so another host that pulls the commit faults it in
//     from the L2 rather than S3. The fill is queued: the commit never waits
//     for it, and a full queue drops fills and counts them.
//   - Bulk readahead never touches the L2. A cache node is capped near one
//     host-to-host link and collapses at high fan-in, while in-region S3
//     streams several times faster, so sequential streams go to S3 directly.
//
// With policy.fastAck a commit instead waits for the synchronous L2 write and
// lets the S3 PUT follow behind (fastAckLoop), so the ack costs one L2 round
// trip rather than an S3 one.

const (
	defaultL2Hedge         = 25 * time.Millisecond
	defaultL2FillWorkers   = 8
	defaultL2FillQueueSize = 256 << 20
	l2FillTimeout          = 5 * time.Second
	l2RecentBlocks         = 1 << 16
)

// L2Stats counts the volume L2 traffic of this daemon since it started.
type L2Stats struct {
	Gets      uint64 `json:"gets"`
	Hits      uint64 `json:"hits"`
	Misses    uint64 `json:"misses"`
	Errors    uint64 `json:"errors"`
	Disabled  uint64 `json:"disabled"`
	Hedged    uint64 `json:"hedged"`    // S3 was started because the L2 was slow
	HedgeWins uint64 `json:"hedgeWins"` // ...and S3 answered first
	BytesHit  uint64 `json:"bytesHit"`  // decoded bytes served from the L2
	FillsIn   uint64 `json:"fillsIn"`   // blocks offered for a background fill
	FillsQ    uint64 `json:"fillsQueued"`
	FillsDup  uint64 `json:"fillsDup"`  // already pending, or written recently
	FillsDrop uint64 `json:"fillsDrop"` // queue full: the backpressure signal
	FillsOK   uint64 `json:"fillsOk"`
	FillsFail uint64 `json:"fillsFail"`
	SyncPuts  uint64 `json:"syncPuts"` // fast-ack writes
	SyncFail  uint64 `json:"syncFail"`
	QueueB    int64  `json:"queueBytes"`
	QueuePeak int64  `json:"queuePeakBytes"`
}

type l2Fill struct {
	org, sha string
	raw      []byte
}

type l2Tier struct {
	c        L2
	hedge    time.Duration
	maxQueue int64
	ctx      context.Context
	queue    chan l2Fill

	mu      sync.Mutex
	pending map[string]struct{}
	// holds counts this host's holders of each pinned block (org/sha): the
	// node keeps one pin per key, so it is released only when the last
	// holder lets go (putPinnedHold, unpin).
	holds  map[string]int
	recent map[string]struct{} // blocks this host wrote to the L2 lately
	ring   []string
	ringAt int

	queueB, peak                                           atomic.Int64
	gets, hits, misses, errs, disabled, hedged, hedgeWins  atomic.Uint64
	bytesHit                                               atomic.Uint64
	fillsIn, fillsQ, fillsDup, fillsDrop, fillsOK, fillsKO atomic.Uint64
	syncPuts, syncFail                                     atomic.Uint64
}

func envDuration(name string, def time.Duration) time.Duration {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil && v >= 0 {
		return time.Duration(v) * time.Millisecond
	}
	return def
}

func envInt(name string, def int64) int64 {
	if v, err := strconv.ParseInt(os.Getenv(name), 10, 64); err == nil && v > 0 {
		return v
	}
	return def
}

// newL2Tier wraps the regional cache client. c may be nil (no L2 on this
// host); every method is then a no-op or a clean miss.
func newL2Tier(ctx context.Context, c L2) *l2Tier {
	t := &l2Tier{
		c:        c,
		hedge:    envDuration("PT_VOL_L2_HEDGE_MS", defaultL2Hedge),
		maxQueue: envInt("PT_VOL_L2_FILL_QUEUE_BYTES", defaultL2FillQueueSize),
		ctx:      ctx,
		pending:  map[string]struct{}{},
		recent:   map[string]struct{}{},
		ring:     make([]string, l2RecentBlocks),
	}
	t.queue = make(chan l2Fill, t.maxQueue/BlockSize+1)
	if c == nil {
		return t
	}
	for i := int64(0); i < envInt("PT_VOL_L2_FILL_WORKERS", defaultL2FillWorkers); i++ {
		go t.fillWorker()
	}
	go t.logLoop()
	return t
}

// L2Verify is the verifier the regional cache client runs on every L2 hit
// before counting it: the object must be a volume frame for exactly this key
// whose envelope decodes to the sha it names.
func L2Verify(key string, blob []byte) ([]byte, error) {
	org, sha, env, ok := regionalcache.ParseVolFrame(blob)
	if !ok || regionalcache.VolKey(org, sha) != key {
		return nil, fmt.Errorf("l2 object %s is not a volume frame for its key", key)
	}
	return DecodeVerify(sha, env)
}

type verifiedGetter interface {
	GetVerified(ctx context.Context, sha string) ([]byte, []byte, error)
}

type verifiedAtGetter interface {
	GetVerifiedAt(ctx context.Context, sha, node string) ([]byte, []byte, error)
}

// getAt reads one block for volume.flush_l2: from node first (where a fast
// ack wrote it), then from the whole ring. fs.ErrNotExist only when node
// answered a definite 404 (see regionalcache.Client.GetVerifiedAt).
func (t *l2Tier) getAt(ctx context.Context, org, sha, node string) ([]byte, error) {
	if t.c == nil {
		return nil, ErrStoreDisabled
	}
	vg, ok := t.c.(verifiedAtGetter)
	if !ok {
		// A cache that cannot name its nodes cannot prove a miss.
		b, err := t.get(ctx, org, sha)
		if errors.Is(err, fs.ErrNotExist) {
			err = fmt.Errorf("l2 miss on an unnamed node: %w", errors.ErrUnsupported)
		}
		return b, err
	}
	key := regionalcache.VolKey(org, sha)
	blob, raw, err := vg.GetVerifiedAt(ctx, key, node)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		if raw, err = L2Verify(key, blob); err != nil {
			return nil, err
		}
	}
	if len(raw) != BlockSize {
		return nil, fmt.Errorf("l2 block %s: %d bytes", sha, len(raw))
	}
	return raw, nil
}

// get reads one block from the L2 and returns its verified raw bytes.
func (t *l2Tier) get(ctx context.Context, org, sha string) ([]byte, error) {
	raw, err := t.getObject(ctx, org, sha)
	if err != nil {
		return nil, err
	}
	if len(raw) != BlockSize {
		return nil, fmt.Errorf("l2 block %s: %d bytes", sha, len(raw))
	}
	return raw, nil
}

// getObject reads one object of any size from the L2 (a peer flush's
// manifest is smaller than a block) and returns its verified raw bytes.
func (t *l2Tier) getObject(ctx context.Context, org, sha string) ([]byte, error) {
	if t.c == nil {
		return nil, ErrStoreDisabled
	}
	key := regionalcache.VolKey(org, sha)
	var blob, raw []byte
	var err error
	if vg, ok := t.c.(verifiedGetter); ok {
		blob, raw, err = vg.GetVerified(ctx, key)
	} else {
		blob, err = t.c.Get(ctx, key)
	}
	if err != nil {
		return nil, err
	}
	if raw == nil {
		if raw, err = L2Verify(key, blob); err != nil {
			return nil, err
		}
	}
	// The client's verifier proves the frame matches the key; the key already
	// names org and sha, so the bytes are this org's object.
	return raw, nil
}

// holding is which of shas the regional cache holds, as far as it can say
// quickly: an answer is a hint for the prefetch, and none costs an S3 read.
func (t *l2Tier) holding(ctx context.Context, org string, shas []Sha) map[Sha]bool {
	hc, ok := t.c.(interface {
		HasAny(ctx context.Context, shas []string) ([]string, error)
	})
	if !ok || len(shas) == 0 {
		return nil
	}
	keys := make([]string, len(shas))
	byKey := make(map[string]Sha, len(shas))
	for i, s := range shas {
		keys[i] = regionalcache.VolKey(org, s.String())
		byKey[keys[i]] = s
	}
	ctx, cancel := context.WithTimeout(ctx, l2HoldingTimeout)
	defer cancel()
	found, _ := hc.HasAny(ctx, keys)
	held := make(map[Sha]bool, len(found))
	for _, k := range found {
		if s, ok := byKey[k]; ok {
			held[s] = true
		}
	}
	return held
}

// l2HoldingTimeout bounds asking the regional cache what it holds.
const l2HoldingTimeout = 500 * time.Millisecond

// readThrough is a demand fault: L2 first, S3 hedged in behind it. Once one
// side returns a verified block the other is canceled: an L2 hit slower than
// the hedge delay must not still run a whole S3 GET, with its retries, for a
// block it already has. The bool says the L2 served the block.
func (t *l2Tier) readThrough(ctx context.Context, org, sha string, s3 func(context.Context) ([]byte, error)) ([]byte, bool, error) {
	t.gets.Add(1)
	// The caller's ctx is often detached from the guest read (L1 fetches
	// under WithoutCancel), so returning alone would leave the loser running.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type res struct {
		raw  []byte
		err  error
		isL2 bool
	}
	ch := make(chan res, 2)
	go func() {
		var raw []byte
		err := safely(func() (err error) {
			raw, err = t.get(ctx, org, sha)
			return err
		})
		ch <- res{raw, err, true}
	}()
	timer := time.NewTimer(t.hedge)
	defer timer.Stop()
	pending, s3Started, l2Missed, hedged := 1, false, false, false
	startS3 := func() {
		s3Started = true
		pending++
		go func() {
			var raw []byte
			err := safely(func() (err error) {
				raw, err = s3(ctx)
				return err
			})
			ch <- res{raw, err, false}
		}()
	}
	var lastErr error
	for pending > 0 {
		select {
		case r := <-ch:
			pending--
			if r.isL2 {
				switch {
				case r.err == nil:
					t.hits.Add(1)
					t.bytesHit.Add(uint64(len(r.raw)))
					return r.raw, true, nil
				case errors.Is(r.err, fs.ErrNotExist):
					t.misses.Add(1)
					l2Missed = true
					t.forget(org, sha)
				case errors.Is(r.err, errors.ErrUnsupported):
					t.disabled.Add(1)
				default:
					t.errs.Add(1)
				}
				if !s3Started {
					startS3()
				}
				continue
			}
			if r.err != nil {
				lastErr = r.err
				continue
			}
			if hedged && !l2Missed {
				t.hedgeWins.Add(1)
			}
			// Fill only behind a definite miss: a slow node that has the
			// block does not need a second copy of the write load.
			if l2Missed {
				t.fill(org, sha, r.raw)
			}
			return r.raw, false, nil
		case <-timer.C:
			if !s3Started {
				hedged = true
				t.hedged.Add(1)
				startS3()
			}
		case <-ctx.Done():
			return nil, false, ctx.Err()
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("block %s: not found in the L2 or the store", sha)
	}
	return nil, false, lastErr
}

// fill queues a background write of one block. It never blocks: when the
// queue is at its byte bound the fill is dropped and counted. An L2 that says
// it has no ring gets no fill: it would refuse the write anyway.
func (t *l2Tier) fill(org, sha string, raw []byte) {
	if t.c == nil {
		return
	}
	if r, ok := t.c.(L2Ready); ok && !r.Ready() {
		return
	}
	t.fillsIn.Add(1)
	k := org + "/" + sha
	t.mu.Lock()
	_, dup := t.pending[k]
	if !dup {
		_, dup = t.recent[k]
	}
	if dup {
		t.mu.Unlock()
		t.fillsDup.Add(1)
		return
	}
	n := int64(len(raw))
	if t.queueB.Load()+n > t.maxQueue {
		t.mu.Unlock()
		t.fillsDrop.Add(1)
		return
	}
	t.pending[k] = struct{}{}
	t.mu.Unlock()
	q := t.queueB.Add(n)
	for p := t.peak.Load(); q > p && !t.peak.CompareAndSwap(p, q); p = t.peak.Load() {
	}
	select {
	case t.queue <- l2Fill{org: org, sha: sha, raw: append([]byte(nil), raw...)}:
		t.fillsQ.Add(1)
	default:
		t.release(k, n)
		t.fillsDrop.Add(1)
	}
}

func (t *l2Tier) release(k string, n int64) {
	t.mu.Lock()
	delete(t.pending, k)
	t.mu.Unlock()
	t.queueB.Add(-n)
}

// remember records a block this host just wrote, so a commit that dedups
// against an earlier one (or a read miss right after its own commit) does
// not write it again. Bounded FIFO.
func (t *l2Tier) remember(k string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.recent[k]; ok {
		return
	}
	if old := t.ring[t.ringAt]; old != "" {
		delete(t.recent, old)
	}
	t.ring[t.ringAt] = k
	t.ringAt = (t.ringAt + 1) % len(t.ring)
	t.recent[k] = struct{}{}
}

// forget drops a block from the recent set: a miss proves the node lost it.
func (t *l2Tier) forget(org, sha string) {
	t.mu.Lock()
	delete(t.recent, org+"/"+sha)
	t.mu.Unlock()
}

func (t *l2Tier) put(ctx context.Context, org, sha string, raw []byte) error {
	frame, err := regionalcache.EncodeVolFrame(org, sha, EncodeEnvelope(raw))
	if err != nil {
		return err
	}
	if err := t.c.PutProducer(ctx, regionalcache.VolKey(org, sha), frame); err != nil {
		return err
	}
	t.remember(org + "/" + sha)
	return nil
}

func (t *l2Tier) fillWorker() {
	for {
		select {
		case <-t.ctx.Done():
			return
		case f := <-t.queue:
			ctx, cancel := context.WithTimeout(t.ctx, l2FillTimeout)
			if err := t.put(ctx, f.org, f.sha, f.raw); err != nil {
				t.fillsKO.Add(1)
			} else {
				t.fillsOK.Add(1)
			}
			cancel()
			t.release(f.org+"/"+f.sha, int64(len(f.raw)))
		}
	}
}

// pinningL2 is an L2 that can keep a block from eviction until its S3 copy
// exists (regionalcache.Manager).
type pinningL2 interface {
	PutPinned(ctx context.Context, sha string, blob []byte, until time.Time) (string, error)
	Unpin(ctx context.Context, sha string) error
}

// putPinned is the fast-ack write: the commit waits for it, and the node
// keeps the block until unpin (or until). It returns the node written to
// ("" when the L2 cannot say).
func (t *l2Tier) putPinned(ctx context.Context, org, sha string, raw []byte, until time.Time) (string, error) {
	if t.c == nil {
		return "", ErrStoreDisabled
	}
	t.syncPuts.Add(1)
	p, ok := t.c.(pinningL2)
	if !ok {
		err := t.put(ctx, org, sha, raw)
		if err != nil {
			t.syncFail.Add(1)
		}
		return "", err
	}
	frame, err := regionalcache.EncodeVolFrame(org, sha, EncodeEnvelope(raw))
	if err != nil {
		t.syncFail.Add(1)
		return "", err
	}
	node, err := p.PutPinned(ctx, regionalcache.VolKey(org, sha), frame, until)
	if err != nil {
		t.syncFail.Add(1)
		return "", err
	}
	t.remember(org + "/" + sha)
	return node, nil
}

// putPinnedHold is putPinned for a holder that lets go with unpin.
func (t *l2Tier) putPinnedHold(ctx context.Context, org, sha string, raw []byte, until time.Time) (string, error) {
	node, err := t.putPinned(ctx, org, sha, raw, until)
	if err == nil {
		t.mu.Lock()
		if t.holds == nil {
			t.holds = map[string]int{}
		}
		t.holds[org+"/"+sha]++
		t.mu.Unlock()
	}
	return node, err
}

// hold counts one more holder of a block pinned by an earlier process
// (recovered at start), released with unpin like any other.
func (t *l2Tier) hold(org, sha string) {
	t.mu.Lock()
	if t.holds == nil {
		t.holds = map[string]int{}
	}
	t.holds[org+"/"+sha]++
	t.mu.Unlock()
}

// unpinResult is what unpin did to the node's pin.
type unpinResult int

const (
	pinHeld     unpinResult = iota // another holder on this host still pins it
	pinReleased                    // the node let go of this host's pin
	pinLeft                        // left to run out on the node
)

// pinCaps reports what the pins of the node holding the block support:
// holder (each host's pin is its own) and extend. Both false for a node
// that has not said, or an L2 that cannot tell.
func (t *l2Tier) pinCaps(org, sha string) (holder, extend bool) {
	c, ok := t.c.(interface {
		PinCapsFor(sha string) (bool, bool)
	})
	if !ok {
		return false, false
	}
	return c.PinCapsFor(regionalcache.VolKey(org, sha))
}

// extendPin moves this host's pin of a block on the node to until without
// writing it again. regionalcache.ErrMiss: the node does not have it.
func (t *l2Tier) extendPin(ctx context.Context, org, sha string, until time.Time) error {
	c, ok := t.c.(interface {
		ExtendPin(ctx context.Context, sha string, until time.Time) error
	})
	if !ok {
		return regionalcache.ErrUnsupported
	}
	return c.ExtendPin(ctx, regionalcache.VolKey(org, sha), until)
}

// extendPins is extendPin for many blocks of an org: the result holds the
// blocks not extended, each with why (regionalcache.ErrMiss: the node does
// not have it; regionalcache.ErrUnsupported: it cannot extend). A node that
// takes batches gets one request per batch, an older one a request per
// block (the client's choice, from what the node said).
func (t *l2Tier) extendPins(ctx context.Context, org string, shas []string, until time.Time) map[string]error {
	c, ok := t.c.(interface {
		ExtendPins(ctx context.Context, keys []string, until time.Time) map[string]error
	})
	if !ok {
		failed := map[string]error{}
		for _, sha := range shas {
			if err := t.extendPin(ctx, org, sha, until); err != nil {
				failed[sha] = err
			}
		}
		return failed
	}
	keys := make([]string, len(shas))
	byKey := make(map[string]string, len(shas))
	for i, sha := range shas {
		keys[i] = regionalcache.VolKey(org, sha)
		byKey[keys[i]] = sha
	}
	failed := map[string]error{}
	for key, err := range c.ExtendPins(ctx, keys, until) {
		failed[byKey[key]] = err
	}
	return failed
}

// unpin lets go of one hold of a pinned block: stored, its copy is in S3
// (or stored as a recipe); else its holder gave up on it. The node is asked
// to unpin only when no other holder on this host is left. A node without
// holder pins keeps one pin per block, whoever took it, and another host's
// acknowledged commit may lean on it: there a block not stored is never
// unpinned, its pin runs out instead (pinLeft). Best effort: a failed unpin
// is pinLeft as well.
func (t *l2Tier) unpin(org, sha string, stored bool) unpinResult {
	k := org + "/" + sha
	t.mu.Lock()
	if n := t.holds[k]; n > 1 {
		t.holds[k] = n - 1
		t.mu.Unlock()
		return pinHeld
	}
	delete(t.holds, k)
	t.mu.Unlock()
	if holder, _ := t.pinCaps(org, sha); !stored && !holder {
		if _, ok := t.c.(pinningL2); ok {
			return pinLeft
		}
	}
	if !t.unpinNode(org, sha) {
		return pinLeft
	}
	return pinReleased
}

// unpinForeign releases a pin of a stored block another host took
// (volume.flush_l2), unless a holder on this host pins the same block. On a
// node with holder pins this releases only this host's own.
func (t *l2Tier) unpinForeign(org, sha string) {
	t.mu.Lock()
	held := t.holds[org+"/"+sha] > 0
	t.mu.Unlock()
	if !held {
		t.unpinNode(org, sha)
	}
}

func (t *l2Tier) unpinNode(org, sha string) bool {
	p, ok := t.c.(pinningL2)
	if !ok {
		return true
	}
	ctx, cancel := context.WithTimeout(t.ctx, 5*time.Second)
	defer cancel()
	return p.Unpin(ctx, regionalcache.VolKey(org, sha)) == nil
}

// held reports how many holders on this host pin the block.
func (t *l2Tier) held(org, sha string) int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.holds[org+"/"+sha]
}

func (t *l2Tier) stats() L2Stats {
	return L2Stats{
		Gets: t.gets.Load(), Hits: t.hits.Load(), Misses: t.misses.Load(), Errors: t.errs.Load(),
		Disabled: t.disabled.Load(), Hedged: t.hedged.Load(), HedgeWins: t.hedgeWins.Load(), BytesHit: t.bytesHit.Load(),
		FillsIn: t.fillsIn.Load(), FillsQ: t.fillsQ.Load(), FillsDup: t.fillsDup.Load(), FillsDrop: t.fillsDrop.Load(),
		FillsOK: t.fillsOK.Load(), FillsFail: t.fillsKO.Load(), SyncPuts: t.syncPuts.Load(), SyncFail: t.syncFail.Load(),
		QueueB: t.queueB.Load(), QueuePeak: t.peak.Load(),
	}
}

// logLoop writes one line a minute while there is L2 traffic.
func (t *l2Tier) logLoop() {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	var last L2Stats
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-tick.C:
			s := t.stats()
			if s.Gets == last.Gets && s.FillsIn == last.FillsIn && s.SyncPuts == last.SyncPuts {
				continue
			}
			last = s
			log.Printf("[vold] l2: gets=%d hits=%d misses=%d errors=%d disabled=%d hedged=%d hedge_wins=%d fills in=%d queued=%d dup=%d dropped=%d ok=%d failed=%d sync=%d/%d queue=%dMiB peak=%dMiB",
				s.Gets, s.Hits, s.Misses, s.Errors, s.Disabled, s.Hedged, s.HedgeWins, s.FillsIn, s.FillsQ, s.FillsDup,
				s.FillsDrop, s.FillsOK, s.FillsFail, s.SyncPuts, s.SyncFail, s.QueueB>>20, s.QueuePeak>>20)
		}
	}
}

// L2Stats is the daemon's volume L2 traffic.
func (d *Daemon) L2Stats() L2Stats { return d.l2.stats() }

// fetch loads one block for L1: through the L2 when the mount's policy
// allows it (demand faults), else from the store directly (readahead).
//
// A block in no store at all may be one a fast-acked commit on another host
// holds on that host and the L2 until its S3 PUT lands: the read retries for
// up to blockWait before it fails.
func (d *Daemon) fetch(ctx context.Context, org, sha string, useL2 bool) ([]byte, error) {
	s3 := func(c context.Context) ([]byte, error) {
		if d.cfg.Store == nil {
			return nil, ErrStoreDisabled
		}
		return d.cfg.Store.Get(c, org, sha)
	}
	get := s3
	if useL2 && d.l2.c != nil {
		get = func(c context.Context) ([]byte, error) {
			b, fromL2, err := d.l2.readThrough(c, org, sha, s3)
			if fromL2 {
				d.l1.markFromL2(org, sha)
			}
			return b, err
		}
	}
	b, err := get(ctx)
	if err == nil || !errors.Is(err, fs.ErrNotExist) || !useL2 {
		return b, err
	}
	deadline := time.Now().Add(blockWait)
	for i := 0; time.Now().Before(deadline); i++ {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(min(time.Duration(i+1)*250*time.Millisecond, 2*time.Second)):
		}
		if b, err = get(ctx); err == nil || !errors.Is(err, fs.ErrNotExist) {
			return b, err
		}
	}
	return nil, err
}

// blockWait bounds how long a read waits for a missing block to appear.
const blockWait = 30 * time.Second

// BlockFor serves the gateway's block fallback: a block this host holds in
// L1 (a fast-acked one waits there, pinned, for its PUT) or the L2 has.
func (d *Daemon) BlockFor(ctx context.Context, org, sha string) ([]byte, error) {
	if validSha(sha) != nil {
		return nil, fmt.Errorf("bad sha %q", sha)
	}
	if d.l1.Has(org, sha) {
		buf := make([]byte, BlockSize)
		if _, err := d.l1.ReadAt(ctx, org, sha, buf, 0, func(context.Context) ([]byte, error) { return nil, fs.ErrNotExist }); err == nil && sum(buf).String() == sha {
			return buf, nil
		}
	}
	return d.l2.get(ctx, org, sha)
}
