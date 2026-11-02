package volgw

import (
	"context"
	"errors"
	"testing"
	"time"
)

// A write that cannot get the volume's lock (a long merge holds it) is
// refused with a retryable 503 once its wait is up, and one whose caller gave
// up stops waiting at once: it never runs later for no one, holding the lock
// again in front of the writers that are still there.
func TestVolumeLockWaitIsBoundedAndCancellable(t *testing.T) {
	g := &Gateway{}
	release := g.lock("vol_a", "merge") // the merge

	t0 := time.Now()
	_, err := g.lockCtx(context.Background(), "vol_a", "write", 50*time.Millisecond)
	var ae *Error
	if !errors.As(err, &ae) || ae.Status != 503 || ae.Extra["retryable"] != true || ae.Extra["reason"] != "volume_busy" {
		t.Fatalf("bounded wait: %v, want a retryable 503 volume_busy", err)
	}
	if time.Since(t0) < 50*time.Millisecond {
		t.Fatalf("gave up after %s, before its wait", time.Since(t0))
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := g.lockCtx(ctx, "vol_a", "write", 0); done <- err }()
	time.Sleep(20 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if !errors.As(err, &ae) || ae.Status != 503 {
			t.Fatalf("cancelled wait: %v, want a 503", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a cancelled waiter kept waiting")
	}

	// Another volume is never in the way, and the lock is taken at once when free.
	if unlock, err := g.lockCtx(context.Background(), "vol_b", "write", time.Millisecond); err != nil {
		t.Fatalf("other volume: %v", err)
	} else {
		unlock()
	}
	release()
	unlock, err := g.lockCtx(context.Background(), "vol_a", "write", time.Millisecond)
	if err != nil {
		t.Fatalf("free lock: %v", err)
	}
	unlock()
}

// A merge's deadline runs while it waits for the volume. One that ends there
// is a retryable 503 at once: started with no time left, it would be killed
// mid-apply and read as "pt-volfs helper gone".
func TestMergeWaitingForTheVolumeEndsWithItsDeadline(t *testing.T) {
	g := &Gateway{}
	release := g.lock("vol_a", "upload_commit")
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := g.Merge(ctx, MergeReq{VolumeID: "vol_a", NewCommitID: "vc_x", Jobs: []MergeJob{{JobID: "vj_x"}}})
		done <- err
	}()
	select {
	case err := <-done:
		var ae *Error
		if !errors.As(err, &ae) || ae.Status != 503 || ae.Extra["retryable"] != true {
			t.Fatalf("merge past its deadline in the lock wait: %v, want a retryable 503", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the merge kept waiting for the volume past its deadline")
	}
}
