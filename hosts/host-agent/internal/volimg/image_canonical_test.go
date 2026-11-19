package volimg

import "testing"

// The control plane writes a grown fork's image.json itself (apps/api
// src/vol/grow.ts encodeImageJson): both must render the same descriptor to
// the same bytes, since imageSha is their sha256. grow.test.ts pins the same
// string.
func TestImageDescMarshalMatchesTheControlPlane(t *testing.T) {
	d := ImageDesc{SizeBytes: 8 << 30, Segments: []string{"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", ""}, FS: FSInfo{Type: "ext4", BlockSize: 4096, UUID: "x"}, NonZeroBlocks: 3}
	want := `{"v":1,"blockSize":1048576,"sizeBytes":8589934592,"segmentBlocks":4096,"segments":["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",null],"fs":{"type":"ext4","blockSize":4096,"uuid":"x"},"nonZeroBlocks":3}`
	if got := string(d.Marshal()); got != want {
		t.Fatalf("image.json\n got %s\nwant %s", got, want)
	}
}
