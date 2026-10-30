package cas

import (
	"bytes"
	"reflect"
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

func TestDecodeManifestRejectsMalformedJSON(t *testing.T) {
	m := &Manifest{Version: ManifestVersion, ChunkSize: ChunkSize, HashAlgo: "sha256",
		TotalSize: ChunkSize, ChunkCount: 1, Chunks: []string{makeSha(0)}}
	body, _, err := m.Encode()
	if err != nil {
		t.Fatal(err)
	}
	object := string(body)
	for name, malformed := range map[string]string{
		"trailing object":             object + "{}",
		"trailing byte":               object + "x",
		"top-level array":             "[" + object + "]",
		"fractional count":            strings.Replace(object, `"chunkCount":1`, `"chunkCount":1.5`, 1),
		"overflowing count":           strings.Replace(object, `"chunkCount":1`, `"chunkCount":9223372036854775808`, 1),
		"numeric digest":              strings.Replace(object, `"`+m.Chunks[0]+`"`, "0", 1),
		"unknown leading zero":        object[:len(object)-1] + `,"future":01}`,
		"unknown incomplete exponent": object[:len(object)-1] + `,"future":1e}`,
		"unknown array comma":         object[:len(object)-1] + `,"future":[1,,2]}`,
		"unknown invalid escape":      object[:len(object)-1] + `,"future":"\x61"}`,
		"unknown comment":             object[:len(object)-1] + `,"future":/*x*/1}`,
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := DecodeManifest([]byte(malformed)); err == nil {
				t.Fatal("accepted malformed manifest JSON")
			}
		})
	}
}

func TestDecodeManifestAcceptsEquivalentJSON(t *testing.T) {
	want := &Manifest{Version: ManifestVersion, ChunkSize: ChunkSize, HashAlgo: "sha256",
		TotalSize: ChunkSize, ChunkCount: 1, Chunks: []string{makeSha(0)}}
	body, _, err := want.Encode()
	if err != nil {
		t.Fatal(err)
	}
	object := string(body)
	for name, equivalent := range map[string]string{
		"whitespace":             " \r\n\t" + object + "\n",
		"escaped digest":         strings.Replace(object, want.Chunks[0], strings.Repeat(`\u0030`, 64), 1),
		"escaped field":          strings.Replace(object, `"version"`, `"ver\u0073ion"`, 1),
		"case-insensitive field": strings.Replace(object, `"version"`, `"VERSION"`, 1),
		"unknown nested field":   object[:len(object)-1] + `,"future":{"v":[null,1e-3,{"k":"\u20ac"}]}}`,
		"last duplicate wins":    strings.Replace(object[:len(object)-1], `"chunkCount":1`, `"chunkCount":2`, 1) + `,"chunkCount":1}`,
	} {
		t.Run(name, func(t *testing.T) {
			got, err := DecodeManifest([]byte(equivalent))
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("decoded manifest changed: got %+v, want %+v", got, want)
			}
		})
	}
}

func BenchmarkDecodeManifest(b *testing.B) {
	const chunks = 10240
	m := &Manifest{Version: ManifestVersion, ChunkSize: ChunkSize, HashAlgo: "sha256",
		TotalSize: chunks * ChunkSize, ChunkCount: chunks, Chunks: make([]string, chunks)}
	digest := zeroChunkSHA(ChunkSize)
	for i := range m.Chunks {
		m.Chunks[i] = digest
	}
	body, _, err := m.Encode()
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.SetBytes(int64(len(body)))
	b.ResetTimer()
	for range b.N {
		decoded, err := DecodeManifest(body)
		if err != nil {
			b.Fatal(err)
		}
		if decoded.ChunkCount != chunks || decoded.Chunks[chunks-1] != digest {
			b.Fatal("decoded manifest contents changed")
		}
	}
}
