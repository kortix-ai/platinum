package main

// Org Secrets — the host's SEALING IDENTITY (design v2 §2).
//
// The control plane encrypts every credential bundle to an X25519 public key
// this host holds. That key therefore decides who can read every credential the
// fleet ever delivers here, so how the CP comes to believe a given 32 bytes
// belong to THIS host is the whole security story of the delivery path. This
// file is the host half of it; apps/api/src/orgSecrets/sealing.ts is the CP
// half and the two encodings must stay byte-identical.
//
// ── The private half lives on disk, deliberately ───────────────────────────
// A memory-only key would be regenerated on every agent restart, and every
// restart would then need a fresh advertisement plus a full trust soak before a
// single credential could be delivered again. During that window every proxied
// sandbox with an armed binding fails closed — i.e. an ordinary `systemctl
// restart platinum-host-agent` would be a fleet-wide, quarter-hour outage of
// every request that needs a credential. So: 32 raw bytes at
// /etc/platinum/sealing.key, mode 0600, in a directory that is not
// group/other-writable. Both are asserted on every load and a violation refuses
// to arm rather than warning — a sealing key another uid can read or replace is
// not a weaker version of this design, it is the absence of it.
//
// ── Anti-replay is the point of the advertisement, not a detail ────────────
// A bare {pub, sig} pair is a FOREVER-VALID authorization: it crosses the CP
// boundary in a request body, lands in journals, and can be re-posted by anyone
// who ever saw one. Two consequences, both closed by binding `seq` and
// `notBefore` INSIDE the signed tuple:
//
//   * ROLLBACK — a host that rotated to key B has its key-A advertisement
//     replayed and is silently rolled back to a key whose private half the
//     attacker may hold.
//   * QUARANTINE DoS — every pubkey CHANGE resets the CP's trust soak and the
//     lease endpoint answers 423 for the whole window. Alternating two captured
//     advertisements holds a host at 423 forever, i.e. permanent credential
//     denial for every sandbox on it, with no key material at all.
//
// ── What signs the advertisement ───────────────────────────────────────────
// The host's EXISTING vsock TLS private key (PT_VSOCK_RPC_TLS_KEY, EC P-256 in
// the fleet). No new credential, no new enrolment ceremony, nothing extra to
// leak: the sealing key inherits exactly the trust the vsock channel already
// has. The CP verifies against the certificates already pinned in its bundle,
// narrowed to the anchors whose SAN IPs are all IPs this host is registered on.

import (
	"crypto"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// sealingAdvertDomain is the domain separator in the signed tuple. Must equal
// SEALING_ADVERT_DOMAIN in apps/api/src/orgSecrets/sealing.ts.
const sealingAdvertDomain = "pt.sealing.advert.v1"

// x25519KeyBytes — X25519 keys are exactly this long, in both directions.
const x25519KeyBytes = 32

// File locations. Package vars rather than constants so a test can point them
// at a t.TempDir(); the env overrides exist for the same reason plus the
// occasional non-standard install root.
var (
	sealingKeyPath = envOr("PT_SEALING_KEY_FILE", "/etc/platinum/sealing.key")
	sealingSeqPath = envOr("PT_SEALING_SEQ_FILE", "/etc/platinum/sealing.seq")
	// The signing key. PT_VSOCK_RPC_TLS_KEY is what host-install.sh actually
	// sets; the literal is the documented default for a host that predates it.
	sealingSignKeyPath = envOr("PT_VSOCK_RPC_TLS_KEY", "/etc/platinum/tls/host-vsock.key")
)

var (
	sealingMu   sync.Mutex
	sealingPriv *ecdh.PrivateKey
)

// ───────────────────────────── the keypair ─────────────────────────────────

// sealingIdentity returns this host's X25519 private key, generating and
// persisting one on first call.
//
// Loading enforces the two on-disk properties the whole scheme rests on: the
// key file is 0600 and its directory is not writable by group or other. Both
// are hard failures. A caller that cannot get a key here must not fall back to
// an ephemeral one — an ephemeral key is silently a different host identity,
// which presents as "credentials stopped working" fifteen minutes later with no
// trace of why.
func sealingIdentity() (*ecdh.PrivateKey, error) {
	sealingMu.Lock()
	defer sealingMu.Unlock()
	if sealingPriv != nil {
		return sealingPriv, nil
	}
	dir := filepath.Dir(sealingKeyPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("sealing key dir %s: %w", dir, err)
	}
	if st, err := os.Stat(dir); err == nil && st.Mode().Perm()&0o022 != 0 {
		// Deliberately NOT auto-chmod'd. A directory someone else can write is
		// a directory in which the key file can be replaced, and quietly
		// tightening it would hide however that came to be.
		return nil, fmt.Errorf("sealing key dir %s is group/other-writable (mode %o) — refusing to hold a sealing key there", dir, st.Mode().Perm())
	}

	raw, err := os.ReadFile(sealingKeyPath)
	switch {
	case err == nil:
		st, serr := os.Stat(sealingKeyPath)
		if serr != nil {
			return nil, fmt.Errorf("stat %s: %w", sealingKeyPath, serr)
		}
		if st.Mode().Perm() != 0o600 {
			return nil, fmt.Errorf("sealing key %s has mode %o, want 600 — refusing to use a key another uid may have read", sealingKeyPath, st.Mode().Perm())
		}
		if len(raw) != x25519KeyBytes {
			return nil, fmt.Errorf("sealing key %s is %d bytes, want %d", sealingKeyPath, len(raw), x25519KeyBytes)
		}
		k, kerr := ecdh.X25519().NewPrivateKey(raw)
		if kerr != nil {
			return nil, fmt.Errorf("sealing key %s is not a usable X25519 scalar: %w", sealingKeyPath, kerr)
		}
		zeroBytes(raw)
		sealingPriv = k
		log.Printf("[secrets] sealing identity loaded from %s (kid=%s)", sealingKeyPath, shortKid(sealingKid(k)))
	case os.IsNotExist(err):
		k, gerr := ecdh.X25519().GenerateKey(rand.Reader)
		if gerr != nil {
			return nil, fmt.Errorf("generate sealing key: %w", gerr)
		}
		if werr := writeFileAtomic0600(sealingKeyPath, k.Bytes()); werr != nil {
			return nil, fmt.Errorf("persist sealing key: %w", werr)
		}
		sealingPriv = k
		log.Printf("[secrets] sealing identity generated and persisted at %s (kid=%s)", sealingKeyPath, shortKid(sealingKid(k)))
	default:
		return nil, fmt.Errorf("read %s: %w", sealingKeyPath, err)
	}
	return sealingPriv, nil
}

// sealingKid is the CP's identifier for a sealing key: sha256(pub), hex. Purely
// a routing hint (the bundle header's kid_h) — never trusted for key selection,
// which is why openBundle derives the public half from the private key it
// actually holds instead of believing the header.
func sealingKid(k *ecdh.PrivateKey) string {
	sum := sha256.Sum256(k.PublicKey().Bytes())
	return hex.EncodeToString(sum[:])
}

func shortKid(kid string) string {
	if len(kid) > 12 {
		return kid[:12]
	}
	return kid
}

// ───────────────────────────── the seq counter ─────────────────────────────

// nextSealingSeq returns the seq for the next advertisement and persists it
// BEFORE the caller uses it, so a crash mid-advertisement burns a value rather
// than reusing one. The CP requires a STRICT increase, so a reused seq is a
// permanently rejected advertisement — burning is the cheap failure.
//
// MONOTONICITY IS THE WHOLE POINT, so the value is a COUNTER first and a clock
// second. A clock alone cannot provide it at any granularity: two derivations
// inside one tick collide, and a colliding advertisement is rejected forever —
// which means the host can never advertise again and its secrets stay dark
// permanently. Seconds collided in a test on the first try; milliseconds
// collided on real hardware.
//
//	base = max(persisted counter, this process's high-water mark)
//	next = max(base + 1, unix millis)
//
// Three stress cases, and why each holds:
//
//  1. SAME-MILLISECOND CALLS (a retry loop, or two goroutines). base comes from
//     the in-memory high-water mark even when the clock has not moved, so the
//     result is strictly base+1 every time. The clock is a floor, never a
//     source. This is the case the bare-clock version got wrong.
//  2. COUNTER-FILE LOSS MID-PROCESS (an operator's rm, a wiped tmpfs). The
//     persisted read returns 0, but the high-water mark does not, so base is
//     still the last value issued and next is strictly greater. Fully closed.
//  3. RESTART WITH THE FILE INTACT. The file is written and fsync'd BEFORE the
//     value is returned, so the counter on disk is never behind what was used.
//     base is the persisted value and next is strictly greater.
//
// The one residual: a restart whose counter file is ALSO gone. Nothing on the
// host remembers anything then, so the wall clock is the only available floor —
// and it is sufficient because `next` is kept at or above unix millis on every
// issue, so the counter can only run ahead of the clock by the number of
// advertisements made inside one millisecond. Real hosts advertise a handful of
// times per boot, and a restart takes many orders of magnitude longer than the
// gap that would need to close. A wall clock stepped BACKWARD across such a
// restart is the same residual and has the same answer: re-enrol the host.
//
// Milliseconds (not nanos) because hosts.sealing_seq is a bigint the CP reads
// as a JS number; millis leave ~5000 years of headroom under 2^53, nanos do not
// fit at all.
var (
	seqMu sync.Mutex
	// seqHighWater is the largest value THIS process has issued. It is what
	// makes cases 1 and 2 above work, and it is deliberately never read from
	// disk: it is a high-water mark, not a cache.
	seqHighWater int64
)

func nextSealingSeq() (int64, error) {
	// Serialized: the boot advertisement and the background retry loop can both
	// be in here, and two callers reading the same base would both issue it.
	seqMu.Lock()
	defer seqMu.Unlock()
	base := readSealingSeq()
	if seqHighWater > base {
		base = seqHighWater
	}
	next := base + 1
	if now := time.Now().UnixMilli(); now > next {
		next = now
	}
	// Persist BEFORE returning, so a crash between here and the POST burns a
	// value rather than reusing one. Burning is free; reusing is permanent.
	if err := writeFileAtomic0600(sealingSeqPath, []byte(strconv.FormatInt(next, 10))); err != nil {
		// Deliberately do NOT advance the high-water mark: the value was never
		// persisted and never used, so the next call may have it.
		return 0, fmt.Errorf("persist sealing seq: %w", err)
	}
	seqHighWater = next
	return next, nil
}

// readSealingSeq returns the last persisted seq, or 0. An unreadable or
// garbage file reads as 0 on purpose: the wall-clock floor in nextSealingSeq
// makes that safe, and failing the boot over a corrupt counter would be a
// self-inflicted outage.
func readSealingSeq() int64 {
	b, err := os.ReadFile(sealingSeqPath)
	if err != nil {
		return 0
	}
	n, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// ───────────────────────────── the signed tuple ────────────────────────────

// lp is uint32be(len) || bytes. Length-prefixed, never delimiter-joined: a
// delimiter is forgeable the moment any field can contain it, and host ids are
// not a charset worth reasoning about.
func lp(b []byte) []byte {
	out := make([]byte, 4+len(b))
	binary.BigEndian.PutUint32(out[:4], uint32(len(b)))
	copy(out[4:], b)
	return out
}

// sealingAdvertTuple is the exact byte string the host signs. Must reproduce
// sealingAdvertTuple() in apps/api/src/orgSecrets/sealing.ts field for field:
//
//	lp("pt.sealing.advert.v1")  domain separator
//	lp(hostId)                  utf8 — closes "sign once, replay onto host B"
//	lp(pub)                     the raw 32 X25519 bytes, NOT base64
//	lp(decimal seq)
//	lp(decimal notBefore)       unix seconds
func sealingAdvertTuple(hostID string, pub []byte, seq, notBefore int64) []byte {
	var out []byte
	out = append(out, lp([]byte(sealingAdvertDomain))...)
	out = append(out, lp([]byte(hostID))...)
	out = append(out, lp(pub)...)
	out = append(out, lp([]byte(strconv.FormatInt(seq, 10)))...)
	out = append(out, lp([]byte(strconv.FormatInt(notBefore, 10)))...)
	return out
}

// loadSigningKey parses the vsock TLS private key. Three encodings are accepted
// because three have shipped: PKCS#8 (openssl genpkey), SEC1 EC (openssl
// ecparam -genkey), PKCS#1 RSA (a hand-rolled cert).
func loadSigningKey() (crypto.Signer, error) {
	pemBytes, err := os.ReadFile(sealingSignKeyPath)
	if err != nil {
		return nil, fmt.Errorf("read vsock TLS key %s: %w", sealingSignKeyPath, err)
	}
	var blk *pem.Block
	rest := pemBytes
	for {
		blk, rest = pem.Decode(rest)
		if blk == nil {
			return nil, fmt.Errorf("no PEM private key block in %s", sealingSignKeyPath)
		}
		if strings.Contains(blk.Type, "PRIVATE KEY") {
			break
		}
	}
	if k, e := x509.ParsePKCS8PrivateKey(blk.Bytes); e == nil {
		if s, ok := k.(crypto.Signer); ok {
			return s, nil
		}
		return nil, fmt.Errorf("vsock TLS key is a %T, which cannot sign", k)
	}
	if k, e := x509.ParseECPrivateKey(blk.Bytes); e == nil {
		return k, nil
	}
	if k, e := x509.ParsePKCS1PrivateKey(blk.Bytes); e == nil {
		return k, nil
	}
	return nil, fmt.Errorf("vsock TLS key %s is not PKCS#8, SEC1 or PKCS#1", sealingSignKeyPath)
}

// signAdvertTuple signs with whatever key type the host actually has. The digest
// choice mirrors the CP's verifier exactly: ed25519 is pure (no pre-hash),
// everything else is SHA-256. ECDSA signatures are ASN.1 DER, which is what
// node's crypto.verify expects for an EC key by default.
func signAdvertTuple(tuple []byte) ([]byte, error) {
	signer, err := loadSigningKey()
	if err != nil {
		return nil, err
	}
	switch k := signer.(type) {
	case ed25519.PrivateKey:
		return ed25519.Sign(k, tuple), nil
	case *ecdsa.PrivateKey:
		h := sha256.Sum256(tuple)
		return ecdsa.SignASN1(rand.Reader, k, h[:])
	case *rsa.PrivateKey:
		h := sha256.Sum256(tuple)
		return rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, h[:])
	default:
		return nil, fmt.Errorf("unsupported vsock TLS key type %T", signer)
	}
}

// ───────────────────────────── the advertisement ───────────────────────────

// sealingAdvertBody is the wire shape of POST /internal/hosts/:hostId/sealing-key.
type sealingAdvertBody struct {
	Pub       string `json:"pub"`       // base64 std, exactly 32 raw bytes
	Sig       string `json:"sig"`       // base64 std, DER for ECDSA
	Seq       int64  `json:"seq"`       // strictly increasing per host
	NotBefore int64  `json:"notBefore"` // unix SECONDS, ±5 min of CP time
}

// advertiseSealingKey posts one advertisement. Returns the CP status code so
// the caller can tell "not yet" from "never".
func advertiseSealingKey() (int, error) {
	k, err := sealingIdentity()
	if err != nil {
		return 0, err
	}
	if hostID == "" {
		return 0, fmt.Errorf("no host id yet")
	}
	seq, err := nextSealingSeq()
	if err != nil {
		return 0, err
	}
	notBefore := time.Now().Unix()
	pub := k.PublicKey().Bytes()
	sig, err := signAdvertTuple(sealingAdvertTuple(hostID, pub, seq, notBefore))
	if err != nil {
		return 0, err
	}
	body := sealingAdvertBody{
		Pub:       base64.StdEncoding.EncodeToString(pub),
		Sig:       base64.StdEncoding.EncodeToString(sig),
		Seq:       seq,
		NotBefore: notBefore,
	}
	return cpPostStatus("/internal/hosts/"+hostID+"/sealing-key", body, nil, 15*time.Second)
}

// startSealingAdvertiser advertises once and, on failure, keeps retrying in the
// background with backoff.
//
// It must keep retrying: without an accepted advertisement the lease endpoint
// answers 423 forever, so a single transient failure at boot would mean this
// host never delivers a credential again until someone restarts it. Nothing
// blocks on this — a host with no secrets in play is entirely unaffected.
func startSealingAdvertiser() {
	if code, err := advertiseSealingKey(); err == nil {
		log.Printf("[secrets] sealing key advertised to the control plane (status=%d)", code)
		return
	} else {
		log.Printf("[secrets] sealing key advertisement failed (%v) — retrying in the background; no credential can be delivered until it lands", err)
	}
	go func() {
		defer guard("sealingAdvertiser")
		d := 5 * time.Second
		for {
			time.Sleep(d)
			if _, err := advertiseSealingKey(); err == nil {
				log.Printf("[secrets] sealing key advertised to the control plane")
				return
			}
			if d < 5*time.Minute {
				d *= 2
			}
		}
	}()
}

// ───────────────────────────── small helpers ───────────────────────────────

// writeFileAtomic0600 writes via a same-directory temp file + rename, so a
// crash can never leave a truncated key or a half-written counter behind. The
// temp file is created 0600 from the start: there is no window in which the
// key exists at the default umask.
func writeFileAtomic0600(path string, data []byte) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp) // no-op after a successful rename
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

// zeroBytes overwrites a buffer. Used on every transient copy of key material.
func zeroBytes(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
