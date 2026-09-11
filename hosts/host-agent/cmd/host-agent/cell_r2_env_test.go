package main

import "testing"

// A Worker's R2 binding reads PT_S3_* from its env; celld forwards CELLD_VAR_X
// as X. The guest gets the gateway identity it already holds, scoped by the
// bindings to workers/<name>/r2/<bucket>/ — nothing new to leak, and a bucket
// name in a wrangler config cannot escape the worker folder.
func TestCellGuestEnvCarriesR2ForTheWorker(t *testing.T) {
	id := &cellS3Identity{SandboxID: "sbx_01TEST", AccessKey: "AK", SecretKey: "SK"}
	cfg := cellS3Config{Bucket: "daytonah", Region: "fr-par"}
	env := cellS3GuestEnvFor(id, cfg, "shop")
	want := map[string]string{
		"ENDPOINT":      env["CELLD_ENDPOINT"], // the gateway celld itself talks to
		"ACCESS_KEY_ID": id.AccessKey, "SECRET_ACCESS_KEY": id.SecretKey,
		"REGION": "fr-par", "BUCKET": "daytonah", "PREFIX": "workers/shop/r2/",
	}
	for field, v := range want {
		if got := env[cellR2EnvKey(field)]; got != v {
			t.Errorf("%s = %q, want %q", cellR2EnvKey(field), got, v)
		}
	}
	if env[cellR2EnvKey("ENDPOINT")] == "" {
		t.Fatal("no endpoint at all — that is the failure this fixes")
	}
	if p := cellS3GuestEnv(id, cfg)[cellR2EnvKey("PREFIX")]; p != "r2/" {
		t.Errorf("a cell with no worker keeps R2 beside its own state: prefix %q, want r2/", p)
	}
}
