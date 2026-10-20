package main

// Live end-to-end probe: REAL celld, through the REAL gateway, against a REAL
// bucket. Skipped unless PT_CELL_LIVE=1 and the provider credentials are in the
// environment, so CI never runs it.
//
// It exists because one assumption in this gateway could not be settled by
// reasoning: what payload signature celld's S3 client uses. A Rust
// `object_store` client that sent STREAMING-AWS4-HMAC-SHA256-PAYLOAD would have
// its body chunk-framed, and the gateway would have to de-frame it before
// forwarding. Measured 2026-08-28 against celld v0.3.0: it sends a real hex
// SHA-256 per request, which is exactly what the gateway already accepts.
//
// The harder thing this proves is celld's own STORAGE PROBE. celld refuses to
// start against a bucket that does not honour conditional writes — it PUTs one
// key twice with If-None-Match and expects the second to fail. That probe runs
// THROUGH this gateway, so passing it is a direct test that the conditional
// headers survive the re-sign. It is also the single most load-bearing property
// here: without it "two nodes can own one cell", in celld's own words.

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

func TestCellS3LiveThroughRealCelld(t *testing.T) {
	if os.Getenv("PT_CELL_LIVE") != "1" {
		t.Skip("live probe: set PT_CELL_LIVE=1 with PT_S3_* in the environment")
	}
	cfg := cellS3ConfigFromEnv()
	if cfg.Bucket == "" || cfg.AccessKey == "" || cfg.SecretKey == "" || cfg.Endpoint == "" {
		t.Fatal("PT_S3_ENDPOINT / PT_S3_REGION / PT_S3_BUCKET / PT_S3_ACCESS_KEY / PT_S3_SECRET_KEY are required")
	}
	celldBin := os.Getenv("PT_CELLD_BIN")
	if celldBin == "" {
		celldBin = "/usr/local/bin/celld"
	}

	// A VIRGIN prefix, always. PEERING.md's operational rule: a celld bucket
	// prefix carries ensemble history, and a prefix that has seen a failed
	// formation poisons every later one.
	org := os.Getenv("PT_CELL_LIVE_ORG")
	if org == "" {
		org = liveOrg(t, cfg, fmt.Sprintf("live_%d", time.Now().UnixNano()))
	}
	t.Logf("org prefix under test: %s", cellS3Prefix(org))

	resetCellS3(t)
	g := &cellS3Gateway{config: cfg, client: &http.Client{Timeout: 2 * time.Minute}}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
	endpoint := "http://" + ln.Addr().String()

	// No source binding: celld connects over loopback here, not from a guest.
	id, err := mintCellS3Identity("sbx_live", org, "")
	if err != nil {
		t.Fatal(err)
	}

	env := append(os.Environ(),
		"AWS_ACCESS_KEY_ID="+id.AccessKey,
		"AWS_SECRET_ACCESS_KEY="+id.SecretKey,
		"AWS_REGION="+cfg.Region,
		"CELLD_NODE=live-0",
	)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, celldBin,
		"--bucket", "s3://"+cfg.Bucket,
		"--endpoint", endpoint,
		"--region", cfg.Region,
		"--listen", "127.0.0.1:18099")
	cmd.Env = env
	out, runErr := cmd.CombinedOutput()
	log := string(out)
	t.Logf("celld output:\n%s", log)

	// celld's storage probe is the assertion. It fails loudly and specifically
	// when conditional writes do not survive, which is what a broken re-sign
	// would look like.
	if strings.Contains(log, "does not keep the conditional-write contract") {
		t.Fatalf("THE GATEWAY BROKE CONDITIONAL WRITES — If-Match/If-None-Match did not survive the re-sign. "+
			"Without them two nodes can own one cell. celld said:\n%s", log)
	}
	if strings.Contains(log, "AccessDenied") || strings.Contains(log, "access denied") {
		t.Fatalf("the gateway refused celld's own requests:\n%s", log)
	}
	// Reaching a missing deployment is SUCCESS for this probe: it means the
	// storage probe passed, credentials resolved, and the only thing absent is
	// an application — which this test never deploys.
	ok := strings.Contains(log, "deploy/current.json") ||
		strings.Contains(log, "no such key") ||
		strings.Contains(log, "listening")
	if !ok {
		t.Fatalf("celld did not get past storage setup (err=%v):\n%s", runErr, log)
	}
	t.Logf("PASS: celld's conditional-write storage probe succeeded THROUGH the gateway")
}

// TestCellS3LiveLatencyOverhead measures what the gateway costs, against the
// same provider, same object size, same process — the only difference being
// whether the request goes straight out or through the re-signing proxy.
//
// The claim in infra/celld/CREDENTIALS.md was that one loopback hop is ~0.6% of
// a Scaleway PUT, because the provider's durable-commit cost is ~90 ms and does
// not vary with payload size. This test is what makes that a measurement rather
// than an argument.
func TestCellS3LiveLatencyOverhead(t *testing.T) {
	if os.Getenv("PT_CELL_LIVE") != "1" {
		t.Skip("live probe: set PT_CELL_LIVE=1 with PT_S3_* in the environment")
	}
	cfg := cellS3ConfigFromEnv()
	if cfg.Bucket == "" || cfg.AccessKey == "" {
		t.Fatal("PT_S3_* required")
	}
	n := 25
	if v := os.Getenv("PT_CELL_LIVE_N"); v != "" {
		fmt.Sscanf(v, "%d", &n)
	}
	org := liveOrg(t, cfg, fmt.Sprintf("lat_%d", time.Now().UnixNano()))
	t.Cleanup(func() { t.Logf("prefix to clean: %s", cellS3Prefix(org)) })

	resetCellS3(t)
	g := &cellS3Gateway{config: cfg, client: &http.Client{Timeout: 2 * time.Minute}}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
	id, err := mintCellS3Identity("sbx_lat", org, "")
	if err != nil {
		t.Fatal(err)
	}

	// 64 KiB: the size a celld LTX segment lands near, and the size the earlier
	// decomposition showed costs the same as one byte.
	payload := make([]byte, 64<<10)
	for i := range payload {
		payload[i] = byte(i)
	}

	direct := runLatencySamples(t, n, func(i int) (int, error) {
		return putDirectToProvider(cfg, fmt.Sprintf("%slat/direct-%d", cellS3Prefix(org), i), payload)
	})
	viaGw := runLatencySamples(t, n, func(i int) (int, error) {
		return putThroughGateway(t, ln.Addr().String(), id, cfg, fmt.Sprintf("lat/gw-%d", i), payload)
	})

	t.Logf("PUT %d KiB x %d", len(payload)>>10, n)
	t.Logf("  direct to provider   p50=%.1fms p90=%.1fms min=%.1fms", direct.p50, direct.p90, direct.min)
	t.Logf("  through the gateway  p50=%.1fms p90=%.1fms min=%.1fms", viaGw.p50, viaGw.p90, viaGw.min)
	delta := viaGw.p50 - direct.p50
	t.Logf("  ADDED BY THE GATEWAY p50 %+.1fms (%+.1f%% of the direct p50)", delta, 100*delta/direct.p50)
}

type latSummary struct{ p50, p90, min float64 }

func runLatencySamples(t *testing.T, n int, do func(int) (int, error)) latSummary {
	t.Helper()
	ms := make([]float64, 0, n)
	for i := 0; i < n; i++ {
		start := time.Now()
		status, err := do(i)
		el := float64(time.Since(start).Microseconds()) / 1000.0
		if err != nil {
			t.Fatalf("sample %d: %v", i, err)
		}
		if status < 200 || status >= 300 {
			t.Fatalf("sample %d: status %d", i, status)
		}
		ms = append(ms, el)
	}
	sort.Float64s(ms)
	return latSummary{p50: ms[len(ms)/2], p90: ms[(len(ms)*9)/10], min: ms[0]}
}

func putDirectToProvider(cfg cellS3Config, key string, body []byte) (int, error) {
	endpoint, err := canonicalS3Endpoint(cfg.Endpoint)
	if err != nil {
		return 0, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return 0, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + cfg.Bucket + "/" + key
	req, err := http.NewRequest(http.MethodPut, u.String(), bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.ContentLength = int64(len(body))
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signer.SignV4(*req, cfg.AccessKey, cfg.SecretKey, "", cfg.Region)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, nil
}

// putThroughGateway signs as the GUEST would, so the measured path includes the
// gateway's own signature verification, not only its forwarding.
func putThroughGateway(t *testing.T, addr string, id *cellS3Identity, cfg cellS3Config, key string, body []byte) (int, error) {
	t.Helper()
	target := "http://" + addr + "/" + cfg.Bucket + "/" + key
	req, err := http.NewRequest(http.MethodPut, target, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.ContentLength = int64(len(body))
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signer.SignV4(*req, id.AccessKey, id.SecretKey, "", cfg.Region)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, nil
}

// liveOrg mints the org id a live test runs under AND registers the cleanup
// that removes it from the bucket.
//
// The two belong together. Every live test in this package generated a fresh
// org prefix and none of them ever deleted it, so a real Scaleway bucket
// accumulated 380 objects across 14 abandoned prefixes — sitting directly in
// `orgs/`, which is the namespace PRODUCTION cells will occupy. The standing
// rule for this work is that a live test hands the host back byte-identically;
// a bucket is part of the host's state even though it does not live on it.
//
// Returning the id from the same call that registers the cleanup is what stops
// this recurring: there is no way to get a prefix without also arranging for it
// to go away.
func liveOrg(t *testing.T, cfg cellS3Config, name string) string {
	t.Helper()
	t.Cleanup(func() { livePurgePrefix(t, cfg, cellS3Prefix(name)) })
	return name
}

// livePurgePrefix deletes every object under a prefix, straight at the provider
// with the host's own credentials — not through the gateway, which is the thing
// under test and must not be trusted to clean up after it.
func livePurgePrefix(t *testing.T, cfg cellS3Config, prefix string) {
	t.Helper()
	client := &http.Client{Timeout: 30 * time.Second}
	base := cfg.Endpoint
	if !strings.HasPrefix(base, "http") {
		base = "https://" + base
	}

	send := func(method, path, rawQuery string) (int, []byte) {
		u, err := url.Parse(base)
		if err != nil {
			return 0, nil
		}
		u.Path = "/" + cfg.Bucket + path
		u.RawQuery = rawQuery
		req, err := http.NewRequest(method, u.String(), nil)
		if err != nil {
			return 0, nil
		}
		// The SHA-256 of an empty body: every request here is bodiless, and
		// minio's signer needs the hash set before it signs.
		req.Header.Set("X-Amz-Content-Sha256", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
		signer.SignV4(*req, cfg.AccessKey, cfg.SecretKey, "", cfg.Region)
		resp, err := client.Do(req)
		if err != nil {
			return 0, nil
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		return resp.StatusCode, b
	}

	var deleted int
	for page := 0; page < 100; page++ {
		code, body := send(http.MethodGet, "", "list-type=2&max-keys=1000&prefix="+url.QueryEscape(prefix))
		if code != 200 {
			t.Logf("live cleanup: could not list %s (status %d) — prefix may be left behind", prefix, code)
			return
		}
		var lr struct {
			Contents    []struct{ Key string }
			IsTruncated bool
		}
		if err := xml.Unmarshal(body, &lr); err != nil {
			t.Logf("live cleanup: unreadable listing for %s: %v", prefix, err)
			return
		}
		if len(lr.Contents) == 0 {
			break
		}
		for _, o := range lr.Contents {
			// One DELETE per key, straight at the provider: batch DeleteObjects
			// is a rewrite the gateway does (TestCellS3LiveDeleteObjects), and the
			// cleanup must not depend on the thing under test.
			if code, _ := send(http.MethodDelete, "/"+o.Key, ""); code == 204 || code == 200 {
				deleted++
			}
		}
		if !lr.IsTruncated {
			break
		}
	}
	if deleted > 0 {
		t.Logf("live cleanup: removed %d objects under %s", deleted, prefix)
	}
	// Prove it, the same way liveRestore proves the interfaces are gone.
	if code, body := send(http.MethodGet, "", "list-type=2&max-keys=1&prefix="+url.QueryEscape(prefix)); code == 200 {
		var lr struct{ Contents []struct{ Key string } }
		if xml.Unmarshal(body, &lr) == nil && len(lr.Contents) > 0 {
			t.Errorf("live test did not clean the bucket: %s still holds %s", prefix, lr.Contents[0].Key)
		}
	}
}

// TestCellS3LiveDeleteObjects drives celld 0.6's batch delete — every R2
// delete() and every GC sweep — through the gateway against the real provider.
// The fake-provider tests pin what the gateway SENDS; only a real provider can
// say whether it accepts it (the re-signed POST, the rewritten XML, the
// recomputed Content-MD5) and what the answer looks like coming back.
func TestCellS3LiveDeleteObjects(t *testing.T) {
	if os.Getenv("PT_CELL_LIVE") != "1" {
		t.Skip("live probe: set PT_CELL_LIVE=1 with PT_S3_* in the environment")
	}
	cfg := cellS3ConfigFromEnv()
	if cfg.Bucket == "" || cfg.AccessKey == "" {
		t.Fatal("PT_S3_* required")
	}
	org := liveOrg(t, cfg, fmt.Sprintf("del_%d", time.Now().UnixNano()))
	resetCellS3(t)
	g := &cellS3Gateway{config: cfg, client: &http.Client{Timeout: 2 * time.Minute}}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
	id, err := mintCellS3Identity("sbx_del", org, "")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()

	// The shape a Worker folder gives the keys: workers/<name>/r2/<bucket>/...
	keys := []string{"workers/w1/r2/parity-r2/one", "workers/w1/r2/parity-r2/two"}
	for _, k := range keys {
		if code, err := putThroughGateway(t, addr, id, cfg, k, []byte("x")); err != nil || code != 200 {
			t.Fatalf("PUT %q: %d %v", k, code, err)
		}
	}

	var body strings.Builder
	body.WriteString(`<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>false</Quiet>`)
	for _, k := range keys {
		body.WriteString("<Object><Key>")
		_ = xml.EscapeText(&body, []byte(k))
		body.WriteString("</Key></Object>")
	}
	body.WriteString("</Delete>")
	req, err := http.NewRequest(http.MethodPost, "http://"+addr+"/"+cfg.Bucket+"/?delete", strings.NewReader(body.String()))
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = int64(body.Len())
	req.Header.Set("Content-Type", "application/xml")
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signer.SignV4(*req, id.AccessKey, id.SecretKey, "", cfg.Region)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	t.Logf("DeleteObjects through the gateway: %d\n%s", resp.StatusCode, raw)
	if resp.StatusCode != 200 {
		t.Fatalf("the provider refused the gateway's DeleteObjects: %d %s", resp.StatusCode, raw)
	}
	var res struct {
		Deleted []struct{ Key string }
		Error   []struct{ Key, Code, Message string }
	}
	if err := xml.Unmarshal(raw, &res); err != nil {
		t.Fatalf("unreadable DeleteResult: %v", err)
	}
	if len(res.Error) > 0 {
		t.Fatalf("the provider failed keys: %+v", res.Error)
	}
	got := map[string]bool{}
	for _, d := range res.Deleted {
		got[d.Key] = true
	}
	for _, k := range keys {
		if !got[k] {
			t.Fatalf("%q is not in <Deleted> in the guest's namespace: %+v", k, res.Deleted)
		}
		// And it is actually gone, read straight at the provider.
		u := strings.TrimRight(cfg.Endpoint, "/")
		if !strings.HasPrefix(u, "http") {
			u = "https://" + u
		}
		scoped, _ := cellS3ScopeKey(org, k)
		hr, _ := http.NewRequest(http.MethodHead, u+"/"+cfg.Bucket+"/"+(&url.URL{Path: scoped}).EscapedPath(), nil)
		hr.Header.Set("X-Amz-Content-Sha256", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
		signer.SignV4(*hr, cfg.AccessKey, cfg.SecretKey, "", cfg.Region)
		if r, err := http.DefaultClient.Do(hr); err != nil || r.StatusCode != 404 {
			st := 0
			if r != nil {
				st = r.StatusCode
			}
			t.Fatalf("%q still exists at the provider after a 200 delete (HEAD %d, %v)", k, st, err)
		}
	}
}

// TestCellS3LiveThroughputOverhead measures the gateway under the load a
// takeover puts on it: celld re-uploading a paged database as many concurrent
// 5 MiB parts. One such part once took over celld's 30 s client deadline on a
// dev host. The question this answers is whether the gateway costs throughput
// at that concurrency, or whether the host's own uplink was simply full —
// direct and gateway runs go back to back, same host, same provider.
//
// Run it ON A HOST: from a laptop it measures the laptop's uplink.
func TestCellS3LiveThroughputOverhead(t *testing.T) {
	if os.Getenv("PT_CELL_LIVE") != "1" {
		t.Skip("live probe: set PT_CELL_LIVE=1 with PT_S3_* in the environment")
	}
	cfg := cellS3ConfigFromEnv()
	if cfg.Bucket == "" || cfg.AccessKey == "" {
		t.Fatal("PT_S3_* required")
	}
	conc, parts := 16, 48
	if v := os.Getenv("PT_CELL_LIVE_CONC"); v != "" {
		fmt.Sscanf(v, "%d", &conc)
	}
	if v := os.Getenv("PT_CELL_LIVE_PARTS"); v != "" {
		fmt.Sscanf(v, "%d", &parts)
	}
	org := liveOrg(t, cfg, fmt.Sprintf("thr_%d", time.Now().UnixNano()))
	resetCellS3(t)
	g := &cellS3Gateway{config: cfg, client: &http.Client{Timeout: 5 * time.Minute, Transport: cellS3Transport()}}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
	id, err := mintCellS3Identity("sbx_thr", org, "")
	if err != nil {
		t.Fatal(err)
	}
	part := make([]byte, 5<<20)
	for i := range part {
		part[i] = byte(i * 7)
	}

	run := func(label string, put func(i int) (int, error)) {
		start := time.Now()
		sem := make(chan struct{}, conc)
		var mu sync.Mutex
		var worst time.Duration
		failed := 0
		var wg sync.WaitGroup
		for i := 0; i < parts; i++ {
			wg.Add(1)
			sem <- struct{}{}
			go func(i int) {
				defer wg.Done()
				defer func() { <-sem }()
				t0 := time.Now()
				code, err := put(i)
				el := time.Since(t0)
				mu.Lock()
				defer mu.Unlock()
				if err != nil || code != 200 {
					failed++
				}
				if el > worst {
					worst = el
				}
			}(i)
		}
		wg.Wait()
		el := time.Since(start)
		mb := float64(parts*len(part)) / (1 << 20)
		t.Logf("%-8s %d x 5 MiB at concurrency %d: %.1fs, %.1f MiB/s, slowest part %.1fs, failed %d",
			label, parts, conc, el.Seconds(), mb/el.Seconds(), worst.Seconds(), failed)
		if failed > 0 {
			t.Errorf("%s: %d part(s) failed", label, failed)
		}
	}
	run("direct", func(i int) (int, error) {
		return putDirectToProvider(cfg, fmt.Sprintf("%sthr/direct-%d", cellS3Prefix(org), i), part)
	})
	run("gateway", func(i int) (int, error) {
		return putThroughGateway(t, ln.Addr().String(), id, cfg, fmt.Sprintf("thr/gw-%d", i), part)
	})
}
