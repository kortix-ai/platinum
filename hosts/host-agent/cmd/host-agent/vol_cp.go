package main

import (
	"context"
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
	return postJSONTimeout(path, body, out, timeout)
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
