// Package access is the credential that scopes a host to one shared volume.
//
// The control plane issues it (apps/api/src/vol/sharedfsAccess.ts) to a host
// that has a live attachment of the volume, and to itself for the file API.
// It is an HMAC-SHA256 signed claim set:
//
//	sfa1.<base64url(json claims)>.<base64url(hmac)>
//
// claims {h: host id, v: volume, m: "ro"|"rw", iat, exp (unix s), n: nonce,
// k: key id}.
//
// A fork credential names two volumes: v, written (mode rw), and s, the
// source it reads. It is signed under its own prefix, sfa2., so a verifier
// that predates it rejects it rather than read it as a credential for v
// alone. It is good for one thing: the fork (or land) between those two
// volumes; every other check takes a one-volume credential only. The key is derived from the secret the control plane and metad
// already share (metad SFS_FILES_TOKEN, control plane
// PT_SHAREDFS_FILES_TOKEN), never the secret itself, so a credential cannot
// be turned back into a bearer for the file API. A comma list of secrets
// verifies with any of them and signs with the first (key rotation).
//
// metad checks a credential once, at hello (and again at each in-band
// refresh), never per op: the session keeps the scope it was given.
package access

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

const (
	tokenPrefix = "sfa1."
	// forkPrefix: a credential that names a source volume (Claims.Src)
	forkPrefix = "sfa2."
	// derivation label: the signing key is HMAC(secret, label)
	label = "sharedfs access v1"
	// MaxLen bounds what a verifier parses.
	MaxLen = 2048
	// Skew: an issue time this far in the future is still accepted (clocks
	// of the control plane and metad differ by at most this).
	Skew = 60 * time.Second
)

const (
	RO = "ro"
	RW = "rw"
)

// Claims of one credential.
type Claims struct {
	Host string `json:"h"`
	Vol  string `json:"v"`
	// Src: a fork credential's source, read only (Vol is then the volume
	// written). "" = a one-volume credential.
	Src   string `json:"s,omitempty"`
	Mode  string `json:"m"`
	Iat   int64  `json:"iat"`
	Exp   int64  `json:"exp"`
	Nonce string `json:"n"`
	Kid   string `json:"k"`
	// Org: the volume's org, whose store of the block volumes holds its
	// chunks (metad orgstore.go). "" = not named (a control plane that
	// predates it).
	Org string `json:"o,omitempty"`
}

func (c Claims) ReadOnly() bool { return c.Mode != RW }

// Fork: a credential that names two volumes (Src read, Vol written).
func (c Claims) Fork() bool { return c.Src != "" }

// Expires is the expiry as a time.
func (c Claims) Expires() time.Time { return time.Unix(c.Exp, 0) }

var (
	ErrBad     = errors.New("credential invalid")
	ErrExpired = errors.New("credential expired")
	ErrUnknown = errors.New("credential signed with an unknown key")
)

type key struct {
	id string
	k  []byte
}

// Keyring holds the signing keys; nil = access control off.
type Keyring struct{ keys []key }

// NewKeyring derives the keys of a comma list of shared secrets ("" = nil).
func NewKeyring(secrets string) *Keyring {
	var kr Keyring
	for _, s := range strings.Split(secrets, ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		m := hmac.New(sha256.New, []byte(s))
		m.Write([]byte(label))
		k := m.Sum(nil)
		id := sha256.Sum256(k)
		kr.keys = append(kr.keys, key{id: hex.EncodeToString(id[:4]), k: k})
	}
	if len(kr.keys) == 0 {
		return nil
	}
	return &kr
}

func sign(k []byte, msg string) string {
	m := hmac.New(sha256.New, k)
	m.Write([]byte(msg))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// Sign signs c with the first key (c.Kid is set to it).
func (kr *Keyring) Sign(c Claims) string {
	c.Kid = kr.keys[0].id
	js, _ := json.Marshal(c)
	pfx := tokenPrefix
	if c.Fork() {
		pfx = forkPrefix
	}
	body := pfx + base64.RawURLEncoding.EncodeToString(js)
	return body + "." + sign(kr.keys[0].k, body)
}

// Mint signs a fresh credential for host on vol, valid for ttl from now.
func (kr *Keyring) Mint(host, vol, mode string, ttl time.Duration) string {
	now := time.Now()
	var n [8]byte
	rand.Read(n[:])
	return kr.Sign(Claims{Host: host, Vol: vol, Mode: mode, Iat: now.Unix(), Exp: now.Add(ttl).Unix(), Nonce: hex.EncodeToString(n[:])})
}

// MintFork signs a fork credential for host: src read, dst written.
func (kr *Keyring) MintFork(host, src, dst string, ttl time.Duration) string {
	now := time.Now()
	var n [8]byte
	rand.Read(n[:])
	return kr.Sign(Claims{Host: host, Vol: dst, Src: src, Mode: RW, Iat: now.Unix(), Exp: now.Add(ttl).Unix(), Nonce: hex.EncodeToString(n[:])})
}

// Verify checks tok's signature and lifetime at now and returns its claims.
func (kr *Keyring) Verify(tok string, now time.Time) (Claims, error) {
	var c Claims
	fork := strings.HasPrefix(tok, forkPrefix)
	if len(tok) > MaxLen || !(fork || strings.HasPrefix(tok, tokenPrefix)) {
		return c, ErrBad
	}
	dot := strings.LastIndexByte(tok, '.')
	if dot <= len(tokenPrefix) {
		return c, ErrBad
	}
	body, mac := tok[:dot], tok[dot+1:]
	js, err := base64.RawURLEncoding.DecodeString(body[len(tokenPrefix):])
	if err != nil || json.Unmarshal(js, &c) != nil {
		return Claims{}, ErrBad
	}
	var k []byte
	for _, x := range kr.keys {
		if x.id == c.Kid {
			k = x.k
			break
		}
	}
	if k == nil {
		return Claims{}, ErrUnknown
	}
	if subtle.ConstantTimeCompare([]byte(sign(k, body)), []byte(mac)) != 1 {
		return Claims{}, ErrBad
	}
	if c.Host == "" || c.Vol == "" || (c.Mode != RO && c.Mode != RW) || c.Exp <= c.Iat {
		return Claims{}, ErrBad
	}
	// the prefix says how many volumes the claims name; a fork credential
	// writes its target and names two distinct volumes
	if fork != c.Fork() || (fork && (c.Mode != RW || c.Src == c.Vol)) {
		return Claims{}, ErrBad
	}
	if c.Iat > now.Add(Skew).Unix() {
		return Claims{}, ErrBad
	}
	if c.Exp <= now.Unix() {
		return Claims{}, ErrExpired
	}
	return c, nil
}

// HostOf: does a client id belong to host h? A client id is "<host>/<name>"
// (a mount), "<host>/<name>/catchup" (its catch-up reader), or the host id
// itself.
func HostOf(clientID, h string) bool {
	return clientID == h || strings.HasPrefix(clientID, h+"/")
}

// Newer: may next replace cur on a live session? Same host and volumes, and
// issued no earlier (a captured older credential cannot be replayed to
// extend or change a session).
func Newer(cur, next Claims) bool {
	return next.Host == cur.Host && next.Vol == cur.Vol && next.Src == cur.Src && next.Iat >= cur.Iat && next.Exp >= cur.Exp
}
