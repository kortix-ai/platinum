//go:build linux && integration

package main

// This is deliberately an opt-in host-agent integration test. It runs the
// pinned rclone binary through a real FUSE mount against the loopback gateway;
// ordinary unit tests must not require /dev/fuse, a privileged container, or a
// host-installed rclone.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const sharedVolumeGatewayRcloneE2EEnv = "PT_SHARED_VOLUME_GATEWAY_RCLONE_E2E"

// TestSharedVolumeWriteGatewayRcloneFuseE2E is the executable compatibility
// contract for gateway v1.  It catches the dangerous failure mode where a new
// rclone release silently goes back to PutObject, which the gateway rejects in
// order to retain durable multipart initiation identity.
//
// Run on a disposable Linux host (or privileged Docker container) with the
// pinned binary mounted at PT_SHARED_VOLUME_GATEWAY_RCLONE_PATH:
//
//	PT_SHARED_VOLUME_GATEWAY_RCLONE_E2E=1 \
//	PT_SHARED_VOLUME_GATEWAY_RCLONE_PATH=/usr/bin/rclone \
//	go test -tags=integration -run TestSharedVolumeWriteGatewayRcloneFuseE2E ./cmd/host-agent
func TestSharedVolumeWriteGatewayRcloneFuseE2E(t *testing.T) {
	if os.Getenv(sharedVolumeGatewayRcloneE2EEnv) != "1" {
		t.Skip("set PT_SHARED_VOLUME_GATEWAY_RCLONE_E2E=1 on a disposable Linux FUSE host")
	}
	rclone := os.Getenv("PT_SHARED_VOLUME_GATEWAY_RCLONE_PATH")
	if rclone == "" {
		rclone = "rclone"
	}
	binary, err := exec.LookPath(rclone)
	if err != nil {
		t.Fatalf("find pinned rclone: %v", err)
	}
	version, err := exec.Command(binary, "version").CombinedOutput()
	if err != nil {
		t.Fatalf("probe rclone version: %v: %s", err, version)
	}
	if !strings.HasPrefix(string(version), "rclone "+sharedVolumeRcloneVersion+"\n") {
		t.Fatalf("rclone version=%q, require pinned %s", strings.SplitN(string(version), "\n", 2)[0], sharedVolumeRcloneVersion)
	}
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Fatalf("real FUSE test requires /dev/fuse: %v", err)
	}
	if _, err := exec.LookPath("fusermount3"); err != nil {
		if _, legacyErr := exec.LookPath("fusermount"); legacyErr != nil {
			t.Fatalf("real FUSE test requires fusermount3 or fusermount: %v / %v", err, legacyErr)
		}
	}

	fixture := newSharedVolumeGatewayRcloneFixture(t)
	defer fixture.close()

	rwConfig := filepath.Join(t.TempDir(), "rw-rclone.conf")
	if err := writeSharedVolumeWriteGatewayRcloneConfig(rwConfig, fixture.gateway.config, fixture.gateway); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(rwConfig)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{fixture.gateway.config.Endpoint, fixture.gateway.config.AccessKey, fixture.gateway.config.SecretKey} {
		if strings.Contains(string(contents), forbidden) {
			t.Fatalf("rclone config exposed provider route/credential")
		}
	}

	rwMount := filepath.Join(t.TempDir(), "rw-mount")
	if err := os.Mkdir(rwMount, 0o700); err != nil {
		t.Fatal(err)
	}
	rw, rwLogs := startSharedVolumeGatewayRcloneFuse(t, binary, rwConfig, rwMount, false)
	rwActive := true
	defer func() {
		if rwActive {
			unmountSharedVolumeGatewayRclone(t, rw, rwMount, rwLogs)
		}
	}()

	// This separate RO mount is deliberately direct-to-provider: RO attachment
	// credentials remain host-only and do not need gateway quota admission.
	// CP lifecycle tests enforce one-RW/one-RO admission and the detach-before-
	// role-swap rule; this test proves the two real rclone/FUSE data paths work
	// together after that admission has succeeded.
	roConfig := filepath.Join(t.TempDir(), "ro-rclone.conf")
	if err := writeSharedVolumeRcloneConfig(roConfig, fixture.gateway.config); err != nil {
		t.Fatal(err)
	}
	roMount := filepath.Join(t.TempDir(), "ro-mount")
	if err := os.Mkdir(roMount, 0o700); err != nil {
		t.Fatal(err)
	}
	ro, roLogs := startSharedVolumeGatewayRcloneFuse(t, binary, roConfig, roMount, true)
	roActive := true
	defer func() {
		if roActive {
			unmountSharedVolumeGatewayRclone(t, ro, roMount, roLogs)
		}
	}()

	// This must use virtual multipart. A direct PutObject would fail here and
	// makes the test fail, proving that rclone cannot bypass the gateway's
	// durable initiation identity.
	first := []byte("writer-visible-through-real-rclone")
	if err := os.WriteFile(filepath.Join(rwMount, "writer.txt"), first, 0o600); err != nil {
		t.Fatalf("rclone FUSE write: %v\n%s", err, rwLogs.String())
	}
	got, err := os.ReadFile(filepath.Join(rwMount, "writer.txt"))
	if err != nil || !bytes.Equal(got, first) {
		t.Fatalf("rclone FUSE read=%q err=%v", got, err)
	}
	fixture.waitForObject(t, "writer.txt", first)
	got, err = os.ReadFile(filepath.Join(roMount, "writer.txt"))
	if err != nil || !bytes.Equal(got, first) {
		t.Fatalf("simultaneous RO mount read=%q err=%v\n%s", got, err, roLogs.String())
	}
	if err := os.WriteFile(filepath.Join(roMount, "ro-must-not-write.txt"), []byte("denied"), 0o600); err == nil || !errors.Is(err, syscall.EROFS) {
		t.Fatalf("RO mount mutation error=%v, want EROFS", err)
	}
	if fixture.providerDirectRclone.Load() != 0 {
		t.Fatal("rclone reached the provider with its attachment-local credential")
	}
	if fixture.gatewayRequests.Load() == 0 || fixture.providerRequests.Load() == 0 {
		t.Fatalf("expected loopback gateway/provider traffic gateway=%d provider=%d", fixture.gatewayRequests.Load(), fixture.providerRequests.Load())
	}
	// Reads remain on the data plane when accounting is unavailable. New writes
	// must fail closed through FUSE before any provider mutation is accepted.
	beforeOutageMutations := fixture.providerMutationBytes.Load()
	fixture.cpUnavailable.Store(true)
	got, err = os.ReadFile(filepath.Join(rwMount, "writer.txt"))
	if err != nil || !bytes.Equal(got, first) {
		t.Fatalf("RW read during CP outage=%q err=%v", got, err)
	}
	err = os.WriteFile(filepath.Join(rwMount, "cp-outage.txt"), []byte("must-fail-closed"), 0o600)
	fixture.cpUnavailable.Store(false)
	if err == nil || !errors.Is(err, syscall.EIO) {
		t.Fatalf("CP outage write error=%v, want deterministic EIO", err)
	}
	if after := fixture.providerMutationBytes.Load(); after != beforeOutageMutations {
		t.Fatalf("CP outage write reached provider: before=%d after=%d", beforeOutageMutations, after)
	}
	if fixture.hasObject("cp-outage.txt") {
		t.Fatal("CP outage write reached provider")
	}

	// Reject the part reservation. The proxy may hold a bounded root-only spool
	// candidate, but provider mutation bytes must remain unchanged and close
	// must report an error back through FUSE.
	beforeMutations := fixture.providerMutationBytes.Load()
	fixture.rejectGrowth.Store(true)
	err = os.WriteFile(filepath.Join(rwMount, "quota-rejected.txt"), []byte("must-not-reach-provider"), 0o600)
	if err == nil {
		t.Fatalf("quota rejection was acknowledged as a successful filesystem close\n%s", rwLogs.String())
	}
	if !errors.Is(err, syscall.EIO) {
		t.Fatalf("quota rejection error=%v, want deterministic EIO from FUSE", err)
	}
	if after := fixture.providerMutationBytes.Load(); after != beforeMutations {
		t.Fatalf("quota rejection reached provider: before=%d after=%d", beforeMutations, after)
	}
	if fixture.hasObject("quota-rejected.txt") {
		t.Fatal("quota-rejected object reached provider")
	}

	// Deletes are always admitted; afterwards the quota gate can accept a new
	// write. This is the critical over-quota escape hatch.
	if err := os.Remove(filepath.Join(rwMount, "writer.txt")); err != nil {
		t.Fatalf("rclone FUSE delete: %v\n%s", err, rwLogs.String())
	}
	fixture.waitForAbsent(t, "writer.txt")
	fixture.rejectGrowth.Store(false)
	second := []byte("space-reclaimed-after-delete")
	if err := os.WriteFile(filepath.Join(rwMount, "writer-after-delete.txt"), second, 0o600); err != nil {
		t.Fatalf("rclone FUSE write after delete: %v\n%s", err, rwLogs.String())
	}
	fixture.waitForObject(t, "writer-after-delete.txt", second)
	// Empty files must still use virtual multipart; otherwise rclone's small
	// object fast path would become an unaccounted direct PutObject bypass.
	if err := os.WriteFile(filepath.Join(rwMount, "empty.txt"), nil, 0o600); err != nil {
		t.Fatalf("rclone FUSE empty-file create: %v\n%s", err, rwLogs.String())
	}
	fixture.waitForObject(t, "empty.txt", []byte{})
	grown := bytes.Repeat([]byte("grow-"), 128)
	if err := os.WriteFile(filepath.Join(rwMount, "writer-after-delete.txt"), grown, 0o600); err != nil {
		t.Fatalf("rclone FUSE overwrite-grow: %v\n%s", err, rwLogs.String())
	}
	fixture.waitForObject(t, "writer-after-delete.txt", grown)
	shrunk := []byte("shrink")
	if err := os.WriteFile(filepath.Join(rwMount, "writer-after-delete.txt"), shrunk, 0o600); err != nil {
		t.Fatalf("rclone FUSE overwrite-shrink: %v\n%s", err, rwLogs.String())
	}
	fixture.waitForObject(t, "writer-after-delete.txt", shrunk)
	renameTraceStart := fixture.mutationTraceStart()
	if err := os.Rename(filepath.Join(rwMount, "writer-after-delete.txt"), filepath.Join(rwMount, "renamed.txt")); err != nil {
		t.Fatalf("rclone FUSE rename: %v\n%s", err, rwLogs.String())
	}
	fixture.waitForObject(t, "renamed.txt", shrunk)
	fixture.waitForAbsent(t, "writer-after-delete.txt")
	t.Logf("rclone FUSE rename provider sequence: %s", fixture.mutationTraceSince(renameTraceStart))
	copyBeforeCLI := fixture.providerCopyCalls.Load()
	copyTraceStart := fixture.mutationTraceStart()
	copyOutput, copyErr := exec.Command(binary, "--config", rwConfig, "copyto",
		"platinum-volume:volumes/isolated/orgs/org_1/volumes/vol_1/data/renamed.txt",
		"platinum-volume:volumes/isolated/orgs/org_1/volumes/vol_1/data/copied.txt",
		"--transfers", "1", "--checkers", "1").CombinedOutput()
	if copyErr != nil {
		t.Fatalf("rclone remote copy through gateway: %v\n%s", copyErr, copyOutput)
	}
	fixture.waitForObject(t, "copied.txt", shrunk)
	if fixture.providerCopyCalls.Load() > copyBeforeCLI {
		t.Logf("rclone remote copy issued CopyObject: %s", fixture.mutationTraceSince(copyTraceStart))
	} else {
		t.Logf("rclone remote copy used a safe non-CopyObject sequence: %s", fixture.mutationTraceSince(copyTraceStart))
	}

	// Detach both frontends, then recreate them with the roles reversed. The
	// second writer has a distinct attachment-scoped local credential and spool;
	// it cannot reuse the first gateway's credentials after role transition.
	unmountSharedVolumeGatewayRclone(t, rw, rwMount, rwLogs)
	rwActive = false
	unmountSharedVolumeGatewayRclone(t, ro, roMount, roLogs)
	roActive = false
	fixture.stopGateway(fixture.gateway)
	secondGateway := fixture.startGateway("att_rclone_former_ro", "local-rclone-access-2", "local-rclone-secret-2")
	secondRWConfig := filepath.Join(t.TempDir(), "rw-swapped-rclone.conf")
	if err := writeSharedVolumeWriteGatewayRcloneConfig(secondRWConfig, secondGateway.config, secondGateway); err != nil {
		t.Fatal(err)
	}
	secondRWMount := filepath.Join(t.TempDir(), "rw-swapped-mount")
	if err := os.Mkdir(secondRWMount, 0o700); err != nil {
		t.Fatal(err)
	}
	secondRW, secondRWLogs := startSharedVolumeGatewayRcloneFuse(t, binary, secondRWConfig, secondRWMount, false)
	defer unmountSharedVolumeGatewayRclone(t, secondRW, secondRWMount, secondRWLogs)
	formerRWConfig := filepath.Join(t.TempDir(), "ro-swapped-rclone.conf")
	if err := writeSharedVolumeRcloneConfig(formerRWConfig, secondGateway.config); err != nil {
		t.Fatal(err)
	}
	formerRWMount := filepath.Join(t.TempDir(), "ro-swapped-mount")
	if err := os.Mkdir(formerRWMount, 0o700); err != nil {
		t.Fatal(err)
	}
	formerRW, formerRWLogs := startSharedVolumeGatewayRcloneFuse(t, binary, formerRWConfig, formerRWMount, true)
	defer unmountSharedVolumeGatewayRclone(t, formerRW, formerRWMount, formerRWLogs)
	reverse := []byte("former-reader-is-now-writer")
	if err := os.WriteFile(filepath.Join(secondRWMount, "role-swapped.txt"), reverse, 0o600); err != nil {
		t.Fatalf("swapped RW write: %v\n%s", err, secondRWLogs.String())
	}
	fixture.waitForObject(t, "role-swapped.txt", reverse)
	got, err = os.ReadFile(filepath.Join(formerRWMount, "role-swapped.txt"))
	if err != nil || !bytes.Equal(got, reverse) {
		t.Fatalf("former RW / new RO read=%q err=%v\n%s", got, err, formerRWLogs.String())
	}
}

type sharedVolumeGatewayRcloneFixture struct {
	t                     *testing.T
	gateway               *sharedVolumeWriteGateway
	provider              *httptest.Server
	cp                    *httptest.Server
	oldCPURL              string
	oldHostID             string
	objectsMu             sync.Mutex
	objects               map[string][]byte
	metadata              map[string]http.Header
	opMu                  sync.Mutex
	ops                   map[string]sharedVolumeGatewayReserveResponse
	next                  int
	rejectGrowth          atomic.Bool
	cpUnavailable         atomic.Bool
	gatewayRequests       atomic.Int64
	providerRequests      atomic.Int64
	providerMutationBytes atomic.Int64
	providerDirectRclone  atomic.Int64
	providerCopyCalls     atomic.Int64
	mutationLog           []string
}

func newSharedVolumeGatewayRcloneFixture(t *testing.T) *sharedVolumeGatewayRcloneFixture {
	t.Helper()
	f := &sharedVolumeGatewayRcloneFixture{t: t, objects: map[string][]byte{}, metadata: map[string]http.Header{}, ops: map[string]sharedVolumeGatewayReserveResponse{}}
	f.provider = httptest.NewServer(http.HandlerFunc(f.providerHandler))
	f.cp = httptest.NewServer(http.HandlerFunc(f.cpHandler))
	f.oldCPURL, f.oldHostID = cpURL, hostID
	cpURL, hostID = f.cp.URL, "host_rclone_e2e"
	f.startGateway("att_rclone", "local-rclone-access", "local-rclone-secret")
	return f
}

func (f *sharedVolumeGatewayRcloneFixture) startGateway(attachmentID, accessKey, secretKey string) *sharedVolumeWriteGateway {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		f.t.Fatal(err)
	}
	g := &sharedVolumeWriteGateway{
		state:    sharedVolumeWriteGatewayState{SessionID: "cap_" + attachmentID, CapabilityID: "cap_" + attachmentID, Generation: "generation_" + attachmentID, CapabilityFingerprint: strings.Repeat("a", 64), AccessKey: accessKey, SecretKey: secretKey, Address: listener.Addr().String(), SpoolDir: filepath.Join(f.t.TempDir(), "spool")},
		config:   sharedVolumeConfig{Endpoint: f.provider.URL, Region: "us-east-1", Bucket: "volumes", Prefix: "isolated", AccessKey: "provider-access-only", SecretKey: "provider-secret-only"},
		attach:   sharedVolumeGatewayAttachment{OrgID: "org_1", VolumeID: "vol_1", AttachmentID: attachmentID, SandboxID: "sbx_rclone"},
		listener: listener, client: &http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{Proxy: nil, DisableCompression: true}}, inflight: make(chan struct{}, 2),
	}
	g.server = &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.gatewayRequests.Add(1)
		g.serveHTTP(w, r)
	}), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 32 << 10}
	f.gateway = g
	go func() { _ = g.server.Serve(listener) }()
	return g
}

func (f *sharedVolumeGatewayRcloneFixture) stopGateway(g *sharedVolumeWriteGateway) {
	if g == nil || g.server == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	_ = g.server.Shutdown(ctx)
	cancel()
}

func (f *sharedVolumeGatewayRcloneFixture) close() {
	f.stopGateway(f.gateway)
	if f.cp != nil {
		f.cp.Close()
	}
	if f.provider != nil {
		f.provider.Close()
	}
	cpURL, hostID = f.oldCPURL, f.oldHostID
}

func (f *sharedVolumeGatewayRcloneFixture) cpHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if f.cpUnavailable.Load() {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, "control plane unavailable")
		return
	}
	if strings.HasSuffix(r.URL.Path, "/recover") {
		_, _ = io.WriteString(w, `{"operations":[]}`)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/commit") || strings.HasSuffix(r.URL.Path, "/abort") || strings.HasSuffix(r.URL.Path, "/close") {
		w.WriteHeader(http.StatusOK)
		return
	}
	if !strings.HasSuffix(r.URL.Path, "/reserve") {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	var body struct {
		Kind             string `json:"kind"`
		SpoolID          string `json:"spoolId"`
		ProviderInflight bool   `json:"providerInflight"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Kind == "" || body.SpoolID == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if f.rejectGrowth.Load() && body.Kind == "multipart_upload_part" {
		w.WriteHeader(http.StatusInsufficientStorage)
		_, _ = io.WriteString(w, "quota exhausted")
		return
	}
	f.opMu.Lock()
	response, ok := f.ops[body.SpoolID]
	if !ok {
		f.next++
		response = sharedVolumeGatewayReserveResponse{OperationID: fmt.Sprintf("op-%d", f.next), ReservationID: fmt.Sprintf("reservation-%d", f.next), State: "reserved"}
		if body.Kind == "multipart_create" {
			response.VirtualUploadID = fmt.Sprintf("upload-%d", f.next)
		}
		f.ops[body.SpoolID] = response
	}
	if body.ProviderInflight {
		response.State = "provider_inflight"
	}
	f.opMu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(response)
}

func (f *sharedVolumeGatewayRcloneFixture) providerHandler(w http.ResponseWriter, r *http.Request) {
	f.providerRequests.Add(1)
	if strings.Contains(r.Header.Get("Authorization"), "local-rclone-access") {
		f.providerDirectRclone.Add(1)
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if !strings.Contains(r.Header.Get("Authorization"), "provider-access-only") {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	bucket, key, ok := rcloneE2EProviderTarget(r.URL)
	if !ok || bucket != "volumes" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	f.objectsMu.Lock()
	defer f.objectsMu.Unlock()
	switch r.Method {
	case http.MethodHead:
		value, exists := f.objects[key]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		for name, values := range f.metadata[key] {
			for _, value := range values {
				w.Header().Add(name, value)
			}
		}
		w.Header().Set("Content-Length", strconvI64(int64(len(value))))
		w.Header().Set("ETag", rcloneE2EETag(value))
		w.WriteHeader(http.StatusOK)
	case http.MethodGet:
		if key == "" {
			f.writeList(w, r.URL.Query().Get("prefix"))
			return
		}
		value, exists := f.objects[key]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		for name, values := range f.metadata[key] {
			for _, headerValue := range values {
				w.Header().Add(name, headerValue)
			}
		}
		w.Header().Set("Content-Length", strconvI64(int64(len(value))))
		w.Header().Set("ETag", rcloneE2EETag(value))
		_, _ = w.Write(value)
	case http.MethodPut:
		if source := r.Header.Get("X-Amz-Copy-Source"); source != "" {
			_, sourceKey, sourceOK := rcloneE2ECopySource(source)
			value, exists := f.objects[sourceKey]
			if !sourceOK || !exists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			f.objects[key] = append([]byte(nil), value...)
			f.metadata[key] = r.Header.Clone()
			f.providerCopyCalls.Add(1)
			f.mutationLog = append(f.mutationLog, "COPY "+sourceKey+" -> "+key)
			f.providerMutationBytes.Add(int64(len(value)))
			w.Header().Set("Content-Type", "application/xml")
			_, _ = io.WriteString(w, "<CopyObjectResult><ETag>"+rcloneE2EETag(value)+"</ETag></CopyObjectResult>")
			return
		}
		value, err := io.ReadAll(io.LimitReader(r.Body, sharedVolumeGatewaySpoolMaxBytes+1))
		if err != nil || int64(len(value)) > sharedVolumeGatewaySpoolMaxBytes {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f.objects[key] = value
		f.metadata[key] = r.Header.Clone()
		f.mutationLog = append(f.mutationLog, "PUT "+key)
		f.providerMutationBytes.Add(int64(len(value)))
		w.Header().Set("ETag", rcloneE2EETag(value))
		w.WriteHeader(http.StatusOK)
	case http.MethodDelete:
		delete(f.objects, key)
		delete(f.metadata, key)
		f.mutationLog = append(f.mutationLog, "DELETE "+key)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (f *sharedVolumeGatewayRcloneFixture) writeList(w http.ResponseWriter, prefix string) {
	keys := make([]string, 0)
	for key := range f.objects {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	type contents struct {
		Key  string `xml:"Key"`
		Size int    `xml:"Size"`
		ETag string `xml:"ETag"`
	}
	out := struct {
		XMLName     xml.Name   `xml:"ListBucketResult"`
		Xmlns       string     `xml:"xmlns,attr"`
		Name        string     `xml:"Name"`
		Prefix      string     `xml:"Prefix"`
		KeyCount    int        `xml:"KeyCount"`
		MaxKeys     int        `xml:"MaxKeys"`
		IsTruncated bool       `xml:"IsTruncated"`
		Contents    []contents `xml:"Contents"`
	}{Xmlns: "http://s3.amazonaws.com/doc/2006-03-01/", Name: "volumes", Prefix: prefix, KeyCount: len(keys), MaxKeys: 1000}
	for _, key := range keys {
		value := f.objects[key]
		out.Contents = append(out.Contents, contents{Key: key, Size: len(value), ETag: rcloneE2EETag(value)})
	}
	w.Header().Set("Content-Type", "application/xml")
	_ = xml.NewEncoder(w).Encode(out)
}

func (f *sharedVolumeGatewayRcloneFixture) hasObject(name string) bool {
	f.objectsMu.Lock()
	defer f.objectsMu.Unlock()
	_, ok := f.objects["isolated/orgs/org_1/volumes/vol_1/data/"+name]
	return ok
}

func (f *sharedVolumeGatewayRcloneFixture) waitForObject(t *testing.T, name string, expected []byte) {
	t.Helper()
	key := "isolated/orgs/org_1/volumes/vol_1/data/" + name
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		f.objectsMu.Lock()
		got, ok := f.objects[key]
		f.objectsMu.Unlock()
		if ok && bytes.Equal(got, expected) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("provider never received %s", name)
}

func (f *sharedVolumeGatewayRcloneFixture) waitForAbsent(t *testing.T, name string) {
	t.Helper()
	key := "isolated/orgs/org_1/volumes/vol_1/data/" + name
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		f.objectsMu.Lock()
		_, ok := f.objects[key]
		f.objectsMu.Unlock()
		if !ok {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("provider still has %s", name)
}

func (f *sharedVolumeGatewayRcloneFixture) mutationTraceStart() int {
	f.objectsMu.Lock()
	defer f.objectsMu.Unlock()
	return len(f.mutationLog)
}

func (f *sharedVolumeGatewayRcloneFixture) mutationTraceSince(start int) string {
	f.objectsMu.Lock()
	defer f.objectsMu.Unlock()
	if start < 0 || start > len(f.mutationLog) {
		start = 0
	}
	return strings.Join(f.mutationLog[start:], "; ")
}

func rcloneE2EProviderTarget(u *url.URL) (string, string, bool) {
	parts := strings.Split(strings.TrimPrefix(u.EscapedPath(), "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		return "", "", false
	}
	bucket, err := url.PathUnescape(parts[0])
	if err != nil {
		return "", "", false
	}
	if len(parts) == 1 {
		return bucket, "", true
	}
	key, err := url.PathUnescape(strings.Join(parts[1:], "/"))
	return bucket, key, err == nil
}

func rcloneE2ECopySource(value string) (string, string, bool) {
	u, err := url.Parse(value)
	if err != nil {
		return "", "", false
	}
	return rcloneE2EProviderTarget(u)
}

func rcloneE2EETag(value []byte) string {
	sum := sha256.Sum256(value)
	return `"` + hex.EncodeToString(sum[:]) + `"`
}
func strconvI64(value int64) string { return fmt.Sprintf("%d", value) }

func startSharedVolumeGatewayRcloneFuse(t *testing.T, binary, config, mount string, readOnly bool) (*exec.Cmd, *bytes.Buffer) {
	t.Helper()
	args := []string{"--config", config, "mount", "platinum-volume:volumes/isolated/orgs/org_1/volumes/vol_1/data", mount,
		"--vfs-cache-mode", "off", "--vfs-write-back", "0s", "--transfers", "1", "--checkers", "1",
		"--multi-thread-streams", "0", "--retries", "1", "--low-level-retries", "1", "--dir-cache-time", "0", "--poll-interval", "0", "--umask", "077"}
	if readOnly {
		args = append(args, "--read-only")
	}
	cmd := exec.Command(binary, args...)
	logs := &bytes.Buffer{}
	cmd.Stdout, cmd.Stderr = logs, logs
	if err := cmd.Start(); err != nil {
		t.Fatalf("start rclone FUSE: %v", err)
	}
	if err := waitForSharedVolumeGatewayFuseMount(mount, 12*time.Second); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("rclone FUSE mount never became ready: %v\n%s", err, logs.String())
	}
	return cmd, logs
}

func waitForSharedVolumeGatewayFuseMount(target string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		contents, err := os.ReadFile("/proc/self/mountinfo")
		if err == nil && strings.Contains(string(contents), " "+target+" ") {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("mount %s did not appear in /proc/self/mountinfo", target)
}

func unmountSharedVolumeGatewayRclone(t *testing.T, cmd *exec.Cmd, mount string, logs *bytes.Buffer) {
	t.Helper()
	if binary, err := exec.LookPath("fusermount3"); err == nil {
		_ = exec.Command(binary, "-u", mount).Run()
	} else if binary, err := exec.LookPath("fusermount"); err == nil {
		_ = exec.Command(binary, "-u", mount).Run()
	}
	if cmd.Process != nil {
		_ = cmd.Process.Signal(os.Interrupt)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-done:
	case <-time.After(8 * time.Second):
		_ = cmd.Process.Kill()
		<-done
		t.Errorf("rclone did not exit after unmount\n%s", logs.String())
	}
}
