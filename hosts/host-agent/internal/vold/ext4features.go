package vold

import (
	"context"
	"log"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Ext4CP takes a mount's report of the ext4 features its image carries that
// the host does not handle (volimg.Ext4Unsupported): the volume's health says
// what each one costs and what to do. A CPClient that lacks it is told
// nothing.
type Ext4CP interface {
	Ext4Features(ctx context.Context, mountID string, features []string) error
}

// ext4ReportTimeout bounds one report; a failed one is sent again after the
// next commit lands.
const ext4ReportTimeout = 15 * time.Second

// ext4Unsupported is how many times a report may be refused as unknown (404)
// or not taken (403, an older control plane's answer to a route it lacks)
// before the mount stops asking; it asks again ext4RetryAfter later (a
// control plane upgraded since, a host row that was out of date), and a
// remount starts afresh.
const ext4Unsupported = 3

var ext4RetryAfter = func() *atomic.Int64 { var d atomic.Int64; d.Store(int64(time.Hour)); return &d }()

// ext4State is a mount's view of what it last told the control plane.
type ext4State struct {
	// want: the set the image carried when a landed commit's superblock was
	// last read ("" for none); nil until then. sent: the last set the control
	// plane took. gen orders the reads, so an older one never overwrites a
	// newer.
	want, sent atomic.Pointer[string]
	gen, read  atomic.Uint64
	refused    atomic.Int32
	gaveUpAt   atomic.Int64 // unix ns of the last give-up (sendExt4); 0: none
	mu         sync.Mutex   // held by the report in flight (flushExt4)
}

// noteExt4Features runs as epoch e lands: it reads the superblock of the
// committed image and has the set of volimg.Ext4Unsupported features it
// carries reported whenever it differs from the last set the control plane
// took, the first one after the mount opened included (none, too: the
// volume's health then stops naming what an earlier mount reported). A guest
// turns one on or off only with tune2fs or mke2fs, which writes the
// superblock: once read, a landed epoch that left block 0 alone is not read
// again. It never holds up or fails the commit: it reads and reports in the
// background.
func (m *Mount) noteExt4Features(e *epoch) {
	cp, ok := m.d.cfg.CP.(Ext4CP)
	if !ok || m.st.ReadOnly {
		return
	}
	x := &m.ext4
	if at := x.gaveUpAt.Load(); at != 0 && time.Since(time.Unix(0, at)) >= time.Duration(ext4RetryAfter.Load()) {
		x.gaveUpAt.Store(0)
		x.refused.Store(0)
		x.sent.Store(nil) // owed again: the next flush asks
	}
	if x.want.Load() != nil && (e == nil || e.bm == nil || !e.bm.blockTouched(0)) {
		if m.ext4Owed() {
			go m.flushExt4(cp)
		}
		return
	}
	gen := x.gen.Add(1)
	go func() {
		ls := m.acquire()
		defer m.release(ls)
		ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Second)
		defer cancel()
		u := make([]byte, UnitSize)
		if err := ls.readAt(ctx, commitReader{m}, u, 0, true); err != nil {
			return
		}
		key := strings.Join(volimg.Ext4Unsupported(u[1024:2048]), ",")
		for {
			last := x.read.Load()
			if gen <= last {
				return // a newer read is in
			}
			if x.read.CompareAndSwap(last, gen) {
				break
			}
		}
		x.want.Store(&key)
		if m.ext4Owed() {
			m.flushExt4(cp)
		}
	}()
}

// ext4Owed reports whether the control plane has not taken the set the image
// carries now.
func (m *Mount) ext4Owed() bool {
	want, sent := m.ext4.want.Load(), m.ext4.sent.Load()
	return want != nil && (sent == nil || *sent != *want)
}

// flushExt4 reports the image's set until the control plane has the latest.
// One runs at a time; a set that changes while one reports is sent once it
// is done (the loop looks again after it lets go). A failed report waits for
// the next landed commit.
func (m *Mount) flushExt4(cp Ext4CP) {
	x := &m.ext4
	for m.ext4Owed() {
		if !x.mu.TryLock() {
			return // the report in flight looks again when it is done
		}
		failed := false
		for m.ext4Owed() {
			if !m.sendExt4(cp, *x.want.Load()) {
				failed = true
				break
			}
		}
		x.mu.Unlock()
		if failed {
			return
		}
	}
}

// sendExt4 sends one set. A route the control plane does not have (404) or
// does not let this host use (403: an older control plane, or a mount this
// host no longer serves) is asked ext4Unsupported times, then counts as
// taken.
func (m *Mount) sendExt4(cp Ext4CP, key string) bool {
	var on []string
	if key != "" {
		on = strings.Split(key, ",")
	}
	ctx, cancel := context.WithTimeout(m.d.ctx, ext4ReportTimeout)
	defer cancel()
	if err := cp.Ext4Features(ctx, m.st.MountID, on); err != nil {
		st := httpStatus(err)
		if (st != http.StatusNotFound && st != http.StatusForbidden) || m.ext4.refused.Add(1) < ext4Unsupported {
			log.Printf("[vold] %s: report of the image's ext4 features [%s]: %v", m.key(), key, err)
			return false
		}
		log.Printf("[vold] %s: the control plane does not take ext4 feature reports (%d); asked again after a backoff", m.key(), st)
		m.ext4.gaveUpAt.Store(time.Now().UnixNano())
	}
	m.ext4.sent.Store(&key)
	if key != "" {
		log.Printf("[vold] %s: the image carries ext4 %s, which the host does not handle; the volume's health names it", m.key(), key)
	}
	return true
}
