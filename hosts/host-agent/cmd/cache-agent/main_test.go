package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

func TestReadTokenFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(path, []byte("secret-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := readTokenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != "secret-token" {
		t.Fatalf("token = %q", got)
	}
}

func TestNotifySystemdWritesReadinessDatagram(t *testing.T) {
	path := filepath.Join(os.TempDir(), fmt.Sprintf("pt-cache-notify-%d.sock", os.Getpid()))
	_ = os.Remove(path)
	t.Cleanup(func() { _ = os.Remove(path) })
	addr := &net.UnixAddr{Name: path, Net: "unixgram"}
	listener, err := net.ListenUnixgram("unixgram", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	t.Setenv("NOTIFY_SOCKET", path)
	if err := notifySystemd("READY=1\nSTATUS=Regional cache ready"); err != nil {
		t.Fatal(err)
	}
	if err := listener.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 256)
	n, _, err := listener.ReadFromUnix(buf)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(buf[:n]); got != "READY=1\nSTATUS=Regional cache ready" {
		t.Fatalf("notification = %q", got)
	}
}

func TestControlPlaneRunPreservesLastGoodKeyringDuringTransientFailure(t *testing.T) {
	store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
	var calls atomic.Int64
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			_, _ = w.Write([]byte(testHeartbeatKeyring(true, "active-1", public, nil)))
			return
		}
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer cp.Close()
	base, _ := url.Parse(cp.URL)
	control := &controlPlaneConfig{
		base: base, nodeID: "cache_12345678", key: "node-key", client: cp.Client(), grantKeyringFile: keyringFile, now: time.Now,
		interval: 5 * time.Millisecond, failClosedAfter: time.Hour,
	}
	cacheServer.SetServeData(false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go control.run(ctx, cacheServer, store)

	deadline := time.Now().Add(time.Second)
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if calls.Load() < 2 {
		t.Fatal("transient heartbeat was not attempted")
	}
	rr := httptest.NewRecorder()
	cacheServer.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("transient heartbeat discarded last-known-good serve decision: status=%d", rr.Code)
	}
	keys, active, err := regionalcache.DecodeGrantPublicKeyRing(strings.TrimSuffix(mustReadFile(t, keyringFile), "\n"))
	if err != nil || active != "active-1" || len(keys) != 1 {
		t.Fatalf("transient heartbeat replaced last-known-good keyring: active=%q keys=%v err=%v", active, keys, err)
	}
}

func TestControlPlaneRunImmediatelyFailsClosedWhenNodeCredentialIsRejected(t *testing.T) {
	for _, rejectedStatus := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		t.Run(http.StatusText(rejectedStatus), func(t *testing.T) {
			store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
			var calls atomic.Int64
			cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if calls.Add(1) == 1 {
					_, _ = w.Write([]byte(testHeartbeatKeyring(true, "active-1", public, nil)))
					return
				}
				http.Error(w, "node credential rejected", rejectedStatus)
			}))
			defer cp.Close()
			base, _ := url.Parse(cp.URL)
			control := &controlPlaneConfig{
				base: base, nodeID: "cache_12345678", key: "revoked-node-key", client: cp.Client(),
				grantKeyringFile: keyringFile, now: time.Now, interval: 5 * time.Millisecond,
				// Prove authorization rejection does not wait for the ordinary
				// transient-outage grace period.
				failClosedAfter: time.Hour,
			}
			cacheServer.SetServeData(false)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go control.run(ctx, cacheServer, store)

			status := func() int {
				rr := httptest.NewRecorder()
				cacheServer.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/readyz", nil))
				return rr.Code
			}
			deadline := time.Now().Add(time.Second)
			for calls.Load() < 2 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			for status() != http.StatusServiceUnavailable && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if calls.Load() < 2 || status() != http.StatusServiceUnavailable {
				t.Fatalf("status=%d calls=%d; credential rejection retained serving", status(), calls.Load())
			}
			if got := mustReadFile(t, keyringFile); got != testPersistedKeyring("active-1", public, nil) {
				t.Fatal("credential rejection corrupted the last-known-good public keyring")
			}
		})
	}
}

func mustReadFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestValidateControlPlaneURL(t *testing.T) {
	for _, valid := range []string{"https://api.example.test", "https://api.example.test:8443", "http://127.0.0.1:3000"} {
		if _, err := validateControlPlaneURL(valid); err != nil {
			t.Fatalf("valid URL %q: %v", valid, err)
		}
	}
	for _, invalid := range []string{"http://localhost:3000", "http://example.test", "http://10.0.0.5", "https://user:pass@example.test", "https://example.test/path", "https://example.test?x=1", "file:///tmp/cp"} {
		if _, err := validateControlPlaneURL(invalid); err == nil {
			t.Fatalf("invalid URL %q accepted", invalid)
		}
	}
}

func TestControlPlaneHTTPClientPinsCustomCAAndRejectsRedirects(t *testing.T) {
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()

	caPath := filepath.Join(t.TempDir(), "control-plane-ca.pem")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	if err := os.WriteFile(caPath, certPEM, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_CACHE_CONTROL_PLANE_CA_FILE", caPath)
	t.Setenv("PT_CACHE_CONTROL_PLANE_CLIENT_CERT_FILE", "")
	t.Setenv("PT_CACHE_CONTROL_PLANE_CLIENT_KEY_FILE", "")

	client, err := controlPlaneHTTPClient()
	if err != nil {
		t.Fatal(err)
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok || transport.TLSClientConfig == nil || transport.TLSClientConfig.RootCAs == nil {
		t.Fatal("custom CA was not installed on the control-plane transport")
	}
	if got := len(transport.TLSClientConfig.RootCAs.Subjects()); got != 1 {
		t.Fatalf("custom CA pool has %d subjects, want exactly the pinned certificate", got)
	}
	if client.CheckRedirect == nil {
		t.Fatal("control-plane client must reject redirects")
	}
	if err := client.CheckRedirect(&http.Request{}, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("redirect error = %v, want http.ErrUseLastResponse", err)
	}
}

func TestLoopbackListenerRequiresAnIPLiteral(t *testing.T) {
	for _, valid := range []string{"127.0.0.1:8082", "[::1]:8082"} {
		if !isLoopbackListen(valid) {
			t.Fatalf("literal loopback listener %q rejected", valid)
		}
	}
	for _, invalid := range []string{"localhost:8082", "0.0.0.0:8082", "10.0.0.8:8082"} {
		if isLoopbackListen(invalid) {
			t.Fatalf("non-literal/non-loopback listener %q accepted", invalid)
		}
	}
}

// The synthetic filesystem every store in this package is built against. The
// store's free-space floor, its inode floor and its startup index clamp all
// read the filesystem, so a store left to measure the real one answers
// differently depending on how full the developer's disk is — which is how a
// suite with nothing to do with disk pressure ends up red on a laptop.
const (
	syntheticDisk   = int64(1) << 40
	syntheticInodes = int64(1) << 30
)

func testControlStoreAndServer(t *testing.T) (*regionalcache.Store, *regionalcache.Server, string, ed25519.PublicKey) {
	t.Helper()
	store, err := regionalcache.NewStore(regionalcache.StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: 0.8, LowWatermark: 0.5,
		DiskAvailableBytes: func(string) (int64, error) { return syntheticDisk, nil },
		DiskTotalBytes:     func(string) (int64, error) { return syntheticDisk, nil },
		// And its inode table, for the same reason: the startup index clamp
		// and the inode floor both read it, so leaving it to the real
		// filesystem makes these tests depend on the developer's disk.
		DiskInodes: func(string) (int64, int64, error) { return syntheticInodes, syntheticInodes, nil },
	}, func(context.Context, string, []byte) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	public, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := regionalcache.NewGrantVerifier(map[string][]byte{"active-1": public}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	server, err := regionalcache.NewServer(regionalcache.ServerConfig{Store: store, GrantVerifier: verifier, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 1})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "grant-public-keys.json")
	if err := os.WriteFile(path, []byte(testPersistedKeyring("active-1", public, nil)), 0o600); err != nil {
		t.Fatal(err)
	}
	return store, server, path, public
}

func testGrantPublicKeys(activeKid string, active ed25519.PublicKey, previous map[string]ed25519.PublicKey) []regionalcache.GrantPublicKey {
	keys := []regionalcache.GrantPublicKey{{KeyID: activeKid, PublicKey: base64.RawURLEncoding.EncodeToString(active)}}
	for kid, key := range previous {
		keys = append(keys, regionalcache.GrantPublicKey{KeyID: kid, PublicKey: base64.RawURLEncoding.EncodeToString(key)})
	}
	return keys
}

func testPersistedKeyring(activeKid string, active ed25519.PublicKey, previous map[string]ed25519.PublicKey) string {
	ring, _ := json.Marshal(regionalcache.GrantPublicKeyRing{
		ActiveKeyID: activeKid,
		Keys:        testGrantPublicKeys(activeKid, active, previous),
	})
	return string(ring) + "\n"
}

func testHeartbeatKeyring(allow bool, activeKid string, active ed25519.PublicKey, previous map[string]ed25519.PublicKey) string {
	ring, _ := json.Marshal(map[string]any{
		"serve_data": allow,
		"grant_keyring": map[string]any{
			"purpose":    regionalcache.CacheGrantPurpose,
			"active_kid": activeKid,
			"keys":       testGrantPublicKeys(activeKid, active, previous),
		},
	})
	return string(ring)
}

func TestControlPlaneHeartbeatUsesNodeKeyAndReturnsServeDecision(t *testing.T) {
	store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
	var gotBody map[string]any
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/cache-nodes/cache_12345678/heartbeat" {
			t.Fatalf("request=%s %s", r.Method, r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer node-heartbeat-key" {
			t.Fatalf("authorization=%q", got)
		}
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(testHeartbeatKeyring(true, "active-1", public, nil)))
	}))
	defer cp.Close()
	base, _ := url.Parse(cp.URL)
	control := &controlPlaneConfig{base: base, nodeID: "cache_12345678", key: "node-heartbeat-key", client: cp.Client(), grantKeyringFile: keyringFile, now: time.Now}
	allow, err := control.heartbeat(context.Background(), cacheServer, store)
	if err != nil || !allow {
		t.Fatalf("allow=%t err=%v", allow, err)
	}
	for _, key := range []string{
		"used_bytes", "object_count", "hit_count", "miss_count", "eviction_count", "error_count",
		"filesystem_available_bytes", "physical_reserved_bytes", "disk_healthy", "agent_version",
		// Write-path counters. Without these the control plane could only ever
		// show hits, misses, and errors, so a node dropping a fifth of its
		// writes looked healthy from the admin UI.
		"rejected_count", "put_rejected_slots_count", "put_rejected_verify_count",
		"put_rejected_capacity_count", "client_abort_count",
		// The inode dimension and the free-space floor. Without these the
		// control plane can approve a byte budget the store will never spend,
		// and cannot see a node about to run out of inodes at all.
		"filesystem_free_inodes", "filesystem_total_inodes", "min_free_bytes",
		"put_rejected_floor_count", "index_limited_by",
		"startup_scan_seconds", "serve_refusal",
	} {
		if _, ok := gotBody[key]; !ok {
			t.Fatalf("heartbeat omitted %s: %+v", key, gotBody)
		}
	}
	encoded, _ := json.Marshal(gotBody)
	if strings.Contains(string(encoded), "node-heartbeat-key") {
		t.Fatal("heartbeat body exposed control key")
	}
}

func TestControlPlaneRunFailsClosedAfterHeartbeatStaleness(t *testing.T) {
	store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
	var calls atomic.Int64
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			_, _ = w.Write([]byte(testHeartbeatKeyring(true, "active-1", public, nil)))
			return
		}
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer cp.Close()
	base, _ := url.Parse(cp.URL)
	control := &controlPlaneConfig{
		base: base, nodeID: "cache_12345678", key: "node-key", client: cp.Client(), grantKeyringFile: keyringFile, now: time.Now,
		interval: 5 * time.Millisecond, failClosedAfter: 20 * time.Millisecond,
	}
	cacheServer.SetServeData(false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go control.run(ctx, cacheServer, store)

	status := func() int {
		rr := httptest.NewRecorder()
		cacheServer.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		return rr.Code
	}
	deadline := time.Now().Add(time.Second)
	for status() != http.StatusOK && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if status() != http.StatusOK {
		t.Fatal("successful heartbeat did not enable data")
	}
	for status() != http.StatusServiceUnavailable && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if status() != http.StatusServiceUnavailable {
		t.Fatal("stale heartbeat did not fail closed")
	}
}

func signControlGrant(t *testing.T, kid string, private ed25519.PrivateKey) string {
	t.Helper()
	now := time.Now()
	payload, err := json.Marshal(regionalcache.GrantPayload{
		Version: 1,
		Purpose: regionalcache.CacheGrantPurpose,
		HostID:  "host_rotation",
		Region:  "fr-par",
		Issued:  now.Unix(),
		Expires: now.Add(45 * time.Second).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	sig := ed25519.Sign(private, []byte(regionalcache.CacheGrantPurpose+"\x00"+kid+"\x00"+encoded))
	return "v1." + kid + "." + encoded + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func signedPutStatus(server *regionalcache.Server, token string, body []byte) int {
	sum := sha256.Sum256(body)
	req := httptest.NewRequest(http.MethodPut, "/v1/chunks/"+fmt.Sprintf("%x", sum[:]), strings.NewReader(string(body)))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Platinum-Host-ID", "host_rotation")
	req.Header.Set("Content-Type", "application/octet-stream")
	rr := httptest.NewRecorder()
	server.Handler().ServeHTTP(rr, req)
	return rr.Code
}

func TestControlPlaneHeartbeatAdoptsRotationOverlapAndPersistsPublicKeys(t *testing.T) {
	oldPublic, oldPrivate, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	newPublic, newPrivate, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	store, err := regionalcache.NewStore(regionalcache.StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: 0.8, LowWatermark: 0.5,
		// Same synthetic filesystem as testControlStoreAndServer, for the same
		// reason: the store's free-space floor otherwise makes this test
		// depend on how full the machine running it is.
		DiskAvailableBytes: func(string) (int64, error) { return int64(1) << 40, nil },
		DiskTotalBytes:     func(string) (int64, error) { return int64(1) << 40, nil },
		DiskInodes:         func(string) (int64, int64, error) { return syntheticInodes, syntheticInodes, nil },
	}, func(context.Context, string, []byte) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := regionalcache.NewGrantVerifier(map[string][]byte{"old-1": oldPublic}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	cacheServer, err := regionalcache.NewServer(regionalcache.ServerConfig{Store: store, GrantVerifier: verifier, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 1})
	if err != nil {
		t.Fatal(err)
	}
	keyringFile := filepath.Join(t.TempDir(), "grant-public-keys.json")
	oldRing, _ := json.Marshal(regionalcache.GrantPublicKeyRing{ActiveKeyID: "old-1", Keys: []regionalcache.GrantPublicKey{{KeyID: "old-1", PublicKey: base64.RawURLEncoding.EncodeToString(oldPublic)}}})
	if err := os.WriteFile(keyringFile, append(oldRing, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testHeartbeatKeyring(true, "new-2", newPublic, map[string]ed25519.PublicKey{"old-1": oldPublic})))
	}))
	defer cp.Close()
	base, _ := url.Parse(cp.URL)
	control := &controlPlaneConfig{base: base, nodeID: "cache_12345678", key: "node-key", client: cp.Client(), grantKeyringFile: keyringFile, now: time.Now}
	allow, err := control.heartbeat(context.Background(), cacheServer, store)
	if err != nil || !allow {
		t.Fatalf("allow=%t err=%v", allow, err)
	}

	for i, token := range []string{signControlGrant(t, "old-1", oldPrivate), signControlGrant(t, "new-2", newPrivate)} {
		if status := signedPutStatus(cacheServer, token, []byte(fmt.Sprintf("rotation-%d", i))); status != http.StatusCreated {
			t.Fatalf("rotation token %d status=%d", i, status)
		}
	}
	persisted, err := os.ReadFile(keyringFile)
	if err != nil {
		t.Fatal(err)
	}
	keys, active, err := regionalcache.DecodeGrantPublicKeyRing(strings.TrimSuffix(string(persisted), "\n"))
	if err != nil || active != "new-2" || len(keys) != 2 {
		t.Fatalf("active=%q keys=%v err=%v", active, keys, err)
	}
	if strings.Contains(string(persisted), base64.RawURLEncoding.EncodeToString(newPrivate.Seed())) {
		t.Fatal("persisted keyring exposed private signing seed")
	}
}

func TestControlPlaneRunRejectsMalformedAuthenticatedRotationAndKeepsLastGood(t *testing.T) {
	store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
	var calls atomic.Int64
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			_, _ = w.Write([]byte(testHeartbeatKeyring(true, "active-1", public, nil)))
			return
		}
		_, _ = w.Write([]byte(`{"serve_data":true,"grant_keyring":{"purpose":"platinum.regional-cache.data.v1","active_kid":"broken","keys":[]}}`))
	}))
	defer cp.Close()
	base, _ := url.Parse(cp.URL)
	control := &controlPlaneConfig{
		base: base, nodeID: "cache_12345678", key: "node-key", client: cp.Client(), grantKeyringFile: keyringFile, now: time.Now,
		interval: 5 * time.Millisecond, failClosedAfter: time.Hour,
	}
	cacheServer.SetServeData(false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go control.run(ctx, cacheServer, store)
	status := func() int {
		rr := httptest.NewRecorder()
		cacheServer.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		return rr.Code
	}
	deadline := time.Now().Add(time.Second)
	for calls.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	for status() != http.StatusServiceUnavailable && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if status() != http.StatusServiceUnavailable {
		t.Fatal("malformed authenticated keyring did not fail closed immediately")
	}
	persisted, err := os.ReadFile(keyringFile)
	if err != nil {
		t.Fatal(err)
	}
	keys, active, err := regionalcache.DecodeGrantPublicKeyRing(strings.TrimSuffix(string(persisted), "\n"))
	if err != nil || active != "active-1" || len(keys) != 1 {
		t.Fatalf("last-known-good keyring was not preserved: active=%q keys=%v err=%v", active, keys, err)
	}
}

func TestGrantVerifierFromPinnedFile(t *testing.T) {
	public, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "grant-public-keys.json")
	if err := os.WriteFile(path, []byte(testPersistedKeyring("active-1", public, nil)), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_CACHE_GRANT_PUBLIC_KEYRING_FILE", path)
	t.Setenv("PT_CACHE_REGION", "fr-par")
	if _, err := grantVerifierFromEnv(); err != nil {
		t.Fatal(err)
	}
}

func TestGrantVerifierAcceptsPrettyPrintedKeyring(t *testing.T) {
	public, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err := json.Unmarshal([]byte(testPersistedKeyring("active-1", public, nil)), &decoded); err != nil {
		t.Fatal(err)
	}
	pretty, err := json.MarshalIndent(decoded, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "grant-public-keys.json")
	if err := os.WriteFile(path, append(pretty, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_CACHE_GRANT_PUBLIC_KEYRING_FILE", path)
	t.Setenv("PT_CACHE_REGION", "fr-par")
	if _, err := grantVerifierFromEnv(); err != nil {
		t.Fatalf("pretty-printed keyring was rejected: %v", err)
	}
}

func TestReadTokenFileRejectsUnsafeFiles(t *testing.T) {
	dir := t.TempDir()
	t.Run("world_readable", func(t *testing.T) {
		path := filepath.Join(dir, "world-readable")
		if err := os.WriteFile(path, []byte("token"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Chmod, not WriteFile's mode: a 077 umask would make the file private.
		if err := os.Chmod(path, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("unsafe token permissions accepted")
		}
	})
	t.Run("empty", func(t *testing.T) {
		path := filepath.Join(dir, "empty")
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("empty token accepted")
		}
	})
	t.Run("oversized", func(t *testing.T) {
		path := filepath.Join(dir, "oversized")
		if err := os.WriteFile(path, []byte(strings.Repeat("x", 4097)), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("oversized token accepted")
		}
	})
}

func TestMaxIndexEntriesEnvironmentBoundary(t *testing.T) {
	t.Setenv("PT_CACHE_MAX_INDEX_ENTRIES", strconv.Itoa(regionalcache.FileStoreV1MaxIndexEntries))
	got, err := intEnv("PT_CACHE_MAX_INDEX_ENTRIES", defaultMaxIndex)
	if err != nil || got != regionalcache.FileStoreV1MaxIndexEntries {
		t.Fatalf("maximum index entries = %d err=%v", got, err)
	}

	// Parsing succeeds because this helper is generic; Store is the authoritative
	// bound and rejects the value before creating or scanning the cache root.
	t.Setenv("PT_CACHE_MAX_INDEX_ENTRIES", strconv.Itoa(regionalcache.FileStoreV1MaxIndexEntries+1))
	got, err = intEnv("PT_CACHE_MAX_INDEX_ENTRIES", defaultMaxIndex)
	if err != nil || got != regionalcache.FileStoreV1MaxIndexEntries+1 {
		t.Fatalf("above-limit index entries parse = %d err=%v", got, err)
	}
	root := filepath.Join(t.TempDir(), "must-not-be-created")
	_, err = regionalcache.NewStore(regionalcache.StoreConfig{
		Root: root, CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7, MaxIndexEntries: got,
	}, func(context.Context, string, []byte) error { return nil })
	if err == nil {
		t.Fatal("index limit above the hard maximum was accepted")
	}
	if _, statErr := os.Stat(root); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("rejected index limit created cache root: %v", statErr)
	}
}

func TestPutSlotWaitEnvironmentParsing(t *testing.T) {
	if got, err := nonNegativeIntEnv("PT_CACHE_PUT_SLOT_WAIT_MS", defaultPutSlotWaitMS); err != nil || got != defaultPutSlotWaitMS {
		t.Fatalf("unset put slot wait = %d err=%v, want the %d ms default", got, err, defaultPutSlotWaitMS)
	}
	// Zero is a supported operator setting, not a misconfiguration: it restores
	// the instant refusal on a live node without a rebuild.
	t.Setenv("PT_CACHE_PUT_SLOT_WAIT_MS", "0")
	if got, err := nonNegativeIntEnv("PT_CACHE_PUT_SLOT_WAIT_MS", defaultPutSlotWaitMS); err != nil || got != 0 {
		t.Fatalf("zero put slot wait = %d err=%v", got, err)
	}
	t.Setenv("PT_CACHE_PUT_SLOT_WAIT_MS", "250")
	if got, err := nonNegativeIntEnv("PT_CACHE_PUT_SLOT_WAIT_MS", defaultPutSlotWaitMS); err != nil || got != 250 {
		t.Fatalf("explicit put slot wait = %d err=%v", got, err)
	}
	for _, invalid := range []string{"-1", "soon", "1.5"} {
		t.Setenv("PT_CACHE_PUT_SLOT_WAIT_MS", invalid)
		if _, err := nonNegativeIntEnv("PT_CACHE_PUT_SLOT_WAIT_MS", defaultPutSlotWaitMS); err == nil {
			t.Fatalf("put slot wait %q accepted", invalid)
		}
	}
}

func testHeartbeatWithCapacity(allow bool, activeKid string, active ed25519.PublicKey, capacity int64) string {
	var body map[string]any
	if err := json.Unmarshal([]byte(testHeartbeatKeyring(allow, activeKid, active, nil)), &body); err != nil {
		panic(err)
	}
	body["capacity_bytes"] = capacity
	encoded, _ := json.Marshal(body)
	return string(encoded)
}

// capacityControl wires a control-plane client whose every capacity input is
// deterministic: a fake CP that pushes `pushed`, a state file under t.TempDir,
// and an injected filesystem size.
func capacityControl(t *testing.T, pushed, filesystemTotal int64) (*controlPlaneConfig, *regionalcache.Store, *regionalcache.Server, string, map[string]any) {
	t.Helper()
	store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
	sent := map[string]any{}
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
			t.Errorf("decode heartbeat: %v", err)
		}
		_, _ = w.Write([]byte(testHeartbeatWithCapacity(true, "active-1", public, pushed)))
	}))
	t.Cleanup(cp.Close)
	base, _ := url.Parse(cp.URL)
	statePath := filepath.Join(t.TempDir(), "capacity-bytes")
	control := &controlPlaneConfig{
		base: base, nodeID: "cache_12345678", key: "node-key", client: cp.Client(),
		grantKeyringFile: keyringFile, now: time.Now,
		cacheRoot: t.TempDir(), capacityStateFile: statePath,
		filesystemTotal: func(string) (int64, error) { return filesystemTotal, nil },
		highWatermark:   0.8, maxObjectBytes: 256,
	}
	return control, store, cacheServer, statePath, sent
}

func TestControlPlaneHeartbeatAdoptsRaisedCapacityAndPersistsIt(t *testing.T) {
	control, store, cacheServer, statePath, sent := capacityControl(t, 16384, 1<<40)
	if before := store.Stats().CapacityBytes; before != 4096 {
		t.Fatalf("capacity before adoption = %d, want 4096", before)
	}
	allow, err := control.heartbeat(context.Background(), cacheServer, store)
	if err != nil || !allow {
		t.Fatalf("allow=%t err=%v", allow, err)
	}
	// The node reports what it is actually running at, so the control plane
	// can see whether its row and node reality have converged.
	if got, ok := sent["capacity_bytes"].(float64); !ok || int64(got) != 4096 {
		t.Fatalf("heartbeat capacity_bytes = %v, want the pre-adoption 4096", sent["capacity_bytes"])
	}
	stats := store.Stats()
	if stats.CapacityBytes != 16384 || stats.HighBytes != 13107 || stats.Evictions != 0 {
		t.Fatalf("stats after adoption = %+v", stats)
	}
	if got := strings.TrimSpace(mustReadFile(t, statePath)); got != "16384" {
		t.Fatalf("persisted capacity = %q", got)
	}
	info, err := os.Stat(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("capacity state mode = %o, want 600", mode)
	}
	// A restart reads that file back and boots at the raised value rather than
	// trimming the cache down to the environment floor's low watermark.
	if got := bootCapacityBytes(4096, statePath, control.cacheRoot, control.filesystemTotal); got != 16384 {
		t.Fatalf("boot capacity after adoption = %d, want 16384", got)
	}
}

func TestControlPlaneHeartbeatIgnoresCapacityBelowTheRunningValue(t *testing.T) {
	control, store, cacheServer, statePath, _ := capacityControl(t, 1024, 1<<40)
	if _, err := control.heartbeat(context.Background(), cacheServer, store); err != nil {
		t.Fatal(err)
	}
	if got := store.Stats().CapacityBytes; got != 4096 {
		t.Fatalf("capacity after a lower push = %d, want the running 4096", got)
	}
	if _, err := os.Stat(statePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused push wrote capacity state: %v", err)
	}
}

func TestControlPlaneHeartbeatRefusesCapacityBeyondTheFilesystem(t *testing.T) {
	control, store, cacheServer, statePath, _ := capacityControl(t, 16384, 8192)
	if _, err := control.heartbeat(context.Background(), cacheServer, store); err != nil {
		t.Fatal(err)
	}
	if got := store.Stats().CapacityBytes; got != 4096 {
		t.Fatalf("capacity after an oversized push = %d, want the running 4096", got)
	}
	if _, err := os.Stat(statePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused push wrote capacity state: %v", err)
	}
}

func TestControlPlaneHeartbeatRefusesCapacityWhoseReachableHighWatermarkExceedsTheFilesystem(t *testing.T) {
	// The raw requested capacity fits, but a future watermark/config change
	// could make resident data + a temporary object exceed the actual disk.
	// A later control-plane raise must not bypass the boot-time budget latch.
	control, store, cacheServer, statePath, _ := capacityControl(t, 16384, 13300)
	if _, err := control.heartbeat(context.Background(), cacheServer, store); err != nil {
		t.Fatal(err)
	}
	if got := store.Stats().CapacityBytes; got != 4096 {
		t.Fatalf("capacity after an unsafe reachable-budget push = %d, want 4096", got)
	}
	if _, err := os.Stat(statePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("an unsafe push wrote capacity state: %v", err)
	}
}

func TestBootCapacityBytesTakesTheMaxWithinThePhysicalDisk(t *testing.T) {
	root := t.TempDir()
	huge := func(string) (int64, error) { return 1 << 40, nil }
	statePath := filepath.Join(t.TempDir(), "capacity-bytes")

	if got := bootCapacityBytes(1_000_000, statePath, root, huge); got != 1_000_000 {
		t.Fatalf("no state file = %d, want the environment floor", got)
	}
	if err := os.WriteFile(statePath, []byte("2000000\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := bootCapacityBytes(1_000_000, statePath, root, huge); got != 2_000_000 {
		t.Fatalf("persisted raise = %d, want 2000000", got)
	}
	// An operator raising the environment floor past the recorded value must
	// win: the rule is a max, never "whatever was written last".
	if got := bootCapacityBytes(3_000_000, statePath, root, huge); got != 3_000_000 {
		t.Fatalf("environment above persisted = %d, want 3000000", got)
	}
	small := func(string) (int64, error) { return 1_500_000, nil }
	if got := bootCapacityBytes(1_000_000, statePath, root, small); got != 1_000_000 {
		t.Fatalf("persisted value beyond the disk = %d, want the environment floor", got)
	}
	failing := func(string) (int64, error) { return 0, errors.New("statfs refused") }
	if got := bootCapacityBytes(1_000_000, statePath, root, failing); got != 1_000_000 {
		t.Fatalf("unmeasurable filesystem = %d, want the environment floor", got)
	}
}

func TestBootCapacityBytesFallsBackToTheEnvironmentOnUnusableState(t *testing.T) {
	root := t.TempDir()
	huge := func(string) (int64, error) { return 1 << 40, nil }
	dir := t.TempDir()
	for _, contents := range []string{"", "not-a-number", "-5", "0", strconv.FormatInt(regionalcache.MaxSupportedCapacityBytes+1, 10)} {
		statePath := filepath.Join(dir, "capacity-bytes")
		if err := os.WriteFile(statePath, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := bootCapacityBytes(1_000_000, statePath, root, huge); got != 1_000_000 {
			t.Fatalf("capacity state %q = %d, want the environment floor", contents, got)
		}
	}
	symlink := filepath.Join(dir, "capacity-symlink")
	if err := os.Symlink(filepath.Join(dir, "capacity-bytes"), symlink); err != nil {
		t.Fatal(err)
	}
	if got := bootCapacityBytes(1_000_000, symlink, root, huge); got != 1_000_000 {
		t.Fatalf("symlinked capacity state = %d, want the environment floor", got)
	}
}

// The reachable physical state has to fit the disk it is written against.
// Everything upstream can be right — the installer measured, the control
// plane clamped, adoption refused — and the node can still boot from an
// environment file whose resident high watermark, temporary object, and
// filesystem floor cannot coexist. A node in that state does not fail; it
// fills the OS filesystem and the first symptom is a box that will not boot.
func TestServeRefusalForBudget(t *testing.T) {
	const gib = int64(1) << 30
	for _, tc := range []struct {
		name                       string
		capacity, maxObject, floor int64
		highWatermark              float64
		total                      func(string) (int64, error)
		wantRefusal                bool
		wantMentionsRoot           bool
	}{
		{
			name: "budget fits with the floor to spare", capacity: 80 * gib, highWatermark: .92, maxObject: 2 * gib, floor: 8 * gib,
			total: func(string) (int64, error) { return 100 * gib, nil },
		},
		{
			// Device mode deliberately accepts a whole-filesystem capacity.
			// The store only keeps 92% resident, leaving the 2% floor and
			// temporary-file headroom on the physical filesystem.
			name: "whole filesystem capacity leaves high watermark headroom", capacity: 100 * gib, highWatermark: .92, maxObject: 2 * gib, floor: 2 * gib,
			total: func(string) (int64, error) { return 100 * gib, nil },
		},
		{
			name: "budget larger than the whole filesystem", capacity: 3800 * gib, highWatermark: .92, maxObject: 2 * gib, floor: 8 * gib,
			total:       func(string) (int64, error) { return 100 * gib, nil },
			wantRefusal: true, wantMentionsRoot: true,
		},
		{
			// A high watermark which leaves no temporary-file and floor headroom
			// is unsafe even when CapacityBytes itself equals the filesystem.
			name: "unsafe high watermark", capacity: 100 * gib, highWatermark: .98, maxObject: 2 * gib, floor: 2 * gib,
			total:       func(string) (int64, error) { return 100 * gib, nil },
			wantRefusal: true,
		},
		{
			// An unreadable statfs is not grounds for an outage. The gate is
			// here to catch an obviously wrong number, not to invent one.
			name: "filesystem cannot be measured", capacity: 3800 * gib, highWatermark: .92, maxObject: 2 * gib, floor: 8 * gib,
			total: func(string) (int64, error) { return 0, errors.New("statfs refused") },
		},
		{
			name: "filesystem reports zero", capacity: 3800 * gib, highWatermark: .92, maxObject: 2 * gib, floor: 8 * gib,
			total: func(string) (int64, error) { return 0, nil },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := serveRefusalForBudget("/var/platinum/cache", tc.capacity, tc.highWatermark, tc.maxObject, tc.floor, tc.total)
			if (got != "") != tc.wantRefusal {
				t.Fatalf("refusal = %q, want refusal=%t", got, tc.wantRefusal)
			}
			if tc.wantMentionsRoot && !strings.Contains(got, "/var/platinum/cache") {
				t.Fatalf("refusal %q does not name the filesystem it measured", got)
			}
		})
	}
}

// A refusal the node reached by measuring its own disk must survive the
// control plane telling it to serve. SetServeData runs on every heartbeat, so
// a one-shot SetServeData(false) at boot would last about five seconds.
func TestLocalRefusalOutranksTheControlPlaneServeDecision(t *testing.T) {
	_, cacheServer, _, _ := testControlStoreAndServer(t)
	cacheServer.SetServeData(true)
	if !cacheServer.Ready() {
		t.Fatal("a healthy node with serve_data=true is not ready")
	}

	cacheServer.RefuseServing("capacity_bytes=3800000000000 exceeds the disk")
	// Exactly what the heartbeat loop does five seconds later.
	cacheServer.SetServeData(true)
	if cacheServer.Ready() {
		t.Fatal("a control-plane serve decision lifted a local refusal")
	}
	if got := cacheServer.LocalRefusal(); !strings.Contains(got, "3800000000000") {
		t.Fatalf("LocalRefusal = %q, want the reason the node latched", got)
	}
	rr := httptest.NewRecorder()
	cacheServer.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("/readyz under a local refusal = %d, want 503", rr.Code)
	}

	// And it is liftable, so a node whose disk was fixed does not need a
	// rebuild to come back.
	cacheServer.RefuseServing("")
	if !cacheServer.Ready() {
		t.Fatal("clearing the local refusal did not restore serving")
	}
}

// A refused node that also went quiet is indistinguishable from one that died,
// so the reason has to leave the box on the ordinary heartbeat.
func TestHeartbeatCarriesTheLocalRefusalReason(t *testing.T) {
	store, cacheServer, keyringFile, public := testControlStoreAndServer(t)
	cacheServer.RefuseServing("capacity_bytes=3800000000000 plus min_free_bytes=8589934592 exceeds the 100000000000 bytes /var/platinum/cache holds")
	var gotBody map[string]any
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_, _ = w.Write([]byte(testHeartbeatKeyring(true, "active-1", public, nil)))
	}))
	defer cp.Close()
	base, _ := url.Parse(cp.URL)
	control := &controlPlaneConfig{base: base, nodeID: "cache_12345678", key: "k", client: cp.Client(), grantKeyringFile: keyringFile, now: time.Now}
	if _, err := control.heartbeat(context.Background(), cacheServer, store); err != nil {
		t.Fatal(err)
	}
	reason, _ := gotBody["serve_refusal"].(string)
	if !strings.Contains(reason, "exceeds the 100000000000 bytes") {
		t.Fatalf("heartbeat serve_refusal = %q, want the latched reason", reason)
	}
}

// The environment value is the operator's hand-edited number and, until now,
// the only path into the store's budget that nothing clamped.
func TestBootCapacityBytesClampsTheEnvironmentValueToTheDisk(t *testing.T) {
	root := t.TempDir()
	statePath := filepath.Join(t.TempDir(), "capacity-bytes")
	small := func(string) (int64, error) { return 1_500_000, nil }

	if got := bootCapacityBytes(3_800_000_000, statePath, root, small); got != 1_500_000 {
		t.Fatalf("environment capacity beyond the disk = %d, want the 1500000-byte filesystem", got)
	}
	// A filesystem that cannot be measured leaves the operator's number alone:
	// a node that will not boot serves nothing and can be told nothing.
	failing := func(string) (int64, error) { return 0, errors.New("statfs refused") }
	if got := bootCapacityBytes(3_800_000_000, statePath, root, failing); got != 3_800_000_000 {
		t.Fatalf("unmeasurable filesystem = %d, want the environment value untouched", got)
	}
	if got := bootCapacityBytes(1_000_000, statePath, root, small); got != 1_000_000 {
		t.Fatalf("environment capacity within the disk = %d, want it untouched", got)
	}
}

// A node that owns its whole filesystem is bounded by that filesystem's size,
// not by 70% of what happens to be free — but only if it says how big the
// filesystem is. Nothing else in the agent changes: the control plane decides
// the policy, the node just reports the measurement.
func TestControlPlaneHeartbeatReportsFilesystemTotalBytes(t *testing.T) {
	control, store, cacheServer, _, sent := capacityControl(t, 0, 1<<42)
	if _, err := control.heartbeat(context.Background(), cacheServer, store); err != nil {
		t.Fatal(err)
	}
	got, ok := sent["filesystem_total_bytes"].(float64)
	if !ok || int64(got) != 1<<42 {
		t.Fatalf("heartbeat filesystem_total_bytes = %v, want %d", sent["filesystem_total_bytes"], int64(1)<<42)
	}
	// Free space is still reported beside it; the two are not interchangeable.
	if _, ok := sent["filesystem_available_bytes"]; !ok {
		t.Fatalf("heartbeat dropped filesystem_available_bytes: %+v", sent)
	}
}

// An agent that cannot measure its filesystem must still heartbeat. The field
// is omitted, and the control plane keeps the conservative ceiling.
func TestControlPlaneHeartbeatOmitsUnmeasurableFilesystemTotal(t *testing.T) {
	control, store, cacheServer, _, sent := capacityControl(t, 0, 0)
	control.filesystemTotal = func(string) (int64, error) { return 0, errors.New("statfs refused") }
	if _, err := control.heartbeat(context.Background(), cacheServer, store); err != nil {
		t.Fatal(err)
	}
	if _, ok := sent["filesystem_total_bytes"]; ok {
		t.Fatalf("heartbeat reported an unmeasurable filesystem size: %+v", sent)
	}
}
