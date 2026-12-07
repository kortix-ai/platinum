package wire2

import (
	"encoding/binary"
	"errors"
)

// Chunk deltas. A client that changed a few ranges of a chunk metad
// already holds (an fsync after a small write: the file's tail chunk, a
// database page) PUTs the new chunk as those ranges on the old one:
//
//	PUT /chunk/<new sha>   DeltaBaseHeader: <old sha>   body: EncodeDelta
//
// metad lays the ranges over its copy of the old chunk (cut or zero-padded
// to the new length) and stores the result only if it hashes to <new sha>,
// so a wrong delta is refused, never stored. 409 (or any refusal: a metad
// that predates deltas answers 400, since the body does not hash to the
// name) means the client PUTs the whole chunk instead. Durability and the
// reply are those of a whole-chunk PUT.

// DeltaBaseHeader names the chunk a delta PUT is applied to.
const DeltaBaseHeader = "X-Sfs-Delta-Base"

var deltaMagic = [4]byte{'S', 'F', 'D', '1'}

// ErrDelta: a delta body that does not parse or reaches past its chunk.
var ErrDelta = errors.New("bad chunk delta")

// EncodeDelta: the chunk raw (its new length is len(raw)) as the ranges
// spans ([a, b) offsets into raw, sorted, disjoint) laid over its base.
func EncodeDelta(raw []byte, spans [][2]int64) []byte {
	n := 12
	for _, s := range spans {
		n += 8 + int(s[1]-s[0])
	}
	out := make([]byte, 0, n)
	out = append(out, deltaMagic[:]...)
	out = binary.LittleEndian.AppendUint32(out, uint32(len(raw)))
	out = binary.LittleEndian.AppendUint32(out, uint32(len(spans)))
	for _, s := range spans {
		out = binary.LittleEndian.AppendUint32(out, uint32(s[0]))
		out = binary.LittleEndian.AppendUint32(out, uint32(s[1]-s[0]))
		out = append(out, raw[s[0]:s[1]]...)
	}
	return out
}

// ApplyDelta returns base cut or zero-padded to the delta's length with
// its ranges laid over (a new slice; base is not changed).
func ApplyDelta(base, d []byte) ([]byte, error) {
	if len(d) < 12 || [4]byte(d[:4]) != deltaMagic {
		return nil, ErrDelta
	}
	n := int64(binary.LittleEndian.Uint32(d[4:]))
	cnt := binary.LittleEndian.Uint32(d[8:])
	if n > ChunkSize {
		return nil, ErrDelta
	}
	out := make([]byte, n)
	copy(out, base)
	d = d[12:]
	for i := uint32(0); i < cnt; i++ {
		if len(d) < 8 {
			return nil, ErrDelta
		}
		off := int64(binary.LittleEndian.Uint32(d))
		l := int64(binary.LittleEndian.Uint32(d[4:]))
		d = d[8:]
		if off+l > n || l > int64(len(d)) {
			return nil, ErrDelta
		}
		copy(out[off:off+l], d[:l])
		d = d[l:]
	}
	if len(d) != 0 {
		return nil, ErrDelta
	}
	return out, nil
}

// DeltaExtent: the length of the chunk delta d makes and the extent [lo,
// hi) of its ranges (lo = hi = n when it has none); ok false when d does
// not parse (ApplyDelta refuses it).
func DeltaExtent(d []byte) (n, lo, hi int64, ok bool) {
	if len(d) < 12 || [4]byte(d[:4]) != deltaMagic {
		return 0, 0, 0, false
	}
	n = int64(binary.LittleEndian.Uint32(d[4:]))
	cnt := binary.LittleEndian.Uint32(d[8:])
	lo, hi = n, 0
	d = d[12:]
	for i := uint32(0); i < cnt; i++ {
		if len(d) < 8 {
			return 0, 0, 0, false
		}
		off := int64(binary.LittleEndian.Uint32(d))
		l := int64(binary.LittleEndian.Uint32(d[4:]))
		d = d[8:]
		if off+l > n || l > int64(len(d)) {
			return 0, 0, 0, false
		}
		lo, hi = min(lo, off), max(hi, off+l)
		d = d[l:]
	}
	if hi < lo {
		hi = lo
	}
	return n, lo, hi, true
}
