//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// cpAnswer is a control plane refusal as volPost returns it.
type cpAnswer struct {
	status int
	code   string
	after  time.Duration
}

func (a *cpAnswer) Error() string {
	return fmt.Sprintf(`status=%d body={"error":"test","code":%q}`, a.status, a.code)
}
func (a *cpAnswer) HTTPStatus() int           { return a.status }
func (a *cpAnswer) RetryAfter() time.Duration { return a.after }

// shedCP answers BeginIntent and SubmitCommit from scripted failures first,
// then as fastCP does, and records how many of each were in flight at once.
type shedCP struct {
	*fastCP
	mu                sync.Mutex
	beginErrs         []error
	submitErrs        []error
	begins, submits   int
	inflight, maxBusy atomic.Int64
	submitAt          []time.Time
	forever           error // what errForever answers; errBusy when nil
}

func (c *shedCP) enter() func() {
	if n := c.inflight.Add(1); n > c.maxBusy.Load() {
		c.maxBusy.Store(n)
	}
	return func() { c.inflight.Add(-1) }
}

func (c *shedCP) BeginIntent(ctx context.Context, r IntentReq) (Intent, error) {
	defer c.enter()()
	time.Sleep(time.Millisecond)
	c.mu.Lock()
	c.begins++
	var err error
	if len(c.beginErrs) > 0 {
		err, c.beginErrs = c.beginErrs[0], c.beginErrs[1:]
	}
	c.mu.Unlock()
	if err != nil {
		return Intent{}, err
	}
	return c.fastCP.BeginIntent(ctx, r)
}

func (c *shedCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	defer c.enter()()
	time.Sleep(time.Millisecond)
	c.mu.Lock()
	c.submits++
	c.submitAt = append(c.submitAt, time.Now())
	var err error
	switch {
	case len(c.submitErrs) > 0 && c.submitErrs[0] == errForever:
		err = c.forever
		if err == nil {
			err = errBusy
		}
	case len(c.submitErrs) > 0:
		err, c.submitErrs = c.submitErrs[0], c.submitErrs[1:]
	}
	c.mu.Unlock()
	if err != nil {
		return CommitResp{}, err
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

var (
	errBusy    = &cpAnswer{status: 503, code: "overloaded"}
	errForever = errors.New("answer 503 overloaded for good")
)

// shortRetries shrinks the retry waits for a test.
func shortRetries(t *testing.T, budget time.Duration) {
	t.Helper()
	pf, pm, pb, pw := cpRetryFirst, cpRetryMax, cpRetryBudget, cpRetryWaitBudget
	cpRetryFirst, cpRetryMax, cpRetryBudget, cpRetryWaitBudget = time.Millisecond, 200*time.Millisecond, budget, budget
	t.Cleanup(func() { cpRetryFirst, cpRetryMax, cpRetryBudget, cpRetryWaitBudget = pf, pm, pb, pw })
}

func flakyMount(t *testing.T) (*Mount, *shedCP) {
	t.Helper()
	m, cp, _ := newFastMount(t, 8*BlockSize, false) // the intent opens at once
	f := &shedCP{fastCP: cp}
	m.d.cfg.CP = f
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte("x"), 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	return m, f
}

// A control plane that sheds the intent and the submit for a while (503s, a
// client timeout, a draining CP, a merge still queued) no longer fails the
// try: both are sent again in place and the commit lands in the one try,
// with one BeginIntent in flight at a time and the merge_pending wait
// honoured.
func TestCommitRidesOutTransientCPErrors(t *testing.T) {
	shortRetries(t, 10*time.Second)
	m, f := flakyMount(t)
	timeout := &url.Error{Op: "Post", URL: "http://cp/vol/intents", Err: errors.New("Client.Timeout exceeded while awaiting headers")}
	f.beginErrs = []error{errBusy, errBusy, timeout}
	f.submitErrs = []error{&cpAnswer{status: 503, code: "shutting_down"}, &cpAnswer{status: 503, code: "merge_pending", after: 100 * time.Millisecond}}
	res, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
	if err != nil {
		t.Fatalf("commit through a flaky control plane: %v", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.begins != 4 || f.submits != 3 {
		t.Fatalf("begins=%d submits=%d, want 4 and 3 (one try)", f.begins, f.submits)
	}
	if n := f.maxBusy.Load(); n != 1 {
		t.Fatalf("%d control plane calls were in flight at once", n)
	}
	if gap := f.submitAt[2].Sub(f.submitAt[1]); gap < 100*time.Millisecond {
		t.Fatalf("merge_pending asked for 100ms, the retry came after %s", gap)
	}
	f.fastCP.mu.Lock()
	defer f.fastCP.mu.Unlock()
	if len(f.fastCP.reqs) != 1 || f.fastCP.reqs[0].IntentID == "" || res.Outcome != "fast" {
		t.Fatalf("landed %d commit(s), intent %q, outcome %q", len(f.fastCP.reqs), f.fastCP.reqs[0].IntentID, res.Outcome)
	}
	if m.BaseRef().CommitID != res.CommitID {
		t.Fatalf("base is %s, want the landed commit %s", m.BaseRef().CommitID, res.CommitID)
	}
}

// A final answer is never sent again: the try fails on it at once, with the
// control plane's answer in its error for the loop to act on.
func TestFinalCPAnswersAreNotRetried(t *testing.T) {
	shortRetries(t, 10*time.Second)
	for _, a := range []*cpAnswer{
		{status: 500, code: "internal"},
		{status: 404, code: "volume_not_found"},
		{status: 409, code: "mount_fenced"},
		{status: 409, code: "index_required"},
		{status: 409, code: "head_moved"},
		{status: 403, code: "forbidden"},
		{status: 400, code: "bad_request"},
	} {
		t.Run(fmt.Sprintf("%d_%s", a.status, a.code), func(t *testing.T) {
			m, f := flakyMount(t)
			f.submitErrs = []error{a}
			_, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
			if err == nil || !strings.Contains(err.Error(), `"`+a.code+`"`) {
				t.Fatalf("err = %v, want the control plane's %s", err, a.code)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.submits != 1 {
				t.Fatalf("a final %d %s was sent %d times", a.status, a.code, f.submits)
			}
		})
	}
	t.Run("intent", func(t *testing.T) {
		m, f := flakyMount(t)
		f.beginErrs = []error{&cpAnswer{status: 404, code: "volume_not_found"}}
		_, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
		if err == nil || !volumeGone(err) {
			t.Fatalf("err = %v, want volume_not_found", err)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.begins != 1 || f.submits != 0 {
			t.Fatalf("begins=%d submits=%d after a final intent answer", f.begins, f.submits)
		}
	})
}

// A control plane down for longer than the budget fails the try with its
// last answer, and the inline metadata kept for the submit is dropped once.
func TestCPRetryEndsAtTheBudget(t *testing.T) {
	shortRetries(t, 150*time.Millisecond)
	m, f := flakyMount(t)
	f.submitErrs = []error{errForever}
	t0 := time.Now()
	_, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
	took := time.Since(t0)
	if err == nil || httpStatus(err) != 503 || !strings.Contains(err.Error(), "submit commit") {
		t.Fatalf("err = %v, want the last 503 of the submit", err)
	}
	if took > 2*time.Second {
		t.Fatalf("a %s budget held the try for %s", cpRetryBudget, took)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.submits < 2 {
		t.Fatalf("the submit was sent %d time(s), never retried", f.submits)
	}
}

// The retries end as soon as the try's context ends or its loop stops (a
// reopen, the daemon shutting down), not at the end of the budget.
func TestCPRetryEndsWithTheTryAndTheLoop(t *testing.T) {
	for _, how := range []string{"ctx", "loop"} {
		t.Run(how, func(t *testing.T) {
			shortRetries(t, time.Minute)
			cpRetryFirst, cpRetryMax = 10*time.Second, 10*time.Second
			m, f := flakyMount(t)
			f.submitErrs = []error{errForever}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			stop := make(chan struct{})
			e := takeEpoch(t, m)
			done := make(chan error, 1)
			go func() {
				_, err := m.commitEpoch(withRetryScope(ctx, retryScope{stop: stop}), e)
				done <- err
			}()
			for {
				f.mu.Lock()
				n := f.submits
				f.mu.Unlock()
				if n > 0 {
					break
				}
				time.Sleep(time.Millisecond)
			}
			t0 := time.Now()
			if how == "ctx" {
				cancel()
			} else {
				close(stop)
			}
			select {
			case err := <-done:
				if err == nil || httpStatus(err) != 503 {
					t.Fatalf("err = %v, want the control plane's last answer", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("the retry outlived its %s by %s", how, time.Since(t0))
			}
		})
	}
}

func (c *shedCP) submitted() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.submits
}

func waitSubmits(t *testing.T, f *shedCP, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for f.submitted() < n {
		if time.Now().After(deadline) {
			t.Fatalf("%d submits, waited for %d", f.submitted(), n)
		}
		time.Sleep(time.Millisecond)
	}
}

// The wait a shedding control plane asks for is a floor under the doubling
// waits, not a replacement: under a constant short Retry-After the waits
// still grow, so a mount slows down as the overload lasts.
func TestCPRetryWaitsGrowUnderRetryAfter(t *testing.T) {
	shortRetries(t, 2*time.Second)
	m, f := flakyMount(t)
	f.forever = &cpAnswer{status: 503, code: "overloaded", after: 5 * time.Millisecond}
	f.submitErrs = []error{errForever}
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); httpStatus(err) != 503 {
		t.Fatalf("err = %v, want the last 503", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	// Doubling from 1 ms to 200 ms over 2 s is about 18 calls; following the
	// 5 ms hint alone was over 300.
	if f.submits > 30 {
		t.Fatalf("%d submits in a %s budget: the waits did not grow", f.submits, cpRetryBudget)
	}
	n := len(f.submitAt)
	if gap := f.submitAt[n-1].Sub(f.submitAt[n-2]); gap < 100*time.Millisecond {
		t.Fatalf("the last wait was %s under a 5ms Retry-After, want the doubled wait (>=100ms)", gap)
	}
	if b := f.maxBusy.Load(); b != 1 {
		t.Fatalf("%d control plane calls were in flight at once", b)
	}
}

// The budget is the commit's, not the try's: once a commit id has used it
// up, its next try sends the submit once and leaves the wait to the loop's
// backoff, instead of starting the schedule over.
func TestCPRetryBudgetSpansTriesOfACommit(t *testing.T) {
	shortRetries(t, 150*time.Millisecond)
	m, f := flakyMount(t)
	f.submitErrs = []error{errForever}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err == nil {
		t.Fatal("the commit landed through a control plane down for good")
	}
	first := f.submitted()
	if first < 2 {
		t.Fatalf("the first try sent %d submit(s), never retried", first)
	}
	if _, err := m.commitEpoch(context.Background(), e); err == nil {
		t.Fatal("the commit landed through a control plane down for good")
	}
	if n := f.submitted() - first; n != 1 {
		t.Fatalf("the next try of the commit sent %d submits, want 1", n)
	}
	// Once the commit lands its schedule is gone.
	f.mu.Lock()
	f.submitErrs = nil
	f.mu.Unlock()
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if m.cpRetry.commitID != "" {
		t.Fatalf("the landed commit kept its retry schedule: %+v", m.cpRetry)
	}
}

// A stop's flush does not wait out a background try's retries: the try
// gives up for it, the flush retries for its own short budget only, and
// its wait for commitMu ends with its context.
func TestCPRetryYieldsToAFlush(t *testing.T) {
	shortRetries(t, time.Minute)
	cpRetryFirst, cpRetryMax, cpRetryWaitBudget = 10*time.Second, 10*time.Second, 50*time.Millisecond
	m, f := flakyMount(t)
	f.submitErrs = []error{errForever}
	e := takeEpoch(t, m)
	done := make(chan error, 1)
	go func() {
		m.commitMu.Lock()
		defer m.commitMu.Unlock()
		_, err := m.commitEpoch(withRetryScope(context.Background(), retryScope{yield: true}), e)
		done <- err
	}()
	waitSubmits(t, f, 1)
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := m.AwaitFlushed(ctx)
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("the flush waited %s behind a retrying try", took)
	}
	if httpStatus(err) != 503 {
		t.Fatalf("flush err = %v, want its own submit's 503", err)
	}
	if berr := <-done; httpStatus(berr) != 503 {
		t.Fatalf("background err = %v", berr)
	}
	if n := f.submitted(); n != 2 {
		t.Fatalf("%d submits, want the background's and the flush's", n)
	}

	// A flush behind a try that is not retrying ends at its deadline.
	m.commitMu.Lock()
	ctx2, cancel2 := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel2()
	t0 = time.Now()
	_, err = m.AwaitFlushed(ctx2)
	m.commitMu.Unlock()
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(t0) > time.Second {
		t.Fatalf("flush behind a held commitMu: %v after %s", err, time.Since(t0))
	}
}

// The real loop: its background try retrying through an outage ends at
// once for stopLoop (a reopen, a close) and for an explicit commit, which
// then runs its own try under the short budget.
func TestCPRetryInTheLoop(t *testing.T) {
	for _, how := range []string{"stop", "commit"} {
		t.Run(how, func(t *testing.T) {
			shortRetries(t, time.Minute)
			cpRetryFirst, cpRetryMax, cpRetryWaitBudget = 10*time.Second, 10*time.Second, 50*time.Millisecond
			m, f := flakyMount(t)
			f.submitErrs = []error{errForever}
			m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
			m.startLoop()
			stopped := false
			defer func() {
				if !stopped {
					m.stopLoop()
				}
			}()
			m.flushCh <- struct{}{}
			waitSubmits(t, f, 1)
			t0 := time.Now()
			if how == "stop" {
				m.stopLoop()
				stopped = true
			} else {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_, err := m.Commit(ctx, nil, CommitOpts{Reason: "api", NoFreeze: true})
				if httpStatus(err) != 503 {
					t.Fatalf("commit err = %v, want its own try's 503", err)
				}
				if n := f.submitted(); n != 2 {
					t.Fatalf("%d submits, want the background's and the commit's", n)
				}
			}
			if took := time.Since(t0); took > 2*time.Second {
				t.Fatalf("%s waited %s behind the loop's retry", how, took)
			}
		})
	}
}

func TestCPTransient(t *testing.T) {
	for _, c := range []struct {
		err  error
		want bool
	}{
		{&cpAnswer{status: 502}, true},
		{&cpAnswer{status: 503, code: "unavailable"}, true},
		{&cpAnswer{status: 504}, true},
		{&cpAnswer{status: 429}, true},
		{fmt.Errorf("submit: %w", &url.Error{Op: "Post", Err: errors.New("connection reset by peer")}), true},
		{&cpAnswer{status: 500, code: "internal"}, false},
		{&cpAnswer{status: 409, code: "mount_fenced"}, false},
		{&cpAnswer{status: 404, code: "volume_not_found"}, false},
		{ErrClosed, false},
		{context.Canceled, false},
		{context.DeadlineExceeded, false},
	} {
		if got := cpTransient(c.err); got != c.want {
			t.Errorf("cpTransient(%v) = %v, want %v", c.err, got, c.want)
		}
	}
}
