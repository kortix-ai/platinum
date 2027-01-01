package cas

import (
	"context"
	"testing"
)

func TestWarmerPressureDoesNotClaimCompleteAndCanResume(t *testing.T) {
	_, mc, prefix, _, key, _ := newRetryFake(t)
	prev := LocalChunkDir
	LocalChunkDir = t.TempDir()
	t.Cleanup(func() { LocalChunkDir = prev })
	checks := 0
	paused := true
	w := NewWarmerWithMaterializer(mc, "cas-test", func() bool {
		checks++
		return paused && checks > 1 // one chunk scheduled, then pressure rises
	}, NewMaterializer(mc, "cas-test", prefix))
	target := WarmTarget{TemplateID: "pressure-retry", ManifestS3Key: key}
	if err := w.warmOne(context.Background(), target); err == nil {
		t.Fatal("partial prefetch reported success; Run would mark it permanently warmed")
	}
	paused = false
	if err := w.warmOne(context.Background(), target); err != nil {
		t.Fatalf("prefetch did not recover after pressure cleared: %v", err)
	}
}

func TestNewWarmerWithMaterializerSharesResolver(t *testing.T) {
	materializer := NewMaterializerWithOptions(nil, "origin-bucket", "", MaterializerOptions{})
	w := NewWarmerWithMaterializer(nil, "origin-bucket", nil, materializer)
	if w.materializer != materializer {
		t.Fatal("warmer did not retain the shared materializer")
	}
	if w.throttle == nil {
		t.Fatal("nil throttle was not defaulted")
	}
}

func TestNewWarmerLegacyConstructorStillBuildsResolver(t *testing.T) {
	w := NewWarmer(nil, "origin-bucket", nil)
	if w.materializer == nil {
		t.Fatal("legacy constructor did not build a materializer")
	}
	if w.materializer.encodedChunkCache != nil {
		t.Fatal("legacy constructor unexpectedly enabled regional cache")
	}
}
