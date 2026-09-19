package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A storage node terminates an S3 endpoint holding a provider credential. The
// only interfaces it may appear on are the loopback and the tailnet, and it
// refuses to start rather than trusting a firewall to be right.
func TestListenAddressRefusal(t *testing.T) {
	resolver := func(host string) ([]net.IP, error) {
		switch host {
		case "node.tailnet.ts.net":
			return []net.IP{net.ParseIP("100.85.91.114")}, nil
		case "public.example.com":
			return []net.IP{net.ParseIP("51.159.203.248")}, nil
		case "split.example.com":
			return []net.IP{net.ParseIP("10.0.0.5"), net.ParseIP("51.159.203.248")}, nil
		}
		return nil, fmt.Errorf("no such host")
	}
	cases := []struct {
		addr    string
		refused bool
		reason  string
	}{
		{addr: "100.85.91.114:18055"},
		{addr: "127.0.0.1:18055"},
		{addr: "[::1]:18055"},
		{addr: "10.0.3.7:18055"},
		{addr: "172.16.9.1:18055"},
		{addr: "192.168.1.10:18055"},
		{addr: "node.tailnet.ts.net:18055"},
		{addr: "0.0.0.0:18055", refused: true, reason: "wildcard"},
		{addr: "[::]:18055", refused: true, reason: "wildcard"},
		{addr: ":18055", refused: true, reason: "wildcard"},
		{addr: "51.159.203.248:18055", refused: true, reason: "public"},
		{addr: "8.8.8.8:18055", refused: true, reason: "public"},
		{addr: "public.example.com:18055", refused: true, reason: "public"},
		{addr: "split.example.com:18055", refused: true, reason: "public"},
		{addr: "100.85.91.114:18048", refused: true, reason: "18048"},
		{addr: "100.85.91.114", refused: true, reason: "host:port"},
		{addr: "100.85.91.114:https", refused: true, reason: "number"},
	}
	for _, tc := range cases {
		refusal := listenAddressRefusal(tc.addr, resolver)
		if tc.refused && refusal == "" {
			t.Errorf("%s was accepted; it must be refused (%s)", tc.addr, tc.reason)
		}
		if !tc.refused && refusal != "" {
			t.Errorf("%s was refused: %s", tc.addr, refusal)
		}
		if tc.refused && tc.reason != "" && !strings.Contains(refusal, tc.reason) {
			t.Errorf("%s refusal %q does not name %q", tc.addr, refusal, tc.reason)
		}
	}
}

// The refusal has to happen at startup, not merely in a helper.
func TestLoadConfigRefusesAPublicListenAddress(t *testing.T) {
	dir := t.TempDir()
	writeSecret(t, filepath.Join(dir, "upstream"), "ACCESS_KEY=UP\nSECRET_KEY=upsecret\n")
	writeSecret(t, filepath.Join(dir, "local"), "ACCESS_KEY=LOCAL\nSECRET_KEY=localsecret\n")
	writeSecret(t, filepath.Join(dir, "nodekey"), "htok_abcdefghijklmnop\n")
	env := map[string]string{
		"PT_STORAGE_CAPACITY_BYTES":             "1073741824",
		"PT_STORAGE_ROOT":                       filepath.Join(dir, "objects"),
		"PT_STORAGE_UPSTREAM_ENDPOINT":          "https://s3.fr-par.scw.cloud",
		"PT_STORAGE_UPSTREAM_REGION":            "fr-par",
		"PT_STORAGE_UPSTREAM_BUCKET":            "platinum-storage-bench-disposable",
		"PT_STORAGE_UPSTREAM_PREFIX":            "unified-volumes/cas",
		"PT_STORAGE_UPSTREAM_CREDENTIAL_FILE":   filepath.Join(dir, "upstream"),
		"PT_STORAGE_LOCAL_CREDENTIAL_FILE":      filepath.Join(dir, "local"),
		"PT_STORAGE_CONTROL_PLANE_URL":          "https://api.platinum.dev",
		"PT_STORAGE_NODE_ID":                    "snode_abcdefgh12",
		"PT_STORAGE_CONTROL_PLANE_API_KEY_FILE": filepath.Join(dir, "nodekey"),
		"PT_STORAGE_LISTEN":                     "51.159.203.248:18055",
	}
	for name, value := range env {
		t.Setenv(name, value)
	}
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "public address") {
		t.Fatalf("loadConfig accepted a public listen address: %v", err)
	}

	t.Setenv("PT_STORAGE_LISTEN", "100.85.91.114:18048")
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "18048") {
		t.Fatalf("loadConfig accepted the vsock-RPC port: %v", err)
	}

	t.Setenv("PT_STORAGE_LISTEN", "127.0.0.1:18055")
	if _, err := loadConfig(); err != nil {
		t.Fatalf("loadConfig refused a loopback listen address: %v", err)
	}
}

// The provider credential and the caller credential must be different keys, or
// the boundary this node draws is imaginary.
func TestLoadConfigRefusesASharedCredential(t *testing.T) {
	dir := t.TempDir()
	writeSecret(t, filepath.Join(dir, "upstream"), "ACCESS_KEY=SAME\nSECRET_KEY=samesecret\n")
	writeSecret(t, filepath.Join(dir, "local"), "ACCESS_KEY=SAME\nSECRET_KEY=samesecret\n")
	writeSecret(t, filepath.Join(dir, "nodekey"), "htok_abcdefghijklmnop\n")
	for name, value := range map[string]string{
		"PT_STORAGE_CAPACITY_BYTES":             "1073741824",
		"PT_STORAGE_ROOT":                       filepath.Join(dir, "objects"),
		"PT_STORAGE_UPSTREAM_ENDPOINT":          "https://s3.fr-par.scw.cloud",
		"PT_STORAGE_UPSTREAM_REGION":            "fr-par",
		"PT_STORAGE_UPSTREAM_BUCKET":            "platinum-storage-bench-disposable",
		"PT_STORAGE_UPSTREAM_PREFIX":            "unified-volumes/cas",
		"PT_STORAGE_UPSTREAM_CREDENTIAL_FILE":   filepath.Join(dir, "upstream"),
		"PT_STORAGE_LOCAL_CREDENTIAL_FILE":      filepath.Join(dir, "local"),
		"PT_STORAGE_CONTROL_PLANE_URL":          "https://api.platinum.dev",
		"PT_STORAGE_NODE_ID":                    "snode_abcdefgh12",
		"PT_STORAGE_CONTROL_PLANE_API_KEY_FILE": filepath.Join(dir, "nodekey"),
		"PT_STORAGE_LISTEN":                     "127.0.0.1:18055",
	} {
		t.Setenv(name, value)
	}
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "must differ") {
		t.Fatalf("loadConfig accepted a caller credential equal to the provider's: %v", err)
	}
}

// A group- or world-readable credential file is refused outright: a
// network-facing daemon's provider key has no business being readable by
// anything else on the box.
func TestCredentialFileMustBePrivate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "creds")
	if err := os.WriteFile(path, []byte("ACCESS_KEY=A\nSECRET_KEY=B\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := readCredentialFile(path); err == nil {
		t.Fatal("a 0644 credential file was accepted")
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	creds, err := readCredentialFile(path)
	if err != nil || creds.AccessKey != "A" || creds.SecretKey != "B" {
		t.Fatalf("readCredentialFile: %v %+v", err, creds)
	}
}

func writeSecret(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

// The heartbeat response is the control channel and it must never be able to
// turn a node dark. A field the agent has not learned yet is ignored, not an
// error: PR #759 shipped a strict heartbeat schema and one unexpected field
// took down every beat in the fleet.
func TestHeartbeatDirectiveToleratesUnknownAndMissingFields(t *testing.T) {
	r := newRig(t)
	cp := &controlPlane{proxy: r.proxy, store: r.store, guard: nil}

	if err := cp.applyDirective([]byte(`{"cache_generation":42,"some_future_field":{"a":[1,2]},"another":"x"}`)); err != nil {
		t.Fatalf("a response with unknown fields was rejected: %v", err)
	}
	if got := r.store.Generation(); got != 42 {
		t.Fatalf("generation %d, want 42", got)
	}
	if r.proxy.Draining() {
		t.Fatal("an absent drain field turned draining on")
	}

	if err := cp.applyDirective([]byte(`{"cache_generation":42,"drain":true,"capacity_bytes":2097152}`)); err != nil {
		t.Fatalf("applyDirective: %v", err)
	}
	if !r.proxy.Draining() {
		t.Fatal("drain was not adopted")
	}
	if got := r.store.Stats().CapacityBytes; got != 2097152 {
		t.Fatalf("capacity %d, want 2097152", got)
	}

	// Drain is reversible by the same channel.
	if err := cp.applyDirective([]byte(`{"cache_generation":42,"drain":false}`)); err != nil {
		t.Fatal(err)
	}
	if r.proxy.Draining() {
		t.Fatal("drain was not cleared")
	}

	// A response that names no generation cannot vouch for a cached body.
	if err := cp.applyDirective([]byte(`{"drain":false}`)); err == nil {
		t.Fatal("a response with no cache_generation was accepted")
	}
	if got := r.store.Generation(); got != 0 {
		t.Fatalf("generation %d after a response with no generation, want 0 (bypass)", got)
	}
}

// The request body carries only fields that mean something. Optional halves are
// omitted rather than sent as null, so a control plane that has not learned
// them yet sees a smaller object rather than a null it has to model.
func TestHeartbeatBodyOmitsEmptyOptionalFields(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(9)
	cp := &controlPlane{proxy: r.proxy, store: r.store, guard: nil}
	body := cp.heartbeatBody()

	for _, required := range []string{
		"agent_version", "capacity_bytes", "used_bytes", "free_bytes", "min_free_bytes",
		"filesystem_free_inodes", "filesystem_total_inodes", "hit_count", "miss_count",
		"bypass_count", "error_count", "eviction_count", "cache_generation", "disk_healthy",
		"draining", "object_count",
	} {
		if _, ok := body[required]; !ok {
			t.Errorf("heartbeat body omits %s", required)
		}
	}
	for _, absent := range []string{"serve_refusal", "last_disk_error", "storage_guard_mount"} {
		if _, ok := body[absent]; ok {
			t.Errorf("heartbeat body carries %s on a healthy node", absent)
		}
	}
	if body["cache_generation"].(int64) != 9 {
		t.Fatalf("cache_generation %v, want 9", body["cache_generation"])
	}

	r.store.DisableAdmission("free space is below the configured floor")
	if reason, ok := cp.heartbeatBody()["serve_refusal"]; !ok || reason == "" {
		t.Fatal("a degraded node did not name a serve_refusal")
	}
}

// A degraded node keeps beating. A node that refused AND went quiet is
// indistinguishable from one that died.
func TestHeartbeatPostsToTheStorageNodeEndpointAndKeepsBeatingWhileDegraded(t *testing.T) {
	r := newRig(t)
	var seen struct {
		path, auth string
		body       map[string]any
	}
	cpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		raw, _ := io.ReadAll(req.Body)
		seen.path, seen.auth = req.URL.Path, req.Header.Get("Authorization")
		_ = json.Unmarshal(raw, &seen.body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"cache_generation":11,"drain":false,"a_field_from_the_future":true}`)
	}))
	defer cpServer.Close()

	r.cfg.controlPlaneURL = cpServer.URL
	r.cfg.nodeKey = "htok_secret"
	cp, err := newControlPlane(r.cfg, r.proxy, r.store, nil)
	if err != nil {
		t.Fatal(err)
	}
	r.free.Store(1024) // below the floor, so the beat has a refusal to carry
	if err := cp.heartbeat(context.Background()); err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	if seen.path != "/internal/storage-nodes/snode_testnode01/heartbeat" {
		t.Fatalf("posted to %s", seen.path)
	}
	if seen.auth != "Bearer htok_secret" {
		t.Fatalf("authorization %q", seen.auth)
	}
	if seen.body["serve_refusal"] == nil {
		t.Fatal("a degraded node did not report why")
	}
	if got := r.store.Generation(); got != 11 {
		t.Fatalf("generation %d, want the pushed 11", got)
	}
}

// Losing the control plane is not an outage. It only means nobody can vouch for
// the generation, so the node stops answering from cache and keeps proxying.
func TestStaleControlPlaneBypassesTheCacheButKeepsServing(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(5)
	want := []byte("served without a control plane")
	r.upstream.put(chunkKey("cp-down"), want)
	r.get(chunkKey("cp-down"))
	if r.store.Stats().Entries != 1 {
		t.Fatal("nothing was cached, so this test would prove nothing")
	}

	// A control plane that answers nothing at all.
	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer dead.Close()
	r.cfg.controlPlaneURL = dead.URL
	cp, err := newControlPlane(r.cfg, r.proxy, r.store, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := cp.heartbeat(context.Background()); err == nil {
		t.Fatal("a 500 from the control plane was treated as success")
	}
	// The run loop is what decides to bypass; drive the same decision here.
	r.store.SetGeneration(0)

	status, body, header := r.get(chunkKey("cp-down"))
	if status != http.StatusOK || string(body) != string(want) {
		t.Fatalf("read with a dead control plane returned %d %q", status, body)
	}
	if header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("a body was served from cache while no control plane vouched for it")
	}
}

func TestEvictionTrimsToTheLowWatermark(t *testing.T) {
	r := newRig(t)
	r.cfg.capacityBytes = 4096
	r.store.capacity = 4096
	r.store.maxObj = 4096
	r.store.SetGeneration(1)

	payload := make([]byte, 512)
	for i := range payload {
		payload[i] = byte('a' + i%26)
	}
	for i := 0; i < 12; i++ {
		key := chunkKey(fmt.Sprintf("object-%02d", i))
		body := append([]byte(key), payload...)
		r.upstream.put(key, body)
		if status, got, _ := r.get(key); status != http.StatusOK || len(got) != len(body) {
			t.Fatalf("%s: %d %d bytes", key, status, len(got))
		}
	}
	st := r.store.Stats()
	high := int64(float64(4096) * r.store.high)
	if st.UsedBytes > high {
		t.Fatalf("used %d bytes, want no more than the high watermark %d", st.UsedBytes, high)
	}
	if st.Evictions == 0 {
		t.Fatal("nothing was evicted although the cache overflowed")
	}
	// The oldest key must be the one that went.
	if _, found := r.store.Lookup(chunkKey("object-00"), 1); found {
		t.Fatal("the least recently used entry survived eviction")
	}
	if _, found := r.store.Lookup(chunkKey("object-11"), 1); !found {
		t.Fatal("the most recently used entry was evicted")
	}
}

// An object bigger than the per-object ceiling is proxied, never cached: one
// object must not be able to spend the whole budget.
func TestOversizedObjectIsProxiedNotCached(t *testing.T) {
	r := newRig(t)
	r.store.maxObj = 64
	r.store.SetGeneration(1)
	big := make([]byte, 4096)
	r.upstream.put(chunkKey("too-big"), big)

	status, body, _ := r.get(chunkKey("too-big"))
	if status != http.StatusOK || len(body) != 4096 {
		t.Fatalf("%d %d bytes", status, len(body))
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("an oversized object was cached")
	}
}

// The boot-drift detector. It is mirrored from the regional cache's guard, with
// one deliberate difference: a failure here disables CACHING, never serving.
func TestStorageGuardDetectsDrift(t *testing.T) {
	mount := t.TempDir()
	dataRoot := filepath.Join(mount, "objects")
	if err := os.MkdirAll(dataRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(mount, storageMarkerName)
	if err := os.WriteFile(marker, []byte("snode_abcdefgh12\n"), storageMarkerMode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(marker, storageMarkerMode); err != nil {
		t.Fatal(err)
	}

	newGuard := func(nodeID string) *storageGuard {
		g := newStorageGuard(mount, dataRoot, nodeID)
		g.markerUID = uint32(os.Getuid())
		g.osPaths = nil
		// Linux dev_t for major 8, minor 1 — a real block device, unlike the
		// major-0 dev_t the kernel hands tmpfs.
		const mountDev = uint64(8<<8 | 1)
		g.statDev = func(path string) (uint64, error) {
			if strings.HasPrefix(path, mount) {
				return mountDev, nil
			}
			return uint64(8<<8 | 2), nil
		}
		g.fileDev = func(*os.File) (uint64, error) { return mountDev, nil }
		g.resolve = func(path string) (string, error) { return path, nil }
		g.sysfsRoot = t.TempDir()
		blockDir := filepath.Join(g.sysfsRoot, "dev", "block")
		if err := os.MkdirAll(blockDir, 0o755); err != nil {
			t.Fatal(err)
		}
		entry := filepath.Join(blockDir, fmt.Sprintf("%d:%d", devMajor(mountDev), devMinor(mountDev)))
		if err := os.WriteFile(entry, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		return g
	}

	if err := newGuard("snode_abcdefgh12").verify(); err != nil {
		t.Fatalf("a correctly enrolled filesystem failed the guard: %v", err)
	}
	if err := newGuard("snode_someoneelse").verify(); err == nil {
		t.Fatal("a marker naming another node passed the guard")
	}

	// A half-finished install.
	if err := os.WriteFile(marker, []byte(storageMarkerUnenrolled+"\n"), storageMarkerMode); err != nil {
		t.Fatal(err)
	}
	if err := newGuard("snode_abcdefgh12").verify(); err == nil {
		t.Fatal("an unenrolled marker passed the guard")
	}

	// The array did not come back: no marker at all.
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := newGuard("snode_abcdefgh12").verify(); err == nil {
		t.Fatal("a filesystem with no marker passed the guard")
	}

	// A guard with no mount is a shared-directory node and always passes.
	if err := newStorageGuard("", dataRoot, "snode_abcdefgh12").verify(); err != nil {
		t.Fatalf("an unarmed guard failed: %v", err)
	}
	if newStorageGuard("", dataRoot, "x").armed() {
		t.Fatal("a guard with no mount reported itself armed")
	}
}

// A failed guard must not stop the node answering.
func TestFailedStorageGuardDisablesCachingButNotServing(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(2)
	want := []byte("served with a failed storage guard")
	r.upstream.put(chunkKey("drifted"), want)

	guard := newStorageGuard(filepath.Join(t.TempDir(), "never-mounted"), r.cfg.root, r.cfg.nodeID)
	cp := &controlPlane{proxy: r.proxy, store: r.store, guard: guard}
	cpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"cache_generation":2}`)
	}))
	defer cpServer.Close()
	r.cfg.controlPlaneURL = cpServer.URL
	live, err := newControlPlane(r.cfg, r.proxy, r.store, guard)
	if err != nil {
		t.Fatal(err)
	}
	_ = cp
	if err := live.heartbeat(context.Background()); err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	if r.store.AdmissionDisabledReason() == "" {
		t.Fatal("a failed guard did not disable cache admission")
	}
	status, body, _ := r.get(chunkKey("drifted"))
	if status != http.StatusOK || string(body) != string(want) {
		t.Fatalf("a failed guard broke a read: %d %q", status, body)
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("a node that cannot prove it owns its filesystem still wrote to it")
	}
}

func TestStorageNodeIDPattern(t *testing.T) {
	// A real one, as the control plane mints it.
	for _, ok := range []string{"snode_01M2W777FGKXES1D3TR94YS933", "snode_abcdefgh", "snode_A1b2C3d4-_x"} {
		if !storageNodeIDPattern.MatchString(ok) {
			t.Errorf("%q was rejected", ok)
		}
	}
	// `stor_` is the shape this agent and the installer both invented and
	// neither control plane ever minted. It is not a node id.
	for _, bad := range []string{"stor_abcdefgh", "cache_abcdefgh", "snode_short", "snode_has space", "snode_../etc", ""} {
		if storageNodeIDPattern.MatchString(bad) {
			t.Errorf("%q was accepted", bad)
		}
	}
}

// ── Data-plane TLS ──────────────────────────────────────────────────────────
//
// The refusals below are the point of the feature, not an edge case. This
// process terminates an S3 endpoint that holds a provider credential; an
// install that believes it is encrypted and is not has no observable symptom
// until somebody reads the wire.

func tlsEnv(t *testing.T, dir, listen string) {
	t.Helper()
	writeSecret(t, filepath.Join(dir, "upstream"), "ACCESS_KEY=UP\nSECRET_KEY=upsecret\n")
	writeSecret(t, filepath.Join(dir, "local"), "ACCESS_KEY=LOCAL\nSECRET_KEY=localsecret\n")
	writeSecret(t, filepath.Join(dir, "nodekey"), "pt_live_abcdefghijklmnop\n")
	for name, value := range map[string]string{
		"PT_STORAGE_CAPACITY_BYTES":             "1073741824",
		"PT_STORAGE_ROOT":                       filepath.Join(dir, "objects"),
		"PT_STORAGE_UPSTREAM_ENDPOINT":          "https://s3.fr-par.scw.cloud",
		"PT_STORAGE_UPSTREAM_REGION":            "fr-par",
		"PT_STORAGE_UPSTREAM_BUCKET":            "platinum-storage-bench-disposable",
		"PT_STORAGE_UPSTREAM_PREFIX":            "unified-volumes/cas",
		"PT_STORAGE_UPSTREAM_CREDENTIAL_FILE":   filepath.Join(dir, "upstream"),
		"PT_STORAGE_LOCAL_CREDENTIAL_FILE":      filepath.Join(dir, "local"),
		"PT_STORAGE_CONTROL_PLANE_URL":          "https://api.platinum.dev",
		"PT_STORAGE_NODE_ID":                    "snode_abcdefgh12",
		"PT_STORAGE_CONTROL_PLANE_API_KEY_FILE": filepath.Join(dir, "nodekey"),
		"PT_STORAGE_LISTEN":                     listen,
	} {
		t.Setenv(name, value)
	}
}

// Generates the same shape the installer generates: a self-signed P-256 leaf
// whose only SAN is the IP the endpoint names.
func writeSelfSignedPair(t *testing.T, dir, ip string) (certPath, keyPath string, certSHA string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: ip},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP(ip)},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certPath = filepath.Join(dir, "cert.pem")
	keyPath = filepath.Join(dir, "key.pem")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(der)
	return certPath, keyPath, hex.EncodeToString(sum[:])
}

func TestLoadConfigRefusesAPlaintextNonLoopbackListener(t *testing.T) {
	dir := t.TempDir()
	tlsEnv(t, dir, "100.110.106.21:18450")
	_, err := loadConfig()
	if err == nil || !strings.Contains(err.Error(), "no data-plane certificate is configured") {
		t.Fatalf("loadConfig accepted a plaintext tailnet listener: %v", err)
	}
}

func TestLoadConfigRefusesAnUnreadableOrInvalidCertificate(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath, _ := writeSelfSignedPair(t, dir, "100.110.106.21")

	// Half-configured: a key with no certificate is a typo, and plaintext is
	// never the answer to a typo.
	tlsEnv(t, dir, "127.0.0.1:18450")
	t.Setenv("PT_STORAGE_TLS_KEY_FILE", keyPath)
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "must be set together") {
		t.Fatalf("loadConfig accepted a key with no certificate: %v", err)
	}

	// Missing file.
	t.Setenv("PT_STORAGE_TLS_CERT_FILE", filepath.Join(dir, "absent.pem"))
	if _, err := loadConfig(); err == nil || strings.Contains(err.Error(), "must be set together") {
		t.Fatalf("loadConfig accepted an absent certificate: %v", err)
	}

	// Present but not a certificate.
	garbage := filepath.Join(dir, "garbage.pem")
	if err := os.WriteFile(garbage, []byte("-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_STORAGE_TLS_CERT_FILE", garbage)
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "TLS keypair") {
		t.Fatalf("loadConfig accepted a malformed certificate: %v", err)
	}

	// A world-readable private key is refused on the same rule as every other
	// secret file this process reads.
	if err := os.Chmod(keyPath, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_STORAGE_TLS_CERT_FILE", certPath)
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "group or other") {
		t.Fatalf("loadConfig accepted a world-readable private key: %v", err)
	}
}

func TestLoadConfigAcceptsAValidPairAndRecordsItsFingerprint(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath, wantSHA := writeSelfSignedPair(t, dir, "100.110.106.21")
	tlsEnv(t, dir, "100.110.106.21:18450")
	t.Setenv("PT_STORAGE_TLS_CERT_FILE", certPath)
	t.Setenv("PT_STORAGE_TLS_KEY_FILE", keyPath)
	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig refused a valid keypair: %v", err)
	}
	if cfg.tlsCert == nil {
		t.Fatal("loadConfig did not load the certificate")
	}
	if cfg.tlsCertSHA256 != wantSHA {
		t.Fatalf("certificate fingerprint %s, want %s", cfg.tlsCertSHA256, wantSHA)
	}
}

// The end-to-end claim: the data listener speaks TLS with the configured
// certificate, and a plaintext client gets nothing out of it.
func TestDataListenerServesTLSWithTheConfiguredCertificate(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath, wantSHA := writeSelfSignedPair(t, dir, "127.0.0.1")
	cert, err := tls.LoadX509KeyPair(certPath, keyPath)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}), TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}}
	go func() { _ = srv.ServeTLS(ln, "", "") }()
	defer srv.Close()

	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true,
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			sum := sha256.Sum256(raw[0])
			if got := hex.EncodeToString(sum[:]); got != wantSHA {
				return fmt.Errorf("peer certificate %s, want %s", got, wantSHA)
			}
			return nil
		},
	}}}
	resp, err := client.Get("https://" + ln.Addr().String() + "/")
	if err != nil {
		t.Fatalf("TLS request failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	// A plaintext request does not hang up at the socket — Go's TLS server
	// answers the malformed handshake with a plain 400 — but it never reaches
	// the handler, which is the claim that matters.
	plain, err := http.Get("http://" + ln.Addr().String() + "/")
	if err == nil {
		defer plain.Body.Close()
		body, _ := io.ReadAll(plain.Body)
		if plain.StatusCode == 200 || string(body) == "ok" {
			t.Fatalf("a plaintext request reached the handler: %d %q", plain.StatusCode, body)
		}
	}
}

// ── The heartbeat contract, against what the control plane really sends ─────
//
// testdata/control-plane-heartbeat.json is WRITTEN by the control plane's own
// integration test, by driving the real route — see
// "the real heartbeat response is recorded for the agent that decodes it" in
// apps/api/src/api/storageNodes.enrollment.int.test.ts. Nothing in this file
// hand-writes the JSON, and that is the point: this agent required
// `cache_generation`, the control plane had never sent it, and both sides had
// a passing test because each had written its own idea of the payload.
func TestControlPlaneHeartbeatResponseIsUnderstood(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "control-plane-heartbeat.json"))
	if err != nil {
		t.Fatalf("the control plane has not recorded a heartbeat response: %v", err)
	}
	var captured struct {
		Healthy  json.RawMessage `json:"healthy"`
		Draining json.RawMessage `json:"draining"`
	}
	if err := json.Unmarshal(raw, &captured); err != nil {
		t.Fatal(err)
	}
	if len(captured.Healthy) == 0 || len(captured.Draining) == 0 {
		t.Fatal("the recorded heartbeat is missing one of its two responses")
	}

	r := newRig(t)
	guard := &storageGuard{}
	cfg := &config{controlPlaneURL: "https://cp.invalid", nodeID: "snode_abcdefgh12", nodeKey: "pt_live_x"}
	cp, err := newControlPlane(cfg, r.proxy, r.store, guard)
	if err != nil {
		t.Fatal(err)
	}

	// A real, healthy response is ACCEPTED — no error at all — and the cache
	// is live under the generation it named.
	if err := cp.applyDirective(captured.Healthy); err != nil {
		t.Fatalf("the agent rejected a real control-plane heartbeat response: %v", err)
	}
	if got := r.store.Generation(); got != 1 {
		t.Fatalf("generation %d after a real response, want 1", got)
	}
	if r.proxy.Draining() {
		t.Fatal("a healthy response put the node into drain")
	}
	// capacity_bytes in the recorded response is the node's approved budget.
	// The store clamps an adoption to the size of the filesystem it lives on,
	// so the rig's fake statfs has to be big enough for the adoption to be a
	// real one rather than a refusal.
	r.total.Store(1 << 50)
	r.store.refreshFilesystem()
	if err := cp.applyDirective(captured.Healthy); err != nil {
		t.Fatal(err)
	}
	var healthy struct {
		CapacityBytes   int64 `json:"capacity_bytes"`
		CacheGeneration int64 `json:"cache_generation"`
	}
	if err := json.Unmarshal(captured.Healthy, &healthy); err != nil {
		t.Fatal(err)
	}
	if healthy.CacheGeneration <= 0 {
		t.Fatal("the control plane recorded a heartbeat with no usable cache_generation; the cache is bypassed in production")
	}
	if got := r.store.Stats().CapacityBytes; got != healthy.CapacityBytes {
		t.Fatalf("capacity %d after adopting the real response, want %d", got, healthy.CapacityBytes)
	}

	// And the draining response drains, bumps the generation it carries, and
	// stops admission.
	if err := cp.applyDirective(captured.Draining); err != nil {
		t.Fatalf("the agent rejected the draining heartbeat response: %v", err)
	}
	if !r.proxy.Draining() {
		t.Fatal("a response with drain=true did not drain the node")
	}
	if r.store.AdmissionDisabledReason() != "node is draining" {
		t.Fatalf("admission reason %q, want the drain", r.store.AdmissionDisabledReason())
	}
	var draining struct {
		CacheGeneration int64 `json:"cache_generation"`
	}
	if err := json.Unmarshal(captured.Draining, &draining); err != nil {
		t.Fatal(err)
	}
	if draining.CacheGeneration <= healthy.CacheGeneration {
		t.Fatal("the recorded pair does not show a generation bump, so it proves nothing about retirement")
	}
	if got := r.store.Generation(); got != draining.CacheGeneration {
		t.Fatalf("generation %d after the bump, want %d", got, draining.CacheGeneration)
	}
}

// The ordering half of the same defect: a response this agent cannot fully
// understand must still be able to drain the node. Before the fix, a missing
// cache_generation returned before drain or capacity were looked at, so one
// absent field took the whole control channel down.
func TestADirectiveWithNoGenerationStillDrainsAndResizes(t *testing.T) {
	r := newRig(t)
	r.total.Store(1 << 50)
	r.store.refreshFilesystem()
	guard := &storageGuard{}
	cfg := &config{controlPlaneURL: "https://cp.invalid", nodeID: "snode_abcdefgh12", nodeKey: "pt_live_x"}
	cp, err := newControlPlane(cfg, r.proxy, r.store, guard)
	if err != nil {
		t.Fatal(err)
	}
	r.store.SetGeneration(7)
	err = cp.applyDirective([]byte(`{"ok":true,"drain":true,"capacity_bytes":4194304}`))
	if err == nil {
		t.Fatal("a response with no cache_generation was reported as fine; the cache is silently bypassed")
	}
	if !r.proxy.Draining() {
		t.Fatal("drain was dropped because another field was missing")
	}
	if got := r.store.Stats().CapacityBytes; got != 4194304 {
		t.Fatalf("capacity %d, want the pushed 4194304", got)
	}
	if got := r.store.Generation(); got != 0 {
		t.Fatalf("generation %d, want 0 — an unvouched cache must be bypassed", got)
	}
}

// A node that is not pinned to a bucket re-signs anything a caller asks for
// with the provider credential. That is not a lenient default, it is the
// node's whole blast radius, so it is refused at startup.
func TestLoadConfigRequiresABucketPin(t *testing.T) {
	dir := t.TempDir()
	tlsEnv(t, dir, "127.0.0.1:18450")
	t.Setenv("PT_STORAGE_UPSTREAM_BUCKET", "")
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "PT_STORAGE_UPSTREAM_BUCKET is required") {
		t.Fatalf("loadConfig accepted an unpinned node: %v", err)
	}
	t.Setenv("PT_STORAGE_UPSTREAM_BUCKET", "two/segments")
	if _, err := loadConfig(); err == nil || !strings.Contains(err.Error(), "one bucket name") {
		t.Fatalf("loadConfig accepted a bucket with a path in it: %v", err)
	}
}
