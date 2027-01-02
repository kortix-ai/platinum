package main

// Cloud Hypervisor's HTTP API, spoken in-process over its unix socket.
//
// The resume path used to exec ch-remote for every call: one process per
// readiness ping, polled every 20 ms, and one more for vm.resume. On prod the
// hypervisor_api_ready phase was p50 ~23 ms of a ~193 ms resume (1 GiB guests,
// 70% of resumes, 2026-10-30): mostly fork+exec and the poll interval, not CH.
// Speaking HTTP directly costs a socket connect per call, so the readiness
// poll can be fine-grained.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"time"
)

// chAPIRequest sends one request to CH's API at apiSock (endpoint is the part
// after /api/v1/, e.g. "vmm.ping") and returns the response body. A non-2xx
// answer is an error carrying the body, as ch-remote printed it. A request that
// outlives timeout is reported as "(VMM wedged)", the wording callers test for.
func chAPIRequest(apiSock string, timeout time.Duration, method, endpoint string) ([]byte, error) {
	return chAPIRequestBody(apiSock, timeout, method, endpoint, nil)
}

// chAPIRequestBody is chAPIRequest with a JSON request body (nil for none).
func chAPIRequestBody(apiSock string, timeout time.Duration, method, endpoint string, body []byte) ([]byte, error) {
	tr := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", apiSock)
		},
	}
	defer tr.CloseIdleConnections()
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, "http://localhost/api/v1/"+endpoint, rd)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Transport: tr, Timeout: timeout}).Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) || isNetTimeout(err) {
			return nil, fmt.Errorf("cloud-hypervisor %s timed out after %s (VMM wedged)", endpoint, timeout)
		}
		return nil, err
	}
	defer resp.Body.Close()
	out, rerr := io.ReadAll(io.LimitReader(resp.Body, chAPIAnswerMax+1))
	if resp.StatusCode/100 != 2 {
		return out, fmt.Errorf("cloud-hypervisor %s: %s: %s", endpoint, resp.Status, bytes.TrimSpace(out))
	}
	if method == http.MethodGet && (rerr != nil || len(out) > chAPIAnswerMax) {
		// What a GET asked for is its answer, and half of one says something else.
		return nil, fmt.Errorf("cloud-hypervisor %s: its answer is not whole after %d bytes: %v", endpoint, len(out), rerr)
	}
	return out, nil
}

// chAPIAnswerMax bounds an answer. vm.info has 5 KB without a volume, and about 1 KB more
// for each.
const chAPIAnswerMax = 4 << 20

func isNetTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// chAPIPollDelay is the pause between readiness pings: fine while a restore
// usually finishes, as before once it is plainly a slow one.
func chAPIPollDelay(elapsed time.Duration) time.Duration {
	switch {
	case elapsed < 200*time.Millisecond:
		return 2 * time.Millisecond
	case elapsed < time.Second:
		return 10 * time.Millisecond
	default:
		return 20 * time.Millisecond
	}
}
