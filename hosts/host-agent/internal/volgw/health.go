package volgw

import (
	"context"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// volLock is a volume's gateway lock: every write, mutate, upload commit and
// merge of the volume runs under it, one at a time. It remembers what holds
// it and since when, so a stuck volume can say why (GET health): a merge
// parked on a store read held it for minutes on end while every file write
// queued behind it and timed out at the edge.
type volLock struct {
	// ch is the lock itself: a send takes it, a receive releases it. A
	// channel, not a mutex, so a waiter can give up (lockCtx).
	ch      chan struct{}
	waiters atomic.Int32

	meta  sync.Mutex
	op    string
	since time.Time
}

func (g *Gateway) volLock(volumeID string) *volLock {
	if m, ok := g.locks.Load(volumeID); ok {
		return m.(*volLock)
	}
	m, _ := g.locks.LoadOrStore(volumeID, &volLock{ch: make(chan struct{}, 1)})
	return m.(*volLock)
}

// held records op as the holder and returns the release.
func (l *volLock) held(op string) func() {
	l.meta.Lock()
	l.op, l.since = op, time.Now()
	l.meta.Unlock()
	return func() {
		l.meta.Lock()
		l.op, l.since = "", time.Time{}
		l.meta.Unlock()
		<-l.ch
	}
}

// lock takes the volume's lock for op ("merge", "write", "mutate",
// "upload_commit"), waiting as long as it takes (a merge), and returns its
// release.
func (g *Gateway) lock(volumeID, op string) func() {
	l := g.volLock(volumeID)
	l.waiters.Add(1)
	l.ch <- struct{}{}
	l.waiters.Add(-1)
	return l.held(op)
}

// lockCtx takes the volume's lock for op unless ctx ends (the caller gave up:
// the work would be done for no one) or, with wait > 0, the lock stays taken
// that long: a retryable 503 that names the merge in the way.
func (g *Gateway) lockCtx(ctx context.Context, volumeID, op string, wait time.Duration) (func(), error) {
	l := g.volLock(volumeID)
	select {
	case l.ch <- struct{}{}:
		return l.held(op), nil
	default:
	}
	l.waiters.Add(1)
	defer l.waiters.Add(-1)
	var timeout <-chan time.Time
	if wait > 0 {
		t := time.NewTimer(wait)
		defer t.Stop()
		timeout = t.C
	}
	select {
	case l.ch <- struct{}{}:
		return l.held(op), nil
	case <-ctx.Done():
		return nil, apiErr(503, "unavailable", "the request ended while it waited for the volume", map[string]any{"retryable": true, "reason": "volume_busy"})
	case <-timeout:
		return nil, apiErr(503, "unavailable", "the volume is busy merging other writers' commits; retry shortly",
			map[string]any{"retryable": true, "reason": "volume_busy", "retryAfterSeconds": 5})
	}
}

// LockInfo is what holds a volume's gateway lock right now.
type LockInfo struct {
	Held bool   `json:"held"`
	Op   string `json:"op,omitempty"`
	// Since is when the holder took it (RFC 3339, UTC); HeldMs its age.
	Since  string `json:"since,omitempty"`
	HeldMs int64  `json:"heldMs"`
	// Waiters are calls queued for the lock behind the holder.
	Waiters int `json:"waiters"`
}

// LockState reports the volume's gateway lock without taking it.
func (g *Gateway) LockState(volumeID string, now time.Time) LockInfo {
	m, ok := g.locks.Load(volumeID)
	if !ok {
		return LockInfo{}
	}
	l := m.(*volLock)
	l.meta.Lock()
	op, since := l.op, l.since
	l.meta.Unlock()
	info := LockInfo{Waiters: int(l.waiters.Load())}
	if op != "" {
		info.Held, info.Op = true, op
		info.Since = since.UTC().Format(time.RFC3339Nano)
		info.HeldMs = now.Sub(since).Milliseconds()
	}
	return info
}

// UploadInfo is one upload plan this gateway holds for a volume.
type UploadInfo struct {
	UploadID  string `json:"uploadId"`
	CommitID  string `json:"commitId"`
	ExpiresAt string `json:"expiresAt"`
	UsedAt    string `json:"usedAt"`
	Ended     bool   `json:"ended"`
}

// forVolume lists the volume's live plans, oldest use first. Read-only: an
// expired plan is skipped, not swept (the next upload call sweeps it). A
// plan's own lock is taken only after the table's is released (never both
// at once).
func (t *uploadTable) forVolume(org, vol string, now time.Time) []UploadInfo {
	type seen struct {
		st            *uploadState
		used, expires time.Time
	}
	t.mu.Lock()
	var mine []seen
	for _, u := range t.m {
		if u.org == org && u.vol == vol && !now.After(u.expires) {
			mine = append(mine, seen{st: u, used: u.used, expires: u.expires})
		}
	}
	t.mu.Unlock()
	sort.Slice(mine, func(i, j int) bool { return mine[i].used.Before(mine[j].used) })
	out := make([]UploadInfo, 0, len(mine))
	for _, u := range mine {
		u.st.mu.Lock()
		ended := u.st.ended
		u.st.mu.Unlock()
		out = append(out, UploadInfo{
			UploadID: u.st.id, CommitID: u.st.commitID, Ended: ended,
			ExpiresAt: u.expires.UTC().Format(time.RFC3339Nano), UsedAt: u.used.UTC().Format(time.RFC3339Nano),
		})
	}
	return out
}

// Health is GET health: the volume's lock and the upload plans this gateway
// holds for it. Read-only: it never takes the lock or touches a plan.
type Health struct {
	Lock    LockInfo     `json:"lock"`
	Uploads []UploadInfo `json:"uploads"`
}

// Health reports the volume's gateway state.
func (g *Gateway) Health(org, vol string) Health {
	now := time.Now()
	return Health{Lock: g.LockState(vol, now), Uploads: g.uploads.forVolume(org, vol, now)}
}
