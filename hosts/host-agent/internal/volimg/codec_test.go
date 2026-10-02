package volimg

import (
	"bytes"
	"crypto/rand"
	"testing"
)

// A user file whose first block is random bytes after the envelope magic must
// read back: stored bare, Decode would take it for a zstd frame.
func TestEncodeWrapsMagicPrefixedBlock(t *testing.T) {
	raw := make([]byte, BlockSize)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	copy(raw, envelope[:])
	for _, on := range []bool{true, false} {
		prev := compress
		compress = on
		got, err := Decode(Encode(raw))
		compress = prev
		if err != nil || !bytes.Equal(got, raw) {
			t.Fatalf("compress=%v: round trip lost the block (err=%v)", on, err)
		}
	}
}
