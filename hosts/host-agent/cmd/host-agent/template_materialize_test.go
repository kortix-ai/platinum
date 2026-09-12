package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func templateMaterializePayload(t *testing.T, rootfsPath string) json.RawMessage {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"templateId":       "tpl_exact_generation",
		"manifestS3Key":    "templates/tpl_exact_generation/manifest.json",
		"manifestS3Bucket": "platinum-test",
		"rootfsPath":       rootfsPath,
		"totalSizeBytes":   4096,
	})
	if err != nil {
		t.Fatal(err)
	}
	return payload
}

func TestTemplateMaterializeValidatesExistingRootfsThroughCAS(t *testing.T) {
	rootfsPath := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(rootfsPath, []byte("stale generation"), 0o600); err != nil {
		t.Fatal(err)
	}

	calls := 0
	result, err := runTemplateMaterializeCommand(
		context.Background(),
		templateMaterializePayload(t, rootfsPath),
		func(_ context.Context, bucket, templateID, manifestKey, target string, size int64) error {
			calls++
			if bucket != "platinum-test" || templateID != "tpl_exact_generation" {
				t.Fatalf("unexpected identity: bucket=%q template=%q", bucket, templateID)
			}
			if manifestKey != "templates/tpl_exact_generation/manifest.json" {
				t.Fatalf("manifest key = %q", manifestKey)
			}
			if target != rootfsPath || size != 4096 {
				t.Fatalf("target=%q size=%d", target, size)
			}
			return nil
		},
	)

	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("MaterializeFrom calls = %d, want 1 for an existing file", calls)
	}
	if result["templateId"] != "tpl_exact_generation" {
		t.Fatalf("result = %#v", result)
	}
}

func TestTemplateMaterializeReportsValidationAndCASFailures(t *testing.T) {
	if _, err := runTemplateMaterializeCommand(context.Background(), json.RawMessage(`{}`), nil); err == nil ||
		!strings.Contains(err.Error(), "manifestS3Key and rootfsPath are required") {
		t.Fatalf("missing payload error = %v", err)
	}

	want := errors.New("manifest freshness unavailable")
	_, err := runTemplateMaterializeCommand(
		context.Background(),
		templateMaterializePayload(t, filepath.Join(t.TempDir(), "rootfs.ext4")),
		func(context.Context, string, string, string, string, int64) error { return want },
	)
	if err == nil || !strings.Contains(err.Error(), want.Error()) {
		t.Fatalf("CAS failure = %v", err)
	}
}
