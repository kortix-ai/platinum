//go:build linux

package ublk

import (
	"context"
	"errors"
	"syscall"
	"testing"
	"time"
)

func fastStop(t *testing.T, grace, stop, del time.Duration) {
	t.Helper()
	g, s, q, d := stopGrace, stopDevTimeout, queueExitWait, delDevTimeout
	stopGrace, stopDevTimeout, queueExitWait, delDevTimeout = grace, stop, 50*time.Millisecond, del
	t.Cleanup(func() { stopGrace, stopDevTimeout, queueExitWait, delDevTimeout = g, s, q, d })
}

func testDevice(ctl func(op uint32, h ctrlCmd) error) *Device {
	d := &Device{ID: 7, ctl: ctl}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	return d
}

// The handlers' context is cancelled before STOP_DEV: on a recovery device
// the kernel's STOP_DEV waits for every request the server took, and a
// handler waiting on its context would otherwise hold it for good (prod
// 51.158.248.126, 2026-10-30).
func TestStopCancelsTheRequestsBeforeStopDev(t *testing.T) {
	fastStop(t, time.Second, 2*time.Second, time.Second)
	var cancelledAtStop, sawStop, sawDel bool
	var d *Device
	d = testDevice(func(op uint32, h ctrlCmd) error {
		switch op {
		case iowrCtrl(cmdStopDev):
			if !sawStop { // the first STOP_DEV is the one the kernel waits in
				cancelledAtStop = d.ctx.Err() != nil
			}
			sawStop = true
		case iowrCtrl(cmdDelDev):
			sawDel = true
		}
		return nil
	})
	if err := d.Stop(); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if !sawStop || !sawDel {
		t.Fatalf("STOP_DEV sent %v, DEL_DEV sent %v", sawStop, sawDel)
	}
	if !cancelledAtStop {
		t.Fatal("the requests' context was still live when STOP_DEV was sent")
	}
}

// A handler that never returns cannot hold STOP_DEV: past the grace its tag
// is answered with EIO by the queue, and the handler's late answer dropped.
func TestStopFailsTheTagsAHandlerStillHolds(t *testing.T) {
	fastStop(t, 20*time.Millisecond, 2*time.Second, time.Second)
	q := &queue{id: 0, pending: make([]uint64, 4)}
	d := testDevice(func(op uint32, h ctrlCmd) error {
		if op != iowrCtrl(cmdStopDev) {
			return nil
		}
		// The kernel's wait: until the held tag is committed back.
		for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			q.mu.Lock()
			n := len(q.done)
			q.mu.Unlock()
			if n > 0 {
				return nil
			}
		}
		return errors.New("the held tag was never answered")
	})
	q.dev = d
	d.queues = []*queue{q}
	seq := q.take(3)

	if err := d.Stop(); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	q.complete(3, 4096, seq) // the stuck handler, finally
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.done) != 1 || q.done[0].tag != 3 || q.done[0].res != -int32(syscall.EIO) {
		t.Fatalf("answers %+v, want tag 3 failed with EIO once", q.done)
	}
}

// A STOP_DEV the kernel never finishes comes back as ErrStopTimeout, in
// bounded time, and DEL_DEV is not sent behind it.
func TestStopNeverWaitsForGoodOnStopDev(t *testing.T) {
	fastStop(t, 10*time.Millisecond, 60*time.Millisecond, time.Second)
	release := make(chan struct{})
	defer close(release)
	delSent := false
	d := testDevice(func(op uint32, h ctrlCmd) error {
		if op == iowrCtrl(cmdStopDev) {
			<-release
		}
		if op == iowrCtrl(cmdDelDev) {
			delSent = true
		}
		return nil
	})
	t0 := time.Now()
	err := d.Stop()
	if !errors.Is(err, ErrStopTimeout) {
		t.Fatalf("err = %v, want ErrStopTimeout", err)
	}
	if took := time.Since(t0); took > time.Second {
		t.Fatalf("Stop returned after %v", took)
	}
	if delSent {
		t.Fatal("DEL_DEV sent behind a STOP_DEV still in the kernel")
	}
}

// DEL_DEV waits in the kernel for the device's last opener, which can be
// never: bounded too.
func TestStopNeverWaitsForGoodOnDelDev(t *testing.T) {
	fastStop(t, time.Second, 2*time.Second, 50*time.Millisecond)
	release := make(chan struct{})
	defer close(release)
	d := testDevice(func(op uint32, h ctrlCmd) error {
		if op == iowrCtrl(cmdDelDev) {
			<-release
		}
		return nil
	})
	t0 := time.Now()
	if err := d.Stop(); !errors.Is(err, ErrDeleteTimeout) {
		t.Fatalf("err = %v, want ErrDeleteTimeout", err)
	}
	if took := time.Since(t0); took > time.Second {
		t.Fatalf("Stop returned after %v", took)
	}
}

// An answer for a tag dispatched again later is never taken for the new
// request's.
func TestLateAnswerOfAFailedTagIsDropped(t *testing.T) {
	q := &queue{pending: make([]uint64, 6)}
	old := q.take(5)
	if n := q.failPending(); n != 1 {
		t.Fatalf("failPending = %d, want 1", n)
	}
	cur := q.take(5) // the tag's next request
	q.complete(5, 100, old)
	q.complete(5, 200, cur)
	if len(q.done) != 2 || q.done[0].res != -int32(syscall.EIO) || q.done[1].res != 200 {
		t.Fatalf("answers %+v, want EIO then 200", q.done)
	}
	if n := q.failPending(); n != 0 {
		t.Fatalf("failPending after every tag was answered = %d", n)
	}
}

// Dispatch two waves of flushes through the same queue. All sequence
// slots must be reusable, and each tag must receive exactly one completion.
func TestDispatchTagReuse(t *testing.T) {
	const depth = 32
	d := testDevice(nil)
	defer d.cancel()
	d.h = func(r *Request) int32 { return int32(r.Tag + 1) }
	q := &queue{dev: d, depth: depth, pending: make([]uint64, depth), descs: make([]byte, depth*descSize)}
	for wave := 0; wave < 100; wave++ {
		for tag := 0; tag < depth; tag++ {
			q.descs[tag*descSize] = OpFlush
			q.dispatch(tag)
		}
		q.inflight.Wait()
		if len(q.done) != depth {
			t.Fatalf("wave %d got %d completions", wave, len(q.done))
		}
		seen := [depth]bool{}
		for _, c := range q.done {
			if seen[c.tag] || c.res != int32(c.tag+1) || q.pending[c.tag] != 0 {
				t.Fatalf("wave %d bad completion %+v", wave, c)
			}
			seen[c.tag] = true
		}
		q.done = q.done[:0]
	}
}

// Sequence zero bypasses late-answer filtering, so it must never be issued
// for a dispatched tag, even when the counter wraps.
func TestDispatchSequenceWrap(t *testing.T) {
	q := &queue{pending: make([]uint64, 1), seq: ^uint64(0)}
	seq := q.take(0)
	if seq == 0 {
		t.Fatal("issued untracked sequence zero")
	}
	q.failPending()
	q.complete(0, 1, seq)
	if len(q.done) != 1 || q.done[0].res != -int32(syscall.EIO) {
		t.Fatalf("late answer accepted: %v", q.done)
	}
}
