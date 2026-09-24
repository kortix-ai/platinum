package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volCP is the host's client for the control plane's /vol endpoints. It runs
// in the volume daemon, which carries the host credential host-agent pushed.
type volCP struct{}

func volPath(format string, a ...any) string {
	return fmt.Sprintf("/internal/hosts/%s/vol/", url.PathEscape(hostID)) + fmt.Sprintf(format, a...)
}

func volPost(ctx context.Context, path string, body, out any, timeout time.Duration) error {
	if dl, ok := ctx.Deadline(); ok {
		if d := time.Until(dl); d < timeout {
			timeout = d
		}
	}
	if timeout <= 0 {
		return context.DeadlineExceeded
	}
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cpURL+path, &buf)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/json")
	// Every /vol call is idempotent on its ids (intent and commit by
	// commitId, reports by mount and generation). Marked so, the transport
	// resends a request that died on a kept-alive connection the CP had just
	// closed ("EOF" before any response), instead of failing a user's commit.
	req.Header.Set("X-Idempotency-Key", volIdemKey(path, buf.Bytes()))
	resp, err := (&http.Client{Transport: cpTransport, Timeout: timeout}).Do(req)
	if err != nil {
		return err
	}
	defer drainClose(resp.Body)
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(resp.Body)
		return &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// volIdemKey names one request: the path and its body.
func volIdemKey(path string, body []byte) string {
	h := sha256.New()
	h.Write([]byte(path))
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))[:32]
}

func (volCP) BeginIntent(ctx context.Context, r vold.IntentReq) (vold.Intent, error) {
	var out vold.Intent
	err := volPost(ctx, volPath("intents"), r, &out, 30*time.Second)
	return out, err
}

func (volCP) ReleaseIntent(ctx context.Context, intentID string) error {
	return volPost(ctx, volPath("intents/%s/release", url.PathEscape(intentID)), map[string]any{}, nil, 15*time.Second)
}

func (volCP) SubmitCommit(ctx context.Context, r vold.CommitReq) (vold.CommitResp, error) {
	var out vold.CommitResp
	err := volPost(ctx, volPath("commits"), r, &out, 60*time.Second)
	return out, err
}

func (volCP) ReportMount(ctx context.Context, mountID string, r vold.MountReport) error {
	return volPost(ctx, volPath("mounts/%s/report", url.PathEscape(mountID)), r, nil, 15*time.Second)
}

// AwaitHead long-polls for the head, optionally until a merge job finishes.
func (volCP) AwaitHead(ctx context.Context, mountID, afterJob string, wait time.Duration) (vold.HeadResp, error) {
	var out vold.HeadResp
	q := url.Values{}
	if afterJob != "" {
		q.Set("afterJob", afterJob)
	}
	q.Set("waitMs", fmt.Sprint(wait.Milliseconds()))
	p := volPath("mounts/%s/head", url.PathEscape(mountID)) + "?" + q.Encode()
	cctx, cancel := context.WithTimeout(ctx, wait+15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, cpURL+p, nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	resp, err := (&http.Client{Transport: cpTransport}).Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return out, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	return out, json.Unmarshal(b, &out)
}
