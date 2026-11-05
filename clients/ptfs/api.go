package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// API is the transport of milestone B1 (docs/internal/shared-volumes.md
// §18): the public files API of one volume, read at one commit. Every
// request is bounded in concurrency and rate so a mount can never flood the
// control plane (the org gate limits.vol_file_org_rate exists because file
// calls once did, 2026-10-30).
type API struct {
	base   string // https://api.platinum.dev
	key    string // never logged
	volume string // name or id
	hc     *http.Client
	sem    chan struct{}
	tick   *time.Ticker // one request start per tick
	ua     string
}

func NewAPI(base, key, volume string, concurrency int, ratePerSec float64) *API {
	if concurrency < 1 {
		concurrency = 1
	}
	if ratePerSec <= 0 {
		ratePerSec = 20
	}
	return &API{
		base: strings.TrimRight(base, "/"), key: key, volume: volume,
		hc:   &http.Client{Timeout: 120 * time.Second},
		sem:  make(chan struct{}, concurrency),
		tick: time.NewTicker(time.Duration(float64(time.Second) / ratePerSec)),
		ua:   "ptfs/" + version,
	}
}

// Entry is one listing row (the public snake_case shape).
type Entry struct {
	Path          string  `json:"path"`
	Type          string  `json:"type"`
	Size          int64   `json:"size"`
	Mtime         int64   `json:"mtime"` // unix ms
	Mode          *uint32 `json:"mode"`
	UID           uint32  `json:"uid"`
	GID           uint32  `json:"gid"`
	SymlinkTarget *string `json:"symlink_target"`
}

// APIError is a non-2xx answer.
type APIError struct {
	Status int
	Code   string
	Msg    string
}

func (e *APIError) Error() string { return fmt.Sprintf("%d %s: %s", e.Status, e.Code, e.Msg) }

func (a *API) volPath(rest string) string {
	return a.base + "/v1/volumes/" + url.PathEscape(a.volume) + rest
}

// do sends one request, retrying 429 and 5xx with backoff (Retry-After
// when given). The caller closes the body of a non-nil response.
func (a *API) do(ctx context.Context, method, u string, hdr http.Header) (*http.Response, error) {
	var last error
	for attempt := 0; attempt < 6; attempt++ {
		select {
		case a.sem <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		select {
		case <-a.tick.C:
		case <-ctx.Done():
			<-a.sem
			return nil, ctx.Err()
		}
		req, err := http.NewRequestWithContext(ctx, method, u, nil)
		if err != nil {
			<-a.sem
			return nil, err
		}
		for k, v := range hdr {
			req.Header[k] = v
		}
		req.Header.Set("Authorization", "Bearer "+a.key)
		req.Header.Set("User-Agent", a.ua)
		resp, err := a.hc.Do(req)
		<-a.sem
		wait := time.Duration(250<<attempt) * time.Millisecond
		if err != nil {
			last = err
		} else if resp.StatusCode == 429 || resp.StatusCode >= 500 {
			if s, e := strconv.Atoi(resp.Header.Get("Retry-After")); e == nil && s > 0 {
				wait = time.Duration(s) * time.Second
			}
			last = readErr(resp)
		} else if resp.StatusCode >= 400 {
			return nil, readErr(resp)
		} else {
			return resp, nil
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return nil, last
}

func readErr(resp *http.Response) error {
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	var j struct {
		Code  string `json:"code"`
		Error string `json:"error"`
		Msg   string `json:"message"`
	}
	_ = json.Unmarshal(b, &j)
	msg := j.Msg
	if msg == "" {
		msg = j.Error
	}
	return &APIError{Status: resp.StatusCode, Code: j.Code, Msg: msg}
}

// List reads the whole tree at `at` (a commit id, a tag, or "" for head)
// and returns the commit it read: every page after the first is pinned to
// that commit by its cursor.
func (a *API) List(ctx context.Context, at string) (string, []Entry, error) {
	var all []Entry
	commit, cursor := "", ""
	for {
		q := url.Values{"path": {"/"}, "recursive": {"true"}, "limit": {"10000"}}
		if cursor != "" {
			q.Set("cursor", cursor)
		} else if at != "" {
			q.Set("at", at)
		}
		resp, err := a.do(ctx, "GET", a.volPath("/files?"+q.Encode()), nil)
		if err != nil {
			return "", nil, err
		}
		var page struct {
			Entries    []Entry `json:"entries"`
			NextCursor *string `json:"next_cursor"`
			CommitID   string  `json:"commit_id"`
		}
		err = json.NewDecoder(resp.Body).Decode(&page)
		hdrCommit := resp.Header.Get("X-Pt-Commit")
		resp.Body.Close()
		if err != nil {
			return "", nil, fmt.Errorf("decode listing: %w", err)
		}
		if commit == "" {
			commit = page.CommitID
			if commit == "" {
				commit = hdrCommit
			}
		}
		all = append(all, page.Entries...)
		if page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		cursor = *page.NextCursor
	}
	if commit == "" {
		return "", nil, errors.New("the API did not say which commit it listed")
	}
	return commit, all, nil
}

// Stat reads one path's attributes at a commit.
func (a *API) Stat(ctx context.Context, commit, path string) (*Entry, error) {
	q := url.Values{"path": {path}, "at": {commit}}
	resp, err := a.do(ctx, "GET", a.volPath("/files/stat?"+q.Encode()), nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var e Entry
	if err := json.NewDecoder(resp.Body).Decode(&e); err != nil {
		return nil, err
	}
	return &e, nil
}

// Read reads [off, off+n) of a file at a commit. A read past the end is
// short; n <= 0 reads the whole file.
func (a *API) Read(ctx context.Context, commit, path string, off, n int64) ([]byte, error) {
	q := url.Values{"path": {path}, "at": {commit}}
	h := http.Header{}
	if n > 0 {
		h.Set("Range", fmt.Sprintf("bytes=%d-%d", off, off+n-1))
	}
	resp, err := a.do(ctx, "GET", a.volPath("/files/content?"+q.Encode()), h)
	if err != nil {
		var ae *APIError
		if errors.As(err, &ae) && ae.Status == 416 {
			return nil, nil
		}
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if n > 0 && resp.StatusCode == 200 && off > 0 {
		// The server ignored the range and sent the whole file.
		if off >= int64(len(b)) {
			return nil, nil
		}
		b = b[off:]
		if int64(len(b)) > n {
			b = b[:n]
		}
	}
	if want := resp.Header.Get("X-Pt-Content-Length"); want != "" && n <= 0 {
		if w, e := strconv.Atoi(want); e == nil && w != len(b) {
			return nil, fmt.Errorf("read %s: got %d of %d bytes", path, len(b), w)
		}
	}
	return b, nil
}
