package main

import (
	"errors"
	"testing"
	"time"
)

func fastVolHelperBackoff(t *testing.T) {
	prev := volHelperBackoffMin
	volHelperBackoffMin = 10 * time.Millisecond
	t.Cleanup(func() { volHelperBackoffMin = prev })
}

// A lost connection (the host agent restarting) and a failure the host calls
// retryable (its volume daemon away) are sent again; the answer after them
// is the one returned.
func TestVolHelperRetryTransient(t *testing.T) {
	fastVolHelperBackoff(t)
	n := 0
	out, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
		n++
		switch n {
		case 1:
			return volHelperResp{}, errors.New("read reply: EOF")
		case 2:
			return volHelperResp{Code: "commit_failed", Error: "volume daemon unavailable on this host", Retryable: true}, nil
		case 3:
			return volHelperResp{Code: "rate_limited"}, nil
		}
		return volHelperResp{OK: true, CommitID: "vc_1"}, nil
	}, time.Minute)
	if err != nil || !out.OK || out.CommitID != "vc_1" || n != 4 {
		t.Fatalf("out=%+v err=%v tries=%d", out, err, n)
	}
}

// A failure that is not retryable (an old host sends no flag) is answered at
// once, as before.
func TestVolHelperRetryFinal(t *testing.T) {
	fastVolHelperBackoff(t)
	for _, resp := range []volHelperResp{
		{Code: "commit_failed", Error: "volume daemon unavailable on this host"},
		{Code: "volume_busy"},
		{Code: "not_a_volume"},
	} {
		n := 0
		out, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
			n++
			return resp, nil
		}, time.Minute)
		if err != nil || out.Code != resp.Code || n != 1 {
			t.Fatalf("%s: out=%+v err=%v tries=%d", resp.Code, out, err, n)
		}
	}
}

// The retries stop at the window, with the last failure.
func TestVolHelperRetryBounded(t *testing.T) {
	fastVolHelperBackoff(t)
	n := 0
	start := time.Now()
	_, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
		n++
		return volHelperResp{}, errors.New("connect to host: connection reset by peer")
	}, 200*time.Millisecond)
	if err == nil || n < 2 {
		t.Fatalf("err=%v tries=%d", err, n)
	}
	if el := time.Since(start); el > time.Second {
		t.Fatalf("retried for %v, past the window", el)
	}
}
