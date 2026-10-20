package main

import (
	"strings"
	"testing"
)

// celld 0.5+ refuses to start while ANY CELLD_VAR_* is set, and the ones this
// agent used to inject handed the gateway identity to every Worker as
// env.PT_S3_*. celld 0.6 serves R2 natively with its own bucket client, so the
// guest gets the credential celld needs and nothing a Worker can read.
func TestCellGuestEnvHandsTheWorkerNoCredential(t *testing.T) {
	id := &cellS3Identity{SandboxID: "sbx_01TEST", AccessKey: "AK", SecretKey: "SK"}
	cfg := cellS3Config{Bucket: "daytonah", Region: "fr-par"}
	for _, env := range []map[string]string{cellS3GuestEnvFor(id, cfg, "shop"), cellS3GuestEnv(id, cfg)} {
		for k := range env {
			if strings.HasPrefix(k, "CELLD_VAR_") {
				t.Errorf("%s is set: celld 0.6 refuses to start, and it is a credential in the Worker's env", k)
			}
		}
		if env["AWS_ACCESS_KEY_ID"] != "AK" || env["S3_ENDPOINT"] == "" {
			t.Fatalf("celld itself still needs its bucket identity: %v", env)
		}
	}
}
