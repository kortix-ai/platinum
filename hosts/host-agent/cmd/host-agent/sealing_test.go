package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// test rig
// ---------------------------------------------------------------------------

// sealingTestDir points every sealing path at a temp dir and drops the cached
// key and seq high-water mark, so each test gets a fresh identity.
//
// The chmod is REQUIRED and is not a workaround for the product check.
// testing.TempDir creates its numbered subdirectory with os.Mkdir(dir, 0777),
// so its final mode is whatever the ambient umask leaves: 0755 under umask 022
// (root in a container), 0775 under umask 002 (an ordinary login on a real
// box). sealingIdentity correctly refuses a group- or other-WRITABLE directory,
// because the key file inside one can be replaced by another uid — so under
// umask 002 every test that wants a sealing identity would be refused, which is
// the product behaving exactly as designed on a directory no product code would
// ever choose. The deployed path is `install -d -m 0755 /etc/platinum`
// (infra/scripts/host-install.sh), which passes.
//
// Every test that needs a sealing identity goes through here, so the fixup
// cannot drift back out of one of them.
func sealingTestDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatalf("chmod temp dir: %v", err)
	}
	oldKey, oldSeq, oldSign := sealingKeyPath, sealingSeqPath, sealingSignKeyPath
	sealingMu.Lock()
	oldPriv := sealingPriv
	sealingPriv = nil
	sealingMu.Unlock()
	resetSeqHighWater()
	sealingKeyPath = filepath.Join(dir, "sealing.key")
	sealingSeqPath = filepath.Join(dir, "sealing.seq")
	t.Cleanup(func() {
		sealingKeyPath, sealingSeqPath, sealingSignKeyPath = oldKey, oldSeq, oldSign
		sealingMu.Lock()
		sealingPriv = oldPriv
		sealingMu.Unlock()
	})
	return dir
}

// resetSeqHighWater simulates a process restart: the in-memory high-water mark
// is per-process state, so dropping it is exactly what a restart does.
func resetSeqHighWater() {
	seqMu.Lock()
	seqHighWater = 0
	seqMu.Unlock()
}

// writeTestSigningKey drops an EC P-256 PKCS#8 key where loadSigningKey will
// find it — the same shape host-install.sh generates for the vsock listener.
func writeTestSigningKey(t *testing.T, dir string) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "host-vsock.key")
	if err := os.WriteFile(p, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	sealingSignKeyPath = p
	return k
}

// ---------------------------------------------------------------------------
// the key on disk
// ---------------------------------------------------------------------------

// The private half is persisted deliberately: a restart that forgot it would
// need a full re-advertise plus the CP's 15-minute trust soak, during which
// every proxied sandbox with an armed binding fails closed. So the key must
// come back byte-identical across "restarts", and it must be root-only.
func TestSealingKeyPersistsAcrossRestartsWithRootOnlyPermissions(t *testing.T) {
	sealingTestDir(t)

	k1, err := sealingIdentity()
	if err != nil {
		t.Fatalf("first boot: %v", err)
	}
	st, err := os.Stat(sealingKeyPath)
	if err != nil {
		t.Fatalf("key was not persisted: %v", err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Errorf("sealing key mode is %o, want 600 — any other uid that can read it can read every credential the fleet delivers here", st.Mode().Perm())
	}
	if st.Size() != x25519KeyBytes {
		t.Errorf("sealing key is %d bytes, want %d raw", st.Size(), x25519KeyBytes)
	}

	// "restart": drop the cache, load again.
	sealingMu.Lock()
	sealingPriv = nil
	sealingMu.Unlock()
	k2, err := sealingIdentity()
	if err != nil {
		t.Fatalf("second boot: %v", err)
	}
	if string(k1.Bytes()) != string(k2.Bytes()) {
		t.Fatal("a restart produced a DIFFERENT sealing key — that is a full re-advertise plus a 15-minute credential outage on every restart")
	}
}

func TestSealingKeyRefusesLoosePermissions(t *testing.T) {
	dir := sealingTestDir(t)
	if _, err := sealingIdentity(); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []os.FileMode{0o644, 0o640, 0o604, 0o666} {
		if err := os.Chmod(sealingKeyPath, mode); err != nil {
			t.Fatal(err)
		}
		sealingMu.Lock()
		sealingPriv = nil
		sealingMu.Unlock()
		if _, err := sealingIdentity(); err == nil {
			t.Fatalf("mode %o was accepted; a sealing key another uid can read must be refused, not warned about", mode)
		}
	}
	_ = os.Chmod(sealingKeyPath, 0o600)
	_ = dir
}

func TestSealingKeyRefusesAGroupOrWorldWritableDirectory(t *testing.T) {
	dir := sealingTestDir(t)
	// Prove the refusal is caused by the mode and not by the ambient umask:
	// the directory is accepted at 0700 and refused at each writable mode.
	if _, err := sealingIdentity(); err != nil {
		t.Fatalf("a 0700 key directory was refused: %v", err)
	}
	for _, mode := range []os.FileMode{0o770, 0o707, 0o777, 0o775} {
		if err := os.Chmod(dir, mode); err != nil {
			t.Fatal(err)
		}
		sealingMu.Lock()
		sealingPriv = nil
		sealingMu.Unlock()
		if _, err := sealingIdentity(); err == nil {
			t.Fatalf("key directory mode %o was accepted — the key file inside one can be REPLACED by another uid, which is a fleet-wide credential interception", mode)
		}
	}
	_ = os.Chmod(dir, 0o700)
}

func TestSealingKeyRefusesAWrongLengthFile(t *testing.T) {
	sealingTestDir(t)
	if err := os.MkdirAll(filepath.Dir(sealingKeyPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sealingKeyPath, make([]byte, 31), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := sealingIdentity(); err == nil {
		t.Fatal("a 31-byte sealing key was accepted")
	}
}

// ---------------------------------------------------------------------------
// seq
// ---------------------------------------------------------------------------

// A repeated or decreasing seq is a permanently rejected advertisement (the CP
// requires a strict increase), so this is the difference between "the host
// re-enrols" and "the host never delivers a credential again".
func TestSealingSeqIsStrictlyMonotonic(t *testing.T) {
	sealingTestDir(t)
	prev := int64(-1)
	for i := 0; i < 5; i++ {
		n, err := nextSealingSeq()
		if err != nil {
			t.Fatal(err)
		}
		if n <= prev {
			t.Fatalf("seq went %d → %d; a non-increasing advertisement is rejected forever", prev, n)
		}
		prev = n
	}
	if got := readSealingSeq(); got != prev {
		t.Fatalf("persisted seq is %d, want %d — the value must be on disk BEFORE it is used, so a crash burns one rather than reusing it", got, prev)
	}
}

// The reported failure, exactly: write a value, lose the counter file, ask for
// the next one. The bare-clock version returned the SAME value here, which the
// control plane rejects forever — the host could never advertise again and its
// secrets would stay dark permanently.
func TestSealingSeqSurvivesCounterLossImmediatelyAfterAWrite(t *testing.T) {
	sealingTestDir(t)
	// No sleeps anywhere: the point is that this holds inside one millisecond.
	for i := 0; i < 200; i++ {
		before, err := nextSealingSeq()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(sealingSeqPath); err != nil {
			t.Fatal(err)
		}
		after, err := nextSealingSeq()
		if err != nil {
			t.Fatal(err)
		}
		if after <= before {
			t.Fatalf("iteration %d: losing the counter produced %d after %d — the control plane requires a STRICT increase, so this host can never advertise again", i, after, before)
		}
	}
}

// Strict monotonicity under a tight loop with no sleeps.
//
// Deliberately NO wall-clock assertion on how long this takes: every derivation
// fsyncs the counter file and then its directory, so the loop's runtime is a
// property of the disk, not of the code, and asserting on it only produces
// flakes under concurrent I/O.
func TestSealingSeqIsStrictlyMonotonicUnderATightLoop(t *testing.T) {
	sealingTestDir(t)
	prev := int64(-1)
	for i := 0; i < 2000; i++ {
		got, err := nextSealingSeq()
		if err != nil {
			t.Fatal(err)
		}
		if got <= prev {
			t.Fatalf("iteration %d: seq went %d → %d", i, prev, got)
		}
		prev = got
	}
	if prev > 1<<53 {
		t.Fatalf("seq %d exceeds Number.MAX_SAFE_INTEGER; hosts.sealing_seq is a bigint the control plane reads as a number", prev)
	}
}

// The clock is a FLOOR, never a source. Proven without depending on timing:
// seed the counter a minute ahead of the wall clock, so the floor provably
// cannot apply, and assert every subsequent value is exactly the previous one
// plus one. A clock-derived implementation returns the same value repeatedly
// here — which is the permanent-rejection bug — and a max(clock, counter+1)
// implementation returns a clean run of increments.
func TestSealingSeqUsesTheCounterNotTheClock(t *testing.T) {
	dir := sealingTestDir(t)
	_ = dir
	seed := time.Now().UnixMilli() + 60_000
	if err := os.WriteFile(sealingSeqPath, []byte(strconv.FormatInt(seed, 10)), 0o600); err != nil {
		t.Fatal(err)
	}
	prev := seed
	for i := 0; i < 10; i++ {
		got, err := nextSealingSeq()
		if err != nil {
			t.Fatal(err)
		}
		if got != prev+1 {
			t.Fatalf("iteration %d: got %d, want exactly %d — with the counter ahead of the clock the value must come from the counter", i, got, prev+1)
		}
		prev = got
	}
}

// A restart with the counter file intact: the file is the source of truth, and
// it is written before the value is ever used, so it is never behind.
func TestSealingSeqSurvivesARestartWithTheCounterIntact(t *testing.T) {
	sealingTestDir(t)
	before, err := nextSealingSeq()
	if err != nil {
		t.Fatal(err)
	}
	if got := readSealingSeq(); got != before {
		t.Fatalf("persisted %d but issued %d — the value must be on disk BEFORE it is used, so a crash burns one rather than reusing it", got, before)
	}
	resetSeqHighWater() // the restart
	after, err := nextSealingSeq()
	if err != nil {
		t.Fatal(err)
	}
	if after <= before {
		t.Fatalf("a restart produced %d after %d", after, before)
	}
}

// A restart that ALSO lost the counter is the one case where nothing on the
// host remembers anything, so the wall clock is the only floor. Assert that the
// clock is actually used — that is what keeps a re-imaged host above whatever a
// previous installation reached.
func TestSealingSeqFallsBackToTheClockWhenNothingRemembers(t *testing.T) {
	sealingTestDir(t)
	if _, err := nextSealingSeq(); err != nil {
		t.Fatal(err)
	}
	resetSeqHighWater()
	if err := os.Remove(sealingSeqPath); err != nil {
		t.Fatal(err)
	}
	got, err := nextSealingSeq()
	if err != nil {
		t.Fatal(err)
	}
	if now := time.Now().UnixMilli(); got < now-5000 || got > now+5000 {
		t.Fatalf("recovered seq %d is not anchored to wall-clock milliseconds (%d)", got, now)
	}
}

// Concurrent callers (the boot advertisement and the background retry loop can
// both be in here) must not both issue the same value.
func TestSealingSeqIsSafeUnderConcurrentCallers(t *testing.T) {
	sealingTestDir(t)
	const goroutines, each = 8, 200
	out := make(chan int64, goroutines*each)
	var wg sync.WaitGroup
	for g := 0; g < goroutines; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < each; i++ {
				n, err := nextSealingSeq()
				if err != nil {
					t.Error(err)
					return
				}
				out <- n
			}
		}()
	}
	wg.Wait()
	close(out)
	seen := map[int64]bool{}
	for n := range out {
		if seen[n] {
			t.Fatalf("seq %d was issued twice; two advertisements would carry the same anti-replay counter", n)
		}
		seen[n] = true
	}
	if len(seen) != goroutines*each {
		t.Fatalf("got %d distinct values, want %d", len(seen), goroutines*each)
	}
}

// ---------------------------------------------------------------------------
// the signed tuple
// ---------------------------------------------------------------------------

// The tuple must be length-prefixed, not delimiter-joined: with a delimiter,
// two different (hostId, pub) pairs can produce identical bytes and one valid
// signature authorizes both.
func TestSealingAdvertTupleIsLengthPrefixedAndUnambiguous(t *testing.T) {
	pub := make([]byte, x25519KeyBytes)
	for i := range pub {
		pub[i] = byte(i)
	}
	got := sealingAdvertTuple("host_a", pub, 7, 1700000000)

	// Walk the encoding back out: five length-prefixed fields, in order.
	fields := [][]byte{}
	for rest := got; len(rest) > 0; {
		if len(rest) < 4 {
			t.Fatalf("truncated length prefix with %d bytes left", len(rest))
		}
		n := binary.BigEndian.Uint32(rest[:4])
		if int(n)+4 > len(rest) {
			t.Fatalf("length prefix %d overruns the remaining %d bytes", n, len(rest)-4)
		}
		fields = append(fields, rest[4:4+n])
		rest = rest[4+n:]
	}
	if len(fields) != 5 {
		t.Fatalf("tuple has %d fields, want 5", len(fields))
	}
	for i, want := range []string{sealingAdvertDomain, "host_a", string(pub), "7", "1700000000"} {
		if string(fields[i]) != want {
			t.Errorf("field %d = %q, want %q", i, fields[i], want)
		}
	}

	// The property that matters: no two distinct inputs share an encoding.
	a := sealingAdvertTuple("ab", pub, 1, 2)
	b := sealingAdvertTuple("a", pub, 1, 2)
	if string(a) == string(b) {
		t.Fatal("two different host ids produced the same tuple")
	}
	if string(sealingAdvertTuple("h", pub, 1, 23)) == string(sealingAdvertTuple("h", pub, 12, 3)) {
		t.Fatal("seq and notBefore are not separated — a signature over one authorizes the other")
	}
}

// The CP verifies with SHA-256 + ASN.1 DER for an EC key. If this side ever
// switched to raw r||s, every advertisement would be silently rejected.
func TestAdvertSignatureVerifiesUnderTheVsockTLSKey(t *testing.T) {
	dir := sealingTestDir(t)
	signer := writeTestSigningKey(t, dir)

	tuple := sealingAdvertTuple("host_x", make([]byte, 32), 3, 1700000000)
	sig, err := signAdvertTuple(tuple)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	sum := sha256.Sum256(tuple)
	if !ecdsa.VerifyASN1(&signer.PublicKey, sum[:], sig) {
		t.Fatal("signature does not verify as SHA-256 over ASN.1 DER — the control plane's verifier will reject every advertisement")
	}
	// A one-byte change anywhere in the tuple must break it.
	tuple[len(tuple)-1] ^= 1
	sum = sha256.Sum256(tuple)
	if ecdsa.VerifyASN1(&signer.PublicKey, sum[:], sig) {
		t.Fatal("the signature covers less than the whole tuple")
	}
}

// ---------------------------------------------------------------------------
// the advertisement on the wire
// ---------------------------------------------------------------------------

func TestAdvertiseSealingKeyPostsTheAgreedShape(t *testing.T) {
	dir := sealingTestDir(t)
	writeTestSigningKey(t, dir)

	var paths []string
	var bodies []sealingAdvertBody
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		var b sealingAdvertBody
		_ = json.NewDecoder(r.Body).Decode(&b)
		bodies = append(bodies, b)
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	oldURL, oldID := cpURL, hostID
	cpURL, hostID = srv.URL, "host_adv"
	defer func() { cpURL, hostID = oldURL, oldID }()

	for i := 0; i < 2; i++ {
		if code, err := advertiseSealingKey(); err != nil || code != 200 {
			t.Fatalf("advertise %d: code=%d err=%v", i, code, err)
		}
	}
	if len(bodies) != 2 {
		t.Fatalf("got %d posts, want 2", len(bodies))
	}
	if paths[0] != "/internal/hosts/host_adv/sealing-key" {
		t.Errorf("posted to %q", paths[0])
	}
	pub, err := base64.StdEncoding.DecodeString(bodies[0].Pub)
	if err != nil || len(pub) != x25519KeyBytes {
		t.Errorf("pub is not base64 of %d bytes: %v (%d)", x25519KeyBytes, err, len(pub))
	}
	if _, err := base64.StdEncoding.DecodeString(bodies[0].Sig); err != nil {
		t.Errorf("sig is not base64: %v", err)
	}
	if bodies[1].Seq <= bodies[0].Seq {
		t.Errorf("seq did not increase across advertisements: %d → %d", bodies[0].Seq, bodies[1].Seq)
	}
	if d := time.Now().Unix() - bodies[0].NotBefore; d < -5 || d > 5 {
		t.Errorf("notBefore is %ds from now; the CP window is ±5 min but it must be MEANT as now", d)
	}
	// Anti-replay is the whole point: neither field may be optional.
	if bodies[0].Seq == 0 || bodies[0].NotBefore == 0 {
		t.Fatal("an advertisement with a zero seq or notBefore is a forever-valid authorization")
	}
}

// The advertisement must keep retrying: a single transient failure at boot
// otherwise means this host never delivers a credential again until a restart.
func TestSealingAdvertiserRetriesOnFailure(t *testing.T) {
	src := srcOf(t, "sealing.go")
	fn := funcBody(t, src, "func startSealingAdvertiser(")
	if !strings.Contains(fn, "go func()") || !strings.Contains(fn, "for {") {
		t.Fatal("startSealingAdvertiser must retry in the background; without it one failed POST is a permanent credential outage on this host")
	}
	if !strings.Contains(fn, "d *= 2") {
		t.Fatal("the retry must back off, or a down control plane gets hammered by every host in the fleet")
	}
}
