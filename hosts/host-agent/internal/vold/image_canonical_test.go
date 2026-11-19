package vold

import "testing"

// See volimg/image_canonical_test.go: vold renders image.json the way the
// control plane does for a grown fork (apps/api src/vol/grow.ts).
func TestImageDescCanonicalMatchesTheControlPlane(t *testing.T) {
	s := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	d := ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: 8 << 30, SegmentBlocks: SegmentBlocks, Segments: []*string{&s, nil}, FS: ImageFS{Type: "ext4", BlockSize: 4096, UUID: "x"}, NonZeroBlocks: 3}
	want := `{"v":1,"blockSize":1048576,"sizeBytes":8589934592,"segmentBlocks":4096,"segments":["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",null],"fs":{"type":"ext4","blockSize":4096,"uuid":"x"},"nonZeroBlocks":3}`
	if got := string(d.Canonical()); got != want {
		t.Fatalf("image.json\n got %s\nwant %s", got, want)
	}
	if _, err := ParseImageDesc([]byte(want)); err != nil {
		t.Fatal(err)
	}
}
