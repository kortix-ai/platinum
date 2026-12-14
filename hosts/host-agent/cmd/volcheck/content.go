package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
)

// Every file the checker writes is self-describing: a header line naming its
// token and size, then bytes drawn from a stream keyed by the token. Any copy
// of a file, wherever it is read (guest, gateway, S3), can be checked for
// exact bytes without the checker keeping the bytes, and the token says which
// write produced it.
const magic = "VCK1"

func header(tok string, size int64) string { return fmt.Sprintf("%s %s %d\n", magic, tok, size) }

// minSize is the smallest file a token of this length can describe.
func minSize(tok string) int64 { return int64(len(header(tok, 1<<40))) }

// gen returns the full content of tok at size (size >= minSize(tok)).
func gen(tok string, size int64) []byte {
	h := header(tok, size)
	out := make([]byte, size)
	n := copy(out, h)
	fill(out[n:], tok, int64(n))
	return out
}

// fill writes the keyed stream for tok at stream offset off into p.
func fill(p []byte, tok string, off int64) {
	seed := sha256.Sum256([]byte("volcheck/" + tok))
	var ctr [40]byte
	copy(ctr[:32], seed[:])
	blk := off / 32
	skip := int(off % 32)
	for len(p) > 0 {
		binary.LittleEndian.PutUint64(ctr[32:], uint64(blk))
		s := sha256.Sum256(ctr[:])
		k := copy(p, s[skip:])
		p = p[k:]
		skip = 0
		blk++
	}
}

// parsed is what a read of a file's bytes tells about it.
type parsed struct {
	Tok  string `json:"tok,omitempty"`
	Size int64  `json:"size"`
	OK   bool   `json:"ok"`            // bytes are exactly gen(Tok, Size)
	Bad  string `json:"bad,omitempty"` // why not
	Sha  string `json:"sha,omitempty"`
	Vid  string `json:"vid,omitempty"` // the index entry's version id (scan only)
}

// parseHeader reads the token and declared size out of a file's first bytes.
func parseHeader(b []byte) (tok string, size int64, ok bool) {
	i := bytes.IndexByte(b, '\n')
	if i < 0 || i > 200 {
		return "", 0, false
	}
	f := strings.Fields(string(b[:i]))
	if len(f) != 3 || f[0] != magic {
		return "", 0, false
	}
	n, err := strconv.ParseInt(f[2], 10, 64)
	if err != nil {
		return "", 0, false
	}
	return f[1], n, true
}

// verify checks full content bytes.
func verify(b []byte) parsed {
	s := sha256.Sum256(b)
	p := parsed{Size: int64(len(b)), Sha: hex.EncodeToString(s[:8])}
	tok, size, ok := parseHeader(b)
	if !ok {
		p.Bad = "no header"
		if len(b) == 0 {
			p.Bad = "empty"
		}
		return p
	}
	p.Tok = tok
	if size != int64(len(b)) {
		p.Bad = fmt.Sprintf("size %d, header says %d", len(b), size)
		return p
	}
	want := gen(tok, size)
	if !bytes.Equal(want, b) {
		off := 0
		for off < len(b) && b[off] == want[off] {
			off++
		}
		p.Bad = fmt.Sprintf("bytes differ from offset %d", off)
		return p
	}
	p.OK = true
	return p
}
