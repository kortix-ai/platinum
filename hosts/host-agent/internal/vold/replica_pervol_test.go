//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func (e *replicaEnv) volSpec(id, vol string, epoch int) ReplicaSpec {
	s := e.spec(id, epoch)
	s.VolumeID = vol
	return s
}

// stuckReplicaEnv is a replica env whose commit submits stall until the
// returned release is called (the final commit upload of a close is stuck on
// the object store), with replica vr_a of vol_a open and holding writes.
func stuckReplicaEnv(t *testing.T) (*replicaEnv, *Daemon, func()) {
	t.Helper()
	e := newReplicaEnv(t)
	cp := &stuckCP{fastCP: e.cp, release: make(chan struct{})}
	release := sync.OnceFunc(func() { close(cp.release) })
	t.Cleanup(release)
	e.cpc = cp
	d := e.daemon()
	ctx := context.Background()
	if _, err := d.OpenReplica(ctx, e.volSpec("vr_a", "vol_a", 1)); err != nil {
		t.Fatal(err)
	}
	m, _ := d.GetGen("vr_a", 1)
	if err := m.writeAt(ctx, []byte("the last writes of vol_a"), UnitSize); err != nil {
		t.Fatal(err)
	}
	return e, d, release
}

// closeStuck runs vr_a's close and returns once it is past its unmount (so in
// its final commit, or about to be), with a channel its result arrives on.
func closeStuck(t *testing.T, e *replicaEnv, d *Daemon) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		_, err := d.CloseReplica(context.Background(), ReplicaCloseReq{ReplicaID: "vr_a", Epoch: 1, Commit: true})
		done <- err
	}()
	rs, _ := d.replicaSet()
	mp := rs.mountpoint("vol_a")
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		if _, mounted, _ := e.fs.MountedDev(mp); !mounted {
			return done
		}
		if time.Now().After(deadline) {
			t.Fatal("the close never unmounted the replica")
		}
	}
}

// One volume's close, stuck in its final commit upload, does not hold up an
// open of another volume on the host (it used to: one open or close at a time
// per host, the close holding that across its upload).
func TestReplicaSlowCloseDoesNotDelayAnotherVolumesOpen(t *testing.T) {
	e, d, release := stuckReplicaEnv(t)
	const stuck = 2 * time.Second
	closed := closeStuck(t, e, d)
	timer := time.AfterFunc(stuck, release)
	defer timer.Stop()

	t0 := time.Now()
	ri, err := d.OpenReplica(context.Background(), e.volSpec("vr_b", "vol_b", 1))
	took := time.Since(t0)
	t.Logf("open of vol_b while vol_a's final commit is stuck for %s: %s", stuck, took.Round(time.Millisecond))
	if err != nil || !ri.Mounted {
		t.Fatalf("open of vol_b: %+v %v", ri, err)
	}
	select {
	case err := <-closed:
		t.Fatalf("vol_a's close ended (%v) before its upload was released: the open waited for it (%s)", err, took)
	default:
	}
	if took > stuck/2 {
		t.Fatalf("open of vol_b took %s behind vol_a's stuck close", took)
	}
	release()
	if err := <-closed; err != nil {
		t.Fatalf("vol_a's close: %v", err)
	}
}

// An open of the volume whose close is in its final commit waits for that
// close, and then finds the epoch closed (fenced), as it did when one open
// or close ran at a time.
func TestReplicaOpenWaitsForItsOwnVolumesClose(t *testing.T) {
	e, d, release := stuckReplicaEnv(t)
	closed := closeStuck(t, e, d)

	opened := make(chan error, 1)
	go func() {
		_, err := d.OpenReplica(context.Background(), e.volSpec("vr_a", "vol_a", 1))
		opened <- err
	}()
	// A second close of the same replica waits too.
	again := make(chan error, 1)
	go func() {
		_, err := d.CloseReplica(context.Background(), ReplicaCloseReq{ReplicaID: "vr_a", Epoch: 1, Commit: true})
		again <- err
	}()
	select {
	case err := <-opened:
		t.Fatalf("the open of vol_a ran beside its close: %v", err)
	case err := <-again:
		t.Fatalf("a second close of vr_a ran beside the first: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	release()
	if err := <-closed; err != nil {
		t.Fatalf("close: %v", err)
	}
	var ce *CodedError
	if err := <-opened; !errors.As(err, &ce) || ce.Code != "replica_fenced" {
		t.Fatalf("the open behind the close: %v (want replica_fenced)", err)
	}
	if err := <-again; err != nil {
		t.Fatalf("the repeated close: %v", err)
	}
}

// Opens of different volumes run at once: every one is inside its host mount
// before any finishes.
func TestReplicaOpensOfDifferentVolumesRunInParallel(t *testing.T) {
	e := newReplicaEnv(t)
	d := e.daemon()
	const n = 8
	var in, alone atomic.Int32
	all := make(chan struct{})
	e.fs.mu.Lock()
	e.fs.onMount = func() {
		if in.Add(1) == n {
			close(all)
		}
		select {
		case <-all:
		case <-time.After(time.Second):
			alone.Add(1) // waited out for the others: they were not in flight
		}
	}
	e.fs.mu.Unlock()
	t0 := time.Now()
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := d.OpenReplica(context.Background(), e.volSpec(fmt.Sprintf("vr_%d", i), fmt.Sprintf("vol_%d", i), 1))
			errs <- err
		}(i)
	}
	wg.Wait()
	took := time.Since(t0)
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("%d opens of different volumes: %s", n, took.Round(time.Millisecond))
	if a := alone.Load(); a > 0 {
		t.Fatalf("%d of the %d opens mounted while the others were not in flight (%s)", a, n, took)
	}
	if rs, _ := d.Replicas(); len(rs) != n {
		t.Fatalf("%d replicas", len(rs))
	}
}
