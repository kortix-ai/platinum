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
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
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
		org = fmt.Sprintf("live_%d", time.Now().UnixNano())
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
