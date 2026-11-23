package dedupe

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"runtime"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// Chunk object codec (format byte / envelope).
//
// A stored chunk object is either
//   - bare raw bytes (every chunk written before the codec existed, and new
//     chunks that do not compress), or
//   - Magic (4 bytes) + codec byte + payload:
//     CodecRaw  (0): payload is the raw bytes (used only when raw bytes
//     themselves start with Magic, so they are never mistaken for an envelope)
//     CodecZstd (1): payload is one zstd frame of the raw bytes.
//
// A chunk is always named by sha256 of its RAW bytes, never of the stored
// object, so old and new objects of the same content have the same name and
// either one satisfies a reader.
var Magic = [4]byte{0xCA, 0x5F, 0x5A, 0x01}

const (
	CodecRaw  = 0
	CodecZstd = 1
	// MaxRaw bounds a decoded chunk (the chunk size).
	MaxRaw = 1 << 20
	// MaxStored bounds a stored object: raw chunk plus the envelope.
	MaxStored = MaxRaw + 16
)

var (
	encOnce sync.Once
	enc     *zstd.Encoder
	decOnce sync.Once
	dec     *zstd.Decoder
)

func encoder() *zstd.Encoder {
	encOnce.Do(func() {
		var err error
		enc, err = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault),
			zstd.WithEncoderConcurrency(runtime.GOMAXPROCS(0)), zstd.WithLowerEncoderMem(true))
		if err != nil {
			panic(err)
		}
	})
	return enc
}

func decoder() *zstd.Decoder {
	decOnce.Do(func() {
		var err error
		dec, err = zstd.NewReader(nil, zstd.WithDecoderConcurrency(0), zstd.WithDecoderMaxMemory(MaxRaw+1))
		if err != nil {
			panic(err)
		}
	})
	return dec
}

// incompressible: objects >= 128 KiB get a 32 KiB middle sample compressed;
// under 3% saved means store raw (format 2's rule; weights, archives, media).
func incompressible(raw []byte) bool {
	const sample = 32 << 10
	if len(raw) < 4*sample {
		return false
	}
	mid := raw[len(raw)/2-sample/2 : len(raw)/2+sample/2]
	out := encoder().EncodeAll(mid, make([]byte, 0, sample))
	return len(out) > sample*97/100
}

// Encode returns the stored form of raw: zstd in an envelope when that pays,
// else raw (wrapped only if raw starts with Magic).
func Encode(raw []byte) []byte {
	if !incompressible(raw) {
		out := make([]byte, 5, 5+len(raw)/2)
		copy(out, Magic[:])
		out[4] = CodecZstd
		out = encoder().EncodeAll(raw, out)
		if len(out) < len(raw) {
			return out
		}
	}
	if len(raw) >= 4 && bytes.Equal(raw[:4], Magic[:]) {
		out := make([]byte, 5+len(raw))
		copy(out, Magic[:])
		out[4] = CodecRaw
		copy(out[5:], raw)
		return out
	}
	return raw
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

var ErrCodec = errors.New("chunk codec")

// Decode returns the raw bytes of a stored object (bare or enveloped).
func Decode(stored []byte) ([]byte, error) {
	if len(stored) >= 4 && bytes.Equal(stored[:4], Magic[:]) {
		if len(stored) < 5 {
			return nil, fmt.Errorf("%w: short envelope", ErrCodec)
		}
		switch stored[4] {
		case CodecRaw:
			return stored[5:], nil
		case CodecZstd:
			// no preset buffer: the decoder sizes it from the frame's content
			// size. A 256 KiB one per call made a readdir page, which decodes
			// every small file it lists, allocate and clear ~180 MB
			raw, err := decoder().DecodeAll(stored[5:], nil)
			if err != nil {
				return nil, fmt.Errorf("%w: zstd: %v", ErrCodec, err)
			}
			if len(raw) > MaxRaw {
				return nil, fmt.Errorf("%w: decoded %d bytes", ErrCodec, len(raw))
			}
			return raw, nil
		default:
			return nil, fmt.Errorf("%w: unknown codec %d", ErrCodec, stored[4])
		}
	}
	return stored, nil
}

// Verify decodes stored and checks it against the chunk name (sha256 hex of
// the raw bytes). It returns the raw bytes.
func Verify(name string, stored []byte) ([]byte, error) {
	raw, err := Decode(stored)
	if err == nil && shaHex(raw) == name {
		return raw, nil
	}
	// a pre-codec object whose raw bytes happen to start with Magic
	if len(raw) != len(stored) && shaHex(stored) == name {
		return stored, nil
	}
	if err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("chunk %.12s: hash mismatch", name)
}

var (
	fastOnce sync.Once
	fastEnc  *zstd.Encoder
)

// EncodeFast is Encode at zstd's fastest level, for the many small objects
// a metadata transaction stores inline (small-file blobs): same stored form
// (any zstd level decodes the same), a fraction of the CPU of SpeedDefault.
func EncodeFast(raw []byte) []byte {
	fastOnce.Do(func() {
		var err error
		fastEnc, err = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedFastest),
			zstd.WithEncoderConcurrency(runtime.GOMAXPROCS(0)), zstd.WithLowerEncoderMem(true))
		if err != nil {
			panic(err)
		}
	})
	out := make([]byte, 5, 5+len(raw))
	copy(out, Magic[:])
	out[4] = CodecZstd
	out = fastEnc.EncodeAll(raw, out)
	if len(out) < len(raw) {
		return out
	}
	if len(raw) >= 4 && bytes.Equal(raw[:4], Magic[:]) {
		out = make([]byte, 5+len(raw))
		copy(out, Magic[:])
		out[4] = CodecRaw
		copy(out[5:], raw)
		return out
	}
	return raw
}
