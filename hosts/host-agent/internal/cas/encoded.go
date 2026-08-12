package cas

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// VerifyEncodedChunk validates an immutable CAS wire object before a regional
// cache publishes it. The object key remains the SHA-256 of decoded plaintext,
// so both legacy raw objects and v2 zstd objects are accepted safely.
func VerifyEncodedChunk(wantSHA string, encoded []byte) error {
	raw, err := decodeChunk(encoded)
	if err != nil {
		return err
	}
	// The last object in a manifest can be shorter than ChunkSize. Empty and
	// oversized plaintext are never valid CAS chunks.
	if len(raw) == 0 || len(raw) > ChunkSize {
		return fmt.Errorf("decoded chunk size %d, want 1..%d", len(raw), ChunkSize)
	}
	sum := sha256.Sum256(raw)
	if got := hex.EncodeToString(sum[:]); got != wantSHA {
		return fmt.Errorf("decoded chunk sha256 %s, want %s", got, wantSHA)
	}
	return nil
}
