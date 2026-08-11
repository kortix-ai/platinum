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
//
// It no longer sets the READ side's default — see defaultFetchParallelism,
// which measured differently on the same host against the same endpoint. It
// still OVERRIDES the read side when set, so a host deliberately throttled
// down stays throttled down.
//
// Scaling history:
//
//	8  → 16 halved cold-spawn for kortix-computer (8 GiB, ~4k chunks).
//	16 → 64 was the cross-host fast-resume tuning above.
//
// The 256 hard ceiling was justified here by fd exhaustion "past ~128". That
// half is wrong and is corrected at defaultFetchParallelism: the agent's
// RLIMIT_NOFILE is 524287 on the live fleet (Go raises the soft limit to the
// hard one at startup), and a host at 256 in-flight sits four orders of
// magnitude under it. The connection-CHURN half of the argument is real, and is
// also measured there — it is just not an fd problem.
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

// maxParallelism is the hard ceiling both knobs clamp to. Above 256 the bytes
// arrive faster than the host can write them, so extra in-flight GETs only queue
// in front of the pwrite.
const maxParallelism = 256

// defaultFetchParallelism is the per-materialize in-flight GET count. It is
// SEPARATE from defaultParallelism because the read side and the write side
// measured differently against the same endpoint from the same host, and 64 was
// never a read-side number — it was inherited from the upload tuning.
//
// Measured on a 20 GiB / 20480-chunk template, cold local cache:
//
//	par=16    ~50 MB/s
//	par=64    138-264 MB/s
//	par=256   824 MB/s     — cold end-to-end 56.4 s -> 38.0 s (-33 %)
//
// The shape is Little's law: a 1 MiB chunk GET costs ~200 ms of which ~76-80 %
// is pure wait, so aggregate throughput tracks in-flight x 1 MiB / 200 ms and
// only bends as some other resource saturates. At 256 that other resource is in
// view — the host sustains 300-400 MB/s of disk write (1.9 GB/s burst only), so
// the pwrite side is the next limit, not the network.
//
// KNOWN UNRESOLVED COST, and the reason this ships on its own rather than
// alongside a correctness fix: minio-go v7's DefaultTransport sets
// MaxIdleConnsPerHost=16. Concurrency far above that does not keep the extra
// connections — they are opened, used, and closed rather than pooled, so a
// large fraction of GETs pay a fresh TCP+TLS handshake, and the fraction grows
// with the fan-out. The 824 MB/s above is measured WITH that tax, so the
// direction is real, but the right shape of this change is probably a matching
// MaxIdleConnsPerHost rather than raw concurrency alone. That wants its own
// measurement on a host under real spawn load, not a number picked here.
//
// This is the PER-CALL number. fetchInflight (materialize.go) caps the sum
// across concurrent calls so they share a budget rather than multiplying it.
//
// PT_CAS_PARALLELISM still overrides. OPERATOR NOTE: setting it at all now caps
// the read side BELOW this default — a host still carrying PT_CAS_PARALLELISM=64
// from the upload-era tuning keeps 64 and does not get the measurement above.
var defaultFetchParallelism = func() int {
	if v := os.Getenv("PT_CAS_PARALLELISM"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= maxParallelism {
			return n
		}
	}
	return maxParallelism
}()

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
	for i, sha := range m.Chunks {
		if len(sha) != 64 {
			return fmt.Errorf("chunk %d has invalid sha length %d", i, len(sha))
		}
	}
	return nil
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
	var m Manifest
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
