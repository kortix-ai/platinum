package cas

import "testing"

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
