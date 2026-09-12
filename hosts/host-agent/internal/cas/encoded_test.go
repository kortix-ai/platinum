package cas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func TestVerifyEncodedChunkRawAndZstd(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, ChunkSize)
	tail := bytes.Repeat([]byte{0x24}, 137)
	for name, plaintext := range map[string][]byte{"full": raw, "short_tail": tail} {
		t.Run(name, func(t *testing.T) {
			sum := sha256.Sum256(plaintext)
			sha := hex.EncodeToString(sum[:])
			for _, blob := range [][]byte{plaintext, encodeChunk(plaintext)} {
				if err := VerifyEncodedChunk(sha, blob); err != nil {
					t.Fatalf("VerifyEncodedChunk: %v", err)
				}
			}
		})
	}
	shaSum := sha256.Sum256(raw)
	sha := hex.EncodeToString(shaSum[:])
	if err := VerifyEncodedChunk(stringsOfA(), raw); err == nil {
		t.Fatal("wrong hash accepted")
	}
	if err := VerifyEncodedChunk(sha, nil); err == nil {
		t.Fatal("empty chunk accepted")
	}
	oversized := bytes.Repeat([]byte{0x42}, ChunkSize+1)
	oversizedSum := sha256.Sum256(oversized)
	if err := VerifyEncodedChunk(hex.EncodeToString(oversizedSum[:]), oversized); err == nil {
		t.Fatal("oversized chunk accepted")
	}
}

func stringsOfA() string {
	return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
