package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestCellOperatorTokenLive: the host side of the operator token with the real
// patched celld (kortix-ai/celld v0.6.3-pt.1) through the real gateway against
// the real provider. The token is the one THIS agent derives (cellS3GuestEnv →
// cellOperatorToken), not one the test invents:
//
//  1. a Worker's own fetch to the internal listener is refused (401);
//  2. the host's /state poll (readCellState) answers with the cell's token;
//  3. another sandbox's token is refused;
//  4. the real infra/celld/celld-stop.sh preserve-stops the node through the
//     token, without falling back to SIGTERM;
//  5. a fresh node reads the Durable Object back from the bucket.
//
// Needs PT_CELL_LIVE=1, PT_S3_*, PT_CELLD_BIN pointing at the PATCHED celld,
// and esbuild on PATH. It runs celld-stop.sh, which stops every process named
// celld on the machine: run it where only this test's node runs.
func TestCellOperatorTokenLive(t *testing.T) {
	if os.Getenv("PT_CELL_LIVE") != "1" {
		t.Skip("live probe: set PT_CELL_LIVE=1 with PT_S3_* in the environment")
	}
	cfg := cellS3ConfigFromEnv()
	if cfg.Bucket == "" || cfg.AccessKey == "" || cfg.SecretKey == "" || cfg.Endpoint == "" {
		t.Fatal("PT_S3_* required")
	}
	bin := os.Getenv("PT_CELLD_BIN")
	if bin == "" {
		t.Skip("set PT_CELLD_BIN to the patched celld")
	}
	if _, err := exec.LookPath("esbuild"); err != nil {
		t.Skip("celld deploy needs esbuild on PATH")
	}
	withCellRecoveryHost(t) // a scratch host secret: the token below is derived from it

	org := liveOrg(t, cfg, fmt.Sprintf("optok_%d", time.Now().UnixNano()))
	fleet := cellS3Fleet{Org: org, Worker: "ptcell"}
	resetCellS3(t)
	g := &cellS3Gateway{config: cfg, client: &http.Client{Timeout: 2 * time.Minute, Transport: cellS3Transport()}}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
	endpoint := "http://" + ln.Addr().String()

	const sbx = "sbx_optoken_live"
	id, err := mintCellS3Identity(sbx, org, fleet.Worker, "")
	if err != nil {
		t.Fatal(err)
	}
	guest := cellS3GuestEnv(id, cfg)
	token := guest["CELLD_OPERATOR_TOKEN"]
	if token == "" {
		t.Fatal("the guest env carries no operator token")
	}
	storage := []string{"--bucket", cellWorkerBucket(cfg.Bucket, fleet), "--endpoint", endpoint, "--region", cfg.Region}
	base := []string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir(),
		"AWS_ACCESS_KEY_ID=" + id.AccessKey, "AWS_SECRET_ACCESS_KEY=" + id.SecretKey, "AWS_REGION=" + cfg.Region,
	}
	internal := freeLoopbackPort(t)
	public := freeLoopbackPort(t)
	nodeArgs := append(append([]string{}, storage...),
		"--listen", fmt.Sprintf("127.0.0.1:%d", public),
		"--internal-listen", fmt.Sprintf("127.0.0.1:%d", internal),
		"--advertise", fmt.Sprintf("127.0.0.1:%d", internal))
	node := startLiveCelldNode(t, bin, append(base, "CELLD_NODE=optok-a", "CELLD_OPERATOR_TOKEN="+token), nodeArgs...)

	waitUntil := func(what string, d time.Duration, ok func() bool) {
		t.Helper()
		deadline := time.Now().Add(d)
		for time.Now().Before(deadline) {
			if ok() {
				return
			}
			time.Sleep(250 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s:\n%s", what, node.log())
	}
	waitUntil("awaiting_initial_deployment", 60*time.Second, func() bool {
		return strings.Contains(node.log(), "awaiting_initial_deployment")
	})
	proj := t.TempDir()
	for _, f := range []string{"index.js", "wrangler.json"} {
		b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "infra", "celld", "testdata", "worker", f))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(proj, f), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dep := exec.Command(bin, append([]string{"deploy", proj}, storage...)...)
	dep.Env = base
	if out, err := dep.CombinedOutput(); err != nil {
		t.Fatalf("celld deploy: %v\n%s", err, out)
	}
	getJSON := func(port int, path string, v any) int {
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d%s", port, path))
		if err != nil {
			return 0
		}
		defer resp.Body.Close()
		_ = json.NewDecoder(resp.Body).Decode(v)
		return resp.StatusCode
	}
	waitUntil("the deployment to serve", 90*time.Second, func() bool { return getJSON(public, "/?c=optok", &struct{}{}) == 200 })
	for i := 0; i < 3; i++ {
		getJSON(public, "/inc?c=optok", &struct{}{})
	}

	// 1. The Worker's own fetch to the internal listener.
	var egress struct {
		OK     bool `json:"ok"`
		Status int  `json:"status"`
	}
	target := url.QueryEscape(fmt.Sprintf("http://127.0.0.1:%d/state", internal))
	if getJSON(public, "/egress?u="+target, &egress) != 200 || egress.Status != http.StatusUnauthorized {
		t.Fatalf("a Worker's fetch to /state answered %+v, want 401", egress)
	}

	// 2. The host's poll, with the token this agent derives.
	old := cellStatePort
	cellStatePort = fmt.Sprint(internal)
	t.Cleanup(func() { cellStatePort = old })
	s, err := readCellState(sbx, "127.0.0.1")
	if err != nil {
		t.Fatalf("the host's /state poll failed with the cell's own token: %v", err)
	}
	if s["residents"] == nil {
		t.Fatalf("summary: %+v", s)
	}
	// 3. Another sandbox's token opens nothing.
	if _, err := readCellState("sbx_someone_else", "127.0.0.1"); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("another sandbox's token was accepted: %v", err)
	}

	// 4. The real stop script, preserve mode.
	stopDir := t.TempDir()
	stop := exec.Command("sh", filepath.Join("..", "..", "..", "..", "infra", "celld", "celld-stop.sh"), "30", "preserve")
	stop.Env = append(os.Environ(), "CELLD_STOP_MARKER="+filepath.Join(stopDir, "stopping"), "CELLD_LOG_DIR="+stopDir)
	out, err := stop.CombinedOutput()
	if err != nil {
		t.Fatalf("celld-stop.sh: %v\n%s", err, out)
	}
	if strings.Contains(string(out), "SIGTERM instead") || !strings.Contains(string(out), "exited cleanly (preserve)") {
		t.Fatalf("celld-stop.sh did not take the authorised preserve path:\n%s", out)
	}
	select {
	case <-node.done:
	case <-time.After(30 * time.Second):
		t.Fatal("the node did not exit after the preserve stop")
	}

	// 5. A fresh node, same sandbox, reads the object back.
	node = startLiveCelldNode(t, bin, append(base, "CELLD_NODE=optok-a", "CELLD_OPERATOR_TOKEN="+token), nodeArgs...)
	var got struct{ N int }
	waitUntil("the restored Durable Object", 90*time.Second, func() bool {
		return getJSON(public, "/?c=optok", &got) == 200 && got.N == 3
	})
	t.Logf("PASS: Worker 401, host poll 200 with its derived token, foreign token 401, preserve stop authorised, n=%d read back", got.N)
}
