//go:build linux

package vold

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The control plane's final refusals of an intent, as hostBeginIntent
// (apps/api/src/vol/hostApi.ts) sends them and volPost returns them.
var (
	errIntentVolumeDeleted = errors.New(`status=404 body={"error":"volume was deleted","code":"volume_not_found"}`)
	errIntentFenced        = errors.New(`status=409 body={"error":"this exclusive mount generation is no longer the writer: generation 1 is not 2","code":"mount_fenced"}`)
)

// finalIntentCP opens the first `ok` intents, then answers every BeginIntent
// with refuse; it counts what it was sent.
type finalIntentCP struct {
	*fastCP
	refuse  error
	ok      int32
	lease   time.Duration
	gate    <-chan struct{} // a refusal waits for it (the walk under way)
	begins  atomic.Int32
	submits atomic.Int32
	// refusing refuses every BeginIntent from now on; refused counts them.
	refusing atomic.Bool
	refused  atomic.Int32
	// onSubmit runs before a submit is answered; its error is the answer.
	onSubmit func(context.Context) error
}

func (c *finalIntentCP) BeginIntent(ctx context.Context, r IntentReq) (Intent, error) {
	if c.begins.Add(1) > c.ok || c.refusing.Load() {
		defer c.refused.Add(1)
		if c.gate != nil {
			select {
			case <-c.gate:
			case <-time.After(5 * time.Second):
			}
		}
		return Intent{}, c.refuse
	}
	in, err := c.fastCP.BeginIntent(ctx, r)
	in.LeaseExpiresAt = time.Now().Add(c.lease).UTC().Format(time.RFC3339Nano)
	return in, err
}

func (c *finalIntentCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.submits.Add(1)
	if c.onSubmit != nil {
		if err := c.onSubmit(ctx); err != nil {
			return CommitResp{}, err
		}
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// slowIndex stands in for the walk of a mount with millions of files: it
// runs until the try's context ends, or `full` passes.
type slowIndex struct {
	full      time.Duration
	started   chan struct{}
	once      sync.Once
	builds    atomic.Int32
	cancelled atomic.Int32
}

func (x *slowIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	x.builds.Add(1)
	x.once.Do(func() { close(x.started) })
	select {
	case <-ctx.Done():
		x.cancelled.Add(1)
		return IndexResult{}, ctx.Err()
	case <-time.After(x.full):
		return fakeIndex{pageBytes: 64}.Build(ctx, r)
	}
}

func finalMount(t *testing.T, refuse error, ok int32) (*Mount, *finalIntentCP, *slowIndex) {
	t.Helper()
	m, fcp, _ := newFastMount(t, 8*BlockSize, false) // the intent opens with the wave
	cp := &finalIntentCP{fastCP: fcp, refuse: refuse, ok: ok, lease: time.Hour}
	idx := &slowIndex{full: 20 * time.Second, started: make(chan struct{})}
	m.d.cfg.CP, m.d.cfg.Index = cp, idx
	m.st.VolumeID = "vol_final"
	if err := m.writeAt(context.Background(), []byte("written into a volume that is going away"), BlockSize); err != nil {
		t.Fatal(err)
	}
	return m, cp, idx
}

// A try whose intent the control plane refused for good (the volume was
// deleted, the mount fenced) used to run its whole wave first (compose, the
// index walk, every block and chunk) and only read the answer before the
// head CAS: on a mount of 4M files that was the whole commit, OOM'ing vold,
// on every retry. The answer now ends the try as it arrives, and the try's
// error carries it for the loop.
func TestFinalIntentAnswerEndsTheTry(t *testing.T) {
	for name, refuse := range map[string]error{"volume_deleted": errIntentVolumeDeleted, "mount_fenced": errIntentFenced} {
		t.Run(name, func(t *testing.T) {
			m, cp, idx := finalMount(t, refuse, 0)
			cp.gate = idx.started // answered while the walk runs
			t0 := time.Now()
			_, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
			if took := time.Since(t0); took > 5*time.Second {
				t.Fatalf("the try ran on for %s after a final answer", took)
			}
			if !finalAnswer(err) {
				t.Fatalf("try ended with %v, want the control plane's %v", err, refuse)
			}
			if refuse == errIntentVolumeDeleted && !volumeDeleted(err) {
				t.Fatalf("the loop would not read %v as a deleted volume", err)
			}
			if idx.cancelled.Load() != 1 {
				t.Fatalf("the index walk was not stopped (builds=%d cancelled=%d)", idx.builds.Load(), idx.cancelled.Load())
			}
			if n := cp.submits.Load(); n != 0 {
				t.Fatalf("%d submits after a final answer", n)
			}
			if n := cp.begins.Load(); n != 1 {
				t.Fatalf("%d BeginIntents: a final answer is not sent again", n)
			}
		})
	}
}

// The same answer to a renewal of an intent the try already holds (the
// volume deleted, or the mount fenced, while the wave runs) ends it too.
func TestFinalAnswerToARenewalEndsTheTry(t *testing.T) {
	floor := intentRenewFloor
	intentRenewFloor = 10 * time.Millisecond
	t.Cleanup(func() { intentRenewFloor = floor })
	m, cp, idx := finalMount(t, errIntentFenced, 1)
	cp.lease = 20 * time.Millisecond
	// The renewal's refusal waits for the walk, as the first test's does: on a
	// loaded runner the 10 ms renewal could otherwise be refused before the
	// walk began, leaving no walk to stop (cancelled=0).
	cp.gate = idx.started
	t0 := time.Now()
	_, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
	if took := time.Since(t0); took > 5*time.Second {
		t.Fatalf("the try ran on for %s after its renewal was refused for good", took)
	}
	if !mountFenced(err) || idx.cancelled.Load() != 1 || cp.submits.Load() != 0 {
		t.Fatalf("err=%v cancelled=%d submits=%d: want the fenced answer, the walk stopped, nothing submitted", err, idx.cancelled.Load(), cp.submits.Load())
	}
}

// A renewal refused for good while the head CAS is in flight does not cancel
// it: the commit may already have landed, and SubmitCommit's own answer says
// what became of it.
func TestFinalAnswerToARenewalDuringSubmitKeepsTheSubmit(t *testing.T) {
	floor := intentRenewFloor
	intentRenewFloor = 10 * time.Millisecond
	t.Cleanup(func() { intentRenewFloor = floor })
	m, cp, idx := finalMount(t, errIntentFenced, 1<<30)
	idx.full = 50 * time.Millisecond
	cp.lease = 20 * time.Millisecond
	cp.onSubmit = func(ctx context.Context) error {
		if cp.submits.Load() > 1 {
			return nil
		}
		cp.refusing.Store(true)
		deadline := time.Now().Add(3 * time.Second)
		for cp.refused.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		select { // the refusal handled; a cancelled submit fails here
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-time.After(50 * time.Millisecond):
		}
		if cp.refused.Load() == 0 {
			return errors.New("no renewal was refused while the submit was in flight")
		}
		return ctx.Err()
	}
	res, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
	if err != nil || res.Outcome != "fast" {
		t.Fatalf("commit = %+v, %v: a renewal refused during submit must not cancel it", res, err)
	}
	if n := cp.submits.Load(); n != 1 {
		t.Fatalf("%d submits, want 1", n)
	}
}

// A transient refusal (a 503 of a busy control plane) is no final answer:
// the wave runs on and the commit lands in the same try.
func TestTransientIntentAnswerKeepsTheWave(t *testing.T) {
	shortRetries(t, 10*time.Second)
	m, cp, idx := finalMount(t, errBusy, 0)
	idx.full = 50 * time.Millisecond
	// The first BeginIntent is refused 503; the in-try retry opens it.
	flaky := &shedCP{fastCP: cp.fastCP, beginErrs: []error{errBusy}}
	m.d.cfg.CP = flaky
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatalf("commit through a 503 intent: %v", err)
	}
	if idx.cancelled.Load() != 0 || len(cp.fastCP.reqs) != 1 {
		t.Fatalf("cancelled=%d submits=%d: a transient intent refusal must not stop the wave", idx.cancelled.Load(), len(cp.fastCP.reqs))
	}
}

// The loop of a closed mount acts on the answer at once: one try, cut short,
// and the mount is retired, instead of re-running its whole commit at every
// backoff.
func TestClosedMountRetiresOnFinalIntentAnswer(t *testing.T) {
	for name, refuse := range map[string]error{"volume_deleted": errIntentVolumeDeleted, "mount_fenced": errIntentFenced} {
		t.Run(name, func(t *testing.T) {
			m, cp, idx := finalMount(t, refuse, 0)
			m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
			m.st.Policy.BackgroundMs = 20
			m.d.mounts[m.key()] = m
			m.closed.Store(true)
			m.st.Closed = true
			m.startLoop()
			select {
			case <-m.loopDone:
			case <-time.After(5 * time.Second):
				t.Fatalf("closed mount not retired (begins=%d builds=%d)", cp.begins.Load(), idx.builds.Load())
			}
			// The answer can end the try before its walk even starts.
			if b, n := idx.builds.Load(), cp.begins.Load(); b > 1 || b != idx.cancelled.Load() || n != 1 || cp.submits.Load() != 0 {
				t.Fatalf("builds=%d cancelled=%d begins=%d submits=%d, want one cut-short try", b, idx.cancelled.Load(), n, cp.submits.Load())
			}
			m.d.mu.Lock()
			_, ok := m.d.mounts[m.key()]
			m.d.mu.Unlock()
			if ok {
				t.Fatal("the retired mount is still registered")
			}
		})
	}
}
