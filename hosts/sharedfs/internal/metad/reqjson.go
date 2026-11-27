package metad

import (
	"encoding/json"
	"strconv"
	"unicode/utf8"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// decodeReqL parses a request frame's JSON. Lease batches (up to thousands
// of nested ops each) go through a small hand-written scanner for the exact
// shape clients send; anything it does not recognise (an unknown or
// differently-cased key, an escape, a value of an unexpected type, invalid
// UTF-8) makes it give up, and encoding/json decodes the frame as before.
// So the result is always what json.Unmarshal would produce.
func decodeReqL(js []byte, r *wire2.ReqL) error {
	if fastReqL(js, r) {
		return nil
	}
	*r = wire2.ReqL{}
	return json.Unmarshal(js, r)
}

type jscan struct {
	b []byte
	i int
}

func (s *jscan) ws() {
	for s.i < len(s.b) {
		switch s.b[s.i] {
		case ' ', '\t', '\n', '\r':
			s.i++
		default:
			return
		}
	}
}

func (s *jscan) eat(c byte) bool {
	s.ws()
	if s.i < len(s.b) && s.b[s.i] == c {
		s.i++
		return true
	}
	return false
}

func (s *jscan) peek() byte {
	s.ws()
	if s.i < len(s.b) {
		return s.b[s.i]
	}
	return 0
}

// str: a JSON string without escapes, valid UTF-8 (else not ok).
func (s *jscan) str() (string, bool) {
	if !s.eat('"') {
		return "", false
	}
	st := s.i
	ascii := true
	for s.i < len(s.b) {
		c := s.b[s.i]
		switch {
		case c == '"':
			v := s.b[st:s.i]
			s.i++
			if !ascii && !utf8.Valid(v) {
				return "", false
			}
			return string(v), true
		case c == '\\' || c < 0x20:
			return "", false
		case c >= 0x80:
			ascii = false
		}
		s.i++
	}
	return "", false
}

func (s *jscan) num() ([]byte, bool) {
	s.ws()
	st := s.i
	for s.i < len(s.b) {
		c := s.b[s.i]
		if (c >= '0' && c <= '9') || c == '-' {
			s.i++
			continue
		}
		break
	}
	if s.i == st {
		return nil, false
	}
	if s.i < len(s.b) && (s.b[s.i] == '.' || s.b[s.i] == 'e' || s.b[s.i] == 'E') {
		return nil, false
	}
	return s.b[st:s.i], true
}

func (s *jscan) u64(bits int) (uint64, bool) {
	n, ok := s.num()
	if !ok {
		return 0, false
	}
	v, err := strconv.ParseUint(string(n), 10, bits)
	return v, err == nil
}

func (s *jscan) i64(bits int) (int64, bool) {
	n, ok := s.num()
	if !ok {
		return 0, false
	}
	v, err := strconv.ParseInt(string(n), 10, bits)
	return v, err == nil
}

func (s *jscan) boolean() (bool, bool) {
	s.ws()
	if len(s.b)-s.i >= 4 && string(s.b[s.i:s.i+4]) == "true" {
		s.i += 4
		return true, true
	}
	if len(s.b)-s.i >= 5 && string(s.b[s.i:s.i+5]) == "false" {
		s.i += 5
		return false, true
	}
	return false, false
}

func (s *jscan) null() bool {
	s.ws()
	if len(s.b)-s.i >= 4 && string(s.b[s.i:s.i+4]) == "null" {
		s.i += 4
		return true
	}
	return false
}

// obj walks an object, calling field for each key (field must consume the
// value and return ok).
func (s *jscan) obj(field func(k string) bool) bool {
	if !s.eat('{') {
		return false
	}
	if s.eat('}') {
		return true
	}
	for {
		k, ok := s.str()
		if !ok || !s.eat(':') || !field(k) {
			return false
		}
		if s.eat(',') {
			continue
		}
		return s.eat('}')
	}
}

// reqField decodes one wire2.Req key; false for keys it does not handle.
func (s *jscan) reqField(r *wire2.Req, k string) bool {
	var ok bool
	var u uint64
	var i int64
	switch k {
	case "id":
		r.ID, ok = s.u64(64)
	case "op":
		r.Op, ok = s.str()
	case "dln":
		r.Dl, ok = s.i64(64)
	case "ino":
		r.Ino, ok = s.u64(64)
	case "p":
		r.Parent, ok = s.u64(64)
	case "n":
		r.Name, ok = s.str()
	case "p2":
		r.Parent2, ok = s.u64(64)
	case "n2":
		r.Name2, ok = s.str()
	case "ni":
		r.NewIno, ok = s.u64(64)
	case "m":
		u, ok = s.u64(32)
		r.Mode = uint32(u)
	case "u":
		u, ok = s.u64(32)
		r.Uid = uint32(u)
	case "g":
		u, ok = s.u64(32)
		r.Gid = uint32(u)
	case "x":
		r.Excl, ok = s.boolean()
	case "f":
		u, ok = s.u64(32)
		r.Flags = uint32(u)
	case "set":
		u, ok = s.u64(32)
		r.Set = uint32(u)
	case "s":
		r.Size, ok = s.i64(64)
	case "mt":
		r.Mtime, ok = s.i64(64)
	case "t":
		r.Target, ok = s.str()
	case "bv":
		r.BaseVer, ok = s.u64(64)
	case "v":
		r.Ver, ok = s.u64(64)
	case "w":
		r.WallNs, ok = s.i64(64)
	case "dl":
		i, ok = s.i64(64)
		r.DataLen = int(i)
	case "cto":
		r.CTO, ok = s.boolean()
	case "hc1":
		r.HC1, ok = s.str()
	case "anc":
		if s.null() {
			r.Anc, ok = nil, true
			break
		}
		if !s.eat('[') {
			return false
		}
		r.Anc = []uint64{}
		if s.eat(']') {
			return true
		}
		for {
			a, ok := s.u64(64)
			if !ok {
				return false
			}
			r.Anc = append(r.Anc, a)
			if s.eat(',') {
				continue
			}
			return s.eat(']')
		}
	case "c":
		if s.null() {
			r.Chunks, ok = nil, true
			break
		}
		if !s.eat('[') {
			return false
		}
		r.Chunks = []string{}
		if s.eat(']') {
			return true
		}
		for {
			c, ok := s.str()
			if !ok {
				return false
			}
			r.Chunks = append(r.Chunks, c)
			if s.eat(',') {
				continue
			}
			return s.eat(']')
		}
	default:
		return false
	}
	return ok
}

func fastReqL(js []byte, r *wire2.ReqL) bool {
	s := &jscan{b: js}
	ok := s.obj(func(k string) bool {
		switch k {
		case "ls":
			var ok bool
			r.Lease, ok = s.u64(64)
			return ok
		case "gen":
			var ok bool
			r.Gen, ok = s.u64(64)
			return ok
		case "rep":
			var ok bool
			r.ReclaimEp, ok = s.str()
			return ok
		case "rb":
			var ok bool
			r.RB, ok = s.boolean()
			return ok
		case "so":
			var ok bool
			r.SO, ok = s.boolean()
			return ok
		case "scid":
			var ok bool
			r.SCid, ok = s.str()
			return ok
		case "sep":
			var ok bool
			r.SEp, ok = s.str()
			return ok
		case "soid":
			var ok bool
			r.SOid, ok = s.u64(64)
			return ok
		case "ops":
			if s.null() {
				r.Ops = nil
				return true
			}
			if !s.eat('[') {
				return false
			}
			r.Ops = []wire2.Req{}
			if s.eat(']') {
				return true
			}
			for {
				r.Ops = append(r.Ops, wire2.Req{})
				op := &r.Ops[len(r.Ops)-1]
				if !s.obj(func(k string) bool { return s.reqField(op, k) }) {
					return false
				}
				if s.eat(',') {
					continue
				}
				return s.eat(']')
			}
		}
		return s.reqField(&r.Req, k)
	})
	if !ok {
		return false
	}
	s.ws()
	return s.i == len(s.b)
}
