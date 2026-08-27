package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

func testVirtualGateway(t *testing.T) *sharedVolumeWriteGateway {
	t.Helper()
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldRoot })
	return &sharedVolumeWriteGateway{
		state:  sharedVolumeWriteGatewayState{SessionID: "session_1", CapabilityID: "cap_1", Generation: "generation_1", CapabilityFingerprint: strings.Repeat("a", 64), AccessKey: "local-access", SecretKey: "local-secret", Address: "127.0.0.1:9999"},
		config: sharedVolumeConfig{Endpoint: "http://127.0.0.1:1", Region: "us-east-1", Bucket: "volumes", Prefix: "isolated", AccessKey: "provider-access", SecretKey: "provider-secret"},
		attach: sharedVolumeGatewayAttachment{OrgID: "org_1", VolumeID: "vol_1", AttachmentID: "att_1", SandboxID: "sbx_1"}, client: &http.Client{}, inflight: make(chan struct{}, 2),
	}
}

func signedVirtualRequest(t *testing.T, method, target string, body []byte) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, target, bytes.NewReader(body))
	r.RemoteAddr = "127.0.0.1:40000"
	r.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signer.SignV4(*r, "local-access", "local-secret", "", "us-east-1")
	r.URL.Scheme, r.URL.Host = "", ""
	return r
}

func TestSharedVolumeWriteGatewayCloseRetriesLostControlPlaneResponse(t *testing.T) {
	// Model the important lost-response window: CP commits close, but the
	// connection disappears before the host receives its acknowledgement.  The
	// host must leave the capability fenced locally, then converge by replaying
	// the same bound identity rather than treating the dead backend as attached.
	var recoverCalls, closeCalls atomic.Int32
	var cpClosed atomic.Bool
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode CP request: %v", err)
		}
		if body["sessionId"] != "session_1" || body["capabilityGeneration"] != "generation_1" || body["attachmentId"] != "att_1" {
			t.Fatalf("close replay lost its exact capability identity: %#v", body)
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/recover"):
			recoverCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"operations": []any{}})
		case strings.HasSuffix(r.URL.Path, "/close"):
			call := closeCalls.Add(1)
			if call == 1 {
				if !cpClosed.CompareAndSwap(false, true) {
					t.Fatal("first CP close transition was unexpectedly already committed")
				}
				// The state transition above is durable, while this response is lost.
				hj, ok := w.(http.Hijacker)
				if !ok {
					t.Fatal("httptest response does not support connection hijack")
				}
				conn, _, err := hj.Hijack()
				if err != nil {
					t.Fatalf("hijack lost close response: %v", err)
				}
				_ = conn.Close()
				return
			}
			if !cpClosed.Load() {
				t.Fatal("replayed close reached CP before its original durable transition")
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP endpoint %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	g := testVirtualGateway(t)
	if err := g.close(context.Background()); err == nil {
		t.Fatal("first close unexpectedly succeeded despite lost CP response")
	}
	if g.closed {
		t.Fatal("gateway marked itself clean after an unacknowledged close")
	}
	if !cpClosed.Load() {
		t.Fatal("test did not commit CP close before dropping the response")
	}
	if err := g.close(context.Background()); err != nil {
		t.Fatalf("replayed close did not converge: %v", err)
	}
	if !g.closed || closeCalls.Load() != 2 || recoverCalls.Load() != 2 {
		t.Fatalf("close replay state closed=%v closeCalls=%d recoverCalls=%d, want true/2/2", g.closed, closeCalls.Load(), recoverCalls.Load())
	}
}

func TestSharedVolumeWriteGatewayVirtualMultipartPersistsRetryAndReplacement(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		t.Fatalf("unexpected provider call %s", r.Method)
	}))
	defer provider.Close()
	var reserveKinds []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if strings.HasSuffix(r.URL.Path, "/reserve") {
			reserveKinds = append(reserveKinds, body["kind"].(string))
			state := "reserved"
			if body["providerInflight"] == true {
				state = "provider_inflight"
			}
			out := map[string]any{"operationId": "op_" + body["kind"].(string), "reservationId": "res", "state": state}
			if body["kind"] == "multipart_create" {
				out["virtualUploadId"] = "virtual_1"
			}
			_ = json.NewEncoder(w).Encode(out)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	g := testVirtualGateway(t)
	g.config.Endpoint = provider.URL
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "virtual_1") {
		t.Fatalf("create=%d %s", w.Code, w.Body.String())
	}
	// A lost CreateMultipartUpload response is retried by rclone without an
	// external request id. The root-only create intent must replay the exact
	// virtual upload rather than reserve another object slot.
	w = httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "virtual_1") {
		t.Fatalf("create replay=%d %s", w.Code, w.Body.String())
	}
	for _, body := range [][]byte{[]byte("first"), []byte("first"), []byte("second")} {
		w = httptest.NewRecorder()
		g.serveHTTP(w, signedVirtualRequest(t, http.MethodPut, "http://127.0.0.1:9999/volumes/"+key+"?partNumber=1&uploadId=virtual_1", body))
		if w.Code != http.StatusOK {
			t.Fatalf("part=%d %s", w.Code, w.Body.String())
		}
	}
	u, err := g.loadUpload("virtual_1")
	if err != nil {
		t.Fatal(err)
	}
	if u.Parts[1].SHA256 == "" || u.Parts[1].Bytes != int64(len("second")) {
		t.Fatalf("replacement not active: %#v", u.Parts[1])
	}
	if len(reserveKinds) != 3 {
		t.Fatalf("want create + first + replacement reservations, got %#v", reserveKinds)
	}
	info, err := os.Stat(u.Parts[1].SpoolPath)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("spool is not root-only durable state: %v %#v", err, info)
	}
}

func TestSharedVolumeWriteGatewayVirtualCompleteUsesSingleStagingPut(t *testing.T) {
	g := testVirtualGateway(t)
	var calls []string
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.RawQuery+" "+r.URL.Path)
		switch {
		case r.Method == http.MethodHead:
			w.WriteHeader(http.StatusNotFound)
		case r.Method == http.MethodPut && r.Header.Get("X-Amz-Copy-Source") == "":
			if r.Header.Get("X-Amz-Meta-Pt-Gateway-Operation") != "complete_1" {
				t.Fatalf("missing stage operation metadata")
			}
			if r.Header.Get("Content-Type") != "text/plain" || r.Header.Get("X-Amz-Meta-User") != "keep" {
				t.Fatalf("staging metadata lost: type=%q user=%q", r.Header.Get("Content-Type"), r.Header.Get("X-Amz-Meta-User"))
			}
			w.Header().Set("ETag", "stage-etag")
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut:
			if r.Header.Get("Content-Type") != "text/plain" || r.Header.Get("X-Amz-Meta-User") != "keep" {
				t.Fatalf("promotion metadata lost: type=%q user=%q", r.Header.Get("Content-Type"), r.Header.Get("X-Amz-Meta-User"))
			}
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte("<CopyObjectResult><ETag>final-etag</ETag></CopyObjectResult>"))
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Fatalf("unexpected provider request %s", r.Method)
		}
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	u := sharedVolumeGatewayUpload{ID: "virtual_1", Key: "isolated/orgs/org_1/volumes/vol_1/data/file", CompleteOperationID: "complete_1", Phase: "provider_inflight", Parts: map[int]sharedVolumeGatewayPart{}, Metadata: map[string]string{"Content-Type": "text/plain", "X-Amz-Meta-User": "keep"}}
	spool, _, err := g.spoolPart(u.ID, 1, "revision", strings.NewReader("bytes"), 5)
	if err != nil {
		t.Fatal(err)
	}
	u.Parts[1] = sharedVolumeGatewayPart{Number: 1, Bytes: 5, ETag: "etag", SpoolPath: spool}
	completion := sharedVolumeGatewayCompleteXML{}
	completion.Parts = append(completion.Parts, struct {
		PartNumber int    `xml:"PartNumber"`
		ETag       string `xml:"ETag"`
	}{PartNumber: 1, ETag: "etag"})
	if _, err := g.flushVirtualMultipart(context.Background(), &u, completion); err != nil {
		t.Fatal(err)
	}
	for _, call := range calls {
		if strings.HasPrefix(call, "POST ") {
			t.Fatalf("provider multipart lifecycle leaked through virtual completion: %s", call)
		}
	}
	if len(calls) < 4 {
		t.Fatalf("want stage HEAD/PUT, promote, cleanup; got %#v", calls)
	}
}

func TestSharedVolumeWriteGatewayRetainsAndRetriesStagingCleanup(t *testing.T) {
	g := testVirtualGateway(t)
	deletes := 0
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodHead:
			w.WriteHeader(http.StatusNotFound)
		case r.Method == http.MethodPut && r.Header.Get("X-Amz-Copy-Source") == "":
			w.Header().Set("ETag", "stage-etag")
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut:
			_, _ = io.WriteString(w, `<CopyObjectResult><ETag>final-etag</ETag></CopyObjectResult>`)
		case r.Method == http.MethodDelete:
			deletes++
			if deletes == 1 {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			// A lost successful DELETE is observed as not-found on retry and is
			// still a provider-confirmed terminal cleanup result.
			w.WriteHeader(http.StatusNotFound)
		default:
			t.Fatalf("unexpected provider request %s", r.Method)
		}
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	u := sharedVolumeGatewayUpload{ID: "cleanup_1", Key: "isolated/orgs/org_1/volumes/vol_1/data/file", CompleteOperationID: "complete_cleanup_1", Phase: "provider_inflight", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}}
	spool, _, err := g.spoolPart(u.ID, 1, "revision", strings.NewReader("bytes"), 5)
	if err != nil {
		t.Fatal(err)
	}
	u.Parts[1] = sharedVolumeGatewayPart{Number: 1, Bytes: 5, ETag: "part-etag", SpoolPath: spool}
	completion := sharedVolumeGatewayCompleteXML{}
	completion.Parts = append(completion.Parts, struct {
		PartNumber int    `xml:"PartNumber"`
		ETag       string `xml:"ETag"`
	}{PartNumber: 1, ETag: "part-etag"})
	if _, err := g.flushVirtualMultipart(context.Background(), &u, completion); err == nil {
		t.Fatal("first cleanup failure was acknowledged")
	}
	if u.ProviderPhase != "provider_cleanup_pending" || u.ProviderETag != "final-etag" {
		t.Fatalf("cleanup WAL=%#v", u)
	}
	etag, err := g.flushVirtualMultipart(context.Background(), &u, completion)
	if err != nil || etag != "final-etag" || u.ProviderPhase != "provider_cleanup_complete" || deletes != 2 {
		t.Fatalf("cleanup retry etag=%q phase=%q deletes=%d err=%v", etag, u.ProviderPhase, deletes, err)
	}
}

func TestSharedVolumeWriteGatewayRejectsDecodedDotSegments(t *testing.T) {
	g := testVirtualGateway(t)
	for _, target := range []string{
		"http://127.0.0.1:9999/volumes/isolated/orgs/org_1/volumes/vol_1/data/%2e%2e/escape",
		"http://127.0.0.1:9999/volumes/isolated/orgs/org_1/volumes/vol_1/data/./escape",
	} {
		w := httptest.NewRecorder()
		g.serveHTTP(w, signedVirtualRequest(t, http.MethodGet, target, nil))
		if w.Code != http.StatusForbidden {
			t.Fatalf("target %q status=%d", target, w.Code)
		}
	}
}

func TestSharedVolumeWriteGatewayRejectsCredentialBucketAndTenantEscapesBeforeProvider(t *testing.T) {
	var providerCalls atomic.Int64
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer provider.Close()
	g := testVirtualGateway(t)
	g.config.Endpoint = provider.URL
	targets := []*http.Request{
		httptest.NewRequest(http.MethodGet, "http://127.0.0.1:9999/volumes/isolated/orgs/org_1/volumes/vol_1/data/file", nil),
		signedVirtualRequest(t, http.MethodGet, "http://127.0.0.1:9999/other/isolated/orgs/org_1/volumes/vol_1/data/file", nil),
		signedVirtualRequest(t, http.MethodGet, "http://127.0.0.1:9999/volumes/isolated/orgs/org_1/volumes/vol_2/data/file", nil),
		signedVirtualRequest(t, http.MethodGet, "http://127.0.0.1:9999/volumes?list-type=2&prefix=isolated/orgs/org_2/volumes/vol_1/data", nil),
		signedVirtualRequest(t, http.MethodGet, "http://127.0.0.1:9999/volumes?list-type=2&prefix=", nil),
	}
	for _, request := range targets {
		request.RemoteAddr = "127.0.0.1:40000"
		w := httptest.NewRecorder()
		g.serveHTTP(w, request)
		if w.Code != http.StatusForbidden {
			t.Fatalf("target %q status=%d body=%s", request.URL.String(), w.Code, w.Body.String())
		}
	}
	wrongCredential := signedVirtualRequest(t, http.MethodGet, "http://127.0.0.1:9999/volumes/isolated/orgs/org_1/volumes/vol_1/data/file", nil)
	wrongCredential.Header.Set("Authorization", strings.Replace(wrongCredential.Header.Get("Authorization"), "local-access", "foreign-access", 1))
	w := httptest.NewRecorder()
	g.serveHTTP(w, wrongCredential)
	if w.Code != http.StatusForbidden {
		t.Fatalf("foreign credential status=%d body=%s", w.Code, w.Body.String())
	}
	if providerCalls.Load() != 0 {
		t.Fatalf("rejected escape reached provider %d time(s)", providerCalls.Load())
	}
}

func TestSharedVolumeWriteGatewayDeleteDoesNotGuessWhenHeadUnavailable(t *testing.T) {
	g := testVirtualGateway(t)
	var deletes int
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Method == http.MethodDelete {
			deletes++
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodDelete, "http://127.0.0.1:9999/volumes/"+key, nil))
	if w.Code != http.StatusServiceUnavailable || deletes != 0 {
		t.Fatalf("delete status=%d providerDeletes=%d", w.Code, deletes)
	}
}

func TestSharedVolumeWriteGatewayDeleteReservesZeroAndCommitsNegativeUsage(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodHead:
			w.Header().Set("Content-Length", "7")
			w.Header().Set("ETag", "old-etag")
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Fatalf("unexpected provider method %s", r.Method)
		}
	}))
	defer provider.Close()

	var reserveBodies, commitBodies []map[string]any
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode CP body: %v", err)
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			reserveBodies = append(reserveBodies, body)
			state := "reserved"
			if body["providerInflight"] == true {
				state = "provider_inflight"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"operationId": "delete_1", "reservationId": nil, "state": state})
		case strings.HasSuffix(r.URL.Path, "/commit"):
			commitBodies = append(commitBodies, body)
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP endpoint %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	g := testVirtualGateway(t)
	g.config.Endpoint = provider.URL
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodDelete, "http://127.0.0.1:9999/volumes/"+key, nil))
	if w.Code != http.StatusNoContent {
		t.Fatalf("delete status=%d body=%s", w.Code, w.Body.String())
	}
	if len(reserveBodies) != 2 || len(commitBodies) != 1 {
		t.Fatalf("reserve=%d commit=%d", len(reserveBodies), len(commitBodies))
	}
	for _, body := range reserveBodies {
		if body["requestedBytes"] != float64(0) || body["requestedObjectDelta"] != float64(0) {
			t.Fatalf("delete attempted a growth reservation: %#v", body)
		}
	}
	if commitBodies[0]["actualBytesDelta"] != float64(-7) || commitBodies[0]["actualObjectDelta"] != float64(-1) {
		t.Fatalf("delete committed wrong logical delta: %#v", commitBodies[0])
	}
}

func TestSharedVolumeWriteGatewayQuotaRejectedCreateIntentIsNeverReplayed(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/quota-rejected"
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Fatalf("quota-rejected virtual create reached provider with %s", r.Method)
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var reserveCalls atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			reserveCalls.Add(1)
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = io.WriteString(w, `{"code":"shared_volume_volume_quota"}`)
		case strings.HasSuffix(r.URL.Path, "/recover"):
			_, _ = io.WriteString(w, `{"operations":[]}`)
		default:
			t.Fatalf("unexpected CP endpoint %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
	if w.Code != http.StatusInsufficientStorage {
		t.Fatalf("quota-rejected create status=%d body=%s", w.Code, w.Body.String())
	}
	intent, err := g.loadCreateIntent(key)
	if err != nil || intent.Phase != "rejected" {
		t.Fatalf("definitive create denial was not durably terminal: intent=%#v err=%v", intent, err)
	}
	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatalf("recovery of rejected create intent: %v", err)
	}
	if reserveCalls.Load() != 1 {
		t.Fatalf("recovery replayed a definitive quota denial %d time(s)", reserveCalls.Load()-1)
	}
	if _, err := os.Stat(sharedVolumeGatewayUploadPath(g.attach.AttachmentID, intent.VirtualUploadID)); !os.IsNotExist(err) {
		t.Fatalf("quota-rejected intent created a virtual upload spool: %v", err)
	}
}

func TestSharedVolumeWriteGatewayLostCreateResponseRecoversToAbortedWithoutProvider(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/lost-create"
	intent := sharedVolumeGatewayCreateIntent{Key: key, OperationKey: "lost-create-key", ExistingBytes: 0, ExistingObject: false, Phase: "intent"}
	if err := g.saveCreateIntent(intent); err != nil {
		t.Fatal(err)
	}
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = "http://127.0.0.1:1", "host_1"
	if err := g.recoverVirtualMultipart(context.Background()); err == nil {
		t.Fatal("CP outage unexpectedly recovered a create intent")
	}
	if preserved, err := g.loadCreateIntent(key); err != nil || preserved.Phase != "intent" {
		t.Fatalf("CP outage discarded replayable create intent: %#v err=%v", preserved, err)
	}

	var providerCalls atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerCalls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var commits []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/recover"):
			_, _ = io.WriteString(w, `{"operations":[]}`)
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			switch body["kind"] {
			case "multipart_create":
				_ = json.NewEncoder(w).Encode(map[string]any{"operationId": "create_1", "reservationId": "create_res", "state": "reserved", "virtualUploadId": "virtual_lost"})
			case "multipart_abort":
				state := "reserved"
				if body["providerInflight"] == true {
					state = "provider_inflight"
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"operationId": "abort_1", "reservationId": "abort_res", "state": state})
			default:
				t.Fatalf("unexpected recovered reservation %#v", body)
			}
		case strings.HasSuffix(r.URL.Path, "/commit"):
			commits = append(commits, body["operationId"].(string))
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP endpoint %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	cpURL = cp.URL
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatalf("recover lost create response: %v", err)
	}
	upload, err := g.loadUpload("virtual_lost")
	if err != nil || upload.Phase != "aborted" {
		t.Fatalf("lost create recovery did not durably abort: upload=%#v err=%v", upload, err)
	}
	if providerCalls.Load() != 0 || !slices.Contains(commits, "abort_1") {
		t.Fatalf("lost create recovery providerCalls=%d commits=%v, want no provider and abort commit", providerCalls.Load(), commits)
	}
}

func TestSharedVolumeWriteGatewayRecoveryAbortsOpenUploadPartsWithoutProvider(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/orphan-parts"
	partDir := filepath.Join(g.spoolRoot(), "virtual_orphan")
	if err := os.MkdirAll(partDir, 0o700); err != nil {
		t.Fatal(err)
	}
	part := func(number int, operationKey, operationID, reservationID string) sharedVolumeGatewayPart {
		spool := filepath.Join(partDir, fmt.Sprintf("%d.part", number))
		if err := os.WriteFile(spool, []byte("part"), 0o600); err != nil {
			t.Fatal(err)
		}
		return sharedVolumeGatewayPart{Number: number, Bytes: 4, SHA256: fmt.Sprintf("hash-%d", number), ETag: fmt.Sprintf("etag-%d", number), OperationKey: operationKey, OperationID: operationID, ReservationID: reservationID, SpoolPath: spool}
	}
	upload := sharedVolumeGatewayUpload{
		ID: "virtual_orphan", Key: key, CreateOperationKey: "create-orphan", CreateOperationID: "create_1", CreateReservationID: "create_res", Phase: "open",
		Parts:               map[int]sharedVolumeGatewayPart{1: part(1, "part-current", "part_current_1", "part_current_res")},
		PendingParts:        map[int]sharedVolumeGatewayPart{2: part(2, "part-pending", "part_pending_1", "part_pending_res")},
		ReservePendingParts: map[int]sharedVolumeGatewayPart{3: part(3, "part-reserve", "", "")},
	}
	if err := g.saveUpload(upload); err != nil {
		t.Fatal(err)
	}
	var providerCalls atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerCalls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var commits []string
	var closeCalls atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/recover"):
			_, _ = io.WriteString(w, `{"operations":[]}`)
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			kind := body["kind"].(string)
			operationID := "part_reserve_1"
			reservationID := "part_reserve_res"
			if kind == "multipart_abort" {
				operationID, reservationID = "abort_1", "abort_res"
			}
			state := "reserved"
			if body["providerInflight"] == true {
				state = "provider_inflight"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"operationId": operationID, "reservationId": reservationID, "state": state})
		case strings.HasSuffix(r.URL.Path, "/commit"):
			commits = append(commits, body["operationId"].(string))
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/close"):
			closeCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP endpoint %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatalf("recovery did not resolve orphan open multipart: %v", err)
	}
	recovered, err := g.loadUpload(upload.ID)
	if err != nil || recovered.Phase != "aborted" {
		t.Fatalf("recovery left virtual upload nonterminal: %#v err=%v", recovered, err)
	}
	if _, err := os.Stat(partDir); !os.IsNotExist(err) {
		t.Fatalf("recovery retained orphan multipart bytes: %v", err)
	}
	for _, required := range []string{"part_pending_1", "part_reserve_1", "abort_1"} {
		if !slices.Contains(commits, required) {
			t.Fatalf("recovery did not resolve %s: commits=%v", required, commits)
		}
	}
	if providerCalls.Load() != 0 {
		t.Fatalf("recovery called provider %d time(s)", providerCalls.Load())
	}
	if err := g.close(context.Background()); err != nil {
		t.Fatalf("close did not fence recovered multipart capability: %v", err)
	}
	if closeCalls.Load() != 1 || !g.closed {
		t.Fatalf("closeCalls=%d closed=%v", closeCalls.Load(), g.closed)
	}
}

func TestSharedVolumeWriteGatewayRecoveryAbortsOpenUploadAfterDefinitivePartRejection(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/rejected-part"
	partDir := filepath.Join(g.spoolRoot(), "virtual_rejected_part")
	if err := os.MkdirAll(partDir, 0o700); err != nil {
		t.Fatal(err)
	}
	spoolPath := filepath.Join(partDir, "00001-pending.part")
	if err := os.WriteFile(spoolPath, []byte("unreserved local bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	upload := sharedVolumeGatewayUpload{
		ID: "virtual_rejected_part", Key: key, CreateOperationKey: "create-rejected-part", CreateOperationID: "create_1", CreateReservationID: "create_res", Phase: "open",
		Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{},
		ReservePendingParts: map[int]sharedVolumeGatewayPart{1: {Number: 1, Bytes: 23, SHA256: "hash", ETag: "etag", OperationKey: "part-rejected", SpoolPath: spoolPath}},
	}
	if err := g.saveUpload(upload); err != nil {
		t.Fatal(err)
	}
	var providerCalls atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerCalls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var commits []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/recover"):
			_, _ = io.WriteString(w, `{"operations":[]}`)
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			if body["kind"] == "multipart_upload_part" {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(w, `{"code":"shared_volume_emergency_write_lock"}`)
				return
			}
			if body["kind"] != "multipart_abort" {
				t.Fatalf("unexpected recovery reservation %#v", body)
			}
			state := "reserved"
			if body["providerInflight"] == true {
				state = "provider_inflight"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"operationId": "abort_1", "reservationId": "abort_res", "state": state})
		case strings.HasSuffix(r.URL.Path, "/commit"):
			commits = append(commits, body["operationId"].(string))
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/close"):
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP endpoint %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatalf("recovery did not bypass definitively rejected local-only part: %v", err)
	}
	recovered, err := g.loadUpload(upload.ID)
	if err != nil || recovered.Phase != "aborted" || len(recovered.ReservePendingParts) != 0 {
		t.Fatalf("recovery left rejected part/upload recoverable: %#v err=%v", recovered, err)
	}
	if _, err := os.Stat(partDir); !os.IsNotExist(err) {
		t.Fatalf("recovery retained definitively rejected part spool: %v", err)
	}
	if providerCalls.Load() != 0 || !slices.Contains(commits, "abort_1") {
		t.Fatalf("recovery providerCalls=%d commits=%v", providerCalls.Load(), commits)
	}
	if err := g.close(context.Background()); err != nil {
		t.Fatalf("close did not fence recovered rejected-part capability: %v", err)
	}
	if !g.closed {
		t.Fatal("close did not mark recovered rejected-part gateway closed")
	}
}

func TestSharedVolumeWriteGatewayRecoveryCommitsLostCompletionResponse(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodHead {
			t.Fatalf("unexpected provider request during recovery: %s", r.Method)
		}
		w.Header().Set("X-Amz-Meta-Pt-Gateway-Operation", "complete_1")
		w.Header().Set("ETag", "recovered-etag")
		w.Header().Set("Content-Length", "5")
		w.WriteHeader(http.StatusOK)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var commits []string
	var recoverCalls int
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/recover") {
			recoverCalls++
			if recoverCalls == 1 {
				_, _ = w.Write([]byte(`{"operations":[{"operationId":"complete_1","spoolId":"complete-key","state":"ambiguous","reservationId":"reservation_1"}]}`))
			} else {
				_, _ = w.Write([]byte(`{"operations":[]}`))
			}
			return
		}
		if strings.HasSuffix(r.URL.Path, "/commit") {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			commits = append(commits, body["operationId"].(string))
			w.WriteHeader(http.StatusOK)
			return
		}
		t.Fatalf("unexpected CP request %s", r.URL.Path)
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	u := sharedVolumeGatewayUpload{ID: "virtual_1", Key: key, CreateOperationKey: "create-key", CreateOperationID: "create_1", CreateReservationID: "create-res", CompleteOperationKey: "complete-key", CompleteOperationID: "complete_1", CompleteReservationID: "reservation_1", Phase: "provider_inflight", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}}
	if err := g.saveUpload(u); err != nil {
		t.Fatal(err)
	}
	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Join(commits, ",") != "create_1,complete_1" {
		t.Fatalf("unexpected recovery commits %#v", commits)
	}
	recovered, err := g.loadUpload("virtual_1")
	if err != nil || recovered.Phase != "complete" {
		t.Fatalf("recovered upload=%#v err=%v", recovered, err)
	}
}

func TestSharedVolumeWriteGatewayRecoveryReplaysDurableSuccessWALCommits(t *testing.T) {
	// These WAL states are written only after the provider has succeeded and
	// before the live CP commit. Simulate a lost CP response: recovery must
	// replay every exact commit without contacting the provider again.
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	provider := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		t.Fatalf("complete WAL recovery must not replay provider mutation: %s", r.Method)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var commits []string
	recoverCalls := 0
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/recover"):
			recoverCalls++
			if recoverCalls == 1 {
				_, _ = io.WriteString(w, `{"operations":[{"operationId":"complete_1","spoolId":"complete-key","state":"ambiguous","reservationId":"complete-res"},{"operationId":"copy_1","spoolId":"copy-key","state":"ambiguous","reservationId":"copy-res"},{"operationId":"delete_1","spoolId":"delete-key","state":"ambiguous","reservationId":""}]}`)
			} else {
				_, _ = io.WriteString(w, `{"operations":[]}`)
			}
		case strings.HasSuffix(r.URL.Path, "/commit"):
			var body struct {
				OperationID string `json:"operationId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			commits = append(commits, body.OperationID)
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP request %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	upload := sharedVolumeGatewayUpload{ID: "virtual_1", Key: key, CreateOperationKey: "create-key", CreateOperationID: "create_1", CreateReservationID: "create-res", CompleteOperationKey: "complete-key", CompleteOperationID: "complete_1", CompleteReservationID: "complete-res", CompletionETag: "complete-etag", Phase: "complete", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}}
	if err := g.saveUpload(upload); err != nil {
		t.Fatal(err)
	}
	partDir := filepath.Join(g.spoolRoot(), upload.ID)
	if err := os.MkdirAll(partDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(partDir, "stale.part"), []byte("provider-success-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, mutation := range []sharedVolumeGatewayMutation{
		{OperationKey: "copy-key", OperationID: "copy_1", ReservationID: "copy-res", Kind: "copy", Key: key + "-copy", SourceKey: key, ActualBytes: 3, ActualObjects: 1, Phase: "complete"},
		{OperationKey: "delete-key", OperationID: "delete_1", ReservationID: "", Kind: "delete", Key: key + "-delete", ActualBytes: -2, ActualObjects: -1, Phase: "complete"},
	} {
		if err := g.saveMutation(mutation); err != nil {
			t.Fatal(err)
		}
	}
	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(commits, ","), "create_1,complete_1,copy_1,delete_1"; got != want {
		t.Fatalf("recovery commits=%q want %q", got, want)
	}
	if _, err := os.Stat(partDir); !os.IsNotExist(err) {
		t.Fatalf("completed recovery retained spool bytes: %v", err)
	}
}

func TestSharedVolumeWriteGatewayRecoveryReplaysProviderInflightBeforeEvidence(t *testing.T) {
	// Simulate process death at each durable pre-provider boundary. Recovery must
	// replay the exact CP transition before it asks S3 whether copy/delete or a
	// virtual completion happened; abort has no S3 mutation but still needs the
	// transition before its idempotent commit.
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/"
	transitioned := map[string]bool{}
	var transitionMu sync.Mutex
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		transitionMu.Lock()
		defer transitionMu.Unlock()
		switch {
		case strings.Contains(r.URL.Path, "/.platinum-gateway/staging/") && r.Method == http.MethodDelete:
			if !transitioned["complete_1"] {
				t.Fatal("staging cleanup ran before completion provider-inflight replay")
			}
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/complete"):
			if !transitioned["complete_1"] {
				t.Fatal("completion provider evidence was read before provider-inflight replay")
			}
			w.Header().Set("X-Amz-Meta-Pt-Gateway-Operation", "complete_1")
			w.Header().Set("ETag", "complete-etag")
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/copy"):
			if !transitioned["copy_1"] {
				t.Fatal("copy provider evidence was read before provider-inflight replay")
			}
			w.Header().Set("X-Amz-Meta-Pt-Gateway-Operation", "copy_1")
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/delete"):
			if !transitioned["delete_1"] {
				t.Fatal("delete provider evidence was read before provider-inflight replay")
			}
			w.WriteHeader(http.StatusNotFound)
		default:
			t.Fatalf("unexpected provider recovery request %s", r.URL.Path)
		}
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL

	var commits []string
	recoverCalls := 0
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/recover"):
			recoverCalls++
			if recoverCalls == 1 {
				_, _ = io.WriteString(w, `{"operations":[{"operationId":"complete_1","spoolId":"complete-key"},{"operationId":"abort_1","spoolId":"abort-key"},{"operationId":"copy_1","spoolId":"copy-key"},{"operationId":"delete_1","spoolId":"delete-key"}]}`)
			} else {
				_, _ = io.WriteString(w, `{"operations":[]}`)
			}
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			if body["providerInflight"] != true {
				t.Fatalf("recovery reserve was not a provider-inflight replay: %#v", body)
			}
			opID := body["operationId"].(string)
			transitionMu.Lock()
			transitioned[opID] = true
			transitionMu.Unlock()
			response := map[string]any{"operationId": opID, "state": "provider_inflight"}
			if reservationID, ok := body["reservationId"].(string); ok && reservationID != "" {
				response["reservationId"] = reservationID
			}
			_ = json.NewEncoder(w).Encode(response)
		case strings.HasSuffix(r.URL.Path, "/commit"):
			commits = append(commits, body["operationId"].(string))
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP recovery request %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	for _, upload := range []sharedVolumeGatewayUpload{
		{ID: "complete-upload", Key: key + "complete", CreateOperationKey: "complete-create-key", CreateOperationID: "complete-create", CreateReservationID: "complete-create-res", CompleteOperationKey: "complete-key", CompleteOperationID: "complete_1", CompleteReservationID: "complete-res", Phase: "provider_mark_pending", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}},
		{ID: "abort-upload", Key: key + "abort", CreateOperationKey: "abort-create-key", CreateOperationID: "abort-create", CreateReservationID: "abort-create-res", AbortOperationKey: "abort-key", AbortOperationID: "abort_1", AbortReservationID: "abort-res", Phase: "abort_mark_pending", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}},
	} {
		if err := g.saveUpload(upload); err != nil {
			t.Fatal(err)
		}
	}
	for _, mutation := range []sharedVolumeGatewayMutation{
		{OperationKey: "copy-key", OperationID: "copy_1", ReservationID: "copy-res", Kind: "copy", Key: key + "copy", SourceKey: key + "source", ActualBytes: 3, ActualObjects: 1, Phase: "provider_mark_pending"},
		{OperationKey: "delete-key", OperationID: "delete_1", Kind: "delete", Key: key + "delete", ActualBytes: -3, ActualObjects: -1, Phase: "provider_mark_pending"},
	} {
		if err := g.saveMutation(mutation); err != nil {
			t.Fatal(err)
		}
	}
	if err := g.recoverVirtualMultipart(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, operationID := range []string{"complete_1", "abort_1", "copy_1", "delete_1"} {
		transitionMu.Lock()
		wasTransitioned := transitioned[operationID]
		transitionMu.Unlock()
		if !wasTransitioned || !slices.Contains(commits, operationID) {
			t.Fatalf("operation %s was not transitioned and committed: transitions=%v commits=%v", operationID, transitioned, commits)
		}
	}
}

func TestSharedVolumeWriteGatewayRecoveryReissuesCopyAndDeleteWhenProviderSawNoMutation(t *testing.T) {
	g := testVirtualGateway(t)
	base := "isolated/orgs/org_1/volumes/vol_1/data/"
	var copyMutations, deleteMutations int
	deleteExists := true
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/copy-target"):
			// The crash happened before S3 accepted any mutation: destination is
			// still the old object and has no operation marker.
			w.Header().Set("Content-Length", "2")
			w.Header().Set("ETag", "old-target")
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/copy-source"):
			w.Header().Set("Content-Length", "5")
			w.Header().Set("ETag", "source-v1")
			w.Header().Set("Content-Type", "text/plain")
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/copy-target"):
			copyMutations++
			if r.Header.Get("X-Amz-Copy-Source-If-Match") != "source-v1" || r.Header.Get("X-Amz-Meta-Pt-Gateway-Operation") != "copy-op" {
				t.Fatalf("copy replay was not pinned to durable source/operation: %#v", r.Header)
			}
			_, _ = io.WriteString(w, `<CopyObjectResult><ETag>copy-final</ETag></CopyObjectResult>`)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/delete-target"):
			if !deleteExists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Length", "3")
			w.Header().Set("ETag", "delete-old")
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/delete-target"):
			deleteMutations++
			deleteExists = false
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Fatalf("unexpected provider recovery request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL

	var commits []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			if body["providerInflight"] != true {
				t.Fatalf("provider replay fence missing: %#v", body)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"operationId": body["operationId"], "reservationId": body["reservationId"], "state": "provider_inflight",
			})
		case strings.HasSuffix(r.URL.Path, "/commit"):
			commits = append(commits, body["operationId"].(string))
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected CP recovery request %s", r.URL.Path)
		}
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	copyWAL := sharedVolumeGatewayMutation{
		OperationKey: "copy-key", OperationID: "copy-op", ReservationID: "copy-res", Kind: "copy",
		Key: base + "copy-target", SourceKey: base + "copy-source", SourceETag: "source-v1", SourceBytes: 5,
		RequestedBytes: 3, RequestedObjects: 0, ActualBytes: 3, ActualObjects: 0, Phase: "provider_mark_pending",
	}
	deleteWAL := sharedVolumeGatewayMutation{
		OperationKey: "delete-key", OperationID: "delete-op", Kind: "delete", Key: base + "delete-target",
		ActualBytes: -3, ActualObjects: -1, Phase: "provider_mark_pending",
	}
	if copyMutations != 0 || deleteMutations != 0 {
		t.Fatal("test precondition violated: provider saw a mutation before recovery")
	}
	if err := g.saveMutation(copyWAL); err != nil {
		t.Fatal(err)
	}
	if err := g.saveMutation(deleteWAL); err != nil {
		t.Fatal(err)
	}
	if err := g.recoverMutation(context.Background(), copyWAL); err != nil {
		t.Fatal(err)
	}
	if err := g.recoverMutation(context.Background(), deleteWAL); err != nil {
		t.Fatal(err)
	}
	if copyMutations != 1 || deleteMutations != 1 || strings.Join(commits, ",") != "copy-op,delete-op" {
		t.Fatalf("recovery mutations copy=%d delete=%d commits=%v", copyMutations, deleteMutations, commits)
	}
	for _, key := range []string{"copy-key", "delete-key"} {
		mutation, err := g.loadMutation(key)
		if err != nil || mutation.Phase != "complete" {
			t.Fatalf("recovered WAL %s=%#v err=%v", key, mutation, err)
		}
	}
}

func TestSharedVolumeWriteGatewayReplaysDurableCompletionResponseAndCleansSpool(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	partDir := filepath.Join(g.spoolRoot(), "virtual_1")
	if err := os.MkdirAll(partDir, 0o700); err != nil {
		t.Fatal(err)
	}
	spool := filepath.Join(partDir, "00001-revision.part")
	if err := os.WriteFile(spool, []byte("bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	upload := sharedVolumeGatewayUpload{
		ID: "virtual_1", Key: key, Phase: "complete", CompletionETag: "durable-etag",
		CompletionPartNumbers: []int{1}, Parts: map[int]sharedVolumeGatewayPart{
			1: {Number: 1, Bytes: 5, ETag: "part-etag", SpoolPath: spool},
		}, PendingParts: map[int]sharedVolumeGatewayPart{},
	}
	if err := g.saveUpload(upload); err != nil {
		t.Fatal(err)
	}
	body := []byte(`<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>part-etag</ETag></Part></CompleteMultipartUpload>`)
	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploadId=virtual_1", body))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "durable-etag") {
		t.Fatalf("completion replay=%d %s", w.Code, w.Body.String())
	}
	if _, err := os.Stat(partDir); !os.IsNotExist(err) {
		t.Fatalf("completion replay retained spool bytes: %v", err)
	}
}

func TestSharedVolumeWriteGatewayRejectsUploadIDPathTraversal(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodPut, "http://127.0.0.1:9999/volumes/"+key+"?partNumber=1&uploadId=..%2F..%2Fother-attachment", []byte("bytes")))
	if w.Code != http.StatusNotFound {
		t.Fatalf("upload-id traversal status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestSharedVolumeWriteGatewayEncodesCopySourceExactlyOnce(t *testing.T) {
	key := "orgs/o/volumes/v/data/space + percent% hash# snowman-☃/literal%20"
	encoded := encodeS3CopySource("bucket+name", key)
	want := "/bucket%2Bname/orgs/o/volumes/v/data/space%20%2B%20percent%25%20hash%23%20snowman-%E2%98%83/literal%2520"
	if encoded != want {
		t.Fatalf("copy source=%q want %q", encoded, want)
	}
	bucket, decoded, err := parseCopySource(encoded)
	if err != nil || bucket != "bucket+name" || decoded != key {
		t.Fatalf("copy source round trip bucket=%q key=%q err=%v", bucket, decoded, err)
	}
}

func TestSharedVolumeWriteGatewayRotatesTerminalCreateIntent(t *testing.T) {
	g := testVirtualGateway(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNotFound) }))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	var next int
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/reserve") {
			next++
			_ = json.NewEncoder(w).Encode(map[string]any{"operationId": "new-op", "reservationId": "new-res", "state": "reserved", "virtualUploadId": fmt.Sprintf("new-upload-%d", next)})
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	for _, phase := range []string{"complete", "aborted"} {
		key := "isolated/orgs/org_1/volumes/vol_1/data/" + phase
		oldUpload := "old-" + phase
		u := sharedVolumeGatewayUpload{ID: oldUpload, Key: key, CreateOperationKey: "old-key-" + phase, CreateOperationID: "old-op", CreateReservationID: "old-res", Phase: phase, Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}}
		if err := g.saveUpload(u); err != nil {
			t.Fatal(err)
		}
		if err := g.saveCreateIntent(sharedVolumeGatewayCreateIntent{Key: key, OperationKey: u.CreateOperationKey, OperationID: u.CreateOperationID, ReservationID: u.CreateReservationID, VirtualUploadID: oldUpload, Phase: "committed"}); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		g.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), oldUpload) {
			t.Fatalf("%s terminal create status=%d body=%s", phase, w.Code, w.Body.String())
		}
		intent, err := g.loadCreateIntent(key)
		if err != nil || intent.VirtualUploadID == oldUpload || intent.Phase != "committed" {
			t.Fatalf("%s intent=%#v err=%v", phase, intent, err)
		}
		if _, err := g.loadUpload(oldUpload); err != nil {
			t.Fatalf("%s terminal evidence was removed: %v", phase, err)
		}
	}
}

func TestSharedVolumeWriteGatewayHostActiveUploadBudgetIsAtomic(t *testing.T) {
	g := testVirtualGateway(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNotFound) }))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	for i := 0; i < sharedVolumeGatewayHostMaxActiveUploads-1; i++ {
		attachment := fmt.Sprintf("seed-%d", i)
		spool := filepath.Join(dataRoot, "shared-volumes", "attachments", attachment, "mount", "cache", "write-gateway-spool")
		u := sharedVolumeGatewayUpload{ID: "seed-upload", Key: "seed", CreateOperationKey: "seed-key", CreateOperationID: "seed-op", Phase: "open", Parts: map[int]sharedVolumeGatewayPart{}}
		if err := fsyncGatewayJSON(filepath.Join(spool, u.ID+".json"), u); err != nil {
			t.Fatal(err)
		}
	}
	var sequence int
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/reserve") {
			sequence++
			_ = json.NewEncoder(w).Encode(map[string]any{"operationId": fmt.Sprintf("op-%d", sequence), "reservationId": "res", "state": "reserved", "virtualUploadId": fmt.Sprintf("upload-%d", sequence)})
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	makeGateway := func(id string) *sharedVolumeWriteGateway {
		state, attach := g.state, g.attach
		attach.AttachmentID = id
		state.SpoolDir = filepath.Join(dataRoot, "shared-volumes", "attachments", id, "mount", "cache", "write-gateway-spool")
		return &sharedVolumeWriteGateway{state: state, config: g.config, attach: attach, client: g.client, inflight: make(chan struct{}, cap(g.inflight))}
	}
	results := make(chan int, 2)
	var wg sync.WaitGroup
	for _, gateway := range []*sharedVolumeWriteGateway{makeGateway("race-a"), makeGateway("race-b")} {
		wg.Add(1)
		go func(gateway *sharedVolumeWriteGateway) {
			defer wg.Done()
			key := "isolated/orgs/org_1/volumes/vol_1/data/" + gateway.attach.AttachmentID
			w := httptest.NewRecorder()
			gateway.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
			results <- w.Code
		}(gateway)
	}
	wg.Wait()
	close(results)
	var ok, limited int
	for code := range results {
		if code == http.StatusOK {
			ok++
		}
		if code == http.StatusInsufficientStorage {
			limited++
		}
	}
	if ok != 1 || limited != 1 {
		t.Fatalf("host active-upload race successes=%d limited=%d", ok, limited)
	}
}

func TestSharedVolumeWriteGatewayPendingBudgetDoesNotGloballyBlockSlowAdmission(t *testing.T) {
	oldLimit := sharedVolumeGatewayHostMaxActiveUploads
	sharedVolumeGatewayHostMaxActiveUploads = 2
	t.Cleanup(func() { sharedVolumeGatewayHostMaxActiveUploads = oldLimit })
	g := testVirtualGateway(t)
	slowHeadStarted := make(chan struct{})
	releaseSlowHead := make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Fatalf("unexpected provider %s", r.Method)
		}
		if strings.Contains(r.URL.Path, "/slow") {
			select {
			case <-slowHeadStarted:
			default:
				close(slowHeadStarted)
			}
			<-releaseSlowHead
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/reserve") {
			var body struct {
				SpoolID string `json:"spoolId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"operationId": "op-" + body.SpoolID, "reservationId": "res-" + body.SpoolID, "state": "reserved", "virtualUploadId": "upload-" + body.SpoolID})
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	makeGateway := func(id string) *sharedVolumeWriteGateway {
		state, attach := g.state, g.attach
		attach.AttachmentID = id
		state.SpoolDir = filepath.Join(dataRoot, "shared-volumes", "attachments", id, "mount", "cache", "write-gateway-spool")
		return &sharedVolumeWriteGateway{state: state, config: g.config, attach: attach, client: g.client, inflight: make(chan struct{}, 2)}
	}
	slow, fast := makeGateway("slow"), makeGateway("fast")
	slowDone := make(chan int, 1)
	go func() {
		key := "isolated/orgs/org_1/volumes/vol_1/data/slow"
		w := httptest.NewRecorder()
		slow.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
		slowDone <- w.Code
	}()
	select {
	case <-slowHeadStarted:
	case <-time.After(time.Second):
		t.Fatal("slow provider HEAD did not start")
	}
	fastDone := make(chan int, 1)
	go func() {
		key := "isolated/orgs/org_1/volumes/vol_1/data/fast"
		w := httptest.NewRecorder()
		fast.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
		fastDone <- w.Code
	}()
	select {
	case code := <-fastDone:
		if code != http.StatusOK {
			t.Fatalf("fast independent admission=%d", code)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("slow provider I/O held the host-wide budget mutex")
	}
	close(releaseSlowHead)
	if code := <-slowDone; code != http.StatusOK {
		t.Fatalf("slow admission=%d", code)
	}
}

func TestSharedVolumeWriteGatewayHostSpoolBudgetIsAtomic(t *testing.T) {
	oldBytes, oldUploads := sharedVolumeGatewayHostSpoolMaxBytes, sharedVolumeGatewayHostMaxActiveUploads
	sharedVolumeGatewayHostSpoolMaxBytes, sharedVolumeGatewayHostMaxActiveUploads = 64<<10, 100
	t.Cleanup(func() {
		sharedVolumeGatewayHostSpoolMaxBytes, sharedVolumeGatewayHostMaxActiveUploads = oldBytes, oldUploads
	})
	g := testVirtualGateway(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		t.Fatalf("unexpected provider request %s", r.Method)
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if strings.HasSuffix(r.URL.Path, "/reserve") {
			kind := body["kind"].(string)
			out := map[string]any{"operationId": "op-" + kind + "-" + body["attachmentId"].(string), "reservationId": "res", "state": "reserved"}
			if kind == "multipart_create" {
				out["virtualUploadId"] = "upload-" + body["attachmentId"].(string)
			}
			_ = json.NewEncoder(w).Encode(out)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer cp.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = cp.URL, "host_1"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	makeGateway := func(id string) *sharedVolumeWriteGateway {
		state, attach := g.state, g.attach
		attach.AttachmentID = id
		state.SpoolDir = filepath.Join(dataRoot, "shared-volumes", "attachments", id, "mount", "cache", "write-gateway-spool")
		return &sharedVolumeWriteGateway{state: state, config: g.config, attach: attach, client: g.client, inflight: make(chan struct{}, cap(g.inflight))}
	}
	g1, g2 := makeGateway("bytes-a"), makeGateway("bytes-b")
	for _, gateway := range []*sharedVolumeWriteGateway{g1, g2} {
		key := "isolated/orgs/org_1/volumes/vol_1/data/" + gateway.attach.AttachmentID
		w := httptest.NewRecorder()
		gateway.serveHTTP(w, signedVirtualRequest(t, http.MethodPost, "http://127.0.0.1:9999/volumes/"+key+"?uploads=", nil))
		if w.Code != http.StatusOK {
			t.Fatalf("create %s=%d", gateway.attach.AttachmentID, w.Code)
		}
	}
	results := make(chan int, 2)
	var wg sync.WaitGroup
	for _, gateway := range []*sharedVolumeWriteGateway{g1, g2} {
		wg.Add(1)
		go func(gateway *sharedVolumeWriteGateway) {
			defer wg.Done()
			key := "isolated/orgs/org_1/volumes/vol_1/data/" + gateway.attach.AttachmentID
			w := httptest.NewRecorder()
			gateway.serveHTTP(w, signedVirtualRequest(t, http.MethodPut, "http://127.0.0.1:9999/volumes/"+key+"?partNumber=1&uploadId=upload-"+gateway.attach.AttachmentID, []byte(strings.Repeat("x", 48<<10))))
			results <- w.Code
		}(gateway)
	}
	wg.Wait()
	close(results)
	var ok, limited int
	for code := range results {
		if code == http.StatusOK {
			ok++
		}
		if code == http.StatusInsufficientStorage {
			limited++
		}
	}
	if ok != 1 || limited != 1 {
		t.Fatalf("host spool-byte race successes=%d limited=%d", ok, limited)
	}
}

func TestSharedVolumeWriteGatewayRejectsPutObjectBeforeProvider(t *testing.T) {
	g := testVirtualGateway(t)
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	w := httptest.NewRecorder()
	g.serveHTTP(w, signedVirtualRequest(t, http.MethodPut, "http://127.0.0.1:9999/volumes/"+key, []byte("not allowed")))
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "multipart") {
		t.Fatalf("put=%d %s", w.Code, w.Body.String())
	}
}

func TestSharedVolumeWriteGatewayPublishesBoundedAggregateMetrics(t *testing.T) {
	resetSharedVolumeGatewayMetricsForTest()
	t.Cleanup(resetSharedVolumeGatewayMetricsForTest)
	g := testVirtualGateway(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Fatalf("unexpected provider request %s", r.Method)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer provider.Close()
	g.config.Endpoint = provider.URL
	key := "isolated/orgs/org_1/volumes/vol_1/data/file"
	read := httptest.NewRecorder()
	g.serveHTTP(read, signedVirtualRequest(t, http.MethodGet, "http://127.0.0.1:9999/volumes/"+key, nil))
	if read.Code != http.StatusOK {
		t.Fatalf("read=%d %s", read.Code, read.Body.String())
	}
	write := httptest.NewRecorder()
	g.serveHTTP(write, signedVirtualRequest(t, http.MethodPut, "http://127.0.0.1:9999/volumes/"+key, []byte("blocked")))
	if write.Code != http.StatusBadRequest {
		t.Fatalf("write=%d %s", write.Code, write.Body.String())
	}
	m := sharedVolumeGatewayMetricSnapshot()
	if m.Requests != 2 || m.ReadRequests != 1 || m.WriteRequests != 1 || m.RejectedWrites != 1 || m.Errors != 0 || m.LatencyMicros == 0 {
		t.Fatalf("unexpected gateway metrics: %#v", m)
	}
	if m.ActiveUploads < 0 || m.SpoolBytes < 0 || m.CacheBytes < 0 {
		t.Fatalf("negative gateway gauge: %#v", m)
	}
}

func TestSharedVolumeWriteGatewayConfigAndArgsHaveNoDirectProviderRoute(t *testing.T) {
	g := testVirtualGateway(t)
	filename := t.TempDir() + "/rclone.conf"
	if err := writeSharedVolumeWriteGatewayRcloneConfig(filename, g.config, g); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filename)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{g.config.Endpoint, g.config.AccessKey, g.config.SecretKey} {
		if strings.Contains(string(b), forbidden) {
			t.Fatalf("rclone config leaked provider value %q", forbidden)
		}
	}
	if !strings.Contains(string(b), "upload_cutoff = 0\n") || !strings.Contains(string(b), "upload_concurrency = 1\n") {
		t.Fatalf("rclone config lacks bounded RW S3 backend settings: %s", b)
	}
	argv := sharedVolumeWriteGatewayFuseArgs(g.config, "source", "/mnt", filename, "/cache", "/socket")
	args := strings.Join(argv, " ")
	for _, required := range []string{"--vfs-cache-mode off", "--transfers 1", "--checkers 1", "--retries 1", "--low-level-retries 1"} {
		if !strings.Contains(args, required) {
			t.Fatalf("missing %q: %s", required, args)
		}
	}
	for _, forbidden := range []string{"--s3-upload-cutoff", "--s3-upload-concurrency"} {
		for _, arg := range argv {
			if arg == forbidden {
				t.Fatalf("RW argv overrides backend option %q and mutates remote identity: %s", forbidden, args)
			}
		}
	}
}

func TestSharedVolumeWriteGatewayRejectsMissingCapabilitySession(t *testing.T) {
	if _, err := attachSharedVolumeWithGateway("att_1", "vol_1", "org_1", strings.Repeat("a", 64), "sbx_1", "/data", "", "rw", sharedVolumeWriteGatewaySession{}); err == nil || !strings.Contains(err.Error(), "missing") {
		t.Fatalf("RW attachment without a gateway capability was not rejected: %v", err)
	}
}
