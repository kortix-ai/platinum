package cas

import (
	"bytes"
	"strings"
	"testing"
)

func TestManifestEncodeDecodeRoundTrip(t *testing.T) {
	src := &Manifest{
		Version:    ManifestVersion,
		ChunkSize:  ChunkSize,
		TotalSize:  ChunkSize*3 + 42,
		ChunkCount: 4,
		HashAlgo:   "sha256",
		Chunks: []string{
			"a1b2c3d4e5f60718293a4b5c6d7e8f9001020304050607080910111213141516",
			"b1b2c3d4e5f60718293a4b5c6d7e8f9001020304050607080910111213141516",
			"c1b2c3d4e5f60718293a4b5c6d7e8f9001020304050607080910111213141516",
			"d1b2c3d4e5f60718293a4b5c6d7e8f9001020304050607080910111213141516",
		},
	}
	body, sha, err := src.Encode()
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if len(sha) != 64 {
		t.Fatalf("sha len %d", len(sha))
	}
	if !bytes.Contains(body, []byte("\"chunkSize\":1048576")) {
		t.Errorf("body missing chunkSize: %s", body)
	}
	round, err := DecodeManifest(body)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if round.TotalSize != src.TotalSize || round.ChunkCount != src.ChunkCount {
		t.Errorf("round-trip mismatch: %+v vs %+v", round, src)
	}
	if len(round.Chunks) != 4 || round.Chunks[2] != src.Chunks[2] {
		t.Errorf("chunk list mismatch")
	}
}

func TestManifestValidateRejectsBadVersion(t *testing.T) {
	m := &Manifest{Version: 99, ChunkSize: 1024, HashAlgo: "sha256", TotalSize: 1024, ChunkCount: 1, Chunks: []string{makeSha(0)}}
	if err := m.Validate(); err == nil {
		t.Fatal("expected error on bad version")
	}
}

func TestManifestValidateRejectsCountMismatch(t *testing.T) {
	// Says 2 chunks but provides 1
	m := &Manifest{Version: 1, ChunkSize: 1024, HashAlgo: "sha256", TotalSize: 2048, ChunkCount: 1, Chunks: []string{makeSha(0)}}
	if err := m.Validate(); err == nil {
		t.Fatal("expected error on chunkCount mismatch with totalSize")
	}
}

func TestManifestValidateRejectsShortHash(t *testing.T) {
	m := &Manifest{Version: 1, ChunkSize: 1024, HashAlgo: "sha256", TotalSize: 1024, ChunkCount: 1, Chunks: []string{"shortsha"}}
	if err := m.Validate(); err == nil {
		t.Fatal("expected error on bad sha length")
	}
}

func TestManifestValidateRejectsNonHexAndUppercaseHashes(t *testing.T) {
	for _, digest := range []string{
		strings.Repeat("g", 64),
		strings.Repeat("A", 64),
		"../" + strings.Repeat("a", 61),
	} {
		m := &Manifest{Version: 1, ChunkSize: 1024, HashAlgo: "sha256", TotalSize: 1024, ChunkCount: 1, Chunks: []string{digest}}
		if err := m.Validate(); err == nil {
			t.Fatalf("expected invalid digest %q to be rejected", digest)
		}
	}
}

func TestChunkSizeForTailChunk(t *testing.T) {
	// 3.5 chunks: last chunk should be exactly ChunkSize/2
	m := &Manifest{
		Version: 1, ChunkSize: ChunkSize, HashAlgo: "sha256",
		TotalSize:  int64(ChunkSize)*3 + int64(ChunkSize)/2,
		ChunkCount: 4,
		Chunks:     []string{makeSha(0), makeSha(1), makeSha(2), makeSha(3)},
	}
	if err := m.Validate(); err != nil {
		t.Fatalf("validate: %v", err)
	}
	if got, want := m.chunkSizeFor(0), ChunkSize; got != want {
		t.Errorf("chunk 0 size %d, want %d", got, want)
	}
	if got, want := m.chunkSizeFor(3), ChunkSize/2; got != want {
		t.Errorf("tail chunk size %d, want %d", got, want)
	}
}

func TestChunkSizeForAlignedSize(t *testing.T) {
	// Exactly 2 chunks worth, no tail
	m := &Manifest{
		Version: 1, ChunkSize: ChunkSize, HashAlgo: "sha256",
		TotalSize:  int64(ChunkSize) * 2,
		ChunkCount: 2,
		Chunks:     []string{makeSha(0), makeSha(1)},
	}
	if got, want := m.chunkSizeFor(1), ChunkSize; got != want {
		t.Errorf("aligned last chunk size %d, want %d", got, want)
	}
}

func TestChunkKeyShard(t *testing.T) {
	k := ChunkKey("prod", "abcdef0123456789012345678901234567890123456789012345678901234567")
	want := "prod/chunks/ab/abcdef0123456789012345678901234567890123456789012345678901234567"
	if k != want {
		t.Errorf("chunk key %q, want %q", k, want)
	}
}

func TestManifestKeyShape(t *testing.T) {
	k := ManifestKey("prod", "tpl_01H8")
	if k != "prod/templates/tpl_01H8/manifest.json" {
		t.Errorf("manifest key %q", k)
	}
}

func TestChunkKeyPrefixFromManifest(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"prod/templates/tpl_01H8/manifest.json", "prod"},
		{"templates/tpl_01H8/manifest.json", ""},
		{"prefix/inner/templates/tpl_01H8/manifest.json", "prefix/inner"},
		{"/leading-slash/templates/tpl_01H8/manifest.json", "/leading-slash"},
		{"prod/vms/sbx_1/generations/1234-abcd/rootfs.manifest", "prod"},
		{"vms/sbx_1/generations/1234-abcd/memory.manifest", ""},
	}
	for _, c := range cases {
		got := chunkKeyPrefixFromManifest(c.in)
		if got != c.want {
			t.Errorf("chunkKeyPrefixFromManifest(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func makeSha(seed byte) string {
	b := make([]byte, 32)
	for i := range b {
		b[i] = seed
	}
	hex := "0123456789abcdef"
	out := make([]byte, 64)
	for i, v := range b {
		out[i*2] = hex[v>>4]
		out[i*2+1] = hex[v&0xf]
	}
	return string(out)
}
