// Package volimg holds the storage primitives shared by vold (the per-mount
// block server) and volgw (the volume gateway): the S3 layout under P/vol/,
// the binary map/index formats, the block store with claim-on-dedup uploads,
// the layered scratch image, the file index, the merge planner and the client
// for the pt-volfs ext4 helper.
package volimg

import (
	"bytes"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// BlockSize is the image block size and the unit of content addressing.
const BlockSize = 1 << 20

// SegmentBlocks is the number of image blocks one map segment covers (4 GiB).
const SegmentBlocks = 4096

// maxObject bounds any decoded object: a block is 1 MiB, an index page
// normally stays under 1 MiB but one oversized entry may push it further.
const maxObject = 16 << 20

// FSBlockSize is the ext4 block size every volume image is made with.
const FSBlockSize = 4096

// envelope is the v2 codec magic shared with internal/cas/codec.go. Objects
// without it are raw v1 bytes. The sha of an object is always over the raw
// bytes, never over the envelope.
var envelope = [4]byte{0xCA, 0x5F, 0x00, 0x02}

// compress decides whether new uploads are zstd-wrapped. The vol prefix has
// no legacy readers, so compression is on unless PT_VOL_CODEC=raw.
var compress = func() bool {
	return !strings.EqualFold(strings.TrimSpace(os.Getenv("PT_VOL_CODEC")), "raw")
}()

var (
	encOnce sync.Once
	enc     *zstd.Encoder
	decOnce sync.Once
	dec     *zstd.Decoder
)

func encoder() *zstd.Encoder {
	encOnce.Do(func() {
		e, err := zstd.NewWriter(nil,
			zstd.WithEncoderLevel(zstd.SpeedDefault),
			// One encoder per CPU: EncodeAll takes an encoder from a pool of
			// this size, and a commit compresses up to 64 blocks at once.
			zstd.WithEncoderConcurrency(runtime.GOMAXPROCS(0)),
			zstd.WithLowerEncoderMem(true))
		if err != nil {
			panic(fmt.Sprintf("volimg: zstd writer: %v", err))
		}
		enc = e
	})
	return enc
}

func decoder() *zstd.Decoder {
	decOnce.Do(func() {
		d, err := zstd.NewReader(nil,
			zstd.WithDecoderConcurrency(0),
			zstd.WithDecoderMaxMemory(maxObject))
		if err != nil {
			panic(fmt.Sprintf("volimg: zstd reader: %v", err))
		}
		dec = d
	})
	return dec
}

// Encode wraps raw bytes in the wire envelope used for blocks, maps and index
// pages. It returns raw unchanged when compression is off or does not pay,
// except for raw bytes that start with the envelope magic: stored bare, Decode
// would take them for zstd, so they are always wrapped.
func Encode(raw []byte) []byte {
	framed := hasEnvelope(raw)
	if !framed && (!compress || incompressible(raw)) {
		return raw
	}
	out := make([]byte, 0, len(envelope)+len(raw)/2)
	out = append(out, envelope[:]...)
	out = encoder().EncodeAll(raw, out)
	if len(out) >= len(raw) && !framed {
		return raw
	}
	return out
}

func hasEnvelope(b []byte) bool { return len(b) >= 4 && bytes.Equal(b[:4], envelope[:]) }

// Decode reverses Encode. Callers verify the sha of the result.
func Decode(blob []byte) ([]byte, error) {
	if hasEnvelope(blob) {
		raw, err := decoder().DecodeAll(blob[4:], nil)
		if err != nil {
			return nil, fmt.Errorf("volimg: zstd decode: %w", err)
		}
		return raw, nil
	}
	return blob, nil
}

// incompressible samples 32 KiB from the middle of a large object and
// reports whether zstd saves under 3% on it. Random or already compressed
// data (model weights, archives, media) then skips a full 1 MiB compression
// that would be thrown away: a large commit of such blocks spent its CPU
// there, enough to trip the host's CPU placement gate.
func incompressible(raw []byte) bool {
	const sample = 32 << 10
	if len(raw) < 4*sample {
		return false
	}
	mid := raw[len(raw)/2-sample/2 : len(raw)/2+sample/2]
	out := encoder().EncodeAll(mid, make([]byte, 0, sample))
	return len(out) > sample*97/100
}
