package egresspolicy

import (
	"errors"
	"strings"
)

// TLS ClientHello SNI extraction.
//
// The proxy needs the requested hostname BEFORE it decides whether to allow the
// connection, and — for everything without a transform — before it splices the
// bytes onward untouched. Reading the SNI requires no keys and no termination:
// it is plaintext in the first handshake record.
//
// This parser is hand-rolled rather than delegated to crypto/tls because
// crypto/tls only surfaces the ClientHello from inside a completed handshake,
// which would force termination (and therefore an MITM certificate) on every
// connection, including the ones we want to leave strictly alone.
//
// It is written to be hostile-input-safe: every read is bounds-checked against
// the slice, every length is checked against its enclosing structure's
// remaining bytes, and nothing is allocated proportional to an attacker-chosen
// length field. A malformed hello yields ErrNotClientHello, never a panic.

// ErrNeedMore means the buffer holds a valid prefix but not the whole hello.
// The caller should read more bytes and retry.
var ErrNeedMore = errors.New("need more bytes")

// ErrNotClientHello means the bytes are not a TLS ClientHello we can read an
// SNI from. The caller must treat the connection as having no hostname.
var ErrNotClientHello = errors.New("not a TLS ClientHello")

// MaxClientHello caps how much a caller should buffer while waiting for a
// complete hello. A TLS record body cannot exceed 2^14, and the handshake
// header adds 5; anything claiming more is refused rather than buffered.
const MaxClientHello = 5 + 16384

// ParseSNI returns the server_name extension of a TLS ClientHello.
//
// A hello with no SNI extension parses successfully and returns "". That is a
// real case (raw-IP TLS clients) and is distinct from a parse failure: the
// caller falls back to an address-only decision for the former and refuses the
// connection for the latter.
func ParseSNI(b []byte) (string, error) {
	// TLS record: type(1) legacy_version(2) length(2)
	if len(b) < 5 {
		return "", ErrNeedMore
	}
	if b[0] != 0x16 { // handshake
		return "", ErrNotClientHello
	}
	recLen := int(b[3])<<8 | int(b[4])
	if recLen == 0 || 5+recLen > MaxClientHello {
		return "", ErrNotClientHello
	}
	if len(b) < 5+recLen {
		return "", ErrNeedMore
	}
	// A ClientHello may legally be fragmented across records, but no real client
	// does it and reassembling would mean buffering an attacker-chosen amount.
	// One record is the supported case; anything else reads as no-SNI.
	r := reader{b: b[5 : 5+recLen]}

	// Handshake: msg_type(1) length(3)
	typ, ok := r.u8()
	if !ok || typ != 0x01 { // client_hello
		return "", ErrNotClientHello
	}
	hsLen, ok := r.u24()
	if !ok {
		return "", ErrNotClientHello
	}
	body, ok := r.bytes(hsLen)
	if !ok {
		// The handshake message is longer than this record — fragmented hello.
		return "", ErrNotClientHello
	}
	h := reader{b: body}

	if _, ok := h.bytes(2); !ok { // client_version
		return "", ErrNotClientHello
	}
	if _, ok := h.bytes(32); !ok { // random
		return "", ErrNotClientHello
	}
	if !h.skipVec8() { // legacy_session_id
		return "", ErrNotClientHello
	}
	if !h.skipVec16() { // cipher_suites
		return "", ErrNotClientHello
	}
	if !h.skipVec8() { // compression_methods
		return "", ErrNotClientHello
	}
	// Extensions are optional in the wire format (SSLv3-era hellos omit them).
	extLen, ok := h.u16()
	if !ok {
		return "", nil
	}
	exts, ok := h.bytes(extLen)
	if !ok {
		return "", ErrNotClientHello
	}
	e := reader{b: exts}
	for {
		extType, ok := e.u16()
		if !ok {
			return "", nil // clean end of extensions, no SNI present
		}
		extBodyLen, ok := e.u16()
		if !ok {
			return "", ErrNotClientHello
		}
		extBody, ok := e.bytes(extBodyLen)
		if !ok {
			return "", ErrNotClientHello
		}
		if extType != 0x0000 { // server_name
			continue
		}
		return parseServerNameList(extBody)
	}
}

func parseServerNameList(b []byte) (string, error) {
	s := reader{b: b}
	listLen, ok := s.u16()
	if !ok {
		return "", ErrNotClientHello
	}
	list, ok := s.bytes(listLen)
	if !ok {
		return "", ErrNotClientHello
	}
	l := reader{b: list}
	for {
		nameType, ok := l.u8()
		if !ok {
			return "", nil // no host_name entry in the list
		}
		nameLen, ok := l.u16()
		if !ok {
			return "", ErrNotClientHello
		}
		name, ok := l.bytes(nameLen)
		if !ok {
			return "", ErrNotClientHello
		}
		if nameType != 0 { // host_name
			continue
		}
		return sanitizeHostname(string(name))
	}
}

// sanitizeHostname rejects anything that is not a plain ASCII hostname. The SNI
// is fully attacker-controlled and is about to be used as a lookup key, as a
// dial target, and (for transforms) in a TLS ServerName — so a value with a
// NUL, a slash, a space or a colon must not get that far.
func sanitizeHostname(s string) (string, error) {
	h := strings.ToLower(strings.TrimSuffix(s, "."))
	if h == "" {
		return "", nil
	}
	if len(h) > maxDomainLen || !domainRe.MatchString(h) {
		return "", ErrNotClientHello
	}
	return h, nil
}

// reader is a bounds-checked cursor over a byte slice. Every accessor returns
// ok=false rather than panicking, so a truncated or hostile buffer degrades to
// a parse failure.
type reader struct {
	b []byte
	i int
}

func (r *reader) bytes(n int) ([]byte, bool) {
	if n < 0 || r.i+n > len(r.b) {
		return nil, false
	}
	out := r.b[r.i : r.i+n]
	r.i += n
	return out, true
}

func (r *reader) u8() (int, bool) {
	v, ok := r.bytes(1)
	if !ok {
		return 0, false
	}
	return int(v[0]), true
}

func (r *reader) u16() (int, bool) {
	v, ok := r.bytes(2)
	if !ok {
		return 0, false
	}
	return int(v[0])<<8 | int(v[1]), true
}

func (r *reader) u24() (int, bool) {
	v, ok := r.bytes(3)
	if !ok {
		return 0, false
	}
	return int(v[0])<<16 | int(v[1])<<8 | int(v[2]), true
}

func (r *reader) skipVec8() bool {
	n, ok := r.u8()
	if !ok {
		return false
	}
	_, ok = r.bytes(n)
	return ok
}

func (r *reader) skipVec16() bool {
	n, ok := r.u16()
	if !ok {
		return false
	}
	_, ok = r.bytes(n)
	return ok
}
