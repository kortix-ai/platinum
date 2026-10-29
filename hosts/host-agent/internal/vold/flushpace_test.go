//go:build linux

package vold

import (
	"context"
	"sync"
	"testing"
	"time"
)

// slowSubmitCP answers the head CAS after a fixed delay, recording when each
// commit reached it and when it was answered.
type slowSubmitCP struct {
	*fastCP
	delay      time.Duration
	tmu        sync.Mutex
	start, end []time.Time
}

func (c *slowSubmitCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	t0 := time.Now()
	time.Sleep(c.delay)
	resp, err := c.fastCP.SubmitCommit(ctx, r)
	c.tmu.Lock()
	c.start, c.end = append(c.start, t0), append(c.end, time.Now())
	c.tmu.Unlock()
	return resp, err
}

// flushStorm writes and FLUSHes every 10 ms for d (a guest running bolt or
// docker load) and returns how many commits ran and the shortest idle time
// between one commit's answer and the next one's head CAS.
func flushStorm(t *testing.T, cas, d time.Duration) (int, time.Duration) {
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	cp := &slowSubmitCP{fastCP: fcp, delay: cas}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.st.Policy.MinIntervalMs = 100 // t2/t3: 600 commits a minute
	m.st.Policy.BackgroundMs = 5000
	m.startLoop()
	ctx := context.Background()
	for i, end := 0, time.Now().Add(d); time.Now().Before(end); i++ {
		if err := m.writeAt(ctx, []byte("bolt page"), int64(i%64)*UnitSize); err != nil {
			t.Fatal(err)
		}
		select {
		case m.flushCh <- struct{}{}:
		default:
		}
		time.Sleep(10 * time.Millisecond)
	}
	m.stopLoop()
	cp.tmu.Lock()
	defer cp.tmu.Unlock()
	idle := time.Hour
	for i := 1; i < len(cp.start); i++ {
		idle = min(idle, cp.start[i].Sub(cp.end[i-1]))
	}
	return len(cp.start), idle
}

// A guest that FLUSHes all the time gets a commit right after the previous
// one ends: how many it gets is set by how long each takes, so a faster
// commit means more freezes of the guest. A flush-driven commit waits as long
// after one ends as that one ran, so the guest runs unfrozen at least half the
// time whatever the commit costs.
func TestFlushCommitsArePacedByCommitTime(t *testing.T) {
	const window = 3 * time.Second
	for _, cas := range []time.Duration{50 * time.Millisecond, 400 * time.Millisecond} {
		n, idle := flushStorm(t, cas, window)
		t.Logf("head CAS %s: %d commits in %s, shortest idle %s", cas, n, window, idle)
		if n < 2 {
			t.Errorf("head CAS %s: a guest writing all the time got %d commits in %s", cas, n, window)
		}
		if idle < cas*8/10 {
			t.Errorf("head CAS %s: a flush commit started %s after the last one ended; want >= ~%s", cas, idle, cas)
		}
	}
}

// The pacing is for FLUSHes only: an explicit commit (the end of a job, a
// stop) asked for right after a slow commit ends starts at once.
func TestExplicitCommitIsNotFlushPaced(t *testing.T) {
	const cas = 400 * time.Millisecond
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	cp := &slowSubmitCP{fastCP: fcp, delay: cas}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.st.Policy.MinIntervalMs = 100
	m.st.Policy.BackgroundMs = 5000
	m.startLoop()
	defer m.stopLoop()
	ctx := context.Background()
	if err := m.writeAt(ctx, []byte("first"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.flushCh <- struct{}{}
	ended := func() int {
		cp.tmu.Lock()
		defer cp.tmu.Unlock()
		return len(cp.end)
	}
	for deadline := time.Now().Add(5 * time.Second); ended() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the flush commit never ran")
		}
	}
	if err := m.writeAt(ctx, []byte("second"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	// A FLUSH queued too: it must not hold the explicit commit back.
	select {
	case m.flushCh <- struct{}{}:
	default:
	}
	asked := time.Now()
	if _, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	cp.tmu.Lock()
	defer cp.tmu.Unlock()
	if len(cp.start) < 2 {
		t.Fatalf("the explicit commit reached the head CAS %d times", len(cp.start)-1)
	}
	if wait := cp.start[1].Sub(asked); wait > cas/2 {
		t.Errorf("the explicit commit waited %s for the flush pacing (head CAS %s)", wait, cas)
	}
}
