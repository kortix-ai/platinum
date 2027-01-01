package regionalcache

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
)

// Volume blocks share the cache node with template chunks but not its
// keyspace. A template chunk is keyed by the sha256 of its plaintext and any
// host may read it. A volume block belongs to one org, exactly as it does in
// S3 (P/vol/<org>/blocks/<sha>), so it is keyed by
//
//	sha256("platinum.vol.l2.v1" \0 org \0 sha)
//
// and stored as a self-describing frame:
//
//	"PTL2" · u8 version=1 · u8 len(org) · org · 32-byte raw sha · CAS envelope
//
// The frame lets the node verify a volume PUT with nothing but the key and the
// body (the key must derive from the org and sha the frame names, and the
// envelope must decode to that sha), and lets the startup reconciler re-verify
// a stored object after a restart with no request context at all. Two orgs
// that write the same bytes get two keys, so no org can learn from the cache
// whether another org holds a block.

// VolCacheClass is the X-Platinum-Cache-Class value volume traffic carries.
// The node gives the class its own share of write admission and its own
// counters; it grants no extra authority.
const VolCacheClass = "vol"

const cacheClassHeader = "X-Platinum-Cache-Class"

var volFrameMagic = [4]byte{'P', 'T', 'L', '2'}

const (
	volFrameVersion = 1
	volKeyDomain    = "platinum.vol.l2.v1" //gitleaks:allow domain-separation label, not a secret
	maxVolOrgLen    = 128
)

// VolKey is the cache key of one volume block.
func VolKey(org, sha string) string {
	h := sha256.New()
	h.Write([]byte(volKeyDomain))
	h.Write([]byte{0})
	h.Write([]byte(org))
	h.Write([]byte{0})
	h.Write([]byte(sha))
	return hex.EncodeToString(h.Sum(nil))
}

func validVolOrg(org string) bool {
	return org != "" && len(org) <= maxVolOrgLen && !bytes.ContainsRune([]byte(org), 0)
}

// EncodeVolFrame wraps a block's CAS envelope for the cache.
func EncodeVolFrame(org, sha string, envelope []byte) ([]byte, error) {
	raw, err := hex.DecodeString(sha)
	if err != nil || len(raw) != sha256.Size || !ValidSHA256(sha) {
		return nil, ErrInvalidID
	}
	if !validVolOrg(org) {
		return nil, errors.New("regional cache: invalid volume org")
	}
	out := make([]byte, 0, 6+len(org)+sha256.Size+len(envelope))
	out = append(out, volFrameMagic[:]...)
	out = append(out, volFrameVersion, byte(len(org)))
	out = append(out, org...)
	out = append(out, raw...)
	return append(out, envelope...), nil
}

// ParseVolFrame splits a frame. ok is false for anything that is not one,
// including every template chunk.
func ParseVolFrame(b []byte) (org, sha string, envelope []byte, ok bool) {
	if len(b) < 6 || !bytes.Equal(b[:4], volFrameMagic[:]) || b[4] != volFrameVersion {
		return "", "", nil, false
	}
	n := int(b[5])
	if len(b) < 6+n+sha256.Size+1 {
		return "", "", nil, false
	}
	org = string(b[6 : 6+n])
	if !validVolOrg(org) {
		return "", "", nil, false
	}
	sha = hex.EncodeToString(b[6+n : 6+n+sha256.Size])
	return org, sha, b[6+n+sha256.Size:], true
}

// VerifyVolFrame checks a stored or incoming object against its key when it
// is a volume frame for that key. handled is false otherwise, and the caller
// applies the template-chunk rule: a raw template chunk may happen to start
// with the frame magic, but it cannot also name an org and sha that derive
// its own key.
func VerifyVolFrame(key string, b []byte, verifyEnvelope func(sha string, envelope []byte) error) (handled bool, err error) {
	org, sha, env, ok := ParseVolFrame(b)
	if !ok || VolKey(org, sha) != key {
		return false, nil
	}
	return true, verifyEnvelope(sha, env)
}
