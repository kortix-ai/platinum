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
	"path/filepath"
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
			jailDir := filepath.Dir(apiSock)
			if err := verifySocketInJail(jailDir, filepath.Base(apiSock)); err != nil {
				return nil, err
			}
			var d net.Dialer
			conn, err := d.DialContext(ctx, "unix", apiSock)
			if err != nil {
				return nil, err
			}
			if uid := expectedCHUIDForJail(jailDir); uid >= 0 {
				if err := verifyUnixPeerUID(conn, uid); err != nil {
					conn.Close()
					return nil, fmt.Errorf("ch api peer verification failed: %w", err)
				}
			}
			return conn, nil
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
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 != 2 {
		return out, fmt.Errorf("cloud-hypervisor %s: %s: %s", endpoint, resp.Status, bytes.TrimSpace(out))
	}
	return out, nil
}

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
