package metad

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
)

// Minimal FDB-tuple-compatible encoding for the element types we use
// (strings, non-negative ints, bytes). Order-preserving. Written here so the
// package (and its tests) builds without cgo.

func tupStr(b []byte, s string) []byte {
	b = append(b, 0x02)
	for i := 0; i < len(s); i++ {
		b = append(b, s[i])
		if s[i] == 0 {
			b = append(b, 0xff)
		}
	}
	return append(b, 0x00)
}

func tupInt(b []byte, v uint64) []byte {
	if v == 0 {
		return append(b, 0x14)
	}
	n := 0
	for x := v; x > 0; x >>= 8 {
		n++
	}
	b = append(b, byte(0x14+n))
	for i := n - 1; i >= 0; i-- {
		b = append(b, byte(v>>(8*uint(i))))
	}
	return b
}

func pack(parts ...any) []byte {
	var b []byte
	for _, p := range parts {
		switch v := p.(type) {
		case string:
			b = tupStr(b, v)
		case uint64:
			b = tupInt(b, v)
		case int:
			b = tupInt(b, uint64(v))
		case uint32:
			b = tupInt(b, uint64(v))
		default:
			panic(fmt.Sprintf("pack: %T", p))
		}
	}
	return b
}

var errBadTuple = errors.New("bad tuple")

// decodeStr decodes one string element at the start of b; returns the rest.
func decodeStr(b []byte) (string, []byte, error) {
	if len(b) == 0 || b[0] != 0x02 {
		return "", nil, errBadTuple
	}
	var out []byte
	for i := 1; i < len(b); i++ {
		if b[i] == 0 {
			if i+1 < len(b) && b[i+1] == 0xff {
				out = append(out, 0)
				i++
				continue
			}
			return string(out), b[i+1:], nil
		}
		out = append(out, b[i])
	}
	return "", nil, errBadTuple
}

func decodeInt(b []byte) (uint64, []byte, error) {
	if len(b) == 0 || b[0] < 0x14 || b[0] > 0x1c {
		return 0, nil, errBadTuple
	}
	n := int(b[0] - 0x14)
	if len(b) < 1+n {
		return 0, nil, errBadTuple
	}
	var v uint64
	for i := 0; i < n; i++ {
		v = v<<8 | uint64(b[1+i])
	}
	return v, b[1+n:], nil
}

func cat(a []byte, b ...[]byte) []byte {
	out := append([]byte(nil), a...)
	for _, x := range b {
		out = append(out, x...)
	}
	return out
}

// prefixEnd returns the exclusive end of all keys that start with tuple prefix p.
func prefixRange(p []byte) ([]byte, []byte) {
	return cat(p, []byte{0x00}), cat(p, []byte{0xff})
}

// prefixEnd is the first key after every key that begins with p (p with
// its last byte below 0xff incremented, the 0xff bytes after it dropped):
// the end of a range over p followed by raw bytes. nil: no such key (p is
// all 0xff), the range is unbounded.
func prefixEnd(p []byte) []byte {
	e := append([]byte(nil), p...)
	for i := len(e) - 1; i >= 0; i-- {
		if e[i] != 0xff {
			e[i]++
			return e[:i+1]
		}
	}
	return nil
}

const (
	stampLen   = 10
	logBuckets = 16
)

// keys builds the schema keys of one volume under (prefix, vol).
type keys struct {
	p []byte
}

func newKeys(prefix, vol string) *keys { return &keys{p: pack(prefix, vol)} }

func (k *keys) vol() []byte                 { return cat(k.p, pack("vol")) }
func (k *keys) head() []byte                { return cat(k.p, pack("head")) }
func (k *keys) ialloc() []byte              { return cat(k.p, pack("ialloc")) }
func (k *keys) inode(ino uint64) []byte     { return cat(k.p, pack("i", ino)) }
func (k *keys) parent(dir uint64) []byte    { return cat(k.p, pack("pa", dir)) }
func (k *keys) writer(ino uint64) []byte    { return cat(k.p, pack("w", ino)) }
func (k *keys) dirPrefix(ino uint64) []byte { return cat(k.p, pack("d", ino)) }
func (k *keys) hist(ino, ver uint64) []byte { return cat(k.p, pack("hist", ino, ver)) }
func (k *keys) stat(name string) []byte     { return cat(k.p, pack("stat", name)) }
func (k *keys) logPrefix(bucket int) []byte { return cat(k.p, pack("log", bucket)) }
func (k *keys) chunkPrefix(ino, ver uint64) []byte {
	return cat(k.p, pack("c", ino, ver))
}
func (k *keys) chunk(ino, ver uint64, idx int) []byte {
	return cat(k.p, pack("c", ino, ver, idx))
}
func (k *keys) dent(parent uint64, name string) []byte {
	return cat(k.p, pack("d", parent, name))
}
func (k *keys) op(cid, ep string, id uint64) []byte {
	return cat(k.p, pack("op", cid, ep, id))
}
func (k *keys) all() ([]byte, []byte) { return prefixRange(k.p) }

// dentry value: 8-byte big-endian ino + 1 type byte.
func encDent(ino uint64, typ string) []byte {
	b := make([]byte, 9)
	binary.BigEndian.PutUint64(b, ino)
	b[8] = typ[0]
	return b
}

func decDent(v []byte) (uint64, string, error) {
	if len(v) != 9 {
		return 0, "", errBadTuple
	}
	return binary.BigEndian.Uint64(v), string(v[8:9]), nil
}

func leInt(v []byte) int64 {
	var b [8]byte
	copy(b[:], v)
	return int64(binary.LittleEndian.Uint64(b[:]))
}

func leBytes(v int64) []byte {
	b := make([]byte, 8)
	binary.LittleEndian.PutUint64(b, uint64(v))
	return b
}

func stampHex(s []byte) string { return hex.EncodeToString(s) }

func parseStamp(s string) ([]byte, error) {
	if s == "" {
		return nil, nil
	}
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != stampLen {
		return nil, fmt.Errorf("bad stamp %q", s)
	}
	return b, nil
}

func stampLess(a, b []byte) bool { return bytes.Compare(a, b) < 0 }
