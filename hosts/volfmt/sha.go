package volfmt

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
)

// SHA is a raw sha256.
type SHA [32]byte

func (s SHA) IsZero() bool   { return s == SHA{} }
func (s SHA) String() string { return hex.EncodeToString(s[:]) }

// ParseSHA decodes 64 lowercase hex characters.
func ParseSHA(h string) (SHA, error) {
	var s SHA
	if len(h) != 64 {
		return s, errors.New("volfmt: bad sha")
	}
	b, err := hex.DecodeString(h)
	if err != nil || hex.EncodeToString(b) != h {
		return s, errors.New("volfmt: bad sha")
	}
	copy(s[:], b)
	return s, nil
}

// Sum hashes raw bytes.
func Sum(raw []byte) SHA { return SHA(sha256.Sum256(raw)) }

type reader struct {
	b   []byte
	err bool
}

func (r *reader) take(n int) []byte {
	if r.err || n < 0 || len(r.b) < n {
		r.err = true
		return make([]byte, max(n, 0))
	}
	v := r.b[:n]
	r.b = r.b[n:]
	return v
}
func (r *reader) u16() uint16 { return binary.LittleEndian.Uint16(r.take(2)) }
func (r *reader) u32() uint32 { return binary.LittleEndian.Uint32(r.take(4)) }
func (r *reader) u64() uint64 { return binary.LittleEndian.Uint64(r.take(8)) }
