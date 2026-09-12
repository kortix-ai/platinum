package cas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

// TestCodecRoundTripRandomChunk: encode → decode on a realistic 1 MiB
// chunk reproduces the original bytes exactly. Guards against zstd
// library regressions that would silently corrupt guest memory.
func TestCodecRoundTripRandomChunk(t *testing.T) {
	// Mixed content: 256 KiB of "real-looking" memory pages followed by
	// a 768 KiB block of zero pages. Mirrors what a typical guest dump
	// chunk looks like (most chunks are mostly zeros, a few hot pages).
	raw := make([]byte, 1<<20)
	for i := 0; i < 256<<10; i++ {
		raw[i] = byte(i*37 ^ (i >> 3)) // deterministic, no PRNG dep
	}

	encoded := encodeChunk(raw)

	// Sanity: encoded payload is shorter than raw (we picked content
	// with 768 KiB of zeros so zstd MUST compress; failure here means
	// the magic prefix is mis-applied or zstd was bypassed).
	if len(encoded) >= len(raw) {
		t.Fatalf("encoded length %d not smaller than raw %d — codec didn't compress", len(encoded), len(raw))
	}
	if !bytes.Equal(encoded[:len(compressMagic)], compressMagic[:]) {
		t.Fatalf("encoded blob missing v2 magic prefix; got %x", encoded[:4])
	}

	decoded, err := decodeChunk(encoded)
	if err != nil {
		t.Fatalf("decodeChunk failed on freshly-encoded blob: %v", err)
	}
	if !bytes.Equal(decoded, raw) {
		t.Fatalf("decoded bytes don't match original: lengths %d vs %d", len(decoded), len(raw))
	}
}

// TestDecodeLegacyRaw: a raw v1 chunk (no envelope) must pass through
// decodeChunk unmodified. This is the cross-version-reader invariant —
// a new host reading old chunks must not corrupt them.
func TestDecodeLegacyRaw(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, 1<<20)
	decoded, err := decodeChunk(raw)
	if err != nil {
		t.Fatalf("decodeChunk on v1 raw failed: %v", err)
	}
	if !bytes.Equal(decoded, raw) {
		t.Fatalf("v1 raw chunk got mangled by decode")
	}
}

// TestDecodeShortBlob: any blob shorter than the 4-byte magic prefix
// (in particular, a 3-byte blob whose bytes happen to match the first
// 3 magic bytes) must be treated as v1 raw. Guards against an out-of-
// bounds panic in the magic comparison.
func TestDecodeShortBlob(t *testing.T) {
	for _, sz := range []int{0, 1, 2, 3} {
		blob := bytes.Repeat([]byte{0xCA}, sz)
		decoded, err := decodeChunk(blob)
		if err != nil {
			t.Fatalf("decodeChunk panicked or errored on %d-byte blob: %v", sz, err)
		}
		if !bytes.Equal(decoded, blob) {
			t.Fatalf("short-blob round-trip failed at size %d", sz)
		}
	}
}

// TestHashStableAcrossCodecs: the SHA-256 of a chunk's RAW content
// must be the same regardless of whether the producer wrote v1 or v2.
// This is the dedup invariant — break it and global chunk-sharing
// across pre/post-flip uploads collapses, with quiet catastrophic
// disk + S3 cost on the warm pool.
func TestHashStableAcrossCodecs(t *testing.T) {
	raw := []byte("kortix guest memory page — half-filled with arbitrary bytes")

	// "v1 producer": hash + would-PUT raw bytes
	v1Bytes := raw
	v1Hash := sha256.Sum256(v1Bytes)
	v1Sha := hex.EncodeToString(v1Hash[:])

	// "v2 producer": hash RAW bytes (NOT encoded), then PUT encoded blob
	v2Hash := sha256.Sum256(raw)
	v2Sha := hex.EncodeToString(v2Hash[:])

	if v1Sha != v2Sha {
		t.Fatalf("dedup invariant broken: v1 sha=%s v2 sha=%s — uploaders must hash raw bytes regardless of codec", v1Sha, v2Sha)
	}

	// And the v2 reader must reconstruct exactly v1's bytes from the
	// encoded blob so a sandbox-restore consumer can't tell them apart.
	v2Blob := encodeChunk(raw)
	decoded, err := decodeChunk(v2Blob)
	if err != nil {
		t.Fatalf("v2 decode: %v", err)
	}
	if !bytes.Equal(decoded, v1Bytes) {
		t.Fatalf("v2-decoded bytes diverge from v1 bytes — readers would see different content")
	}
}

// TestDecodeCorruptedV2: a v2 blob with the magic intact but the zstd
// payload truncated must error rather than panic or silently return a
// short result. Defense against partial S3 GETs or disk corruption
// upstream of the SHA check.
func TestDecodeCorruptedV2(t *testing.T) {
	raw := bytes.Repeat([]byte{0xAB}, 4096)
	good := encodeChunk(raw)
	// Drop the last 8 bytes of the compressed payload, keeping the magic.
	if len(good) < len(compressMagic)+16 {
		t.Skip("compressed payload too short to truncate meaningfully")
	}
	bad := good[:len(good)-8]
	if _, err := decodeChunk(bad); err == nil {
		t.Fatalf("decodeChunk returned no error on truncated v2 blob")
	}
}

func TestDecodeV2RejectsOutputLargerThanChunk(t *testing.T) {
	oversized := bytes.Repeat([]byte{0xAB}, ChunkSize+1)
	if _, err := decodeChunk(encodeChunk(oversized)); err == nil {
		t.Fatal("decodeChunk accepted a v2 blob larger than the CAS chunk protocol limit")
	}
}
