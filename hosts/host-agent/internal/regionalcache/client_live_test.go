package regionalcache_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

const liveHostID = "host_allen_pr650_live"

type liveConfig struct {
	Endpoints []regionalcache.Endpoint `json:"endpoints"`
	Grant     string                   `json:"grant"`
}

func liveClient(t *testing.T) (*regionalcache.Client, string, string) {
	t.Helper()
	path := strings.TrimSpace(os.Getenv("PT_TEST_CACHE_CONFIG_FILE"))
	endpoint := strings.TrimSpace(os.Getenv("PT_TEST_CACHE_ENDPOINT"))
	if path == "" || endpoint == "" {
		t.Skip("set PT_TEST_CACHE_CONFIG_FILE and PT_TEST_CACHE_ENDPOINT for a live cache-node check")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cfg liveConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(cfg.Grant) == "" {
		t.Fatal("live config has no signed grant")
	}
	// Carry the endpoint through from the signed topology rather than
	// rebuilding it from its URL: the topology entry also carries the SPKI
	// pins, and a rebuilt literal has none. An unpinned endpoint falls back to
	// ordinary chain verification, so this test would quietly stop exercising
	// the pinning path — and would pass against a node whose key had changed.
	var selected regionalcache.Endpoint
	found := false
	for _, candidate := range cfg.Endpoints {
		if candidate.URL == endpoint {
			selected = candidate
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("endpoint %q is absent from signed topology", endpoint)
	}
	if selected.Weight <= 0 {
		selected.Weight = 1
	}
	client, err := regionalcache.NewClient(regionalcache.Config{
		Endpoints:      []regionalcache.Endpoint{selected},
		BearerToken:    cfg.Grant,
		HostID:         liveHostID,
		RequestTimeout: 200 * time.Millisecond,
		FillTimeout:    2 * time.Second,
		SlowThreshold:  100 * time.Millisecond,
		OpenFor:        30 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetVerifier(cas.DecodeVerifyEncodedChunk)
	t.Cleanup(client.Close)
	return client, endpoint, cfg.Grant
}

func TestLiveCacheNodeBreakerOnLoss(t *testing.T) {
	marker := strings.TrimSpace(os.Getenv("PT_TEST_CACHE_FAULT_MARKER"))
	if marker == "" {
		t.Skip("set PT_TEST_CACHE_FAULT_MARKER for an operator-coordinated live node-loss check")
	}
	client, endpoint, _ := liveClient(t)
	blob, sha := liveBlob(0)
	if err := client.PutProducer(context.Background(), sha, blob); err != nil {
		t.Fatalf("prime fault-test chunk: %v", err)
	}
	if _, err := client.Get(context.Background(), sha); err != nil {
		t.Fatalf("pre-fault GET: %v", err)
	}
	if err := os.WriteFile(marker, []byte("ready\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(marker) })
	t.Logf("LIVE_FAULT_READY endpoint=%s marker=%s", endpoint, marker)

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		_, _ = client.Get(context.Background(), sha)
		metrics := client.Snapshot()
		if metrics.Errors >= 3 && metrics.CircuitSkips >= 1 {
			t.Logf("LIVE_FAULT_OPEN endpoint=%s metrics=%+v", endpoint, metrics)
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("live node loss did not open the breaker: %+v", client.Snapshot())
}

func liveBlob(index int) ([]byte, string) {
	// Deterministic, incompressible-enough legacy CAS bytes keep repeated live
	// runs idempotent while still moving a real 1 MiB object over the wire.
	blob := make([]byte, cas.ChunkSize)
	state := uint64(index + 1)
	for i := range blob {
		state ^= state << 13
		state ^= state >> 7
		state ^= state << 17
		blob[i] = byte(state)
	}
	sum := sha256.Sum256(blob)
	return blob, hex.EncodeToString(sum[:])
}

func rawCacheRequest(t *testing.T, method, endpoint, sha, grant, hostID string, body []byte) (int, string) {
	t.Helper()
	request, err := http.NewRequest(method, endpoint+"/v1/chunks/"+sha, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if grant != "" {
		request.Header.Set("Authorization", "Bearer "+grant)
	}
	if hostID != "" {
		request.Header.Set("X-Platinum-Host-ID", hostID)
	}
	if method == http.MethodPut {
		request.Header.Set("Content-Type", "application/octet-stream")
	}
	// These are raw protocol probes of the node's AUTHORISATION behaviour
	// (missing grant, wrong host binding, tampered signature, bad method), so
	// they deliberately bypass certificate checking: a managed node presents a
	// self-signed leaf that only the SPKI pin can validate, and pinning is
	// already covered by the pinned Client above. Skipping verification here
	// keeps this helper testing what it is named for instead of failing at the
	// handshake. Test-only, and never a path the agent itself takes.
	rawClient := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, //nolint:gosec // see comment
		},
	}
	response, err := rawClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 4096))
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, strings.TrimSpace(string(raw))
}

func requireStatus(t *testing.T, label string, got, want int, body string) {
	t.Helper()
	if got != want {
		t.Fatalf("%s: status=%d want=%d body=%q", label, got, want, body)
	}
}

func TestLiveCacheNodeDataPlaneAndLatency(t *testing.T) {
	client, endpoint, grant := liveClient(t)
	ctx := context.Background()

	const objects = 16
	for i := 0; i < objects; i++ {
		blob, sha := liveBlob(i)
		if err := client.PutProducer(ctx, sha, blob); err != nil {
			t.Fatalf("producer PUT %d: %v", i, err)
		}
	}

	want, hotSHA := liveBlob(0)
	got, decoded, err := client.GetVerified(ctx, hotSHA)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) || !bytes.Equal(decoded, want) {
		t.Fatal("live GET did not return byte-exact verified content")
	}

	unknown := strings.Repeat("f", 64)
	if _, err := client.Get(ctx, unknown); err == nil {
		t.Fatal("unknown SHA unexpectedly hit")
	}

	bad := strings.Repeat("0", 64)
	status, body := rawCacheRequest(t, http.MethodPut, endpoint, bad, grant, liveHostID, []byte("not the named chunk"))
	requireStatus(t, "hash mismatch", status, http.StatusUnprocessableEntity, body)
	status, body = rawCacheRequest(t, http.MethodGet, endpoint, hotSHA, "", "", nil)
	requireStatus(t, "unauthenticated", status, http.StatusUnauthorized, body)
	status, body = rawCacheRequest(t, http.MethodGet, endpoint, hotSHA, grant, "wrong-host", nil)
	requireStatus(t, "host binding", status, http.StatusUnauthorized, body)
	tampered := grant[:len(grant)-1] + map[bool]string{true: "A", false: "B"}[grant[len(grant)-1] != 'A']
	status, body = rawCacheRequest(t, http.MethodGet, endpoint, hotSHA, tampered, liveHostID, nil)
	requireStatus(t, "tampered grant", status, http.StatusUnauthorized, body)
	status, body = rawCacheRequest(t, http.MethodPost, endpoint, hotSHA, grant, liveHostID, nil)
	requireStatus(t, "method", status, http.StatusMethodNotAllowed, body)
	oversized := make([]byte, 2<<20+1)
	overSHA := sha256.Sum256(oversized)
	status, body = rawCacheRequest(t, http.MethodPut, endpoint, hex.EncodeToString(overSHA[:]), grant, liveHostID, oversized)
	requireStatus(t, "oversized", status, http.StatusRequestEntityTooLarge, body)

	const samples = 300
	durations := make([]time.Duration, 0, samples)
	for i := 0; i < samples; i++ {
		started := time.Now()
		blob, _, err := client.GetVerified(ctx, hotSHA)
		if err != nil {
			t.Fatalf("latency GET %d: %v", i, err)
		}
		if !bytes.Equal(blob, want) {
			t.Fatalf("latency GET %d returned corrupt content", i)
		}
		durations = append(durations, time.Since(started))
	}
	sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
	percentile := func(p float64) time.Duration {
		index := int(float64(len(durations)-1)*p + 0.5)
		return durations[index]
	}
	t.Logf("LIVE_CACHE endpoint=%s object_bytes=%d samples=%d p50=%s p95=%s p99=%s metrics=%+v",
		endpoint, len(want), samples, percentile(.50), percentile(.95), percentile(.99), client.Snapshot())

	if elapsed := durations[len(durations)-1]; elapsed > 3*time.Second {
		t.Fatalf("maximum live GET latency %s exceeded request budget", elapsed)
	}
	if metrics := client.Snapshot(); metrics.Corruptions != 0 || metrics.Errors != 0 {
		t.Fatalf("verified live path reported client errors: %+v", metrics)
	}
}
