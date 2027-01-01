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
	"strconv"
	"strings"
	"time"
)

// API is the one transport of a mount: the public files API of one volume
// (apps/api/src/api/volumes.ts). The files API owns every read and write
// semantic; this file only speaks it. Every request is bounded in
// concurrency and rate so a mount can never flood the control plane (the
// org gate limits.vol_file_org_rate exists because file calls once did,
// 2026-10-30).
type API struct {
	base   string // https://api.platinum.dev
	key    string // never logged
	volume string // name or id
	hc     *http.Client
	sem    chan struct{}
	tick   *time.Ticker // one request start per tick
	// bulk paces the block reads of large files: each moves 4 MiB, so they
	// may start 4x as often as other calls (20/s would cap a read at 80 MiB/s).
	bulk *time.Ticker
	ua   string
	s3   s3State // large files' multipart uploads (s3.go)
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
		// No whole-request timeout: a large file streams for as long as it
		// takes. A dead connection is caught by the transport's own timeouts.
		hc: &http.Client{Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			MaxIdleConnsPerHost:   concurrency * 2,
			ResponseHeaderTimeout: 120 * time.Second,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   15 * time.Second,
			ExpectContinueTimeout: time.Second,
		}},
		sem:  make(chan struct{}, concurrency),
		tick: time.NewTicker(time.Duration(float64(time.Second) / ratePerSec)),
		bulk: time.NewTicker(time.Duration(float64(time.Second) / ratePerSec / 4)),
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
	// Version: a shared volume's file version (its read ETag). Equal
	// versions are the same bytes. Absent on block volumes.
	Version string `json:"version"`
}

// VolInfo is the part of GET /v1/volumes/:v a mount needs.
type VolInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"` // sharedfs | block
}

// APIError is a non-2xx answer.
type APIError struct {
	Status int
	Code   string
	Msg    string
}

func (e *APIError) Error() string { return fmt.Sprintf("%d %s: %s", e.Status, e.Code, e.Msg) }

func codeOf(err error) string {
	var ae *APIError
	if errors.As(err, &ae) {
		return ae.Code
	}
	return ""
}

func (a *API) volPath(rest string) string {
	return a.base + "/v1/volumes/" + url.PathEscape(a.volume) + rest
}

// body makes a request body afresh for each attempt (a retry resends it).
type body func() (io.Reader, int64, error)

func jsonBody(v any) body {
	b, _ := json.Marshal(v)
	return func() (io.Reader, int64, error) { return bytes.NewReader(b), int64(len(b)), nil }
}

// retryable: answers that say nothing was done, so sending again is safe.
func retryable(resp *http.Response) bool {
	return resp.StatusCode == 429 || resp.StatusCode == 502 || resp.StatusCode == 503 || resp.StatusCode == 504
}

// do sends one request, retrying 429 and 502-504 with backoff (Retry-After
// when given) and a failed connection. The caller closes the body of a
// non-nil response. attempts reports how many times it was sent, so a
// caller can tell "removed by my earlier attempt" from "never there".
func (a *API) do(ctx context.Context, method, u string, hdr http.Header, b body) (*http.Response, int, error) {
	return a.doPaced(ctx, a.tick, method, u, hdr, b, nil)
}

// doPaced is do on a given pacer; sign, when set, authorizes each attempt
// in place of the bearer key (the S3 API's SigV4).
func (a *API) doPaced(ctx context.Context, tick *time.Ticker, method, u string, hdr http.Header, b body, sign func(*http.Request)) (*http.Response, int, error) {
	var last error
	attempt := 0
	for ; attempt < 6; attempt++ {
		select {
		case a.sem <- struct{}{}:
		case <-ctx.Done():
			return nil, attempt, ctx.Err()
		}
		select {
		case <-tick.C:
		case <-ctx.Done():
			<-a.sem
			return nil, attempt, ctx.Err()
		}
		var rd io.Reader
		var n int64 = -1
		if b != nil {
			var err error
			if rd, n, err = b(); err != nil {
				<-a.sem
				return nil, attempt, err
			}
		}
		req, err := http.NewRequestWithContext(ctx, method, u, rd)
		if err != nil {
			<-a.sem
			return nil, attempt, err
		}
		if n >= 0 {
			req.ContentLength = n
			if n == 0 {
				req.Body = http.NoBody
			}
		}
		for k, v := range hdr {
			req.Header[k] = v
		}
		req.Header.Set("User-Agent", a.ua)
		if sign != nil {
			sign(req)
		} else {
			req.Header.Set("Authorization", "Bearer "+a.key)
		}
		resp, err := a.hc.Do(req)
		<-a.sem
		wait := time.Duration(250<<attempt) * time.Millisecond
		if err != nil {
			if ctx.Err() != nil {
				return nil, attempt + 1, ctx.Err()
			}
			last = err
		} else if retryable(resp) {
			if s, e := strconv.Atoi(resp.Header.Get("Retry-After")); e == nil && s > 0 {
				wait = time.Duration(s) * time.Second
			}
			last = readErr(resp)
		} else if resp.StatusCode >= 400 {
			return nil, attempt + 1, readErr(resp)
		} else {
			return resp, attempt + 1, nil
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return nil, attempt + 1, ctx.Err()
		}
	}
	return nil, attempt, last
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
	if j.Code == "" {
		j.Code, j.Msg = s3ErrCode(b)
	}
	msg := j.Msg
	if msg == "" {
		msg = j.Error
	}
	return &APIError{Status: resp.StatusCode, Code: j.Code, Msg: msg}
}

// call sends a request and decodes a JSON answer into out (when not nil).
func (a *API) call(ctx context.Context, method, u string, hdr http.Header, b body, out any) (int, error) {
	resp, n, err := a.do(ctx, method, u, hdr, b)
	if err != nil {
		return n, err
	}
	defer resp.Body.Close()
	if out == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		return n, nil
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return n, fmt.Errorf("decode %s answer: %w", method, err)
	}
	return n, nil
}

// Info reads the volume's id, name and type.
func (a *API) Info(ctx context.Context) (*VolInfo, error) {
	var v VolInfo
	if _, err := a.call(ctx, "GET", a.volPath(""), nil, nil, &v); err != nil {
		return nil, err
	}
	if v.Type == "" {
		v.Type = "block"
	}
	return &v, nil
}

// List reads the whole tree at `at` (a commit id, a stamp, a tag, or ""
// for head) and returns the commit (a shared volume's stamp) it read:
// every page after the first is pinned to it by its cursor. A shared
// volume never written lists empty with commit "".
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
		resp, _, err := a.do(ctx, "GET", a.volPath("/files?"+q.Encode()), nil, nil)
		if err != nil {
			return "", nil, err
		}
		var page struct {
			Entries    []Entry `json:"entries"`
			NextCursor *string `json:"next_cursor"`
			CommitID   *string `json:"commit_id"`
		}
		err = json.NewDecoder(resp.Body).Decode(&page)
		hdrCommit := resp.Header.Get("X-Pt-Commit")
		resp.Body.Close()
		if err != nil {
			return "", nil, fmt.Errorf("decode listing: %w", err)
		}
		if commit == "" {
			if page.CommitID != nil {
				commit = *page.CommitID
			}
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
	return commit, all, nil
}

// Head reads the volume's current stamp (shared) or head commit (block)
// with one stat of the root: the cheapest call that names it.
func (a *API) Head(ctx context.Context) (string, error) {
	resp, _, err := a.do(ctx, "GET", a.volPath("/files/stat?path=%2F"), nil, nil)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var st struct {
		Stamp    *string `json:"stamp"`
		CommitID *string `json:"commit_id"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&st)
	switch {
	case st.Stamp != nil:
		return *st.Stamp, nil
	case st.CommitID != nil:
		return *st.CommitID, nil
	}
	return resp.Header.Get("X-Pt-Commit"), nil
}

// Stat reads one path's attributes at a commit.
func (a *API) Stat(ctx context.Context, commit, path string) (*Entry, error) {
	q := url.Values{"path": {path}}
	if commit != "" {
		q.Set("at", commit)
	}
	var e Entry
	if _, err := a.call(ctx, "GET", a.volPath("/files/stat?"+q.Encode()), nil, nil, &e); err != nil {
		return nil, err
	}
	return &e, nil
}

// Read reads [off, off+n) of a file at a commit or stamp ("" = head). A
// read past the end is short; n <= 0 reads the whole file. etag is the
// version the bytes are of (a shared volume's), "" when not said.
func (a *API) Read(ctx context.Context, at, path string, off, n int64) (b []byte, etag string, err error) {
	q := url.Values{"path": {path}}
	if at != "" {
		q.Set("at", at)
	}
	h := http.Header{}
	tick := a.tick
	if n > 0 {
		h.Set("Range", fmt.Sprintf("bytes=%d-%d", off, off+n-1))
		tick = a.bulk
	}
	resp, _, err := a.doPaced(ctx, tick, "GET", a.volPath("/files/content?"+q.Encode()), h, nil, nil)
	if err != nil {
		if codeOf(err) == "range_not_satisfiable" {
			return nil, "", nil
		}
		var ae *APIError
		if errors.As(err, &ae) && ae.Status == 416 {
			return nil, "", nil
		}
		return nil, "", err
	}
	defer resp.Body.Close()
	etag = strings.Trim(strings.TrimPrefix(resp.Header.Get("ETag"), "W/"), `"`)
	b, err = io.ReadAll(resp.Body)
	if err != nil {
		return nil, "", fmt.Errorf("read %s: %w", path, err)
	}
	if n > 0 && resp.StatusCode == 200 && off > 0 {
		// The server ignored the range and sent the whole file.
		if off >= int64(len(b)) {
			return nil, etag, nil
		}
		b = b[off:]
		if int64(len(b)) > n {
			b = b[:n]
		}
	}
	if want := resp.Header.Get("X-Pt-Content-Length"); want != "" && n <= 0 {
		if w, e := strconv.Atoi(want); e == nil && w != len(b) {
			return nil, "", fmt.Errorf("read %s: got %d of %d bytes", path, len(b), w)
		}
	}
	return b, etag, nil
}

// Written is what a write answers: the version it installed and the
// stamp that holds it.
type Written struct {
	Stamp   string `json:"stamp"`
	Version string `json:"version"`
	Size    int64  `json:"size"`
	Path    string `json:"path"`
	Mode    uint32 `json:"mode"`
	Mtime   int64  `json:"mtime"`
}

// PutOpts: cond "" replaces, "absent" only creates, a version requires a match;
// mode and mtimeMs (0 = leave to the server) are the file's.
type PutOpts struct {
	Cond    string
	Mode    uint32
	MtimeMs int64
}

// Put writes a whole file from open() (read from its start each attempt).
func (a *API) Put(ctx context.Context, path string, size int64, open func() (io.Reader, error), o PutOpts) (*Written, error) {
	q := url.Values{"path": {path}}
	if o.Cond == "absent" {
		q.Set("overwrite", "false")
	}
	if o.Mode != 0 {
		q.Set("mode", strconv.FormatUint(uint64(o.Mode&0o7777), 8))
	}
	if o.MtimeMs > 0 {
		q.Set("mtime_ms", strconv.FormatInt(o.MtimeMs, 10))
	}
	h := http.Header{"Content-Type": {"application/octet-stream"}}
	if o.Cond != "" && o.Cond != "absent" {
		h.Set("If-Match", `"`+o.Cond+`"`)
	}
	var w Written
	_, err := a.call(ctx, "PUT", a.volPath("/files/content?"+q.Encode()), h, func() (io.Reader, int64, error) {
		r, err := open()
		return r, size, err
	}, &w)
	if err != nil {
		return nil, err
	}
	return &w, nil
}

// Mkdir makes a folder (and any missing parents).
func (a *API) Mkdir(ctx context.Context, path string, mode uint32) (*Written, error) {
	b := map[string]any{"path": path}
	if mode&0o7777 != 0 {
		b["mode"] = mode & 0o7777
	}
	var w Written
	if _, err := a.call(ctx, "POST", a.volPath("/files/folder"), jsonHdr(), jsonBody(b), &w); err != nil {
		return nil, err
	}
	return &w, nil
}

// Symlink makes path a link to target.
func (a *API) Symlink(ctx context.Context, path, target string) (*Written, error) {
	var w Written
	if _, err := a.call(ctx, "POST", a.volPath("/files/symlink"), jsonHdr(), jsonBody(map[string]any{"path": path, "target": target}), &w); err != nil {
		return nil, err
	}
	return &w, nil
}

// Move renames src to dst; with overwrite, an entry at dst is replaced as
// rename(2) replaces it.
func (a *API) Move(ctx context.Context, src, dst string, overwrite bool) (*Written, error) {
	var w Written
	n, err := a.call(ctx, "POST", a.volPath("/files/move"), jsonHdr(), jsonBody(map[string]any{"src": src, "dst": dst, "overwrite": overwrite}), &w)
	if err != nil && n > 1 && codeOf(err) == "path_not_found" {
		// An earlier attempt may have moved it: it is done when dst is there.
		if _, serr := a.Stat(ctx, "", dst); serr == nil {
			st, _ := a.Head(ctx)
			return &Written{Stamp: st, Path: dst}, nil
		}
	}
	if err != nil {
		return nil, err
	}
	return &w, nil
}

// Remove deletes a file, a link or an empty folder (recursive: any folder).
func (a *API) Remove(ctx context.Context, path string, recursive bool) (*Written, error) {
	q := url.Values{"path": {path}}
	if recursive {
		q.Set("recursive", "true")
	}
	var w Written
	n, err := a.call(ctx, "DELETE", a.volPath("/files?"+q.Encode()), nil, nil, &w)
	if err != nil && n > 1 && codeOf(err) == "path_not_found" {
		st, _ := a.Head(ctx) // an earlier attempt removed it
		return &Written{Stamp: st, Path: path}, nil
	}
	if err != nil {
		return nil, err
	}
	return &w, nil
}

// SetAttr sets an entry's permission bits and/or mtime (0 = leave it).
func (a *API) SetAttr(ctx context.Context, path string, mode uint32, mtimeMs int64) (*Written, error) {
	b := map[string]any{"path": path}
	if mode&0o7777 != 0 {
		b["mode"] = mode & 0o7777
	}
	if mtimeMs > 0 {
		b["mtime_ms"] = mtimeMs
	}
	var w Written
	if _, err := a.call(ctx, "PATCH", a.volPath("/files"), jsonHdr(), jsonBody(b), &w); err != nil {
		return nil, err
	}
	return &w, nil
}

// CanWrite says whether the key may write this volume, without writing:
// a removal of a path that cannot exist answers 404 to a key that may
// write and 403 insufficient_scope to one that may only read.
func (a *API) CanWrite(ctx context.Context) (bool, error) {
	q := url.Values{"path": {"/.ptfs-write-check-" + strconv.FormatInt(time.Now().UnixNano(), 36)}}
	_, err := a.call(ctx, "DELETE", a.volPath("/files?"+q.Encode()), nil, nil, nil)
	var ae *APIError
	switch {
	case err == nil, codeOf(err) == "path_not_found":
		return true, nil
	case errors.As(err, &ae) && (ae.Status == 403 || ae.Status == 401):
		return false, nil
	}
	return false, err
}

func jsonHdr() http.Header { return http.Header{"Content-Type": {"application/json"}} }
