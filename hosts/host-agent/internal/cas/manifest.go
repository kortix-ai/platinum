// Package cas implements chunked content-addressed storage for template
// rootfs files. Templates are split into fixed 1 MiB chunks; each chunk is
// SHA-256-keyed and stored in S3 at chunks/<sha256>. A small JSON manifest
// lists the chunk shas in order and lives at manifests/<templateID>.json.
//
// Any host can materialize the rootfs by fetching the manifest then pulling
// only chunks it doesn't already have under /var/platinum/data/cas-chunks/.
// Chunks dedupe automatically across templates that share base bytes
// (e.g. an Ubuntu base layer reused by five derived templates).
//
// Why fixed-size chunks instead of buzhash content-defined chunks:
// the source files are ext4 disk images that mkfs.ext4 lays out in
// block-aligned regions; fixed 1 MiB boundaries match those naturally
// and give a stable manifest layout. Buzhash would save a few percent
// on cross-version dedup at the cost of a much more complex manifest.
package cas

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
)

// defaultParallelism is the in-flight S3 request count used by both the
// uploader and the materializer when no per-call override is given. Each
// in-flight request holds one HTTP connection + a transient 1 MiB buffer,
// so the cost is bounded (~64 MiB transient at default). Bumping higher
// fills the pipe faster: a single minio HTTP connection caps at ~80-100
// MiB/s against Scaleway S3 for 1 MiB chunks, so 64 in-flight saturates
// roughly 600-800 MiB/s aggregate before either the host's NIC or the
// S3 endpoint's per-key throttling becomes the next limit. That's a 5×
// improvement over the prior 16 on the cross-host fast-resume path,
// measured 2026-05-28 on the cross-host kortix-8 GiB test (130 s S3
// fetch → projected ~25 s at the higher fan-out).
//
// Read once at package init from PT_CAS_PARALLELISM. The value drives:
//   - ChunkAndUpload's default if UploadOptions.Parallelism is zero
//   - hostInflight, the host-wide PUT budget (upload.go)
//   - Materializer's m.parallel default in NewMaterializer
//
// Scaling history:
//
//	8  → 16 halved cold-spawn for kortix-computer (8 GiB, ~4k chunks).
//	16 → 64 was the cross-host fast-resume tuning above.
//
// The 256 hard ceiling exists because minio-go opens one fresh TCP
// connection per in-flight request; past ~128 the host runs out of
// fd budget under burst and connection setup churn eats the gains.
var defaultParallelism = func() int {
	if v := os.Getenv("PT_CAS_PARALLELISM"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 256 {
			log.Printf("[cas] parallelism = %d (from PT_CAS_PARALLELISM)", n)
			return n
		}
	}
	return 64
}()

// DefaultParallelism is exposed for tests + callers that want the same
// value the package itself uses.
func DefaultParallelism() int { return defaultParallelism }

// ChunkSize is the fixed chunk granularity. 1 MiB is the sweet spot for
// S3 range GETs (HTTP round-trip amortized over enough bytes) and aligns
// with typical ext4 block-group boundaries. Changing this is a breaking
// manifest format change — bump ManifestVersion if you ever do.
const ChunkSize = 1 << 20

// ManifestVersion identifies the on-wire format. Manifests written by
// host-agent always carry this version; readers reject anything else.
const ManifestVersion = 1

// Manifest is the JSON blob uploaded to S3 alongside the chunks. Kept
// intentionally simple: a fixed chunk size + an ordered list of chunk
// SHA-256 hex digests. The last chunk may be shorter than ChunkSize
// (TotalSize % ChunkSize); readers infer this from TotalSize.
type Manifest struct {
	Version    int      `json:"version"`
	ChunkSize  int      `json:"chunkSize"`
	TotalSize  int64    `json:"totalSize"`
	ChunkCount int      `json:"chunkCount"`
	HashAlgo   string   `json:"hashAlgo"` // always "sha256" for now
	Chunks     []string `json:"chunks"`   // hex SHA-256, length == ChunkCount
}

// Validate sanity-checks a manifest read from S3. Returns an error
// describing the first inconsistency. Callers should refuse to use a
// manifest that fails validation rather than start partial materialization.
func (m *Manifest) Validate() error {
	if m.Version != ManifestVersion {
		return fmt.Errorf("unsupported manifest version %d (want %d)", m.Version, ManifestVersion)
	}
	if m.ChunkSize <= 0 {
		return fmt.Errorf("invalid chunkSize %d", m.ChunkSize)
	}
	if m.HashAlgo != "sha256" {
		return fmt.Errorf("unsupported hashAlgo %q", m.HashAlgo)
	}
	if m.TotalSize < 0 {
		return fmt.Errorf("invalid totalSize %d", m.TotalSize)
	}
	expected := int((m.TotalSize + int64(m.ChunkSize) - 1) / int64(m.ChunkSize))
	if expected != m.ChunkCount {
		return fmt.Errorf("chunkCount %d doesn't match totalSize/chunkSize (expected %d)", m.ChunkCount, expected)
	}
	if len(m.Chunks) != m.ChunkCount {
		return fmt.Errorf("chunks length %d doesn't match chunkCount %d", len(m.Chunks), m.ChunkCount)
	}
	var decoded [sha256.Size]byte
	for i, sha := range m.Chunks {
		if len(sha) != sha256.Size*2 || strings.ToLower(sha) != sha {
			return fmt.Errorf("chunk %d has invalid sha256 encoding", i)
		}
		if _, err := hex.Decode(decoded[:], []byte(sha)); err != nil {
			return fmt.Errorf("chunk %d has invalid sha256 encoding: %w", i, err)
		}
	}
	return nil
}

// zeroChunkSHA is the sha256 of a run of n zero bytes — the digest that a
// chunk of pure zeros necessarily carries in every manifest ever written.
// Comparing a manifest entry against it is an IDENTITY test, not a heuristic:
// sha256 preimage resistance means a chunk with this digest is those bytes.
//
// n <= 0 returns "" so it can never equal a real 64-hex digest, which keeps a
// degenerate manifest from matching everything.
//
// For the 1 MiB ChunkSize this is
// 30e14955ebf1352266dc2ff8067e68104607e750abb9d3b36582b8af909fcb58 — the same
// name as the single hottest file in every prod host's chunk cache
// (/var/platinum/data/cas-chunks/30/30e14955…). See doMaterialize for what
// that file was costing us.
func zeroChunkSHA(n int) string {
	if n <= 0 {
		return ""
	}
	// Immutable identity of the 1 MiB zero chunk used by the wire format.
	// Keep the length literal so changing ChunkSize cannot reuse the wrong hash.
	if n == 1<<20 {
		return "30e14955ebf1352266dc2ff8067e68104607e750abb9d3b36582b8af909fcb58"
	}
	h := sha256.Sum256(make([]byte, n))
	return hex.EncodeToString(h[:])
}

// chunkSizeFor returns the actual byte size of chunk i, accounting for the
// possibly-short tail.
func (m *Manifest) chunkSizeFor(i int) int {
	if i < m.ChunkCount-1 {
		return m.ChunkSize
	}
	tail := int(m.TotalSize % int64(m.ChunkSize))
	if tail == 0 {
		return m.ChunkSize
	}
	return tail
}

// Encode marshals the manifest as canonical JSON (sorted keys via the
// struct field order). Returns the bytes + sha256 of those bytes so
// callers can record both in the DB.
func (m *Manifest) Encode() (body []byte, sha string, err error) {
	body, err = json.Marshal(m)
	if err != nil {
		return nil, "", err
	}
	h := sha256.Sum256(body)
	return body, hex.EncodeToString(h[:]), nil
}

// DecodeManifest unmarshals + validates a manifest read from S3.
func DecodeManifest(body []byte) (*Manifest, error) {
	// Bound the capacity hint by input bytes, not the untrusted chunkCount.
	// A canonical digest occupies 64 hex bytes, two quotes and a separator.
	m := Manifest{Chunks: make([]string, 0, len(body)/(sha256.Size*2+3))}
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, fmt.Errorf("manifest unmarshal: %w", err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// SHA256File computes the sha256 of an entire file by streaming chunks.
// Used as a sanity check after materialization completes so we know the
// resulting rootfs is identical to what the builder produced.
func SHA256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	buf := make([]byte, 1<<20)
	for {
		n, err := f.Read(buf)
		if n > 0 {
			h.Write(buf[:n])
		}
		if err != nil {
			break
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
