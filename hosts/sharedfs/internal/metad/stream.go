package metad

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// tailer is the one log tail per (metad, volume): it watches ("head"),
// range-reads the 16 log buckets after its cursor in one snapshot, merges by
// versionstamp and appends the batch to an in-memory ring that subscriber
// writer goroutines pull from. It never writes to a socket.
type tailer struct {
	v *Volume

	mu       sync.Mutex
	groups   []*evGroup
	start    []byte // the ring holds every event with stamp > start
	cursor   []byte // every event ≤ cursor has been read
	cumEnd   int64
	retBytes int64
	subs     map[*conn]struct{}

	kick chan struct{}
	// waiter: a commit whose writer blocks until its own event arrives
	// (a shared-mode op: the client's settle); it also ends a poll pause
	waiter chan struct{}
	ready  chan struct{}
	quit   chan struct{}

	dead      bool // guarded by v.tailMu + mu
	idleSince time.Time

	reads, events atomic.Int64
}

type evGroup struct {
	first, last []byte
	n           int
	cum         int64
	frame       []byte // full FEvents frame incl. length prefix
}

const (
	tailBatch = 2000 // per bucket per read
	// The ring is only a fan-out cache: a subscriber behind it reads the log
	// from FDB directly, so it can stay small. A tailer with no subscribers
	// for tailIdle drops its ring and exits (one per volume otherwise lived
	// forever, each holding up to the ring cap: the 8.8 GB live-unit leak).
	ringMaxBytes = 32 << 20
)

var tailIdle = 60 * time.Second

var tailPoll = time.Duration(envInt("SFS_TAIL_POLL_US", 2000)) * time.Microsecond

var tailPollOff = os.Getenv("SFS_TAIL_POLL_OFF") != ""

var tailDebug = os.Getenv("SFS_TAILDEBUG") != ""

// tailPause: the tailer's pause after a busy read (Config.tailPoll, else
// the SFS_TAIL_POLL_US default).
func (s *Server) tailPause() time.Duration {
	if s.cfg.tailPoll > 0 {
		return s.cfg.tailPoll
	}
	return tailPoll
}

// subscribe returns the volume's live tailer with c registered on it
// (creating the tailer if there is none), atomically with respect to an
// idle tailer exiting.
func (v *Volume) subscribe(c *conn) *tailer {
	v.tailMu.Lock()
	t := v.tail.Load()
	if t == nil || t.dead {
		t = &tailer{v: v, subs: map[*conn]struct{}{}, kick: make(chan struct{}, 1),
			waiter: make(chan struct{}, 1), ready: make(chan struct{}), quit: v.srv.quit}
		v.tail.Store(t)
		go t.run()
	}
	t.mu.Lock()
	t.subs[c] = struct{}{}
	t.mu.Unlock()
	v.tailMu.Unlock()
	<-t.ready
	return t
}

// idleExit: true if the tailer had no subscribers for tailIdle; it is then
// unpublished so the next subscriber starts a fresh one.
func (t *tailer) idleExit() bool {
	t.v.tailMu.Lock()
	defer t.v.tailMu.Unlock()
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.subs) > 0 {
		t.idleSince = time.Time{}
		return false
	}
	if t.idleSince.IsZero() {
		t.idleSince = time.Now()
		return false
	}
	if time.Since(t.idleSince) < tailIdle {
		return false
	}
	t.dead = true
	t.groups, t.retBytes = nil, 0
	if t.v.tail.Load() == t {
		t.v.tail.Store(nil)
	}
	return true
}

func (t *tailer) kickNow() {
	select {
	case t.kick <- struct{}{}:
	default:
	}
}

// kickWaiter: kickNow for a commit whose writer is waiting for its own
// event; it ends a poll pause too. Batches (lease.go) and land do not wait
// for theirs and keep the pause: on FDB a tail read right after every
// batch commit made a leased fsync 1.5x slower (jang, 2026-12-08).
func (t *tailer) kickWaiter() {
	select {
	case t.waiter <- struct{}{}:
	default:
	}
	t.kickNow()
}

// readLog reads events with stamp > cursor (up to tailBatch per bucket) in
// one snapshot. more: a bucket was truncated, read again right away.
func readLog(kv KV, k *keys, cursor []byte, limit int) (evs []wire2.Event, next []byte, more bool, err error) {
	evs, next, _, more, err = readLogHead(kv, k, cursor, limit)
	return
}

// readLogHead is readLog that also returns the head it read: the value to
// watch for a change. next can be past it (a cursor at the head moves up to
// the log floor).
func readLogHead(kv KV, k *keys, cursor []byte, limit int) (evs []wire2.Event, next, head []byte, more bool, err error) {
	type res struct {
		evs  []wire2.Event
		next []byte
		head []byte
		more bool
	}
	r, err := kv.ReadHi(func(tx Tx) (any, error) {
		hF := tx.Get(k.head())
		var flF Future
		if cursor != nil {
			flF = tx.Get(k.logFloorKey())
		}
		var fs [logBuckets]RangeFuture
		var pre [logBuckets][]byte
		for b := 0; b < logBuckets; b++ {
			pre[b] = k.logPrefix(b)
			begin := cat(pre[b], []byte{0x00})
			if cursor != nil {
				// past every key of the cursor's txn: plain events are
				// prefix|stamp, batch/land events prefix|stamp|u16 part
				begin = cat(pre[b], cursor, []byte{0xff, 0xff, 0x00})
			}
			fs[b] = tx.GetRange(begin, cat(pre[b], []byte{0xff}), limit)
		}
		head := must(hF)
		var floor []byte
		if flF != nil {
			if fl := must(flF); fl != nil && bytes.Compare(cursor, fl) < 0 {
				if logTrimmedPast(cursor, head, fl) {
					// entries after cursor were trimmed (in this snapshot
					// or before): the reader cannot continue from cursor
					return nil, errLogTrimmed
				}
				floor = fl
			}
		}
		var cutoff []byte
		var out []wire2.Event
		for b := 0; b < logBuckets; b++ {
			kvs := mustRange(fs[b])
			if len(kvs) == limit {
				last := kvs[len(kvs)-1].Key[len(pre[b]):][:stampLen]
				if cutoff == nil || bytes.Compare(last, cutoff) < 0 {
					cutoff = append([]byte(nil), last...)
				}
			}
			for _, kv := range kvs {
				st := kv.Key[len(pre[b]):]
				if len(st) != stampLen && len(st) != stampLen+2 { // +2: batch part index
					continue
				}
				sh := stampHex(st[:stampLen])
				es, err := decLogValue(kv.Value)
				if err != nil {
					continue
				}
				for i := range es {
					es[i].Stamp = sh
				}
				out = append(out, es...)
			}
		}
		sort.SliceStable(out, func(i, j int) bool { return out[i].Stamp < out[j].Stamp })
		rr := res{next: head, head: head}
		if cutoff != nil {
			// a batch's parts may straddle the page: deliver only stamps below
			// the cutoff (all complete), resume after the last of those
			cs := stampHex(cutoff)
			n := sort.Search(len(out), func(i int) bool { return out[i].Stamp >= cs })
			out = out[:n]
			rr.next, rr.more = cursor, true
			if n > 0 {
				rr.next, _ = parseStamp(out[n-1].Stamp)
			}
		}
		if rr.next == nil || (cursor != nil && bytes.Compare(rr.next, cursor) < 0) {
			rr.next = cursor
		}
		if floor != nil && bytes.Compare(rr.next, floor) < 0 {
			// the cursor was at the head, below the floor: nothing was
			// missed, and no commit can get a stamp at or below the floor
			// any more, so the next read starts past it
			rr.next = floor
		}
		rr.evs = out
		return rr, nil
	})
	if err != nil {
		return nil, cursor, nil, false, err
	}
	rr := r.(res)
	return rr.evs, rr.next, rr.head, rr.more, nil
}

func encodeEvents(evs []wire2.Event, head []byte) []byte {
	return eventsFrame(evs, stampHex(head)) // evjson.go
}

func (t *tailer) run() {
	k, kv := t.v.k, t.v.srv.kv
	for {
		h, err := t.v.head()
		if err == nil {
			t.start, t.cursor = h, h
			break
		}
		log.Printf("metad vol=%s tail head: %v", t.v.name, err)
		time.Sleep(200 * time.Millisecond)
	}
	close(t.ready)
	lim := tailBatch
	polled := false
	for {
		select {
		case <-t.quit:
			return
		default:
		}
		// a tailer that keeps reading without waiting on the head (a long
		// backlog, a stuck read) still exits once it has had no subscriber
		// for tailIdle, not only from waitHead
		if t.idleExit() {
			return
		}
		t.mu.Lock()
		cur := t.cursor
		t.mu.Unlock()
		if polled {
			// a poll after a busy read: one head read first; if nothing was
			// committed since, skip the 16-bucket range read and wait on the
			// watch (a busy volume polled every 2 ms paid 16 range reads per
			// poll, most of them finding nothing)
			polled = false
			if h, err := kv.ReadHi(func(tx Tx) (any, error) { return must(tx.Get(k.head())), nil }); err == nil {
				if hb, _ := h.([]byte); hb != nil && bytes.Equal(hb, cur) {
					if t.waitHead(cur) {
						return
					}
					continue
				}
			}
		}
		// a waiter's kick sent before this read starts is for a commit
		// the read sees (kicks are sent after the commit): drop it, else
		// it ends the next pause for a read that finds nothing new
		select {
		case <-t.waiter:
		default:
		}
		tr0 := time.Now()
		evs, next, head, more, err := readLogHead(kv, k, cur, lim)
		t.reads.Add(1)
		if err != nil && lim > 16 {
			// a read that cannot finish inside the txn timeout would
			// otherwise repeat forever: halve the page
			lim /= 2
		} else if err == nil && lim < tailBatch {
			lim = min(tailBatch, lim*2)
		}
		if d := time.Since(tr0); d > 200*time.Millisecond && tailDebug {
			log.Printf("metad vol=%s tail read %v events=%d more=%v", t.v.name, d.Round(time.Millisecond), len(evs), more)
		}
		if errors.Is(err, errLogTrimmed) {
			// the tail itself fell below the trim floor: restart the ring
			// at the head; subscribers behind it read the log directly and
			// resync there if their own position is below the floor
			h, herr := t.v.head()
			if herr == nil {
				t.mu.Lock()
				t.groups, t.retBytes = nil, 0
				t.start, t.cursor = h, h
				for c := range t.subs {
					c.wake()
				}
				t.mu.Unlock()
			}
			if herr != nil || bytes.Equal(h, cur) {
				// the restart did not move the tail: never re-read in a
				// tight loop (each read is a transaction)
				select {
				case <-time.After(100 * time.Millisecond):
				case <-t.quit:
					return
				}
			}
			continue
		}
		if err != nil {
			log.Printf("metad vol=%s tail read: %v", t.v.name, err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		t.mu.Lock()
		if len(evs) > 0 {
			fr := encodeEvents(evs, next)
			first, _ := parseStamp(evs[0].Stamp)
			last, _ := parseStamp(evs[len(evs)-1].Stamp)
			t.groups = append(t.groups, &evGroup{first: first, last: last, n: len(evs), cum: t.cumEnd, frame: fr})
			t.cumEnd += int64(len(fr))
			t.retBytes += int64(len(fr))
			for t.retBytes > ringMaxBytes && len(t.groups) > 1 {
				g := t.groups[0]
				t.groups[0] = nil
				t.groups = t.groups[1:]
				t.retBytes -= int64(len(g.frame))
				t.start = g.last
			}
			t.events.Add(int64(len(evs)))
		}
		// a read that found nothing new (no events, the cursor where it
		// was) wakes no one: with thousands of subscribers each wake costs
		// every writer goroutine a turn for nothing
		moved := len(evs) > 0 || !bytes.Equal(next, t.cursor)
		t.cursor = next
		if moved {
			for c := range t.subs {
				c.wake()
			}
		}
		t.mu.Unlock()
		if more {
			continue
		}
		if len(evs) > 0 && !tailPollOff {
			// busy log: read again after a short pause instead of a
			// watch round trip (a watch costs a read version + a read
			// before it can even fire, doubling the per-cycle latency).
			// A waiter's kick ends the pause: a commit through this
			// metad whose writer is waiting for its own event (the
			// client's settle); the log moved, so no head check first
			kicked := false
			select {
			case <-time.After(t.v.srv.tailPause()):
			case <-t.waiter:
				kicked = true
			case <-t.quit:
				return
			}
			polled = !kicked
			continue
		}
		// wait on the head value read, not next: next is past it when the
		// cursor moved up to the log floor, and a watch on a value the head
		// does not hold fires at once
		if head == nil {
			head = next
		}
		if t.waitHead(head) {
			return
		}
	}
}

// waitHead waits until head moves past cur (watch), a kick, 2 s, or quit;
// true = the tailer should exit.
func (t *tailer) waitHead(cur []byte) bool {
	k, kv := t.v.k, t.v.srv.kv
	tw0 := time.Now()
	ch, cancel := kv.Watch(k.head(), cur)
	if d := time.Since(tw0); d > 200*time.Millisecond && tailDebug {
		log.Printf("metad vol=%s tail watch setup %v", t.v.name, d.Round(time.Millisecond))
	}
	select {
	case <-ch:
	case <-t.kick:
	case <-time.After(2 * time.Second):
	case <-t.quit:
		cancel()
		return true
	}
	cancel()
	return t.idleExit()
}

// readFrom returns the next frame of events after cursor. direct: cursor is
// older than the ring; the caller reads the log itself.
func (t *tailer) readFrom(cursor []byte) (frame, after []byte, lag int64, direct bool) {
	t.mu.Lock()
	if bytes.Compare(cursor, t.start) < 0 {
		t.mu.Unlock()
		return nil, nil, 0, true
	}
	i := sort.Search(len(t.groups), func(i int) bool { return bytes.Compare(t.groups[i].last, cursor) > 0 })
	if i == len(t.groups) {
		t.mu.Unlock()
		return nil, cursor, 0, false
	}
	g := t.groups[i]
	lag = t.cumEnd - g.cum
	t.mu.Unlock()
	if bytes.Compare(g.first, cursor) > 0 {
		return g.frame, g.last, lag, false
	}
	_, js, _, err := wire.ReadFrame(bytes.NewReader(g.frame))
	if err != nil {
		panic(err)
	}
	var es wire2.Events
	json.Unmarshal(js, &es)
	cs := stampHex(cursor)
	k := sort.Search(len(es.Events), func(i int) bool { return es.Events[i].Stamp > cs })
	h, _ := parseStamp(es.Head)
	return encodeEvents(es.Events[k:], h), g.last, lag, false
}

func (t *tailer) head() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.cursor
}
