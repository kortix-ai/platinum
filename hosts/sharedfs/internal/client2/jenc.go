package client2

// Fast encoder for the common journal line {s, op, d} (one per op applied
// under a lease). It writes the same JSON object encoding/json would write
// for that jline (same keys, omitempty rules, base64 data), so readJournal
// is unchanged; lines with a header, cancels or sends, and strings that
// need escaping, go through encoding/json. No reflection and no allocation
// beyond growing the caller's buffer.

import (
	"encoding/base64"
	"encoding/json"
	"strconv"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// appendJline appends v's JSON (no newline) to b.
func appendJline(b []byte, v *jline) ([]byte, error) {
	if v.H != nil || len(v.X) > 0 || v.Send != nil || (v.Op != nil && !plainReq(v.Op)) {
		return appendJlineSlow(b, v)
	}
	b = append(b, '{')
	first := true
	key := func(k string) {
		if !first {
			b = append(b, ',')
		}
		first = false
		b = append(b, '"')
		b = append(b, k...)
		b = append(b, '"', ':')
	}
	if v.S != 0 {
		key("s")
		b = strconv.AppendUint(b, v.S, 10)
	}
	if v.Op != nil {
		key("op")
		b = appendReq(b, v.Op)
	}
	if len(v.D) > 0 {
		key("d")
		b = append(b, '"')
		n := base64.StdEncoding.EncodedLen(len(v.D))
		b = append(b, make([]byte, n)...) // grows in place (compiler-recognized)
		base64.StdEncoding.Encode(b[len(b)-n:], v.D)
		b = append(b, '"')
	}
	if v.C != 0 {
		key("c")
		b = strconv.AppendUint(b, v.C, 10)
	}
	if v.R != 0 {
		key("r")
		b = strconv.AppendUint(b, v.R, 10)
	}
	return append(b, '}'), nil
}

// appendJlineSlow: encoding/json on copies, so the caller's line and op do
// not escape to the heap on the fast path.
//
//go:noinline
func appendJlineSlow(b []byte, v *jline) ([]byte, error) {
	w := jline{S: v.S, C: v.C, R: v.R}
	if v.Op != nil {
		op := *v.Op
		op.Chunks = append([]string(nil), v.Op.Chunks...)
		op.Patch = append([]wire2.PatchEnt(nil), v.Op.Patch...)
		w.Op = &op
	}
	if v.H != nil {
		h := *v.H
		w.H = &h
	}
	if v.Send != nil {
		sd := *v.Send
		w.Send = &sd
	}
	w.D = append([]byte(nil), v.D...)
	w.X = append([]uint64(nil), v.X...)
	m, err := json.Marshal(&w)
	return append(b, m...), err
}

// plainString: JSON-encodes as itself between quotes (encoding/json escapes
// control chars, quote, backslash, <, >, & and rewrites invalid UTF-8).
func plainString(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c >= 0x80 || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			return false
		}
	}
	return true
}

func plainReq(r *wire2.Req) bool {
	if !plainString(r.Op) || !plainString(r.Name) || !plainString(r.Name2) || !plainString(r.Target) || !plainString(r.Cursor) {
		return false
	}
	for _, c := range r.Chunks {
		if !plainString(c) {
			return false
		}
	}
	if r.BaseRoot != "" || len(r.Patch) > 0 || r.Leaves || r.IfDest != "" {
		return false // fields appendReq does not write
	}
	return true
}

// appendReq: wire2.Req as encoding/json writes it (declaration order,
// omitempty on everything but id and op; Data is "-").
func appendReq(b []byte, r *wire2.Req) []byte {
	b = append(b, `{"id":`...)
	b = strconv.AppendUint(b, r.ID, 10)
	b = append(b, `,"op":"`...)
	b = append(b, r.Op...)
	b = append(b, '"')
	i64 := func(k string, v int64) {
		if v != 0 {
			b = append(b, ',', '"')
			b = append(b, k...)
			b = append(b, '"', ':')
			b = strconv.AppendInt(b, v, 10)
		}
	}
	u64 := func(k string, v uint64) {
		if v != 0 {
			b = append(b, ',', '"')
			b = append(b, k...)
			b = append(b, '"', ':')
			b = strconv.AppendUint(b, v, 10)
		}
	}
	str := func(k, v string) {
		if v != "" {
			b = append(b, ',', '"')
			b = append(b, k...)
			b = append(b, `":"`...)
			b = append(b, v...)
			b = append(b, '"')
		}
	}
	i64("dln", r.Dl)
	u64("ino", r.Ino)
	u64("p", r.Parent)
	str("n", r.Name)
	u64("p2", r.Parent2)
	str("n2", r.Name2)
	u64("ni", r.NewIno)
	u64("m", uint64(r.Mode))
	u64("u", uint64(r.Uid))
	u64("g", uint64(r.Gid))
	if r.Excl {
		b = append(b, `,"x":true`...)
	}
	u64("f", uint64(r.Flags))
	u64("set", uint64(r.Set))
	i64("s", r.Size)
	i64("mt", r.Mtime)
	str("t", r.Target)
	u64("bv", r.BaseVer)
	u64("ifi", r.IfIno)
	u64("v", r.Ver)
	if len(r.Chunks) > 0 {
		b = append(b, `,"c":[`...)
		for i, c := range r.Chunks {
			if i > 0 {
				b = append(b, ',')
			}
			b = append(b, '"')
			b = append(b, c...)
			b = append(b, '"')
		}
		b = append(b, ']')
	}
	str("cur", r.Cursor)
	i64("from", int64(r.From))
	i64("lim", int64(r.Limit))
	i64("w", r.WallNs)
	i64("dl", int64(r.DataLen))
	return append(b, '}')
}
