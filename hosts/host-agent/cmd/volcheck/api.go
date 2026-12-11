package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// api is a minimal control plane client.
type api struct {
	base string
	key  string
	hc   *http.Client
}

// apiErr is an answer that is not 2xx. Status 0 means no answer arrived
// (timeout, connection reset): the request may or may not have taken effect.
type apiErr struct {
	Status int
	Code   string
	Body   string
}

func (e *apiErr) Error() string {
	return fmt.Sprintf("HTTP %d %s: %s", e.Status, e.Code, strings.TrimSpace(trunc(e.Body, 300)))
}

func trunc(s string, n int) string {
	if len(s) > n {
		return s[:n] + "..."
	}
	return s
}

// definite reports whether err says the request certainly did not take
// effect (a 4xx refusal other than a timeout or a lost race).
func definite(err error) bool {
	var ae *apiErr
	if errors.As(err, &ae) {
		return ae.Status >= 400 && ae.Status < 500 && ae.Status != 408
	}
	return false
}

func (a *api) do(ctx context.Context, method, path string, body io.Reader, ctype string, timeout time.Duration, out any) (http.Header, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, a.base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+a.key)
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, &apiErr{Status: 0, Code: "transport", Body: err.Error()}
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.Header, &apiErr{Status: 0, Code: "transport", Body: err.Error()}
	}
	if resp.StatusCode/100 != 2 {
		var e struct {
			Code  string `json:"code"`
			Error any    `json:"error"`
		}
		_ = json.Unmarshal(b, &e)
		code := e.Code
		if m, ok := e.Error.(map[string]any); ok && code == "" {
			code, _ = m["code"].(string)
		}
		return resp.Header, &apiErr{Status: resp.StatusCode, Code: code, Body: string(b)}
	}
	if out != nil {
		if bb, ok := out.(*[]byte); ok {
			*bb = b
			return resp.Header, nil
		}
		if err := json.Unmarshal(b, out); err != nil {
			return resp.Header, fmt.Errorf("decode %s %s: %w (%s)", method, path, err, trunc(string(b), 200))
		}
	}
	return resp.Header, nil
}

func (a *api) json(ctx context.Context, method, path string, in any, timeout time.Duration, out any) error {
	var body io.Reader
	ct := ""
	if in != nil {
		b, _ := json.Marshal(in)
		body, ct = bytes.NewReader(b), "application/json"
	}
	_, err := a.do(ctx, method, path, body, ct, timeout, out)
	return err
}

type mountRow struct {
	ID        string `json:"id"`
	VolumeID  string `json:"volume_id"`
	MountPath string `json:"mount_path"`
	State     string `json:"state"`
	Gen       int    `json:"generation"`
	Base      string `json:"base_commit_id"`
	Mounted   string `json:"mounted_commit_id"`
	Stale     bool   `json:"stale"`
}

type sbxRow struct {
	ID     string     `json:"id"`
	State  string     `json:"state"`
	HostID string     `json:"host_id"`
	Mounts []mountRow `json:"volume_mounts"`
}

type volRow struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Head string `json:"head_commit_id"`
}

type commitRow struct {
	ID         string   `json:"id"`
	VolumeID   string   `json:"volume_id"`
	Seq        *int64   `json:"seq"`
	OnHead     bool     `json:"on_head"`
	Kind       string   `json:"kind"`
	Parent     string   `json:"parent_id"`
	Base       string   `json:"base_id"`
	MergedFrom []string `json:"merged_from"`
	Author     struct {
		Kind    string `json:"kind"`
		ID      string `json:"id"`
		MountID string `json:"mount_id"`
	} `json:"author"`
	CreatedAt string `json:"created_at"`
	FileCount int64  `json:"file_count"`
}

func (a *api) createVolume(ctx context.Context, name, mode string) (volRow, error) {
	var v volRow
	err := a.json(ctx, "POST", "/v1/volumes", map[string]any{"name": name, "sync_mode": mode}, 30*time.Second, &v)
	return v, err
}

func (a *api) createSandbox(ctx context.Context, template, vol string) (sbxRow, error) {
	var s sbxRow
	in := map[string]any{"template": template, "volumes": map[string]any{"/data": map[string]any{"volume": vol}},
		"metadata": map[string]any{"volcheck": "e7"}}
	err := a.json(ctx, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000", in, 120*time.Second, &s)
	return s, err
}

func (a *api) sandbox(ctx context.Context, id string) (sbxRow, error) {
	var s sbxRow
	err := a.json(ctx, "GET", "/v1/sandboxes/"+id, nil, 30*time.Second, &s)
	if err == nil && s.Mounts == nil {
		var ms []mountRow
		if e2 := a.json(ctx, "GET", "/v1/sandboxes/"+id+"/volumes", nil, 30*time.Second, &ms); e2 == nil {
			s.Mounts = ms
		}
	}
	return s, err
}

func (a *api) putFile(ctx context.Context, sbx, path string, body []byte) error {
	_, err := a.do(ctx, "PUT", "/v1/sandboxes/"+sbx+"/files/atomic?path="+url.QueryEscape(path), bytes.NewReader(body), "application/octet-stream", 60*time.Second, nil)
	return err
}

func (a *api) delFile(ctx context.Context, sbx, path string) error {
	_, err := a.do(ctx, "DELETE", "/v1/sandboxes/"+sbx+"/files?path="+url.QueryEscape(path), nil, "", 60*time.Second, nil)
	return err
}

type execResult struct {
	Result struct {
		OK     bool   `json:"ok"`
		Stdout string `json:"stdout"`
		Stderr string `json:"stderr"`
		Exit   int    `json:"exit_code"`
	} `json:"result"`
}

func (a *api) exec(ctx context.Context, sbx string, cmd []string) (execResult, error) {
	var r execResult
	err := a.json(ctx, "POST", "/v1/sandboxes/"+sbx+"/exec", map[string]any{"cmd": cmd, "timeout_ms": 60000}, 90*time.Second, &r)
	return r, err
}

type commitAns struct {
	CommitID string `json:"commit_id"`
	Outcome  string `json:"outcome"`
	Head     string `json:"head_commit_id"`
	CmdID    string `json:"command_id"`
	State    string `json:"state"`
	Over     []struct {
		Path   string `json:"path"`
		Reason string `json:"reason"`
	} `json:"overwritten"`
}

// pendingCmd pulls the command id out of a "still running" refusal.
func pendingCmd(err error) string {
	var ae *apiErr
	if !errors.As(err, &ae) || ae.Status != 503 {
		return ""
	}
	var e struct {
		CommandID string `json:"command_id"`
		Error     struct {
			CommandID string `json:"command_id"`
		} `json:"error"`
	}
	_ = json.Unmarshal([]byte(ae.Body), &e)
	if e.CommandID != "" {
		return e.CommandID
	}
	return e.Error.CommandID
}

// commitMount commits a mount and waits for its answer, following a pending
// command for up to 5 minutes.
func (a *api) commitMount(ctx context.Context, sbx, mount string) (commitAns, error) {
	var r commitAns
	p := "/v1/sandboxes/" + sbx + "/volumes/" + mount + "/commit"
	err := a.json(ctx, "POST", p, map[string]any{}, 90*time.Second, &r)
	deadline := time.Now().Add(5 * time.Minute)
	for err != nil && time.Now().Before(deadline) {
		id := pendingCmd(err)
		if id == "" {
			return r, err
		}
		time.Sleep(2 * time.Second)
		r = commitAns{}
		err = a.json(ctx, "POST", p, map[string]any{"command_id": id}, 90*time.Second, &r)
	}
	return r, err
}

type pullAns struct {
	Commit  *commitAns `json:"commit"`
	Head    string     `json:"head_commit_id"`
	Mounted string     `json:"mounted_commit_id"`
	Gen     int        `json:"generation"`
}

func (a *api) pull(ctx context.Context, sbx, mount string) (pullAns, error) {
	var r pullAns
	p := "/v1/sandboxes/" + sbx + "/volumes/" + mount + "/pull"
	err := a.json(ctx, "POST", p, map[string]any{}, 90*time.Second, &r)
	deadline := time.Now().Add(5 * time.Minute)
	for err != nil && time.Now().Before(deadline) {
		id := pendingCmd(err)
		if id == "" {
			return r, err
		}
		time.Sleep(2 * time.Second)
		r = pullAns{}
		err = a.json(ctx, "POST", p, map[string]any{"command_id": id}, 90*time.Second, &r)
	}
	return r, err
}

// waitState polls a sandbox until it reaches want (or a failed state).
func (a *api) waitState(ctx context.Context, sbx, want string, limit time.Duration) (sbxRow, error) {
	end := time.Now().Add(limit)
	var last sbxRow
	for time.Now().Before(end) {
		s, err := a.sandbox(ctx, sbx)
		if err == nil {
			last = s
			if s.State == want {
				return s, nil
			}
			if strings.HasPrefix(s.State, "failed") || s.State == "error" || s.State == "deleted" {
				return s, fmt.Errorf("sandbox %s is %s", sbx, s.State)
			}
		}
		time.Sleep(time.Second)
	}
	return last, fmt.Errorf("sandbox %s still %s after %s", sbx, last.State, limit)
}

func (a *api) stop(ctx context.Context, sbx string) error {
	err := a.json(ctx, "POST", "/v1/sandboxes/"+sbx+"/stop?wait_for_state=stopped&wait_timeout_ms=60000", map[string]any{}, 90*time.Second, nil)
	if err != nil {
		return err
	}
	_, err = a.waitState(ctx, sbx, "stopped", 5*time.Minute)
	return err
}

func (a *api) start(ctx context.Context, sbx string) (sbxRow, error) {
	err := a.json(ctx, "POST", "/v1/sandboxes/"+sbx+"/start?wait_for_state=running&wait_timeout_ms=60000", map[string]any{}, 90*time.Second, nil)
	if err != nil {
		return sbxRow{}, err
	}
	return a.waitState(ctx, sbx, "running", 5*time.Minute)
}

func (a *api) fork(ctx context.Context, vol, at, name string) (volRow, error) {
	var v volRow
	err := a.json(ctx, "POST", "/v1/volumes/"+vol+"/fork", map[string]any{"at": at, "name": name}, 60*time.Second, &v)
	return v, err
}

func (a *api) restore(ctx context.Context, vol, to string) (commitRow, error) {
	var c commitRow
	err := a.json(ctx, "POST", "/v1/volumes/"+vol+"/restore", map[string]any{"to": to}, 60*time.Second, &c)
	return c, err
}

// volPut writes one file through the volume file API (one commit).
func (a *api) volPut(ctx context.Context, vol, path string, body []byte) (commitAns, error) {
	var r commitAns
	_, err := a.do(ctx, "PUT", "/v1/volumes/"+vol+"/files/content?path="+url.QueryEscape(path), bytes.NewReader(body), "application/octet-stream", 90*time.Second, &r)
	return r, err
}

// guestRead reads a file through the sandbox (the guest's view of its mount).
func (a *api) guestRead(ctx context.Context, sbx, path string) ([]byte, error) {
	var b []byte
	_, err := a.do(ctx, "GET", "/v1/sandboxes/"+sbx+"/files?path="+url.QueryEscape(path), nil, "", 60*time.Second, &b)
	return b, err
}

func (a *api) commits(ctx context.Context, vol string) ([]commitRow, error) {
	var all []commitRow
	cur := ""
	for {
		var page struct {
			Commits []commitRow `json:"commits"`
			Next    *string     `json:"next_cursor"`
		}
		p := "/v1/volumes/" + vol + "/commits?include_side=true&limit=200"
		if cur != "" {
			p += "&before=" + url.QueryEscape(cur)
		}
		if err := a.json(ctx, "GET", p, nil, 60*time.Second, &page); err != nil {
			return all, err
		}
		all = append(all, page.Commits...)
		if page.Next == nil || *page.Next == "" || len(page.Commits) == 0 {
			return all, nil
		}
		cur = *page.Next
	}
}

func (a *api) deleteSandbox(ctx context.Context, sbx string) error {
	return a.json(ctx, "DELETE", "/v1/sandboxes/"+sbx, nil, 60*time.Second, nil)
}
