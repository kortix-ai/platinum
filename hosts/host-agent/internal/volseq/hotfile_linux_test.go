//go:build linux

package volseq

import (
	"bytes"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A file that keeps changing must keep reaching the other replicas while it
// changes, not only once it stops. The writer's replica commits every so
// often, and when its commit holds the bytes the stream handed over last,
// the log links the two rows and the receiver's change-log run records its
// copy under the commit's version too (host-agent volSeqHostRelabeled):
// the receiver must still know the copy as the stream version the writer's
// next change is based on.

// hotRun is one writer replica a and one receiver b, the writer's ops
// handed over and pushed as they come, and its commits linked to the
// stream rows they repeat.
type hotRun struct {
	t    *testing.T
	c    *cluster
	a, b *replica
	// busy is the inode a guest of a holds open for writing (0: none).
	busy atomic.Uint64
	stop chan struct{}
	wg   sync.WaitGroup
	mu   sync.Mutex // c.hand and c.push are one control plane
}

func newHotRun(t *testing.T, giveUp time.Duration) *hotRun {
	h := &hotRun{t: t, c: newCluster(t, 2), stop: make(chan struct{})}
	h.a, h.b = h.c.reps[0], h.c.reps[1]
	// What the host runs with (ProducerConfig.defaults), not the hand-flushed
	// test producer's.
	cfg := &h.a.prod.cfg
	cfg.Debounce, cfg.MaxDelay, cfg.BusyRetry, cfg.BusyGiveUp = time.Millisecond, 5*time.Millisecond, 25*time.Millisecond, giveUp
	h.a.busy = func(st Stat) bool { return st.Ino != 0 && h.busy.Load() == st.Ino }
	h.wg.Add(2)
	go h.pump()
	go h.commits()
	t.Cleanup(h.close)
	return h
}

func (h *hotRun) close() {
	select {
	case <-h.stop:
	default:
		close(h.stop)
	}
	h.wg.Wait()
}

// pump is the control plane's long poll and push: a's ops as soon as it
// signals, sequenced and pushed to b.
func (h *hotRun) pump() {
	defer h.wg.Done()
	tick := time.NewTicker(2 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-h.stop:
			return
		case <-h.a.sig:
		case <-tick.C:
		}
		h.mu.Lock()
		h.c.hand(h.a, false)
		h.mu.Unlock()
	}
}

// commits is a's commit cadence (every 300 ms, a's commit minimum gap on a
// fast tier): each path whose last served row is a's stream row gets a
// commit row linked to it (driveLog.ts linkStreamRows), and b's change-log
// run, holding that row's copy, records it under the commit's version
// (vol_logapply.go's relabel, through volSeqHostRelabeled).
func (h *hotRun) commits() {
	defer h.wg.Done()
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-h.stop:
			return
		case <-tick.C:
		}
		h.mu.Lock()
		s := h.c.s
		s.mu.Lock()
		last := map[string]Entry{}
		for _, e := range s.log {
			last[e.Path] = e
		}
		type link struct{ path, vid, stream string }
		var links []link
		for p, e := range last {
			st := s.paths[p]
			if e.Op != "put" || e.MountID != h.a.id || st == nil || st.current != e.Vid {
				continue
			}
			vid := NewVid()
			st.current, st.alias = vid, e.Vid // applyServed of the linked row
			links = append(links, link{p, vid, e.Vid})
		}
		s.mu.Unlock()
		for _, l := range links {
			h.b.ver.Relabel(l.path, l.vid, l.stream)
		}
		h.mu.Unlock()
	}
}

// version is the writer's i-th content of a file: always size bytes, so
// a read of a half-written copy shows.
func version(i, size int) []byte {
	b := bytes.Repeat([]byte{'x'}, size)
	copy(b, fmt.Sprintf("seq=%010d ", i))
	b[size-1] = '\n'
	return b
}

// seqOf is the version a copy is, or -2 for one that is no complete
// version the writer wrote (a torn read).
func seqOf(b []byte, size int) int {
	var i int
	if len(b) != size || b[size-1] != '\n' {
		return -2
	}
	if _, err := fmt.Sscanf(string(b[:15]), "seq=%010d ", &i); err != nil || !bytes.Equal(b, version(i, size)) {
		return -2
	}
	return i
}

// writeOne is a guest of a writing version i at p the way kind does, the
// observer's notes included (nodefs: Changed while the handle writes,
// Closed when it goes, Changed for both names of a rename).
func (h *hotRun) writeOne(kind, p string, i, size int) {
	t := h.t
	full := filepath.Join(h.a.root, p)
	open := func(name string, flags int) *os.File {
		f, err := os.OpenFile(name, flags, 0o644)
		if err != nil {
			t.Error(err)
			return nil
		}
		var st unix.Stat_t
		if err := unix.Fstat(int(f.Fd()), &st); err != nil {
			t.Error(err)
		}
		h.busy.Store(st.Ino)
		return f
	}
	closeIt := func(f *os.File, rel string) {
		if err := f.Close(); err != nil {
			t.Error(err)
		}
		h.busy.Store(0)
		h.a.prod.Note(rel) // Closed
	}
	data := version(i, size)
	switch kind {
	case "overwrite": // the same file rewritten in place
		f := open(full, os.O_WRONLY)
		if f == nil {
			return
		}
		h.a.prod.Note(p)
		if _, err := f.WriteAt(data, 0); err != nil {
			t.Error(err)
		}
		h.a.prod.Note(p)
		closeIt(f, p)
	case "rename", "gitref": // a temp file renamed over it; git's lock file the same way
		tmp, flags := p+".tmp", os.O_WRONLY|os.O_CREATE|os.O_TRUNC
		if kind == "gitref" {
			tmp, flags = p+".lock", os.O_WRONLY|os.O_CREATE|os.O_EXCL
		}
		f := open(filepath.Join(h.a.root, tmp), flags)
		if f == nil {
			return
		}
		h.a.prod.Note(tmp)
		if _, err := f.Write(data); err != nil {
			t.Error(err)
		}
		if kind == "gitref" {
			if err := f.Sync(); err != nil {
				t.Error(err)
			}
		}
		h.a.prod.Note(tmp)
		closeIt(f, tmp)
		if err := os.Rename(filepath.Join(h.a.root, tmp), full); err != nil {
			t.Error(err)
		}
		h.a.prod.Note(tmp)
		h.a.prod.Note(p)
	default:
		t.Fatalf("kind %q", kind)
	}
}

// watch reads b's copy of p every millisecond until stop, and reports how
// far it fell behind: at each read, how long the version after the one b
// showed had been closed on a. Every copy read must be a version a wrote
// in full.
type watcher struct {
	mu     sync.Mutex
	closed []time.Time // closed[i]: when a's guest closed version i
	worst  time.Duration
	lags   []time.Duration
	torn   int
	seen   int
	last   int
}

func (w *watcher) wrote(i int) {
	w.mu.Lock()
	w.closed = append(w.closed, time.Now())
	w.mu.Unlock()
}

func (w *watcher) read(b []byte, size int) {
	now := time.Now()
	s := -1
	if b != nil {
		s = seqOf(b, size)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if s == -2 {
		w.torn++
		return
	}
	if s > w.last {
		w.seen++
		w.last = s
	}
	var lag time.Duration
	if next := s + 1; next < len(w.closed) {
		lag = now.Sub(w.closed[next])
	}
	w.lags = append(w.lags, lag)
	w.worst = max(w.worst, lag)
}

func (w *watcher) pct(q float64) time.Duration {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.lags) == 0 {
		return 0
	}
	l := append([]time.Duration(nil), w.lags...)
	sort.Slice(l, func(i, j int) bool { return l[i] < l[j] })
	return l[min(len(l)-1, int(float64(len(l))*q))]
}

func (h *hotRun) watch(p string, size int, w *watcher, done chan struct{}) {
	defer close(done)
	full := filepath.Join(h.b.root, p)
	for {
		select {
		case <-h.stop:
			return
		default:
		}
		b, err := os.ReadFile(full)
		if err != nil {
			b = nil
		}
		w.read(b, size)
		time.Sleep(time.Millisecond)
	}
}

// hotDuration: how long a writer keeps rewriting (VOLSEQ_HOT=10s for the
// full measurement).
func hotDuration(t *testing.T) time.Duration {
	if v := os.Getenv("VOLSEQ_HOT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	return 4 * time.Second
}

// A guest rewrites one file every 50 ms (in place, through a temp file and
// a rename, or as git updates a ref: a lock file created exclusively,
// synced, renamed over it). The other replica's copy is never more than
// about a second behind the version closed last, is always a whole
// version, and is the last version once the writes stop.
func TestAHotFileKeepsReachingTheOtherReplica(t *testing.T) {
	for _, kind := range []string{"overwrite", "rename", "gitref"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			const size = 4096
			h := newHotRun(t, 2*time.Second)
			p := "hot/f"
			if kind == "gitref" {
				p = "refs/heads/b"
			}
			// Version 0 is there, everywhere, before the writes start.
			if err := os.MkdirAll(filepath.Join(h.a.root, path.Dir(p)), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(h.a.root, p), version(0, size), 0o644); err != nil {
				t.Fatal(err)
			}
			w := &watcher{last: -1}
			w.wrote(0)
			for _, d := range []string{path.Dir(path.Dir(p)), path.Dir(p)} {
				if d != "." {
					h.a.prod.Note(d)
				}
			}
			h.a.prod.Note(p)
			waitFor(t, 2*time.Second, func() bool {
				b, _ := os.ReadFile(filepath.Join(h.b.root, p))
				return seqOf(b, size) == 0
			})
			// Committed (and linked) before the writes start, as a file made
			// a while ago is.
			time.Sleep(400 * time.Millisecond)
			done := make(chan struct{})
			go h.watch(p, size, w, done)
			n := int(hotDuration(t) / (50 * time.Millisecond))
			next := time.Now()
			for i := 1; i <= n; i++ {
				h.writeOne(kind, p, i, size)
				w.wrote(i)
				next = next.Add(50 * time.Millisecond)
				time.Sleep(time.Until(next))
			}
			stopped := time.Now()
			waitUntil(2*time.Second, func() bool {
				w.mu.Lock()
				defer w.mu.Unlock()
				return w.last == n
			})
			final := time.Since(stopped)
			h.close()
			<-done
			t.Logf("%s: %d versions over %s, %d seen on the other replica; behind p50 %s p99 %s max %s; last version there %s after the writes stopped; torn reads %d",
				kind, n, hotDuration(t), w.seen, w.pct(0.5), w.pct(0.99), w.worst, final.Round(time.Millisecond), w.torn)
			if w.torn != 0 {
				t.Errorf("%d reads of a copy that is no whole version", w.torn)
			}
			if w.worst > time.Second {
				t.Errorf("the other replica fell %s behind a file being rewritten (bound 1s)", w.worst)
			}
			if w.last != n {
				t.Errorf("the last version (%d) is not on the other replica (%d)", n, w.last)
			}
		})
	}
}

// A guest that holds a file open, writing it, for longer than the
// producer polls it (BusyGiveUp): the version it closes is streamed at
// once, not left for a minute.
func TestAFileHeldOpenPastTheGiveUpStreamsAtItsClose(t *testing.T) {
	h := newHotRun(t, 300*time.Millisecond)
	const size = 4096
	full := filepath.Join(h.a.root, "log")
	if err := os.WriteFile(full, version(0, size), 0o644); err != nil {
		t.Fatal(err)
	}
	h.a.prod.Note("log")
	waitFor(t, 2*time.Second, func() bool {
		b, _ := os.ReadFile(filepath.Join(h.b.root, "log"))
		return seqOf(b, size) == 0
	})
	f, err := os.OpenFile(full, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	var st unix.Stat_t
	_ = unix.Fstat(int(f.Fd()), &st)
	h.busy.Store(st.Ino)
	for i := 1; i <= 20; i++ { // 1 s open, writing
		if _, err := f.WriteAt(version(i, size), 0); err != nil {
			t.Fatal(err)
		}
		h.a.prod.Note("log")
		time.Sleep(50 * time.Millisecond)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	h.busy.Store(0)
	closed := time.Now()
	h.a.prod.Note("log")
	ok := waitUntil(2*time.Second, func() bool {
		b, _ := os.ReadFile(filepath.Join(h.b.root, "log"))
		return seqOf(b, size) == 20
	})
	if !ok {
		b, _ := os.ReadFile(filepath.Join(h.b.root, "log"))
		t.Fatalf("the version closed is not on the other replica 2s after the close (it holds %d)", seqOf(b, size))
	}
	t.Logf("closed version on the other replica %s after the close", time.Since(closed).Round(time.Millisecond))
}

// One hot file beside 1,000 files changed once: every one of them arrives,
// and the hot file stays within its bound meanwhile.
func TestAHotFileDoesNotStarveTheOthers(t *testing.T) {
	h := newHotRun(t, 2*time.Second)
	const size = 4096
	if err := os.WriteFile(filepath.Join(h.a.root, "hot"), version(0, size), 0o644); err != nil {
		t.Fatal(err)
	}
	w := &watcher{last: -1}
	w.wrote(0)
	h.a.prod.Note("hot")
	waitFor(t, 2*time.Second, func() bool {
		b, _ := os.ReadFile(filepath.Join(h.b.root, "hot"))
		return seqOf(b, size) == 0
	})
	done := make(chan struct{})
	go h.watch("hot", size, w, done)
	var cold sync.WaitGroup
	cold.Add(1)
	go func() {
		defer cold.Done()
		for i := range 1000 {
			p := fmt.Sprintf("cold-%04d", i)
			if err := os.WriteFile(filepath.Join(h.a.root, p), fmt.Appendf(nil, "cold %d", i), 0o644); err != nil {
				t.Error(err)
				return
			}
			h.a.prod.Note(p)
			if i%50 == 0 {
				time.Sleep(time.Millisecond)
			}
		}
	}()
	n := 40
	next := time.Now()
	for i := 1; i <= n; i++ {
		h.writeOne("overwrite", "hot", i, size)
		w.wrote(i)
		next = next.Add(50 * time.Millisecond)
		time.Sleep(time.Until(next))
	}
	cold.Wait()
	waitFor(t, 3*time.Second, func() bool {
		for i := range 1000 {
			if _, err := os.Stat(filepath.Join(h.b.root, fmt.Sprintf("cold-%04d", i))); err != nil {
				return false
			}
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		return w.last == n
	})
	h.close()
	<-done
	t.Logf("hot file behind p50 %s max %s beside 1000 cold files", w.pct(0.5), w.worst)
	if w.worst > time.Second {
		t.Errorf("the hot file fell %s behind beside the cold ones", w.worst)
	}
}

func waitUntil(d time.Duration, ok func() bool) bool {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if ok() {
			return true
		}
		time.Sleep(2 * time.Millisecond)
	}
	return ok()
}

func waitFor(t *testing.T, d time.Duration, ok func() bool) {
	t.Helper()
	if !waitUntil(d, ok) {
		t.Fatalf("not within %s", d)
	}
}
