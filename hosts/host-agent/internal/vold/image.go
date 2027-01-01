package vold

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strconv"
	"sync"
	"unsafe"

	"github.com/klauspost/compress/zstd"
)

// Sha is a raw sha256. The zero value is a hole.
type Sha [32]byte

func (s Sha) IsZero() bool   { return s == Sha{} }
func (s Sha) String() string { return hex.EncodeToString(s[:]) }

// ParseSha parses 64 hex characters.
func ParseSha(h string) (Sha, error) {
	var s Sha
	if len(h) != 64 {
		return s, fmt.Errorf("bad sha %q", h)
	}
	_, err := hex.Decode(s[:], []byte(h))
	return s, err
}

func sum(b []byte) Sha { return sha256.Sum256(b) }

// isZero reports whether b is all zero bytes. len(b) is a multiple of 8.
func isZero(b []byte) bool {
	n := len(b) / 8
	if n == 0 {
		return bytes.Count(b, []byte{0}) == len(b)
	}
	words := unsafe.Slice((*uint64)(unsafe.Pointer(&b[0])), n)
	for _, w := range words {
		if w != 0 {
			return false
		}
	}
	for _, c := range b[n*8:] {
		if c != 0 {
			return false
		}
	}
	return true
}

// The object envelope is the CAS wire codec (internal/cas/codec.go): a blob
// that starts with CA 5F 00 02 is zstd, anything else is raw v1 bytes.
var envelopeMagic = [4]byte{0xCA, 0x5F, 0x00, 0x02}

var (
	encOnce sync.Once
	enc     *zstd.Encoder
	decOnce sync.Once
	dec     *zstd.Decoder
)

func encoder() *zstd.Encoder {
	encOnce.Do(func() {
		// One encoder per CPU: EncodeAll takes one from a pool of this size,
		// and a fast ack writes a commit's blocks to the L2 in parallel. With
		// one, every L2 write of the host queued on a single core (about
		// 1.5 s for a 300 MB commit, on its ack path).
		e, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedFastest), zstd.WithEncoderConcurrency(runtime.GOMAXPROCS(0)), zstd.WithLowerEncoderMem(true))
		if err != nil {
			panic(err)
		}
		enc = e
	})
	return enc
}

func decoder() *zstd.Decoder {
	decOnce.Do(func() {
		d, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(0), zstd.WithDecoderMaxMemory(uint64(4*BlockSize)))
		if err != nil {
			panic(err)
		}
		dec = d
	})
	return dec
}

// EncodeEnvelope wraps raw bytes in the zstd envelope, or returns them bare
// when compression does not pay (random or already compressed data: a
// sample says so before the whole block is compressed). Bare bytes that
// start with the envelope magic are always wrapped: every reader
// (DecodeVerify, the cache node's check) takes an unwrapped object for raw
// bytes.
func EncodeEnvelope(raw []byte) []byte {
	framed := bytes.HasPrefix(raw, envelopeMagic[:])
	if !framed && incompressible(raw) {
		return raw
	}
	out := make([]byte, 0, 4+len(raw)/2)
	out = append(out, envelopeMagic[:]...)
	out = encoder().EncodeAll(raw, out)
	if !framed && len(out) >= len(raw) {
		return raw
	}
	return out
}

// incompressible samples 32 KiB from the middle of a block and reports
// whether zstd saves under 3% on it.
func incompressible(raw []byte) bool {
	const sample = 32 << 10
	if len(raw) < 4*sample {
		return false
	}
	mid := raw[len(raw)/2-sample/2 : len(raw)/2+sample/2]
	return len(encoder().EncodeAll(mid, make([]byte, 0, sample))) > sample*97/100
}

// DecodeEnvelope reverses EncodeEnvelope and passes raw v1 blobs through.
func DecodeEnvelope(blob []byte) ([]byte, error) {
	if len(blob) >= 4 && bytes.Equal(blob[:4], envelopeMagic[:]) {
		raw, err := decoder().DecodeAll(blob[4:], nil)
		if err != nil {
			return nil, fmt.Errorf("decode zstd envelope: %w", err)
		}
		return raw, nil
	}
	return blob, nil
}

// DecodeVerify decodes a stored object and checks it hashes to want.
func DecodeVerify(want string, blob []byte) ([]byte, error) {
	raw, err := DecodeEnvelope(blob)
	if err != nil || sum(raw).String() != want {
		// A raw block that starts with the envelope magic, stored bare before
		// writers wrapped such blocks, is still those bytes.
		if sum(blob).String() == want {
			return blob, nil
		}
	}
	if err != nil {
		return nil, err
	}
	if got := sum(raw).String(); got != want {
		return nil, fmt.Errorf("object %s: content hashes to %s", want, got)
	}
	return raw, nil
}

// ---- map segments ----

var segMagic = [4]byte{'P', 'T', 'V', 'M'}

// EncodeSegment serializes one map segment: "PTVM" u16 v=1 u16 flags=0 u32 n
// then n raw shas (zero = hole).
func EncodeSegment(shas []Sha) []byte {
	b := make([]byte, 12+32*len(shas))
	copy(b, segMagic[:])
	binary.LittleEndian.PutUint16(b[4:], 1)
	binary.LittleEndian.PutUint16(b[6:], 0)
	binary.LittleEndian.PutUint32(b[8:], uint32(len(shas)))
	for i, s := range shas {
		copy(b[12+32*i:], s[:])
	}
	return b
}

// DecodeSegment parses a map segment.
func DecodeSegment(b []byte) ([]Sha, error) {
	if len(b) < 12 || !bytes.Equal(b[:4], segMagic[:]) {
		return nil, errors.New("map segment: bad magic")
	}
	if v := binary.LittleEndian.Uint16(b[4:]); v != 1 {
		return nil, fmt.Errorf("map segment: version %d", v)
	}
	n := int(binary.LittleEndian.Uint32(b[8:]))
	if n > SegmentBlocks || len(b) != 12+32*n {
		return nil, fmt.Errorf("map segment: n=%d len=%d", n, len(b))
	}
	out := make([]Sha, n)
	for i := range out {
		copy(out[i][:], b[12+32*i:])
	}
	return out, nil
}

// ---- image.json ----

// ImageFS is the "fs" object of image.json.
type ImageFS struct {
	Type      string `json:"type"`
	BlockSize int    `json:"blockSize"`
	UUID      string `json:"uuid"`
}

// ImageDesc is image.json.
type ImageDesc struct {
	V             int       `json:"v"`
	BlockSize     int64     `json:"blockSize"`
	SizeBytes     int64     `json:"sizeBytes"`
	SegmentBlocks int       `json:"segmentBlocks"`
	Segments      []*string `json:"segments"`
	FS            ImageFS   `json:"fs"`
	NonZeroBlocks int64     `json:"nonZeroBlocks"`
}

// Canonical renders image.json byte for byte as the contract fixes it: this
// key order and no whitespace. imageSha is the sha256 of these bytes.
func (d *ImageDesc) Canonical() []byte {
	var b bytes.Buffer
	b.WriteString(`{"v":1,"blockSize":`)
	b.WriteString(strconv.FormatInt(d.BlockSize, 10))
	b.WriteString(`,"sizeBytes":`)
	b.WriteString(strconv.FormatInt(d.SizeBytes, 10))
	b.WriteString(`,"segmentBlocks":`)
	b.WriteString(strconv.Itoa(d.SegmentBlocks))
	b.WriteString(`,"segments":[`)
	for i, s := range d.Segments {
		if i > 0 {
			b.WriteByte(',')
		}
		if s == nil {
			b.WriteString("null")
		} else {
			b.WriteByte('"')
			b.WriteString(*s)
			b.WriteByte('"')
		}
	}
	b.WriteString(`],"fs":`)
	fs, _ := json.Marshal(struct {
		Type      string `json:"type"`
		BlockSize int    `json:"blockSize"`
		UUID      string `json:"uuid"`
	}{d.FS.Type, d.FS.BlockSize, d.FS.UUID})
	b.Write(fs)
	b.WriteString(`,"nonZeroBlocks":`)
	b.WriteString(strconv.FormatInt(d.NonZeroBlocks, 10))
	b.WriteByte('}')
	return b.Bytes()
}

// ParseImageDesc parses and validates image.json.
func ParseImageDesc(b []byte) (*ImageDesc, error) {
	var d ImageDesc
	if err := json.Unmarshal(b, &d); err != nil {
		return nil, fmt.Errorf("image.json: %w", err)
	}
	if d.V != 1 || d.BlockSize != BlockSize || d.SegmentBlocks != SegmentBlocks || d.SizeBytes <= 0 || d.SizeBytes%BlockSize != 0 {
		return nil, fmt.Errorf("image.json: unsupported v=%d blockSize=%d segmentBlocks=%d size=%d", d.V, d.BlockSize, d.SegmentBlocks, d.SizeBytes)
	}
	nb := d.SizeBytes / BlockSize
	if want := int((nb + SegmentBlocks - 1) / SegmentBlocks); len(d.Segments) != want {
		return nil, fmt.Errorf("image.json: %d segments for %d blocks", len(d.Segments), nb)
	}
	return &d, nil
}
