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

// A bare raw chunk that starts with the v2 magic is accepted as its own
// bytes, whether or not it decodes; one flipped byte of any form is refused.
func TestDecodeVerifyEncodedChunkForms(t *testing.T) {
	magic := encodeChunk([]byte("inner"))
	for name, c := range map[string]struct{ plain, stored []byte }{
		"raw":                 {[]byte("plain bytes"), []byte("plain bytes")},
		"zstd":                {[]byte("plain bytes"), encodeChunk([]byte("plain bytes"))},
		"bare magic, garbage": {append(magic[:4:4], "not zstd"...), append(magic[:4:4], "not zstd"...)},
		"bare magic, decodes": {magic, magic},
	} {
		sum := sha256.Sum256(c.plain)
		sha := hex.EncodeToString(sum[:])
		got, err := DecodeVerifyEncodedChunk(sha, c.stored)
		if err != nil || string(got) != string(c.plain) {
			t.Errorf("%s: %q, %v; want the plain bytes", name, got, err)
		}
		for i := range c.stored {
			bad := append([]byte(nil), c.stored...)
			bad[i] ^= 0x40
			if got, err := DecodeVerifyEncodedChunk(sha, bad); err == nil && string(got) != string(c.plain) {
				t.Errorf("%s: accepted other bytes with byte %d flipped", name, i)
			}
		}
	}
}

// A good chunk is hashed once: checking one allocates what one hash does.
func TestDecodeVerifyHashesOnce(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, ChunkSize)
	sha := hexSHA(raw)
	var sink string
	one := testing.AllocsPerRun(20, func() { sink = hexSHA(raw) })
	got := testing.AllocsPerRun(20, func() {
		if _, err := DecodeVerifyEncodedChunk(sha, raw); err != nil {
			t.Fatal(err)
		}
	})
	if got != one || sink != sha {
		t.Fatalf("checking a chunk allocates %v times, one hash %v", got, one)
	}
}
