package metad

import (
	"fmt"
	"log"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Per-org fairness at metad's front door.
//
// Every volume one metad process serves shares its commit path: the
// shared-mode slots (liveness.go shared; a shared op, a shared group or a
// hot-file group holds one for its transaction), whose limit shrinks to its
// floor when commits are slow. Before this file the slots were granted in
// arrival order, so one org that kept a few hundred writers busy filled the
// queue and another org's op waited behind all of it, up to sharedMaxWait,
// and was then shed with EBUSY (the files API answers that 503
// "the volume is busy"). Two things now keep orgs apart:
//
//  1. Fair slots. A free slot goes to the waiting org that holds the fewest
//     (fairSem): a quiet org's op is granted at the next release, whatever
//     backlog a busy org has queued.
//  2. A write budget per org (orgWrites): a token bucket over the write
//     ops (shared mutations, and the ops of lease batches) an org sends to
//     this process. A shared mutation over the budget waits for its tokens
//     up to sharedMaxWait, else it is shed with EBUSY and a RetryMs hint (the
//     client waits and resends, as for any shed); a lease batch only waits,
//     never fails. Other orgs' buckets are untouched.
//
// An org is the volume's recorded org (volorg.go); a volume without one is a
// tenant of its own.

var (
	// orgWriteOps: the default write ops per second one org may send to one
	// metad process, sustained; orgWriteBurst: what it may send at once.
	// Both far above what one org has been designed to need (a team's
	// ~6.4k ops/s steady and 50k burst, docs/internal/shared-fs-10k.md):
	// the default is a backstop against one org taking a whole process,
	// not a sizing knob, and binds no ordinary org. An org gets its own
	// through the control plane (limits.org_overrides[org].sfsWriteOpsPerSec,
	// sent with the metering pass) or PUT /org/{org}/write-ops.
	orgWriteOps   = envInt("SFS_ORG_WRITE_OPS", 10_000)
	orgWriteBurst = envInt("SFS_ORG_WRITE_BURST", 50_000)
)

// orgOverrideTTL: how long a process keeps an org's override before it
// reads it from the store again (another metad, or the control plane
// through a peer, may have changed it).
const orgOverrideTTL = time.Minute

// tenant: the org fairness and the write budget count this volume under.
func (v *Volume) tenant() string {
	if o, err := v.org(); err == nil && o != "" {
		return o
	}
	return "~" + v.name
}

// ---- fair slots ----

// fairSem: a counting semaphore whose limit moves (AIMD, liveness.go), and
// whose free slots go to the waiting org that holds the fewest; each org's
// own waiters are served in arrival order.
type fairSem struct {
	mu      sync.Mutex
	n       int64
	lim     aimd
	held    map[string]int64
	q       map[string][]*fsWaiter
	waiting int
}

type fsWaiter struct{ ready chan struct{} }

func (s *fairSem) init(v, lo, hi int64) {
	s.lim.init(v, lo, hi)
	s.held, s.q = map[string]int64{}, map[string][]*fsWaiter{}
}

// acquire takes a slot for org, waiting up to wait; false = shed.
func (s *fairSem) acquire(org string, wait time.Duration) bool {
	s.mu.Lock()
	if s.waiting == 0 && s.n < s.lim.limit() {
		s.takeLocked(org)
		s.mu.Unlock()
		return true
	}
	w := &fsWaiter{ready: make(chan struct{})}
	s.q[org] = append(s.q[org], w)
	s.waiting++
	s.grantLocked()
	s.mu.Unlock()
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-w.ready:
		return true
	case <-t.C:
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-w.ready: // granted as it gave up: keep it
		return true
	default:
	}
	q := s.q[org]
	for i, x := range q {
		if x == w {
			q = append(q[:i], q[i+1:]...)
			break
		}
	}
	if len(q) == 0 {
		delete(s.q, org)
	} else {
		s.q[org] = q
	}
	s.waiting--
	return false
}

func (s *fairSem) release(org string) {
	s.mu.Lock()
	s.n--
	if s.held[org]--; s.held[org] <= 0 {
		delete(s.held, org)
	}
	s.grantLocked()
	s.mu.Unlock()
}

// grant hands out the slots a raised limit freed.
func (s *fairSem) grant() {
	s.mu.Lock()
	s.grantLocked()
	s.mu.Unlock()
}

func (s *fairSem) takeLocked(org string) {
	s.n++
	s.held[org]++
}

func (s *fairSem) grantLocked() {
	for s.waiting > 0 && s.n < s.lim.limit() {
		pick, least := "", int64(math.MaxInt64)
		for o := range s.q {
			// ties go to whichever the map yields first: random, so fair
			// over time
			if h := s.held[o]; h < least {
				pick, least = o, h
			}
		}
		q := s.q[pick]
		w := q[0]
		if len(q) == 1 {
			delete(s.q, pick)
		} else {
			s.q[pick] = q[1:]
		}
		s.waiting--
		s.takeLocked(pick)
		close(w.ready)
	}
}

// ---- write budget ----

type orgWrites struct {
	srv *Server
	mu  sync.Mutex
	m   map[string]*orgBucket
}

type orgBucket struct {
	mu          sync.Mutex
	tokens      float64
	last        time.Time
	rate, burst float64 // effective
	ovr         bool    // rate/burst are the org's own
	ovrAt       time.Time
	loading     bool

	ops, throttled, shed, waitUs atomic.Int64
	logOps, logThr, logShed      int64 // at the last log line
	logWaitUs                    int64
}

func (s *Server) orgWriteKey(org string) []byte { return pack(s.cfg.Prefix+"-orgw", org) }

func (w *orgWrites) bucket(org string) *orgBucket {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.m == nil {
		w.m = map[string]*orgBucket{}
	}
	b := w.m[org]
	if b == nil {
		b = &orgBucket{rate: float64(orgWriteOps), burst: float64(orgWriteBurst), tokens: float64(orgWriteBurst), last: time.Now()}
		w.m[org] = b
	}
	return b
}

// refresh reads org's override from the store when the copy held is older
// than orgOverrideTTL (in the background: the op that notices does not
// wait for it; the first ones of an org run on the default).
func (w *orgWrites) refresh(org string, b *orgBucket) {
	if w.srv == nil || strings.HasPrefix(org, "~") {
		return
	}
	b.mu.Lock()
	due := !b.loading && time.Since(b.ovrAt) > orgOverrideTTL
	if due {
		b.loading = true
	}
	b.mu.Unlock()
	if !due {
		return
	}
	go func() {
		r, err := w.srv.kv.Read(func(tx Tx) (any, error) { return tx.Get(w.srv.orgWriteKey(org)).Get() })
		b.mu.Lock()
		defer b.mu.Unlock()
		b.loading = false
		if err != nil {
			return // try again on a later op
		}
		raw, _ := r.([]byte)
		ops, burst, ok := parseOrgWrite(string(raw))
		b.setLocked(ops, burst, ok)
		b.ovrAt = time.Now()
	}()
}

func (b *orgBucket) setLocked(ops, burst int64, ovr bool) {
	if !ovr {
		ops, burst = int64(orgWriteOps), int64(orgWriteBurst)
	}
	b.rate, b.burst, b.ovr = float64(ops), float64(burst), ovr
	b.tokens = min(b.tokens, b.burst)
}

// "ops,burst" as stored; "" = none.
func parseOrgWrite(s string) (ops, burst int64, ok bool) {
	a, c, found := strings.Cut(s, ",")
	if !found {
		return 0, 0, false
	}
	o, e1 := strconv.ParseInt(a, 10, 64)
	bu, e2 := strconv.ParseInt(c, 10, 64)
	if e1 != nil || e2 != nil || o <= 0 || bu <= 0 {
		return 0, 0, false
	}
	return o, bu, true
}

// SetOrgWriteOps sets org's write budget on every metad of the store: ops
// per second sustained, burst at once (burst 0: 5 s of ops). ops 0 clears
// it (the default applies). This process applies it at once; the others
// within orgOverrideTTL.
func (s *Server) SetOrgWriteOps(org string, ops, burst int64) error {
	if !validOrg(org) {
		return errBadOrg
	}
	if ops < 0 || burst < 0 {
		return fmt.Errorf("write ops and burst must be >= 0")
	}
	if ops > 0 && burst == 0 {
		burst = ops * 5
	}
	b := s.orgw.bucket(org)
	b.mu.Lock()
	same := !b.ovrAt.IsZero() && time.Since(b.ovrAt) < orgOverrideTTL && b.ovr == (ops > 0) &&
		(ops == 0 || b.rate == float64(ops) && b.burst == float64(burst))
	b.mu.Unlock()
	if same {
		return nil // the control plane names every org on every metering pass
	}
	want := ""
	if ops > 0 {
		want = fmt.Sprintf("%d,%d", ops, burst)
	}
	_, _, _, err := s.kv.Update(func(tx Tx) (any, error) {
		k := s.orgWriteKey(org)
		cur := must(tx.Get(k))
		switch {
		case string(cur) == want:
		case want == "":
			tx.Clear(k)
		default:
			tx.Set(k, []byte(want))
		}
		return nil, nil
	})
	if err != nil {
		return err
	}
	b.mu.Lock()
	b.setLocked(ops, burst, ops > 0)
	b.ovrAt = time.Now()
	b.mu.Unlock()
	return nil
}

// take spends n write tokens of org. The tokens are taken at once when
// there are enough; otherwise the caller waits until the bucket refills to
// cover them. A wait past maxWait (>= 0) is not taken: ok = false and wait
// is how long it would have been (a shed). maxWait < 0: always taken, the
// wait capped at -maxWait (the debt stays: the org's next takes wait for it).
func (w *orgWrites) take(org string, n int, maxWait time.Duration) (wait time.Duration, ok bool) {
	b := w.bucket(org)
	w.refresh(org, b)
	b.mu.Lock()
	now := time.Now()
	if b.rate <= 0 {
		b.mu.Unlock()
		b.ops.Add(int64(n))
		return 0, true
	}
	b.tokens = min(b.burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
	b.last = now
	need := float64(n)
	if b.tokens >= need {
		b.tokens -= need
		b.mu.Unlock()
		b.ops.Add(int64(n))
		return 0, true
	}
	wait = time.Duration((need - b.tokens) / b.rate * float64(time.Second))
	if maxWait >= 0 && wait > maxWait {
		b.mu.Unlock()
		b.shed.Add(1)
		return wait, false
	}
	// a reservation: later takes wait behind it (the debt held to what
	// orgBatchMaxWait repays, so a flood of batches cannot pile up more)
	b.tokens = max(b.tokens-need, -b.rate*orgBatchMaxWait.Seconds())
	b.mu.Unlock()
	b.throttled.Add(1)
	b.ops.Add(int64(n))
	if maxWait < 0 {
		wait = min(wait, -maxWait)
	}
	b.waitUs.Add(wait.Microseconds())
	time.Sleep(wait)
	return wait, true
}

// admitWrite charges one shared mutation of v to its org's budget: false
// with the shed answer when the org is over it for longer than
// sharedMaxWait.
func (v *Volume) admitWrite() (*wire2.Resp, bool) {
	wait, ok := v.srv.orgw.take(v.tenant(), 1, sharedMaxWait)
	if ok {
		return nil, true
	}
	v.srv.live.shed.Add(1)
	ms := int(min(max(wait.Milliseconds(), 50), 5000))
	return &wire2.Resp{Errno: wire2.EBUSY, Detail: "metad: the org's write budget is spent, retry", RetryMs: ms}, false
}

// orgBatchMaxWait: the longest a lease batch waits for its org's tokens. It
// is never refused (its lease is renewed apart, liveness.go), only slower.
const orgBatchMaxWait = 10 * time.Second

// admitBatch charges a lease batch's ops to its org's budget, waiting for
// them (at most orgBatchMaxWait).
func (v *Volume) admitBatch(n int) {
	if n <= 0 {
		return
	}
	v.srv.orgw.take(v.tenant(), n, -orgBatchMaxWait)
}

// out: per-org counters for /stats (the busiest first, at most 50).
func (w *orgWrites) out() []map[string]any {
	w.mu.Lock()
	type row struct {
		org string
		b   *orgBucket
	}
	rows := make([]row, 0, len(w.m))
	for o, b := range w.m {
		rows = append(rows, row{o, b})
	}
	w.mu.Unlock()
	sort.Slice(rows, func(i, j int) bool { return rows[i].b.ops.Load() > rows[j].b.ops.Load() })
	if len(rows) > 50 {
		rows = rows[:50]
	}
	out := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		b := r.b
		b.mu.Lock()
		rate, burst, ovr := b.rate, b.burst, b.ovr
		b.mu.Unlock()
		out = append(out, map[string]any{"org": r.org, "ops": b.ops.Load(), "throttled": b.throttled.Load(), "shed": b.shed.Load(),
			"wait_us_total": b.waitUs.Load(), "ops_per_s_limit": rate, "burst": burst, "override": ovr})
	}
	return out
}

// orgLogEvery: how often a process logs the orgs that were throttled or
// shed since the last line (every org's counters are in /stats org_writes).
const orgLogEvery = time.Minute

// orgIdleDrop: an org's bucket that sent nothing for this long, on the
// default budget, is dropped (the map stays the size of the active orgs).
const orgIdleDrop = 10 * time.Minute

// logLoop logs one line per org that was throttled or shed in the last
// interval, with its ops/s, throttled and shed counts and wait.
func (w *orgWrites) logLoop(quit <-chan struct{}) {
	t := time.NewTicker(orgLogEvery)
	defer t.Stop()
	for {
		select {
		case <-quit:
			return
		case <-t.C:
		}
		w.logOnce(orgLogEvery)
	}
}

func (w *orgWrites) logOnce(every time.Duration) {
	w.mu.Lock()
	bs := make(map[string]*orgBucket, len(w.m))
	for o, b := range w.m {
		bs[o] = b
	}
	w.mu.Unlock()
	for o, b := range bs {
		ops, thr, shed, wu := b.ops.Load(), b.throttled.Load(), b.shed.Load(), b.waitUs.Load()
		b.mu.Lock()
		dOps, dThr, dShed, dWait := ops-b.logOps, thr-b.logThr, shed-b.logShed, wu-b.logWaitUs
		b.logOps, b.logThr, b.logShed, b.logWaitUs = ops, thr, shed, wu
		rate := b.rate
		idle := dOps == 0 && !b.ovr && !b.loading && time.Since(b.last) > orgIdleDrop
		b.mu.Unlock()
		if idle {
			// idle on the default: forgotten (it starts again full)
			w.mu.Lock()
			if w.m[o] == b {
				delete(w.m, o)
			}
			w.mu.Unlock()
		}
		if dThr == 0 && dShed == 0 {
			continue
		}
		log.Printf("metad org-writes org=%s ops_per_s=%.0f limit=%.0f throttled=%d shed=%d wait_ms=%d",
			o, float64(dOps)/every.Seconds(), rate, dThr, dShed, dWait/1000)
	}
}
