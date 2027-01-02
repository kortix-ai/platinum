package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volCP is the host's client for the control plane's /vol endpoints. It runs
// in the volume daemon, which carries the host credential host-agent pushed.
type volCP struct{}

func volPath(format string, a ...any) string {
	return fmt.Sprintf("/internal/hosts/%s/vol/", url.PathEscape(hostID)) + fmt.Sprintf(format, a...)
}

func volPost(ctx context.Context, path string, body, out any, timeout time.Duration) error {
	return volPostEnc(ctx, path, body, out, timeout, false)
}

// volZstdMin is the smallest request body worth compressing; below it the
// frame's overhead and the CPU buy nothing.
const volZstdMin = 4 << 10

var volZstd, _ = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))

// volPostEnc is volPost that sends a body of volZstdMin bytes or more as
// Content-Encoding: zstd when zstdOK (the control plane advertised it in the
// mount's policy, Policy.ZstdBody). A control plane that rolled back to one
// without it refuses such a body with 400 or 415; the request is then sent
// again as it always was, so a rollback never fails a commit.
func volPostEnc(ctx context.Context, path string, body, out any, timeout time.Duration, zstdOK bool) error {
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
	plain := buf.Bytes()
	// Every /vol call is idempotent on its ids (intent and commit by
	// commitId, reports by mount and generation). Marked so, the transport
	// resends a request that died on a kept-alive connection the CP had just
	// closed ("EOF" before any response), instead of failing a user's commit.
	// The key is over the plain body, whichever way it travels.
	idem := volIdemKey(path, plain)
	wire, enc := plain, ""
	if zstdOK && len(plain) >= volZstdMin {
		wire, enc = volZstd.EncodeAll(plain, make([]byte, 0, len(plain)/8+64)), "zstd"
	}
	for {
		err := volSend(ctx, path, wire, enc, idem, out, timeout)
		var he *httpStatusError
		if enc != "" && errors.As(err, &he) && zstdNotSupported(he) {
			if vold.SetCPRefusesZstd() {
				log.Printf("[host-agent] vol %s: control plane does not take a zstd body (%d); sending commits plain until a policy says it does", path, he.status)
			}
			wire, enc = plain, ""
			continue
		}
		return err
	}
}

// zstdNotSupported is a refusal that means the control plane cannot read a
// zstd body, as opposed to one that found the request itself wrong: 415, or
// the 400 a control plane without the encoding answers, which parsed the
// compressed bytes as JSON and so saw a null body ("Expected object, received
// null", vol/hostApi.ts fail). A genuine bad request is never sent again.
func zstdNotSupported(e *httpStatusError) bool {
	return e.status == http.StatusUnsupportedMediaType ||
		(e.status == http.StatusBadRequest && strings.Contains(e.body, "received null"))
}

func volSend(ctx context.Context, path string, wire []byte, enc, idem string, out any, timeout time.Duration) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cpURL+path, bytes.NewReader(wire))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/json")
	if enc != "" {
		req.Header.Set("Content-Encoding", enc)
	}
	req.Header.Set("X-Idempotency-Key", idem)
	resp, err := (&http.Client{Transport: cpTransport, Timeout: timeout}).Do(req)
	if err != nil {
		return err
	}
	defer drainClose(resp.Body)
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(resp.Body)
		return &httpStatusError{status: resp.StatusCode, body: string(b), retryAfter: volRetryAfter(resp, b)}
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// volRetryAfter is the wait a refusal asked for: the body's retry_after
// (merge_pending), else the Retry-After header in seconds (a shed or
// draining control plane), else 0.
func volRetryAfter(resp *http.Response, body []byte) time.Duration {
	var e struct {
		RetryAfter float64 `json:"retry_after"`
	}
	if json.Unmarshal(body, &e) == nil && e.RetryAfter > 0 {
		return time.Duration(e.RetryAfter * float64(time.Second))
	}
	if s, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && s > 0 {
		return time.Duration(s) * time.Second
	}
	return 0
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

func (volCP) SubmitCommit(ctx context.Context, r vold.CommitReq) (vold.CommitResp, error) {
	var out vold.CommitResp
	err := volPostEnc(ctx, volPath("commits"), r, &out, 60*time.Second, r.Zstd)
	return out, err
}

func (volCP) ReportMount(ctx context.Context, mountID string, r vold.MountReport) error {
	return volPost(ctx, volPath("mounts/%s/report", url.PathEscape(mountID)), r, nil, 15*time.Second)
}

var _ vold.Ext4CP = volCP{}

// Ext4Features reports the ext4 features a mount's image carries that the
// host does not handle (vold.Ext4CP); none, when it carries none.
func (volCP) Ext4Features(ctx context.Context, mountID string, features []string) error {
	if features == nil {
		features = []string{}
	}
	return volPost(ctx, volPath("mounts/%s/ext4-features", url.PathEscape(mountID)), map[string]any{"features": features}, nil, 15*time.Second)
}

// AwaitHead long-polls for the head, optionally until a merge job finishes.
func (volCP) AwaitHead(ctx context.Context, mountID, afterJob string, wait time.Duration) (vold.HeadResp, error) {
	return volCP{}.awaitHead(ctx, mountID, afterJob, "", wait, false, false)
}

// AwaitSettledHead is head once every merge of the mount's own commits has
// landed on it (Unsettled when the wait ran out first). from is the commit
// the mount shows: a sub_path mount's head read then never waits on the
// folder's derivation (HeadResp.Behind, HeadResp.Deriving).
func (volCP) AwaitSettledHead(ctx context.Context, mountID, from string, wait time.Duration) (vold.HeadResp, error) {
	return volCP{}.awaitHead(ctx, mountID, "", from, wait, true, false)
}

// AwaitSettledHeadLanded is AwaitSettledHead that also asks whether from is
// on the head (HeadResp.FromLanded): a pull's one extra lookup, which a
// drive sync's head reads do not pay.
func (volCP) AwaitSettledHeadLanded(ctx context.Context, mountID, from string, wait time.Duration) (vold.HeadResp, error) {
	return volCP{}.awaitHead(ctx, mountID, "", from, wait, true, true)
}

// AwaitHeadFrom is AwaitHead for a mount that shows from (AwaitSettledHead).
func (volCP) AwaitHeadFrom(ctx context.Context, mountID, from string, wait time.Duration) (vold.HeadResp, error) {
	return volCP{}.awaitHead(ctx, mountID, "", from, wait, false, false)
}

// volHeadDeriveBudget bounds how long one head read waits out the control
// plane's "still being derived" answer: a sub_path mount's head is a folder
// image the CP derives after every head move, a second or two after a write.
// Past the budget the read fails with errVolHeadDeriving, which the sync
// defers like an unsettled one. (Variables for tests.)
var (
	volHeadDeriveBudget = 15 * time.Second
	volHeadDeriveDelay  = time.Second
	volHeadDeriveMax    = 4 * time.Second
)

var errVolHeadDeriving = &vold.CodedError{Code: "unavailable", Msg: "sync: the sub_path image of the head is still being derived; retrying", Retryable: true}

// errVolHeadDerivingQueued is a sub_path head read the control plane
// answered with nothing newer than the mount to apply yet (HeadResp.Deriving):
// it sends the mount a sync once the folder's image is derived, so this host
// does not retry on its own.
var errVolHeadDerivingQueued = &vold.CodedError{Code: "unavailable", Msg: "sync: the sub_path image of the head is still being derived; the control plane syncs the mount once it is", Retryable: true}

// errVolHeadBusy is a head read the control plane did not answer: the read
// ran out its own budget, or the CP shed it (overloaded, or its database
// stalled) without asking for a retry. It is not retried here: the sync
// reads head with the mount's commits held, and a second read of a stalled
// CP doubles the hold. The sync defers instead, letting the hold go, and
// tries again after its own backoff.
var errVolHeadBusy = &vold.CodedError{Code: "unavailable", Msg: "sync: the control plane could not answer the head read in time; retrying", Retryable: true}

// volHeadReadSlack is what one head read waits past its long-poll wait for
// the CP's answer (a variable for tests).
var volHeadReadSlack = 15 * time.Second

// volHeadBusyCodes are the CP's 503 codes for a request it shed or could not
// reach its database for (apiOnError): transient, unlike a 503 of the route.
var volHeadBusyCodes = map[string]bool{"unavailable": true, "overloaded": true, "auth_unavailable": true}

// volHeadUnavailable is a head read the CP marked retryable, with the wait
// it asked for (retry_after in the body, or Retry-After).
type volHeadUnavailable struct {
	*httpStatusError
	after time.Duration
}

func (e *volHeadUnavailable) Unwrap() error { return e.httpStatusError }

func (volCP) awaitHead(ctx context.Context, mountID, afterJob, from string, wait time.Duration, settled, landed bool) (vold.HeadResp, error) {
	deadline := time.Now().Add(volHeadDeriveBudget)
	delay := volHeadDeriveDelay
	for {
		out, err := volCP{}.headOnce(ctx, mountID, afterJob, from, wait, settled, landed)
		var un *volHeadUnavailable
		if !errors.As(err, &un) {
			return out, err
		}
		pause := delay
		if un.after > pause {
			pause = un.after
		}
		if time.Until(deadline) < pause {
			log.Printf("[host-agent] volume head %s: still unavailable after %s: %v", mountID, volHeadDeriveBudget, err)
			return out, fmt.Errorf("%w (%v)", errVolHeadDeriving, err)
		}
		t := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			t.Stop()
			return out, ctx.Err()
		case <-t.C:
		}
		if delay *= 2; delay > volHeadDeriveMax {
			delay = volHeadDeriveMax
		}
	}
}

func (volCP) headOnce(ctx context.Context, mountID, afterJob, from string, wait time.Duration, settled, landed bool) (vold.HeadResp, error) {
	var out vold.HeadResp
	q := url.Values{}
	if afterJob != "" {
		q.Set("afterJob", afterJob)
	}
	if settled {
		q.Set("settled", "1")
	}
	if from != "" {
		q.Set("from", from)
		if landed {
			q.Set("fromLanded", "1")
		}
	}
	q.Set("waitMs", fmt.Sprint(wait.Milliseconds()))
	p := volPath("mounts/%s/head", url.PathEscape(mountID)) + "?" + q.Encode()
	cctx, cancel := context.WithTimeout(ctx, wait+volHeadReadSlack)
	defer cancel()
	// Only this read's own budget ran out, not the caller's: the CP stalled.
	budgetOut := func(err error) error {
		if cctx.Err() == context.DeadlineExceeded && ctx.Err() == nil {
			return fmt.Errorf("%w (%v)", errVolHeadBusy, err)
		}
		return err
	}
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, cpURL+p, nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	resp, err := (&http.Client{Transport: cpTransport}).Do(req)
	if err != nil {
		return out, budgetOut(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return out, budgetOut(err)
	}
	if resp.StatusCode >= 300 {
		se := &httpStatusError{status: resp.StatusCode, body: string(b)}
		var e struct {
			Code       string  `json:"code"`
			Retryable  bool    `json:"retryable"`
			RetryAfter float64 `json:"retry_after"`
		}
		decoded := resp.StatusCode >= 500 && json.Unmarshal(b, &e) == nil
		if decoded && resp.StatusCode == http.StatusServiceUnavailable && !e.Retryable && volHeadBusyCodes[e.Code] {
			return out, fmt.Errorf("%w (%v)", errVolHeadBusy, se)
		}
		if decoded && e.Retryable {
			after := time.Duration(e.RetryAfter * float64(time.Second))
			if s, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && after == 0 {
				after = time.Duration(s) * time.Second
			}
			if after > volHeadDeriveMax {
				after = volHeadDeriveMax
			}
			return out, &volHeadUnavailable{httpStatusError: se, after: after}
		}
		return out, se
	}
	return out, json.Unmarshal(b, &out)
}

// volWaitResp is the CP's answer to a mount's handoff wait.
type volWaitResp struct {
	Applied         bool   `json:"applied"`
	HeadCommitID    string `json:"headCommitId"`
	MountedCommitID string `json:"mountedCommitId"`
}

// WaitApplied asks whether the mount shows a head containing commit, the CP
// holding the ask up to wait.
func (volCP) WaitApplied(ctx context.Context, mountID, commit string, wait time.Duration) (volWaitResp, error) {
	var out volWaitResp
	q := url.Values{}
	q.Set("commit", commit)
	q.Set("waitMs", fmt.Sprint(wait.Milliseconds()))
	cctx, cancel := context.WithTimeout(ctx, wait+15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, cpURL+volPath("mounts/%s/wait", url.PathEscape(mountID))+"?"+q.Encode(), nil)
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

// MetaFlushed reports that a commit's inline metadata is in S3; the control
// plane may drop its copy.
// Batched with the host's other reports when the control plane takes them
// (vol_reports.go).
func (volCP) MetaFlushed(ctx context.Context, volumeID, commitID string) error {
	if vold.CPTakesReports() {
		err := volMetaReports.do(ctx, volReportMeta, map[string]any{"commitId": commitID, "volumeId": volumeID}, 0, volReportMetaLinger)
		if !errors.Is(err, errVolReportsGone) {
			return err
		}
	}
	return volPost(ctx, volPath("commits/%s/meta-flushed", url.PathEscape(commitID)), map[string]any{"volumeId": volumeID}, nil, 15*time.Second)
}

// CommitIndexed reports the file index of a commit accepted without one
// (policy.asyncIndex): index.bin and its pages are in S3.
func (volCP) CommitIndexed(ctx context.Context, commitID string, r vold.IndexReport) error {
	return volPost(ctx, volPath("commits/%s/index", url.PathEscape(commitID)), r, nil, 30*time.Second)
}

// LookupCommit reads what the control plane recorded for a commit id; nil
// when it recorded none (404 commit_not_found). Any other answer, a control
// plane without the route among them, is an error.
func (volCP) LookupCommit(ctx context.Context, volumeID, mountID, commitID string, verify bool) (*vold.CommitRef, error) {
	var out struct {
		Commit *vold.CommitRef `json:"commit"`
	}
	err := volPost(ctx, volPath("commits/%s/lookup", url.PathEscape(commitID)), map[string]any{"volumeId": volumeID, "mountId": mountID, "verify": verify}, &out, 30*time.Second)
	var se *httpStatusError
	if errors.As(err, &se) && se.status == http.StatusNotFound && strings.Contains(se.body, `"commit_not_found"`) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if out.Commit == nil || out.Commit.CommitID != commitID {
		return nil, fmt.Errorf("lookup %s: the control plane answered no commit", commitID)
	}
	return out.Commit, nil
}

// BlocksFlushed reports fast-acked blocks of one commit ("" for blocks
// whose commit is not known) whose S3 copy now exists.
func (volCP) BlocksFlushed(ctx context.Context, commitID string, shas []string) error {
	return volPost(ctx, volPath("blocks/flushed"), flushedBody(commitID, shas), nil, 15*time.Second)
}

func flushedBody(commitID string, shas []string) map[string]any {
	body := map[string]any{"shas": shas}
	if commitID != "" {
		body["commitId"] = commitID
	}
	return body
}

var _ vold.BlocksBatchCP = volCP{}

// BlocksFlushedBatch reports several commits' flushed blocks in one batched
// report (vold.BlocksBatchCP), sent with whatever else the host has queued.
// A control plane without the batched route gets one request per commit.
func (volCP) BlocksFlushedBatch(ctx context.Context, reports []vold.FlushedReport) ([]error, error) {
	bodies := make([]any, len(reports))
	shas := make([]int, len(reports))
	for i, r := range reports {
		body := flushedBody(r.CommitID, r.Shas)
		if r.StoredBytes != nil {
			body["storedBytes"] = *r.StoredBytes
		}
		bodies[i], shas[i] = body, len(r.Shas)
	}
	errs, err := volReports.doMany(ctx, volReportFlushed, bodies, shas, 0)
	if !errors.Is(err, errVolReportsGone) {
		return errs, err
	}
	errs = make([]error, len(reports))
	for i, r := range reports {
		var he *httpStatusError
		if errs[i] = (volCP{}).BlocksFlushed(ctx, r.CommitID, r.Shas); errs[i] != nil && !(errors.As(errs[i], &he) && (he.status == 404 || he.status == 400)) {
			// The CP is failing: the rest are sent next tick, not now.
			for j := i + 1; j < len(errs); j++ {
				errs[j] = errs[i]
			}
			break
		}
	}
	return errs, nil
}

// volMetaMaxBytes bounds one metadata object read back from the CP.
const volMetaMaxBytes = 8 << 20

// GetMeta reads a metadata object the control plane still holds inline for
// a commit whose flush has not landed.
func (volCP) GetMeta(ctx context.Context, kind, org, volumeID, sha string) ([]byte, error) {
	return volGetMeta(ctx, kind, org, volumeID, sha)
}

func volGetMeta(ctx context.Context, kind, org, volumeID, sha string) ([]byte, error) {
	q := url.Values{}
	q.Set("orgId", org)
	if volumeID != "" {
		q.Set("volumeId", volumeID)
	}
	p := volPath("meta/%s/%s", url.PathEscape(kind), url.PathEscape(sha)) + "?" + q.Encode()
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, cpURL+p, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	resp, err := (&http.Client{Transport: cpTransport}).Do(req)
	if err != nil {
		return nil, err
	}
	defer drainClose(resp.Body)
	if resp.StatusCode == http.StatusNotFound {
		return nil, vold.ErrMetaNotFound
	}
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<10))
		return nil, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, volMetaMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > volMetaMaxBytes {
		return nil, fmt.Errorf("vol meta %s/%s: larger than %d bytes", kind, sha, volMetaMaxBytes)
	}
	return b, nil
}

// volStoreMetaFallback is the volimg store's fallback: metadata of a commit
// the control plane acknowledged with it inline. The control plane serves it
// per volume, so a read that does not name its volume has no fallback.
func volStoreMetaFallback(ctx context.Context, kind, org, sha string) ([]byte, error) {
	vol := volimg.VolumeOf(ctx)
	if vol == "" {
		return nil, vold.ErrMetaNotFound
	}
	return volGetMeta(ctx, kind, org, vol, sha)
}
