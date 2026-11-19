package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
)

func TestMergeCompleteResendsThroughAnUnavailableDatabase(t *testing.T) {
	old := volMergeCompleteBudget
	volMergeCompleteBudget = 10 * time.Second
	defer func() { volMergeCompleteBudget = old }()
	calls := 0
	out, err := volCompleteMerge(context.Background(), volgw.MergeComplete{CommitID: "vc_x"}, func(context.Context) (volgw.MergeCompleteResp, error) {
		calls++
		if calls < 3 {
			return volgw.MergeCompleteResp{}, &httpStatusError{status: 503, body: `{"error":"database unavailable, retry","code":"unavailable"}`, retryAfter: 10 * time.Millisecond}
		}
		return volgw.MergeCompleteResp{HeadCommitID: "vc_x"}, nil
	})
	if err != nil || calls != 3 || out.HeadCommitID != "vc_x" {
		t.Fatalf("calls=%d out=%+v err=%v, want the third send to land", calls, out, err)
	}
}

func TestMergeCompleteDoesNotResendAFinalAnswer(t *testing.T) {
	for _, status := range []int{400, 403, 404, 409} {
		calls := 0
		_, err := volCompleteMerge(context.Background(), volgw.MergeComplete{}, func(context.Context) (volgw.MergeCompleteResp, error) {
			calls++
			return volgw.MergeCompleteResp{}, &httpStatusError{status: status}
		})
		if err == nil || calls != 1 {
			t.Fatalf("status %d: calls=%d err=%v, want one send", status, calls, err)
		}
	}
}

func TestMergeCompleteStopsAtItsBudgetAndOnCancel(t *testing.T) {
	old := volMergeCompleteBudget
	volMergeCompleteBudget = 50 * time.Millisecond
	defer func() { volMergeCompleteBudget = old }()
	unavailable := func(context.Context) (volgw.MergeCompleteResp, error) {
		return volgw.MergeCompleteResp{}, &httpStatusError{status: 503, retryAfter: 20 * time.Millisecond}
	}
	start := time.Now()
	if _, err := volCompleteMerge(context.Background(), volgw.MergeComplete{}, unavailable); err == nil || time.Since(start) > 2*time.Second {
		t.Fatalf("err=%v after %s, want the 503 back within the budget", err, time.Since(start))
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls := 0
	_, err := volCompleteMerge(ctx, volgw.MergeComplete{}, func(context.Context) (volgw.MergeCompleteResp, error) {
		calls++
		return volgw.MergeCompleteResp{}, errors.New("connection reset")
	})
	if err == nil || calls != 1 {
		t.Fatalf("calls=%d err=%v, want a cancelled merge to stop after one send", calls, err)
	}
}

// A control plane without the extend route refuses it as unsupported, so the
// merge keeps its deadline instead of asking (and logging) on every tick: 404,
// or 403 host_credential_confined from an allowlist that predates the route.
func TestMergeExtendRefusals(t *testing.T) {
	for _, c := range []struct {
		err  error
		want error
	}{
		{&httpStatusError{status: 404, body: `{"error":"no such route","code":"not_found"}`}, volgw.ErrLeaseUnsupported},
		{&httpStatusError{status: 403, body: `{"error":"forbidden","code":"host_credential_confined"}`}, volgw.ErrLeaseUnsupported},
		{&httpStatusError{status: 409, body: `{"code":"not_running"}`}, volgw.ErrLeaseLost},
	} {
		if got := volExtendErr(c.err); !errors.Is(got, c.want) {
			t.Fatalf("%v: got %v, want %v", c.err, got, c.want)
		}
	}
	// Any other refusal or outage is neither: the run keeps its deadline and asks again.
	for _, e := range []error{&httpStatusError{status: 403, body: `{"code":"forbidden"}`}, &httpStatusError{status: 503}, context.DeadlineExceeded} {
		if got := volExtendErr(e); errors.Is(got, volgw.ErrLeaseUnsupported) || errors.Is(got, volgw.ErrLeaseLost) {
			t.Fatalf("%v read as %v", e, got)
		}
	}
}
