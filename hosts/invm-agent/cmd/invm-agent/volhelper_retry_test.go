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

// A lost connection (the host agent restarting) and rate limiting are sent
// again; the answer after them is the one returned.
func TestVolHelperRetryTransient(t *testing.T) {
	fastVolHelperBackoff(t)
	n := 0
	out, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
		n++
		switch n {
		case 1:
			return volHelperResp{}, errors.New("read reply: EOF")
		case 2:
			return volHelperResp{}, volNotSentError{errors.New("connection reset by peer")}
		case 3:
			return volHelperResp{Code: "rate_limited"}, nil
		}
		return volHelperResp{OK: true, CommitID: "vc_1"}, nil
	}, time.Minute)
	if err != nil || !out.OK || out.CommitID != "vc_1" || n != 4 {
		t.Fatalf("out=%+v err=%v tries=%d", out, err, n)
	}
}

// An answer is final, a retryable one too: the host already waited out its
// daemon.
func TestVolHelperRetryFinal(t *testing.T) {
	fastVolHelperBackoff(t)
	for _, resp := range []volHelperResp{
		{Code: "commit_failed", Error: "volume daemon unavailable on this host"},
		{Code: "commit_failed", Error: "volume daemon unavailable on this host", Retryable: true},
		{Code: "volume_busy"},
		{Code: "not_a_volume"},
	} {
		n := 0
		out, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
			n++
			return resp, nil
		}, time.Minute)
		if err != nil || out.Code != resp.Code || n != 1 {
			t.Fatalf("%+v: out=%+v err=%v tries=%d", resp, out, err, n)
		}
	}
}

// A pull whose connection broke after it reached the host is not sent
// again (it may still be remounting the guest's filesystem); one that never
// reached the host is.
func TestVolHelperRetryPull(t *testing.T) {
	fastVolHelperBackoff(t)
	n := 0
	_, err := volHelperRetry(volHelperReq{Op: "vol.pull"}, func(volHelperReq) (volHelperResp, error) {
		n++
		return volHelperResp{}, errors.New("read reply: EOF")
	}, time.Minute)
	if err == nil || n != 1 {
		t.Fatalf("pull after a lost reply: err=%v tries=%d", err, n)
	}
	n = 0
	out, err := volHelperRetry(volHelperReq{Op: "vol.pull"}, func(volHelperReq) (volHelperResp, error) {
		if n++; n == 1 {
			return volHelperResp{}, volNotSentError{errors.New("connection refused")}
		}
		return volHelperResp{OK: true}, nil
	}, time.Minute)
	if err != nil || !out.OK || n != 2 {
		t.Fatalf("pull that never reached the host: out=%+v err=%v tries=%d", out, err, n)
	}
}

// A commit that ran longer than the window before its connection broke is
// still sent again: the window counts from the loss.
func TestVolHelperRetryAfterLongTry(t *testing.T) {
	fastVolHelperBackoff(t)
	n := 0
	out, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
		if n++; n == 1 {
			time.Sleep(300 * time.Millisecond)
			return volHelperResp{}, errors.New("read reply: EOF")
		}
		return volHelperResp{OK: true, CommitID: "vc_1"}, nil
	}, 100*time.Millisecond)
	if err != nil || !out.OK || n != 2 {
		t.Fatalf("out=%+v err=%v tries=%d", out, err, n)
	}
}

// The retries stop at the window, with the last failure.
func TestVolHelperRetryBounded(t *testing.T) {
	fastVolHelperBackoff(t)
	n := 0
	start := time.Now()
	_, err := volHelperRetry(volHelperReq{Op: "vol.commit"}, func(volHelperReq) (volHelperResp, error) {
		n++
		return volHelperResp{}, errors.New("read reply: connection reset by peer")
	}, 200*time.Millisecond)
	if err == nil || n < 2 {
		t.Fatalf("err=%v tries=%d", err, n)
	}
	if el := time.Since(start); el > time.Second {
		t.Fatalf("retried for %v, past the window", el)
	}
}
