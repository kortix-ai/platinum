package cas

// Chunk wire-format codec. Optional zstd-compression on top of the
// raw 1 MiB chunk payload that the rest of the package already moves
// through S3 + the local chunk cache.
//
// Why this is interesting: the dominant cross-host fast-resume cost
// today is the bytes that have to traverse S3 for the ~5-10 % of guest
// memory pages that don't dedup against any chunk the target host has
// seen before. Profiling kortix-8 GiB cross-host shows ~1.2 GiB of
// unique memory PUT'd and GET'd at ~80 MiB/s = ~15 s on the source
// upload and ~15 s on the target download. Memory pages of a running
// Linux guest compress 3-5× under zstd (kernel buffers, code segments,
// tcmalloc free lists, page-frame zeroes that escaped the all-zeroes
// chunk-dedup) — so a single env-var-gated layer here can shave
// ~10-12 s off both ends of every cross-host /resume.
//
// **Invariant we must not break: dedup keys off the SHA-256 of the
// RAW (uncompressed) chunk content.** Chunks share a single S3 object
// (and a single local cache file) across every sandbox / template /
// pause-snap that ever produced the same plaintext page. Hashing over
// compressed output would shatter that — zstd output for identical
// input varies across encoder version, level, dictionary state, and
// the position in the stream. Net effect would be a 5× reduction on
// per-chunk bytes traded for a ~10-100× explosion in unique chunk
// count. Catastrophic regression on the warm path. We hash raw, then
// optionally encode for transport.
//
// Wire envelope (per chunk, in S3 and in transit):
//
//	v1 (legacy):                     <raw chunk bytes>
//	v2 (this codec):  0xCA 0x5F 0x00 0x02 || <zstd(raw chunk bytes)>
//
// `decodeChunk` auto-detects by peeking the first 4 bytes: if they
// match the v2 magic, decompress; otherwise treat the blob as raw v1.
// This means a fleet running this code can read either format, and a
// rolling deploy can flip producers to v2 host-by-host without coordinating
// with readers — every chunk uploaded after the flip is v2, every chunk
// uploaded before stays v1, and BOTH are correctly served forever.
//
// **One-way compat caveat: an OLDER reader (pre-this-file) fetching a
// v2 blob would treat the magic + compressed payload as raw bytes,
// SHA over them, and reject the chunk as corrupt.** Mitigation: deploy
// readers everywhere FIRST, flip PT_CAS_COMPRESS=zstd on producers
// AFTER. We pin PT_CAS_COMPRESS in the systemd unit so an unconfigured
// host stays on v1 — the env-var gate is the rollout safety belt.
//
// Local chunk cache (/var/platinum/data/cas-chunks/<sha>) always stores
// RAW bytes. Compression is a wire-format concern; once a chunk lands
// on local NVMe we want the rest of the host-agent (materializer
// pwrite into rootfs/memory-ranges, UFFD prefault, snapshot-builder
// re-uploads) to read decoded bytes with no per-access decode cost.

import (
	"bytes"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// compressMagic is the 4-byte prefix that marks a v2 (zstd-compressed)
// chunk blob. Chosen to be vanishingly unlikely to occur at offset 0 of
// a legitimate v1 raw chunk: an ext4 block-group on a 1 MiB-aligned
// chunk boundary starts with either the ext4 superblock magic far in
// the file or with zeroed metadata, and guest memory pages of any
// process start with whatever the kernel wrote there (code segments,
// page tables, zeros) — never this exact byte sequence at offset 0.
// The 32-bit space gives a 2^-32 ≈ 2.3 × 10^-10 collision probability
// per chunk if we were unlucky. With ~8k chunks per kortix dump that
// rounds to "never."
var compressMagic = [4]byte{0xCA, 0x5F, 0x00, 0x02}

// compressEnabled reports whether NEW chunk uploads should be wrapped
// in the v2 zstd envelope. Reads PT_CAS_COMPRESS once at process start
// (changing the env var requires a host-agent restart, intentional —
// flipping mid-process would mean two adjacent uploads disagree on
// codec and the rollout audit log gets harder to read).
//
// Recognised values (case-insensitive): "zstd" / "1" / "true" / "on".
// Anything else, including unset, keeps producers on v1 raw. Readers
// always handle both formats regardless of this flag.
var compressEnabled = func() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("PT_CAS_COMPRESS")))
	switch v {
	case "zstd", "1", "true", "on":
		return true
	}
	return false
}()

// One encoder + one decoder for the whole process. Both are documented
// as safe for concurrent use by the klauspost/compress/zstd README and
// keep small internal buffers that we want to amortize across millions
// of 1 MiB chunks over a host-agent's lifetime. Lazy-init so we don't
// pay the constructor cost on hosts that never touch CAS (compute-only
// boxes, dev laptops).
var (
	zstdEncOnce sync.Once
	zstdEnc     *zstd.Encoder
	zstdDecOnce sync.Once
	zstdDec     *zstd.Decoder
)

// zstdEncodeMax bounds the chunks this process compresses at once, as
// zstdDecodeMax does for decompression.
const zstdEncodeMax = 16

// zstdEncodeConcurrency is the encoder's slot count. It was 1, so every
// upload worker queued for one core. Half the cores, not all of them: the
// host also runs sandboxes, and an upload on every core doubles how long
// their slowest 1% of short bursts take.
func zstdEncodeConcurrency() int {
	return min(zstdEncodeMax, max(1, runtime.GOMAXPROCS(0)/2))
}

func getZstdEnc() *zstd.Encoder {
	zstdEncOnce.Do(func() {
		// SpeedDefault (level 3) on a 1 MiB chunk: ~250 MiB/s/core
		// encode throughput, ~3-5× ratio on guest memory pages. Stepping
		// up to SpeedBetterCompression cuts that to ~80 MiB/s for ~10-15
		// % more ratio — bad trade for our use case where the encoder
		// runs on the same hosts that are serving live VMs. LowerEncoderMem
		// shrinks the per-encoder window to ~512 KiB (vs ~8 MiB default),
		// fine for our independent-chunk pattern where each EncodeAll
		// call is self-contained and the larger window would just sit idle.
		e, err := zstd.NewWriter(nil,
			zstd.WithEncoderLevel(zstd.SpeedDefault),
			zstd.WithEncoderConcurrency(zstdEncodeConcurrency()),
			zstd.WithLowerEncoderMem(true),
		)
		if err != nil {
			// zstd.NewWriter with these options is documented as
			// infallible; if upstream ever changes that, fail loudly
			// at first use rather than silently producing wrong bytes.
			panic(fmt.Sprintf("cas codec: zstd.NewWriter init: %v", err))
		}
		zstdEnc = e
	})
	return zstdEnc
}

// zstdDecodeMax is how many chunks this process decompresses at once.
//
// "Safe for concurrent use" above is not "runs concurrently": DecodeAll takes a
// block decoder from a channel sized by WithDecoderConcurrency, and this was 1
// from the day the codec landed. Every chunk fetched on the host, L2 or S3,
// queued for that one slot while holding a fetchInflight slot. Prod 2026-11-07,
// 225 CAS restores, 1,040,130 chunks: decode + verify averaged 45 ms and the
// fastest 5% took under 5 ms. S3 answered in a flat 53 ms from 5 to 64 fetches
// in flight, so a slot was held about 100 ms, which is 640 chunks/s for the host.
//
// 16 is well past what the fan-out can use: 64 fetch slots at 55 ms is about
// 1,160 chunks/s, about two cores of decompress. The bound stops a 48-core host
// from keeping 48 sets of decoder buffers it never needs.
const zstdDecodeMax = 16

// zstdDecodeConcurrency is the decoder's slot count: the one number #3048 fixed (it was 1).
func zstdDecodeConcurrency() int { return min(zstdDecodeMax, runtime.GOMAXPROCS(0)) }

func getZstdDec() *zstd.Decoder {
	zstdDecOnce.Do(func() {
		d, err := zstd.NewReader(nil,
			zstd.WithDecoderConcurrency(zstdDecodeConcurrency()),
			zstd.WithDecoderLowmem(true),
			// ChunkSize is a protocol invariant. Without this bound, one
			// corrupt or hostile L2/S3 blob can advertise a huge decoded size
			// and make DecodeAll allocate it before the SHA check rejects it.
			zstd.WithDecoderMaxMemory(uint64(ChunkSize)),
		)
		if err != nil {
			panic(fmt.Sprintf("cas codec: zstd.NewReader init: %v", err))
		}
		zstdDec = d
	})
	return zstdDec
}

// encodeChunk wraps raw chunk bytes into the v2 codec envelope. The
// returned slice is independently allocated (the encoder appends to a
// freshly-grown buffer) so the caller can hand it straight to the
// minio PutObject body without worrying about backing-array reuse.
//
// Pre: raw is the RAW chunk content the caller already SHA-256'd. The
// SHA is what becomes the S3 object key; this encode step does NOT
// affect that key. Callers that want v1-only behaviour should not call
// this function at all.
func encodeChunk(raw []byte) []byte {
	out := make([]byte, 0, len(compressMagic)+len(raw)) // worst case if compression doesn't shrink
	out = append(out, compressMagic[:]...)
	return getZstdEnc().EncodeAll(raw, out)
}

// decodeChunk reverses encodeChunk and is the right entry point for any
// reader that just pulled bytes from S3 (or from a legacy local cache
// file written by some old code path that stored them encoded). For v1
// blobs (no magic prefix) it returns the input slice unchanged, so the
// caller can keep using it directly. For v2 blobs it returns a freshly
// allocated raw slice.
//
// Callers MUST sha256-verify the returned bytes against the manifest's
// chunk hash before trusting them — decompression catches corruption
// at the zstd-frame level (CRC inside the frame) but the SHA check is
// what proves the upload-side and download-side agree on what this
// chunk's content actually is.
func decodeChunk(blob []byte) ([]byte, error) {
	if hasCompressMagic(blob) {
		raw, err := getZstdDec().DecodeAll(blob[len(compressMagic):], nil)
		if err != nil {
			return nil, fmt.Errorf("cas decode v2 zstd: %w", err)
		}
		return raw, nil
	}
	return blob, nil
}

func hasCompressMagic(b []byte) bool {
	return len(b) >= len(compressMagic) && bytes.Equal(b[:len(compressMagic)], compressMagic[:])
}

// CompressEnabled reports the env-driven flag for tests + the start-up
// log line. The upload path consults the package-level `compressEnabled`
// directly; we expose this accessor so callers (host-agent main banner,
// `[cas] codec=…` log) can advertise the chosen codec without poking the
// env var themselves.
func CompressEnabled() bool { return compressEnabled }
