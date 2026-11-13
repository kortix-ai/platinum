package main

import (
	"strings"
	"testing"
)

// A worker is a folder under the org prefix, and the guest learns it through
// CELLD_BUCKET alone. There is no worker-less form any more: the org root holds
// every Worker's folder, so it is not a bucket a cell may be handed.
func TestCellWorkerIsAFolderUnderTheOrgRoot(t *testing.T) {
	id := &cellS3Identity{SandboxID: "sbx_1", OrgID: "org_1", Worker: "pi-agent", AccessKey: "PTCELLx", SecretKey: "s"}
	cfg := cellS3Config{Bucket: "bkt", Region: "fr-par"}
	if got := cellS3GuestEnv(id, cfg)["CELLD_BUCKET"]; got != "s3://bkt/workers/pi-agent" {
		t.Fatalf("worker folder: got %q", got)
	}
}

// The name is a path segment the guest will write under; nothing that could
// leave the folder is a name.
func TestCellWorkerNameIsOnePlainSegment(t *testing.T) {
	for _, ok := range []string{"pi", "pi-agent", "a1", strings.Repeat("a", 63)} {
		if !validCellWorkerName(ok) {
			t.Errorf("%q should be a valid worker name", ok)
		}
	}
	for _, bad := range []string{"", "-pi", "Pi", "pi agent", "pi/agent", "../pi", "pi.agent", strings.Repeat("a", 64)} {
		if validCellWorkerName(bad) {
			t.Errorf("%q must be refused", bad)
		}
	}
	if _, err := prepareCellStorage("sbx_1", "org_1", "../escape"); err == nil || !strings.Contains(err.Error(), "worker") {
		t.Fatalf("prepareCellStorage must refuse a bad worker name by name, got %v", err)
	}
}
