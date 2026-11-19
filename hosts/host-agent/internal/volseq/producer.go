package volseq

import (
	"bytes"
	"errors"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// Hooks are what a producer asks the host about.
type Hooks interface {
	// Skip: a path the stream never carries (a temp file of the replica's
	// own syncs, a SQLite database or one of its sidecars, a path the log
	// never fast-paths).
	Skip(p string) bool
	// Busy: a guest holds this file open for writing (nodefs.Hub.Writing).
	Busy(st Stat) bool
	// Base is what the mount knows at p when the table has no record: the
	// version its commit or a sync left there ("" nothing), whether that is
	// a folder, and whether it knows at all.
	Base(p string) (vid string, dir, known bool)
}

// ProducerConfig sets a producer up. Zero durations take the defaults.
type ProducerConfig struct {
	ReplicaID string
	Epoch     int
	Boot      string
	FS        FS
	Versions  *Versions
	Hooks     Hooks
	// Signal is poked (never blocking) whenever ops are queued.
	Signal chan struct{}

	// Debounce: a path is read this long after its last change (a write
	// burst, a create then a rename); MaxDelay bounds how long a busy
	// directory keeps a change waiting.
	Debounce, MaxDelay time.Duration
	// BusyRetry, BusyGiveUp: a file a guest still holds open for writing is
	// looked at again this often (and at once when it is closed). Past
	// BusyGiveUp it is not looked at again until its next change or its
	// close; the commit carries it meanwhile. Its version is kept, so the
	// version the guest closes is streamed at once.
	BusyRetry, BusyGiveUp time.Duration
	// UnknownFor: a path whose version this host lost track of is not
	// streamed for this long (its commit records it meanwhile).
	UnknownFor time.Duration
	// MaxQueue, MaxQueueBytes bound what waits for the control plane; past
	// either, changes are left to the commit.
	MaxQueue, MaxQueueBytes int
	Logf                    func(format string, args ...any)
}

func (c *ProducerConfig) defaults() {
	if c.Debounce <= 0 {
		c.Debounce = time.Millisecond
	}
	if c.MaxDelay <= 0 {
		c.MaxDelay = 5 * time.Millisecond
	}
	if c.BusyRetry <= 0 {
		c.BusyRetry = 25 * time.Millisecond
	}
	if c.BusyGiveUp <= 0 {
		c.BusyGiveUp = 2 * time.Second
	}
	if c.UnknownFor <= 0 {
		c.UnknownFor = 60 * time.Second
	}
	if c.MaxQueue <= 0 {
		c.MaxQueue = 20000
	}
	if c.MaxQueueBytes <= 0 {
		c.MaxQueueBytes = 64 << 20
	}
	if c.Logf == nil {
		c.Logf = func(string, ...any) {}
	}
}

// ProducerStats count what a producer did.
type ProducerStats struct {
	Made, Skipped, Dropped, Busy, Acked int64
	Queued                              int
}

// Producer turns one replica's guest changes into ops.
type Producer struct {
	cfg ProducerConfig
	// Timer.Reset may start another callback before its previous one returns.
	// Serialize snapshots through queue publication, without blocking Note on reads.
	flushMu sync.Mutex

	mu      sync.Mutex
	dirty   map[string]time.Time // path -> first noted since its last read
	reading map[string]time.Time // notes currently being snapshotted
	busy    map[string]time.Time // path -> first found busy
	unknown map[string]time.Time // path -> when its version was lost
	queue   []Op
	bytes   int
	next    int64
	timer   *time.Timer
	first   time.Time // the oldest dirty note not read yet
	closed  bool
	stats   ProducerStats
}

func NewProducer(cfg ProducerConfig) *Producer {
	cfg.defaults()
	return &Producer{cfg: cfg, dirty: map[string]time.Time{}, busy: map[string]time.Time{}, unknown: map[string]time.Time{}}
}

func (p *Producer) ReplicaID() string { return p.cfg.ReplicaID }
func (p *Producer) Epoch() int        { return p.cfg.Epoch }
func (p *Producer) Boot() string      { return p.cfg.Boot }

// Note is a guest's change at path (or its handle's close). It only marks
// the path; the read happens Debounce later, off the caller.
func (p *Producer) Note(rel string) {
	if rel == "" || rel == "." {
		return
	}
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	if _, ok := p.dirty[rel]; !ok {
		p.dirty[rel] = now
	}
	if p.first.IsZero() {
		p.first = now
	}
	wait := p.cfg.Debounce
	if left := p.cfg.MaxDelay - now.Sub(p.first); left < wait {
		wait = max(left, 0)
	}
	p.armLocked(wait)
}

func (p *Producer) hasPendingChange(rel string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, dirty := p.dirty[rel]
	_, reading := p.reading[rel]
	return p.closed || dirty || reading
}

// No remote RPC or snapshot read belongs in apply: only the guarded local
// placement and its version publication. Note cannot complete between the
// final freshness check and that placement.
func (p *Producer) applyUnchanged(rel string, generation uint64, apply func() (bool, error)) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, dirty := p.dirty[rel]
	_, reading := p.reading[rel]
	if p.closed || dirty || reading || !p.cfg.Versions.unchanged(rel, generation) {
		return false, nil
	}
	return apply()
}

func (p *Producer) armLocked(d time.Duration) {
	if p.timer == nil {
		p.timer = time.AfterFunc(d, p.Flush)
		return
	}
	p.timer.Reset(d)
}

// Flush reads every dirty path now and queues its ops.
func (p *Producer) Flush() {
	p.flushMu.Lock()
	defer p.flushMu.Unlock()

	p.mu.Lock()
	if p.closed || len(p.dirty) == 0 {
		p.mu.Unlock()
		return
	}
	paths := make([]string, 0, len(p.dirty))
	for k := range p.dirty {
		paths = append(paths, k)
	}
	dirty := p.dirty
	p.reading = dirty
	p.dirty = map[string]time.Time{}
	p.first = time.Time{}
	p.mu.Unlock()

	ops, retry := p.read(paths, dirty)

	p.mu.Lock()
	defer p.mu.Unlock()
	p.reading = nil
	if p.closed {
		return
	}
	queued := false
	for _, o := range ops {
		if len(p.queue) >= p.cfg.MaxQueue || p.bytes+len(o.Data) > p.cfg.MaxQueueBytes {
			// The control plane is away: the commit carries it, and the
			// path's version is not this host's to vouch for any more.
			p.stats.Dropped++
			p.unknown[o.Path] = time.Now()
			continue
		}
		p.next++
		o.ClientSeq = p.next
		p.queue = append(p.queue, o)
		p.bytes += len(o.Data)
		p.stats.Made++
		queued = true
	}
	if len(retry) > 0 {
		now := time.Now()
		for _, r := range retry {
			if _, ok := p.dirty[r]; !ok {
				p.dirty[r] = now
			}
		}
		if p.first.IsZero() {
			p.first = now
		}
		p.armLocked(p.cfg.BusyRetry)
	}
	if queued && p.cfg.Signal != nil {
		select {
		case p.cfg.Signal <- struct{}{}:
		default:
		}
	}
}

// change is one path's op, in the order a receiver must apply them.
type change struct {
	op    Op
	depth int
	order int // 0 mkdir, 1 file, 2 rmdir
}

// read looks at each path and makes its op; retry are paths a guest still
// writes.
func (p *Producer) read(paths []string, dirty map[string]time.Time) (ops []Op, retry []string) {
	var out []change
	now := time.Now()
	for _, rel := range paths {
		c, again := p.readOne(rel, dirty, now)
		if again {
			retry = append(retry, rel)
			continue
		}
		if c != nil {
			out = append(out, *c)
		}
	}
	// Folders made first, parents before children; then files; then
	// folders removed, children before parents.
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.order != b.order {
			return a.order < b.order
		}
		if a.order == 2 {
			return a.depth > b.depth
		}
		if a.depth != b.depth {
			return a.depth < b.depth
		}
		return a.op.Path < b.op.Path
	})
	for _, c := range out {
		ops = append(ops, c.op)
	}
	return ops, retry
}

func depthOf(p string) int { return strings.Count(p, "/") }

var sqliteMagic = []byte("SQLite format 3\x00")

// baseOf is the version a change at rel replaces: the table's, else the
// mount's. ok is false when neither knows.
func (p *Producer) baseOf(rel string) (v Version, ok bool) {
	if t, has := p.cfg.Versions.Get(rel); has {
		if t.Unknown {
			return v, false
		}
		return t, true
	}
	vid, dir, known := p.cfg.Hooks.Base(rel)
	if !known {
		return v, false
	}
	if vid == "" {
		return Version{Gone: true}, true
	}
	return Version{Vid: vid, Dir: dir}, true
}

func (p *Producer) isUnknown(rel string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	t, ok := p.unknown[rel]
	if ok && now.Sub(t) > p.cfg.UnknownFor {
		delete(p.unknown, rel)
		return false
	}
	return ok
}

func (p *Producer) lose(rel string) {
	p.mu.Lock()
	p.unknown[rel] = time.Now()
	p.mu.Unlock()
	p.cfg.Versions.Forget(rel)
}

func (p *Producer) skip() {
	p.mu.Lock()
	p.stats.Skipped++
	p.mu.Unlock()
}

func (p *Producer) readOne(rel string, dirty map[string]time.Time, now time.Time) (c *change, again bool) {
	busy := false
	defer func() {
		if !busy {
			// Only an unbroken run of busy looks counts toward the give-up.
			p.mu.Lock()
			delete(p.busy, rel)
			p.mu.Unlock()
		}
	}()
	if p.cfg.Hooks.Skip(rel) || p.isUnknown(rel, now) {
		p.skip()
		return nil, false
	}
	st, err := p.cfg.FS.Lstat(rel)
	if err != nil {
		p.cfg.Logf("[volseq] %s %s: %v", p.cfg.ReplicaID, rel, err)
		p.skip()
		return nil, false
	}
	cur, hasRec := p.cfg.Versions.Get(rel)
	// A guest note can change same-size bytes within one timestamp tick, or
	// restore mtime explicitly. Matching metadata cannot skip a regular-file
	// snapshot; sync/apply still use Stat.Same for their guarded renames.
	if hasRec && !cur.Unknown && !cur.Gone && st.Exists && !st.IsReg() && cur.At.Same(st) {
		return nil, false
	}
	if hasRec && cur.Gone && !st.Exists {
		return nil, false
	}
	base, known := p.baseOf(rel)
	switch {
	case !st.Exists:
		if !known || base.Gone {
			p.skip()
			return nil, false // nothing known was there
		}
		op := "del"
		if base.Dir {
			op = "rmdir"
		}
		p.cfg.Versions.Set(rel, Version{Gone: true, Vid: base.base()})
		order := 1
		if op == "rmdir" {
			order = 2
		}
		return &change{op: Op{Path: rel, Op: op, BaseVid: base.base(), made: now}, depth: depthOf(rel), order: order}, false

	case st.IsDir():
		if !known || !base.Gone {
			if known && !base.Dir {
				p.lose(rel) // a type change
			}
			p.skip()
			return nil, false // a folder already there: its own metadata is the commit's
		}
		// A new folder. If something is in it that changed nowhere here
		// (it was moved in whole), the tree is the commit's.
		kids, err := p.cfg.FS.Children(rel)
		if err != nil {
			p.skip()
			return nil, false
		}
		for _, k := range kids {
			if _, ok := dirty[path.Join(rel, k)]; !ok {
				p.lose(rel)
				p.skip()
				return nil, false
			}
		}
		vid := NewVid()
		p.cfg.Versions.Set(rel, Version{Vid: vid, Dir: true, At: st})
		return &change{op: Op{Path: rel, Op: "mkdir", Vid: vid, Mode: st.Mode, UID: st.UID, GID: st.GID, MtimeNs: st.MtimeNs, made: now},
			depth: depthOf(rel), order: 0}, false

	case st.IsReg():
		if st.Nlink > 1 || st.Size > InlineMax || known && base.Dir {
			p.lose(rel) // a hard link, a big file, a type change: the commit's
			p.skip()
			return nil, false
		}
		if !known {
			p.skip() // nothing here can tell what it replaced (the next change may)
			return nil, false
		}
		if p.cfg.Hooks.Busy(st) {
			p.mu.Lock()
			first, ok := p.busy[rel]
			if !ok {
				first = now
				p.busy[rel] = now
			}
			p.stats.Busy++
			p.mu.Unlock()
			if now.Sub(first) > p.cfg.BusyGiveUp {
				// Held open for long: wait for its next note (a change or
				// the close) instead of polling. Not lost: what the table
				// knows is still what the other replicas were handed, so
				// the version closed is streamed on that base.
				return nil, false
			}
			busy = true
			return nil, true
		}
		data, st2, err := p.cfg.FS.ReadFile(rel, InlineMax)
		if errors.Is(err, ErrChanged) {
			return nil, true
		}
		if err != nil {
			p.skip()
			return nil, false
		}
		if len(data) >= 16 && bytes.HasPrefix(data, sqliteMagic) {
			p.lose(rel)
			p.skip()
			return nil, false
		}
		vid := NewVid()
		p.cfg.Versions.Set(rel, Version{Vid: vid, At: st2})
		return &change{op: Op{Path: rel, Op: "put", Vid: vid, BaseVid: base.base(), Size: int64(len(data)), Data: data,
			Mode: st2.Mode, UID: st2.UID, GID: st2.GID, MtimeNs: st2.MtimeNs, made: now}, depth: depthOf(rel), order: 1}, false
	}
	// A link, a device, a socket: the commit's.
	p.lose(rel)
	p.skip()
	return nil, false
}

// Pending is what waits for the control plane, oldest first, at most maxOps
// ops and maxBytes of data (at least one op).
func (p *Producer) Pending(maxOps, maxBytes int) []Op {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []Op
	n := 0
	for _, o := range p.queue {
		if len(out) >= maxOps || (len(out) > 0 && n+len(o.Data) > maxBytes) {
			break
		}
		out = append(out, o)
		n += len(o.Data)
	}
	return out
}

// Ack drops the ops the control plane has decided (every one at or below
// upTo).
func (p *Producer) Ack(upTo int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	k := 0
	for k < len(p.queue) && p.queue[k].ClientSeq <= upTo {
		p.bytes -= len(p.queue[k].Data)
		k++
	}
	p.stats.Acked += int64(k)
	p.queue = append([]Op(nil), p.queue[k:]...)
}

// Oldest is when the oldest waiting op was read (zero when none waits).
func (p *Producer) Oldest() time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.queue) == 0 {
		return time.Time{}
	}
	return p.queue[0].made
}

func (p *Producer) Stats() ProducerStats {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.stats
	s.Queued = len(p.queue)
	return s
}

// Close stops the producer; what it queued is dropped (the commit carries it).
func (p *Producer) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	if p.timer != nil {
		p.timer.Stop()
	}
	p.queue = nil
}
