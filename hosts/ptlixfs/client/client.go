// Package client is a typed HTTP client for the lixvold volume daemon
// (see docs/internal/lix-volume-backend-protocol.md).
//
// Every request is scoped to one org + one volume:
//
//	<base>/lixvol/v1/orgs/<org>/volumes/<volume>/...
//
// Auth is `authorization: Bearer <token>`. The token is read from a file by
// the caller and is never logged, never placed in a URL, and never included in
// an *APIError.
package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultDaemonURL is lixvold's loopback listener.
	DefaultDaemonURL = "http://127.0.0.1:3094"

	apiPrefix = "/lixvol/v1"

	// maxErrorBody caps how much of an error response we read, so a broken
	// daemon cannot make us allocate without bound.
	maxErrorBody = 64 << 10
)

// Config configures a Client.
type Config struct {
	BaseURL  string // e.g. http://127.0.0.1:3094
	Token    string // bearer token; never logged
	OrgID    string
	VolumeID string

	// HTTPClient is optional. If nil a client with sane loopback timeouts is
	// built. Note there is deliberately no overall Timeout on the http.Client:
	// whole-file PUTs of large files can legitimately take minutes. Per-call
	// deadlines come from the context.
	HTTPClient *http.Client

	// MaxAttempts is the total number of attempts for a retryable failure
	// (1 = no retry). Default 4.
	MaxAttempts int
	// BaseBackoff is the first backoff step; it doubles each attempt with
	// full jitter. Default 100ms.
	BaseBackoff time.Duration
	// MaxBackoff caps a single backoff step. Default 2s.
	MaxBackoff time.Duration

	// Logf, if set, receives one line per retried failure. It must never be
	// given the token (the client does not pass it).
	Logf func(format string, args ...any)
}

// Client talks to one volume on one lixvold.
type Client struct {
	base     *url.URL
	token    string
	org      string
	volume   string
	hc       *http.Client
	attempts int
	baseBo   time.Duration
	maxBo    time.Duration
	logf     func(string, ...any)

	rndMu sync.Mutex
	rnd   *rand.Rand
}

// New builds a Client. It validates the URL and the required identifiers but
// makes no network call.
func New(cfg Config) (*Client, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = DefaultDaemonURL
	}
	u, err := url.Parse(cfg.BaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse daemon url: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("daemon url scheme %q: want http or https", u.Scheme)
	}
	if u.Host == "" {
		return nil, errors.New("daemon url has no host")
	}
	if cfg.OrgID == "" {
		return nil, errors.New("org id is required")
	}
	if cfg.VolumeID == "" {
		return nil, errors.New("volume id is required")
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{
			Transport: &http.Transport{
				DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
				MaxIdleConns:          64,
				MaxIdleConnsPerHost:   64,
				IdleConnTimeout:       90 * time.Second,
				ResponseHeaderTimeout: 60 * time.Second,
				ExpectContinueTimeout: time.Second,
			},
		}
	}
	c := &Client{
		base:     u,
		token:    cfg.Token,
		org:      cfg.OrgID,
		volume:   cfg.VolumeID,
		hc:       hc,
		attempts: cfg.MaxAttempts,
		baseBo:   cfg.BaseBackoff,
		maxBo:    cfg.MaxBackoff,
		logf:     cfg.Logf,
		rnd:      rand.New(rand.NewSource(time.Now().UnixNano())),
	}
	if c.attempts <= 0 {
		c.attempts = 4
	}
	if c.baseBo <= 0 {
		c.baseBo = 100 * time.Millisecond
	}
	if c.maxBo <= 0 {
		c.maxBo = 2 * time.Second
	}
	return c, nil
}

// VolumeID returns the volume this client is bound to.
func (c *Client) VolumeID() string { return c.volume }

// OrgID returns the org this client is bound to.
func (c *Client) OrgID() string { return c.org }

// ---------------------------------------------------------------- wire types

// FileType is "file" or "directory".
type FileType string

const (
	TypeFile FileType = "file"
	TypeDir  FileType = "directory"
)

// Stat is the result of GET /files/stat.
type Stat struct {
	Path         string   `json:"path"`
	Type         FileType `json:"type"`
	SizeBytes    int64    `json:"sizeBytes"`
	ETag         string   `json:"etag"`
	LastModified string   `json:"lastModified"`
}

// IsDir reports whether the entry is a directory.
func (s *Stat) IsDir() bool { return s != nil && s.Type == TypeDir }

// ModTime parses LastModified (RFC3339). Zero time if absent/unparseable —
// ptlixfs falls back to the sidecar mtime in that case.
func (s *Stat) ModTime() time.Time {
	if s == nil || s.LastModified == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339Nano, s.LastModified)
	if err != nil {
		return time.Time{}
	}
	return t
}

// DirEntry is one row of GET /files/list.
//
// Verified shape against lixvold on a live repository:
// {name, path, type, sizeBytes, lastModified}. `sizeBytes` and `lastModified`
// are null for a directory, and there is NO per-entry etag -- readdir cannot
// be used to validate cached content.
type DirEntry struct {
	Name         string   `json:"name"`
	Path         string   `json:"path"`
	Type         FileType `json:"type"`
	SizeBytes    int64    `json:"sizeBytes"`
	LastModified string   `json:"lastModified"`
}

// ListResult is GET /files/list.
type ListResult struct {
	Path       string     `json:"path"`
	Entries    []DirEntry `json:"entries"`
	NextCursor string     `json:"nextCursor"`
}

// PutResult is PUT /files.
type PutResult struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
	CommitID  string `json:"commitId"`
}

// CommitResult is the shape returned by delete/copy/move.
//
// `deleted` is a COUNT of rows, not a boolean: a recursive delete of a subtree
// reports how many lix_file + lix_directory rows went. Verified against
// lixvold on a live repository.
type CommitResult struct {
	Path      string `json:"path"`
	Deleted   int64  `json:"deleted"`
	Recursive bool   `json:"recursive"`
	CommitID  string `json:"commitId"`
}

// VolumeInfo is GET /volumes/:id.
//
// The byte quota comes back as `limitBytes` (verified against lixvold on a
// live repository); `sizeBytes` is accepted as well because that is the name
// the create request uses for the same number, and a future daemon may echo
// it. Quota returns 0 for "no quota recorded", which Statfs reports honestly
// instead of inventing free space.
type VolumeInfo struct {
	VolumeID     string `json:"volumeId"`
	OrgID        string `json:"orgId"`
	UsageBytes   int64  `json:"usageBytes"`
	ObjectCount  int64  `json:"objectCount"`
	InodeCount   int64  `json:"inodeCount"`
	BranchID     string `json:"branchId"`
	HeadCommitID string `json:"headCommitId"`
	LixID        string `json:"lixId"`
	Mode         string `json:"mode"`

	LimitBytes int64 `json:"limitBytes"`
	SizeBytes  int64 `json:"sizeBytes"`
	InodeQuota int64 `json:"inodeQuota"`
}

// QuotaBytes is the volume's byte ceiling, or 0 when the daemon records none.
func (v *VolumeInfo) QuotaBytes() int64 {
	if v.LimitBytes > 0 {
		return v.LimitBytes
	}
	return v.SizeBytes
}

// SyncStatus is GET /sync.
type SyncStatus struct {
	Mode                     string         `json:"mode"`
	State                    string         `json:"state"`
	AppliedCursor            int64          `json:"appliedCursor"`
	ObservedCursor           int64          `json:"observedCursor"`
	Failures                 map[string]any `json:"failures"`
	TerminalError            *string        `json:"terminalError"`
	LocalHeadCommitID        string         `json:"localHeadCommitId"`
	LastProvenRemoteCommitID *string        `json:"lastProvenRemoteCommitId"`
	LastProvenAt             *string        `json:"lastProvenAt"`
	UnprovenCommits          int64          `json:"unprovenCommits"`
}

// DurabilityProof is POST /sync/barrier. `Proven == false` arrives as an HTTP
// 504 and therefore as ErrDurabilityUnproven, never as a value with
// Proven==false — the client refuses to let a caller mistake the failure for
// a success.
type DurabilityProof struct {
	Proven        bool   `json:"proven"`
	CommitID      string `json:"commitId"`
	Method        string `json:"method"`
	ElapsedMs     int64  `json:"elapsedMs"`
	ServerURL     string `json:"serverUrl"`
	VerifiedFiles int    `json:"verifiedFiles"`
}

// ----------------------------------------------------------------- requests

func (c *Client) volumePath(suffix string) string {
	return apiPrefix + "/orgs/" + url.PathEscape(c.org) +
		"/volumes/" + url.PathEscape(c.volume) + suffix
}

// Get fetches the whole content of a file. Lix stores content as one row, so
// there is no ranged read: this is always the entire file. (lixvold refuses a
// Range header outright rather than implying a partial read.)
//
// The returned etag is empty against lixvold 0.0.1: GET /files sends only
// content-type and content-length. The content validator has to come from
// Stat, which does compute one (sha256 of the bytes). See fs.loadWhole.
func (c *Client) Get(ctx context.Context, path string) ([]byte, string, error) {
	q := url.Values{"path": {path}}
	var body []byte
	var etag string
	err := c.do(ctx, http.MethodGet, c.volumePath("/files"), q, nil, "",
		func(resp *http.Response) error {
			b, err := io.ReadAll(resp.Body)
			if err != nil {
				return err
			}
			body, etag = b, strings.Trim(resp.Header.Get("etag"), `"`)
			return nil
		})
	if err != nil {
		return nil, "", err
	}
	return body, etag, nil
}

// Put writes the whole content of a file, creating it if needed.
//
// This is the only write Lix can express: `lix_file.content` is whole bytes per
// row. A one-byte change to a 64 MiB file is a 64 MiB PUT. See the README.
func (c *Client) Put(ctx context.Context, path string, content []byte) (*PutResult, error) {
	q := url.Values{"path": {path}}
	var out PutResult
	err := c.do(ctx, http.MethodPut, c.volumePath("/files"), q, content,
		"application/octet-stream", decodeJSON(&out))
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// Stat returns metadata for one path.
func (c *Client) Stat(ctx context.Context, path string) (*Stat, error) {
	q := url.Values{"path": {path}}
	var out Stat
	if err := c.do(ctx, http.MethodGet, c.volumePath("/files/stat"), q, nil, "",
		decodeJSON(&out)); err != nil {
		return nil, err
	}
	if out.Path == "" {
		out.Path = path
	}
	return &out, nil
}

// List returns one page of a directory listing.
func (c *Client) List(ctx context.Context, path, cursor string, limit int) (*ListResult, error) {
	q := url.Values{"path": {path}}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out ListResult
	if err := c.do(ctx, http.MethodGet, c.volumePath("/files/list"), q, nil, "",
		decodeJSON(&out)); err != nil {
		return nil, err
	}
	// Tolerate a daemon that fills only Path or only Name.
	for i := range out.Entries {
		e := &out.Entries[i]
		if e.Name == "" && e.Path != "" {
			if idx := strings.LastIndexByte(e.Path, '/'); idx >= 0 {
				e.Name = e.Path[idx+1:]
			} else {
				e.Name = e.Path
			}
		}
	}
	return &out, nil
}

// ListAll pages through a directory and returns every entry.
func (c *Client) ListAll(ctx context.Context, path string, pageLimit int) ([]DirEntry, error) {
	var all []DirEntry
	cursor := ""
	for {
		page, err := c.List(ctx, path, cursor, pageLimit)
		if err != nil {
			return nil, err
		}
		all = append(all, page.Entries...)
		if page.NextCursor == "" {
			return all, nil
		}
		cursor = page.NextCursor
	}
}

// Mkdir creates a directory.
func (c *Client) Mkdir(ctx context.Context, path string) error {
	body, _ := json.Marshal(map[string]string{"path": path})
	return c.do(ctx, http.MethodPost, c.volumePath("/files/mkdir"), nil, body,
		"application/json", nil)
}

// Delete removes a file or directory.
func (c *Client) Delete(ctx context.Context, path string, recursive bool) error {
	body, _ := json.Marshal(map[string]any{"path": path, "recursive": recursive})
	return c.do(ctx, http.MethodDelete, c.volumePath("/files"), nil, body,
		"application/json", nil)
}

// Copy duplicates a path.
func (c *Client) Copy(ctx context.Context, src, dst string) error {
	body, _ := json.Marshal(map[string]string{"sourcePath": src, "destinationPath": dst})
	return c.do(ctx, http.MethodPost, c.volumePath("/files/copy"), nil, body,
		"application/json", nil)
}

// Move renames a path. The protocol documents this as atomic (a single
// `UPDATE lix_file SET path`), which is why ptlixfs maps rename(2) straight
// onto it instead of copy+delete.
//
// Retry hazard: a move is not idempotent. If the first attempt actually landed
// and the response was lost, the retry sees a missing source. We resolve that
// by checking whether the destination now exists before reporting ENOENT.
func (c *Client) Move(ctx context.Context, src, dst string) error {
	body, _ := json.Marshal(map[string]string{"sourcePath": src, "destinationPath": dst})
	err := c.do(ctx, http.MethodPost, c.volumePath("/files/move"), nil, body,
		"application/json", nil)
	if err != nil && errors.Is(err, ErrNotFound) && c.retried(err) {
		if _, serr := c.Stat(ctx, dst); serr == nil {
			return nil // the lost attempt had in fact committed
		}
	}
	return err
}

// Volume returns usage/quota information for the bound volume.
func (c *Client) Volume(ctx context.Context) (*VolumeInfo, error) {
	var out VolumeInfo
	if err := c.do(ctx, http.MethodGet, c.volumePath(""), nil, nil, "",
		decodeJSON(&out)); err != nil {
		return nil, err
	}
	return &out, nil
}

// Sync returns the inbound replication status. Note the protocol's warning:
// appliedCursor/observedCursor are INBOUND cursors and are not an
// acknowledgement of our own writes. Only Barrier proves durability.
func (c *Client) Sync(ctx context.Context) (*SyncStatus, error) {
	var out SyncStatus
	if err := c.do(ctx, http.MethodGet, c.volumePath("/sync"), nil, nil, "",
		decodeJSON(&out)); err != nil {
		return nil, err
	}
	return &out, nil
}

// Barrier asks lixvold to prove a commit is observable on the lix-server.
// An unproven barrier is an error (ErrDurabilityUnproven), never a value.
func (c *Client) Barrier(ctx context.Context, commitID string, timeout time.Duration) (*DurabilityProof, error) {
	payload := map[string]any{"timeoutMs": timeout.Milliseconds()}
	if commitID != "" {
		payload["commitId"] = commitID
	}
	body, _ := json.Marshal(payload)
	var out DurabilityProof
	if err := c.do(ctx, http.MethodPost, c.volumePath("/sync/barrier"), nil, body,
		"application/json", decodeJSON(&out)); err != nil {
		return nil, err
	}
	if !out.Proven {
		// Defensive: the protocol says unproven is a 504, but never let a
		// false "proven" through on a daemon that disagrees.
		return nil, &APIError{
			StatusCode: http.StatusGatewayTimeout,
			Code:       "lix_durability_unproven",
			Message:    "daemon returned proven:false with a 2xx",
			Method:     http.MethodPost, Path: "/sync/barrier",
		}
	}
	return &out, nil
}

// --------------------------------------------------------------- transport

type retriedError struct{ error }

func (r retriedError) Unwrap() error { return r.error }

func (c *Client) retried(err error) bool {
	var re retriedError
	return errors.As(err, &re)
}

func decodeJSON(out any) func(*http.Response) error {
	return func(resp *http.Response) error {
		dec := json.NewDecoder(resp.Body)
		if err := dec.Decode(out); err != nil && err != io.EOF {
			return fmt.Errorf("decode response: %w", err)
		}
		return nil
	}
}

func (c *Client) do(ctx context.Context, method, path string, query url.Values,
	body []byte, contentType string, onOK func(*http.Response) error) error {

	u := *c.base
	u.Path = strings.TrimRight(c.base.Path, "/") + path
	if query != nil {
		u.RawQuery = query.Encode()
	}

	var lastErr error
	didRetry := false
	for attempt := 1; attempt <= c.attempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		var rdr io.Reader
		if body != nil {
			rdr = bytes.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, u.String(), rdr)
		if err != nil {
			return err
		}
		if body != nil {
			req.ContentLength = int64(len(body))
			if contentType != "" {
				req.Header.Set("content-type", contentType)
			}
		}
		if c.token != "" {
			req.Header.Set("authorization", "Bearer "+c.token)
		}
		req.Header.Set("accept", "application/json")

		resp, err := c.hc.Do(req)
		if err != nil {
			lastErr = fmt.Errorf("%s %s: %w", method, path, err)
			if !retryableNetErr(err) || attempt == c.attempts {
				break
			}
		} else if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			defer resp.Body.Close()
			if onOK != nil {
				if err := onOK(resp); err != nil {
					return err
				}
			} else {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxErrorBody))
			}
			return nil
		} else {
			apiErr := parseAPIError(resp, method, path)
			resp.Body.Close()
			lastErr = apiErr
			if !apiErr.Retryable() || attempt == c.attempts {
				break
			}
		}

		didRetry = true
		if c.logf != nil {
			c.logf("ptlixfs/client: %s %s attempt %d/%d failed: %v",
				method, path, attempt, c.attempts, lastErr)
		}
		if err := c.sleepBackoff(ctx, attempt); err != nil {
			return err
		}
	}
	if didRetry && lastErr != nil {
		return retriedError{lastErr}
	}
	return lastErr
}

func (c *Client) sleepBackoff(ctx context.Context, attempt int) error {
	d := c.baseBo << (attempt - 1)
	if d > c.maxBo || d <= 0 {
		d = c.maxBo
	}
	c.rndMu.Lock()
	jittered := time.Duration(c.rnd.Int63n(int64(d)) + int64(d)/2)
	c.rndMu.Unlock()
	t := time.NewTimer(jittered)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func retryableNetErr(err error) bool {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return true
	}
	// Connection refused / reset / EOF mid-response are all worth one more go:
	// lixvold restarting is the common case.
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscallECONNREFUSED) || errors.Is(err, syscallECONNRESET)
}

func parseAPIError(resp *http.Response, method, path string) *APIError {
	e := &APIError{StatusCode: resp.StatusCode, Method: method, Path: path}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
	if len(b) > 0 {
		if err := json.Unmarshal(b, e); err != nil {
			e.Message = strings.TrimSpace(string(b))
			if len(e.Message) > 512 {
				e.Message = e.Message[:512] + "…"
			}
		}
	}
	if e.Message == "" {
		e.Message = http.StatusText(resp.StatusCode)
	}
	e.StatusCode = resp.StatusCode // json may have clobbered it; it is `-` so it cannot, but be explicit
	return e
}
