package cas

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// DecodeVerifyEncodedChunk validates an immutable CAS wire object and returns
// its decoded plaintext. The object key remains the SHA-256 of decoded
// plaintext, so both legacy raw objects and v2 zstd objects are accepted
// safely. Returning the plaintext lets the regional-cache fast path feed the
// endpoint breaker and publish L1 with one decode instead of decompressing
// every L2 hit twice during a resume burst.
func DecodeVerifyEncodedChunk(wantSHA string, encoded []byte) ([]byte, error) {
	raw, err := decodeChunk(encoded)
	if err != nil || (len(raw) > 0 && len(raw) <= ChunkSize && hexSHA(raw) != wantSHA) {
		// A raw chunk that starts with the v2 magic, stored bare before
		// producers wrapped such chunks, is still those bytes.
		if len(encoded) <= ChunkSize && hexSHA(encoded) == wantSHA {
			return encoded, nil
		}
	}
	if err != nil {
		return nil, err
	}
	// The last object in a manifest can be shorter than ChunkSize. Empty and
	// oversized plaintext are never valid CAS chunks.
	if len(raw) == 0 || len(raw) > ChunkSize {
		return nil, fmt.Errorf("decoded chunk size %d, want 1..%d", len(raw), ChunkSize)
	}
	sum := sha256.Sum256(raw)
	if got := hex.EncodeToString(sum[:]); got != wantSHA {
		return nil, fmt.Errorf("decoded chunk sha256 %s, want %s", got, wantSHA)
	}
	return raw, nil
}

// VerifyEncodedChunk is the compatibility wrapper used by callers that only
// need the integrity decision.
func VerifyEncodedChunk(wantSHA string, encoded []byte) error {
	_, err := DecodeVerifyEncodedChunk(wantSHA, encoded)
	return err
}

func hexSHA(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
