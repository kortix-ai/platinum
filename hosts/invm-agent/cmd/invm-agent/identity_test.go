package main

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

// fakeIdentityGuest points the identity paths at a temp root and replaces the
// ioctls and ssh-keygen with recorders.
type fakeIdentityGuest struct {
	mu         sync.Mutex // ssh-keygen runs one goroutine per key type
	root       string
	added      [][]byte
	reseeds    int
	keygens    []string
	reloads    int
	addErr     error
	reseedErr  error
	keygenFail map[string]bool
}

func newFakeIdentityGuest(t *testing.T) *fakeIdentityGuest {
	t.Helper()
	f := &fakeIdentityGuest{root: t.TempDir(), keygenFail: map[string]bool{}}
	prevRoot, prevAdd, prevReseed, prevKeygen, prevReload := identityRoot, rngAddEntropy, rngReseed, sshKeygen, reloadSSHD
	identityRoot = f.root
	rngAddEntropy = func(b []byte) error { f.added = append(f.added, append([]byte(nil), b...)); return f.addErr }
	rngReseed = func() error { f.reseeds++; return f.reseedErr }
	sshKeygen = func(typ string, bits int, comment, out string) error {
		f.mu.Lock()
		f.keygens = append(f.keygens, typ)
		fail := f.keygenFail[typ]
		f.mu.Unlock()
		if fail {
			return errors.New("ssh-keygen not found; host key kept")
		}
		if err := os.WriteFile(out, []byte("NEW "+typ+" private"), 0o600); err != nil {
			return err
		}
		return os.WriteFile(out+".pub", []byte("ssh-"+typ+" NEWKEY "+comment+"\n"), 0o644)
	}
	reloadSSHD = func() error { f.reloads++; return nil }
	t.Cleanup(func() {
		identityRoot, rngAddEntropy, rngReseed, sshKeygen, reloadSSHD = prevRoot, prevAdd, prevReseed, prevKeygen, prevReload
	})
	return f
}

func (f *fakeIdentityGuest) write(t *testing.T, rel, content string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(f.root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func (f *fakeIdentityGuest) read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.root, rel))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(b)
}

const copiedID = "abd339f9cfed5b0c1ffb61c29bc47b97"

func (f *fakeIdentityGuest) seedCopiedImage(t *testing.T) {
	f.write(t, "etc/machine-id", copiedID+"\n", 0o444)
	f.write(t, "var/lib/dbus/machine-id", copiedID+"\n", 0o644)
	for _, typ := range []string{"ed25519", "rsa"} {
		f.write(t, "etc/ssh/ssh_host_"+typ+"_key", "OLD "+typ+" private", 0o600)
		f.write(t, "etc/ssh/ssh_host_"+typ+"_key.pub", "ssh-"+typ+" OLDKEY root@builder\n", 0o644)
	}
}

func entropy(n int) []byte { return bytes.Repeat([]byte{7}, n) }

var machineIDShape = regexp.MustCompile(`^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}\n$`)

func TestReseedNewIdentityReplacesCopiedIdentity(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	res, err := reseedGuest(entropy(64), "sbx_new", true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.added) != 1 || len(f.added[0]) != 64 || f.reseeds != 1 {
		t.Fatalf("want one 64-byte RNDADDENTROPY and one RNDRESEEDCRNG, got %d adds %d reseeds", len(f.added), f.reseeds)
	}
	if !res.Reseeded || !res.IdentityChanged || !res.MachineID {
		t.Fatalf("result %+v", res)
	}
	mid := f.read(t, "etc/machine-id")
	if mid == copiedID+"\n" || !machineIDShape.MatchString(mid) {
		t.Fatalf("machine-id not regenerated in machine-id(5) form: %q", mid)
	}
	if got := f.read(t, "var/lib/dbus/machine-id"); got != mid {
		t.Fatalf("dbus machine-id %q, want the new %q", got, mid)
	}
	if st, _ := os.Stat(filepath.Join(f.root, "etc/machine-id")); st.Mode().Perm() != 0o444 {
		t.Fatalf("machine-id mode %o, want 444 kept", st.Mode().Perm())
	}
	for _, typ := range []string{"ed25519", "rsa"} {
		if got := f.read(t, "etc/ssh/ssh_host_"+typ+"_key"); got != "NEW "+typ+" private" {
			t.Fatalf("%s key not replaced: %q", typ, got)
		}
		if got := f.read(t, "etc/ssh/ssh_host_"+typ+"_key.pub"); !strings.Contains(got, "root@builder") {
			t.Fatalf("%s pub lost its comment: %q", typ, got)
		}
	}
	if len(res.SSHKeys) != 2 || f.reloads != 1 {
		t.Fatalf("ssh keys %v reloads %d", res.SSHKeys, f.reloads)
	}
	if got := f.read(t, "etc/pt-identity"); got != "sbx_new\n" {
		t.Fatalf("marker %q", got)
	}
	if len(res.Warnings) != 0 {
		t.Fatalf("warnings %v", res.Warnings)
	}
}

func TestReseedIsIdempotentForTheSameSandbox(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	if _, err := reseedGuest(entropy(64), "sbx_a", true, nil); err != nil {
		t.Fatal(err)
	}
	mid := f.read(t, "etc/machine-id")
	keygens := len(f.keygens)
	// A retried command, or a later restore of this same sandbox's disk.
	res, err := reseedGuest(entropy(64), "sbx_a", true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.IdentityChanged || len(f.keygens) != keygens || f.read(t, "etc/machine-id") != mid {
		t.Fatalf("second call changed the identity: %+v", res)
	}
	if f.reseeds != 2 {
		t.Fatalf("the CRNG is reseeded every time, got %d", f.reseeds)
	}
}

func TestReseedAdoptKeepsAnUnmarkedDisk(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	res, err := reseedGuest(entropy(64), "sbx_rootvol", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.IdentityChanged || f.read(t, "etc/machine-id") != copiedID+"\n" || len(f.keygens) != 0 {
		t.Fatalf("adopt changed the identity: %+v", res)
	}
	if got := f.read(t, "etc/pt-identity"); got != "sbx_rootvol\n" {
		t.Fatalf("marker %q", got)
	}
	// A disk marked for ANOTHER sandbox is regenerated even when adopting.
	f.write(t, "etc/pt-identity", "sbx_other\n", 0o644)
	res, err = reseedGuest(entropy(64), "sbx_rootvol", false, nil)
	if err != nil || !res.IdentityChanged {
		t.Fatalf("adopt of another sandbox's disk: %+v %v", res, err)
	}
}

func TestReseedLeavesAbsentOrUninitializedIdentityAlone(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.write(t, "etc/machine-id", "uninitialized\n", 0o444)
	f.write(t, "var/lib/dbus/.keep", "", 0o644)
	if err := os.Symlink("/etc/machine-id", filepath.Join(f.root, "var/lib/dbus/machine-id")); err != nil {
		t.Fatal(err)
	}
	res, err := reseedGuest(entropy(64), "sbx_new", true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.MachineID || f.read(t, "etc/machine-id") != "uninitialized\n" {
		t.Fatalf("touched an uninitialized machine-id: %+v", res)
	}
	if fi, _ := os.Lstat(filepath.Join(f.root, "var/lib/dbus/machine-id")); fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("replaced the dbus symlink with a file")
	}
	if len(f.keygens) != 0 || f.reloads != 0 {
		t.Fatal("ran ssh-keygen on a guest without host keys")
	}
	// An image with no machine-id at all gets none.
	f2 := newFakeIdentityGuest(t)
	if _, err := reseedGuest(entropy(64), "sbx_new", true, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(f2.root, "etc/machine-id")); !os.IsNotExist(err) {
		t.Fatal("created a machine-id the image did not have")
	}
}

func TestReseedFailsOnTheCRNGAndOnlyWarnsOnIdentity(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	f.reseedErr = errors.New("operation not permitted")
	if _, err := reseedGuest(entropy(64), "sbx_new", true, nil); err == nil || !strings.Contains(err.Error(), "RNDRESEEDCRNG") {
		t.Fatalf("a failed CRNG reseed must be an error, got %v", err)
	}
	if f.read(t, "etc/machine-id") != copiedID+"\n" {
		t.Fatal("identity changed although the reseed failed")
	}
	f.reseedErr = nil
	f.keygenFail["rsa"] = true
	res, err := reseedGuest(entropy(64), "sbx_new", true, nil)
	if err != nil {
		t.Fatalf("an identity step must not fail the op: %v", err)
	}
	if len(res.Warnings) != 1 || !strings.Contains(res.Warnings[0], "ssh rsa") {
		t.Fatalf("warnings %v", res.Warnings)
	}
	if f.read(t, "etc/ssh/ssh_host_rsa_key") != "OLD rsa private" {
		t.Fatal("a key ssh-keygen could not replace must be kept, not deleted")
	}
	for _, n := range []int{0, 31, 513} {
		if _, err := reseedGuest(entropy(n), "", true, nil); err == nil {
			t.Fatalf("%d bytes of entropy accepted", n)
		}
	}
}

func TestReseedOnTheWire(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	w := newWireClient(t)
	body, _ := json.Marshal(map[string]any{"op": "reseed", "entropy": entropy(64), "identity": "sbx_w", "new_identity": true})
	var out resp
	if err := json.Unmarshal([]byte(w.call(string(body))), &out); err != nil {
		t.Fatal(err)
	}
	if !out.OK || out.Reseed == nil || !out.Reseed.Reseeded || !out.Reseed.IdentityChanged {
		t.Fatalf("reply %+v", out)
	}
	// And the field never leaks into another verb's reply.
	if got := w.call(`{"op":"ping"}`); strings.Contains(got, "reseed") {
		t.Fatalf("ping reply carries reseed: %s", got)
	}
}

func TestReseedThroughExecReadsAndRemovesTheRequestFile(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	if err := os.MkdirAll("/tmp", 0o755); err != nil {
		t.Fatal(err)
	}
	p := reseedRequestPrefix + "unittest.json"
	body, _ := json.Marshal(map[string]any{"op": "reseed", "entropy": entropy(64), "identity": "sbx_x", "new_identity": true})
	if err := os.WriteFile(p, body, 0o600); err != nil {
		t.Skipf("cannot write %s: %v", p, err)
	}
	var stdout bytes.Buffer
	runReseedExec([]string{"@" + p}, &stdout)
	var out resp
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &out); err != nil || !out.OK || !out.Reseed.IdentityChanged {
		t.Fatalf("reply %q (%v)", stdout.String(), err)
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("request file (it holds the entropy) left behind")
	}
	stdout.Reset()
	runReseedExec([]string{"@/etc/passwd"}, &stdout)
	if !strings.Contains(stdout.String(), `"ok":false`) {
		t.Fatalf("read a request outside the prefix: %s", stdout.String())
	}
}

func TestRSAKeyBits(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	str := func(b []byte) []byte {
		var l [4]byte
		binary.BigEndian.PutUint32(l[:], uint32(len(b)))
		return append(l[:], b...)
	}
	mpint := func(b []byte) []byte {
		if len(b) > 0 && b[0]&0x80 != 0 {
			b = append([]byte{0}, b...)
		}
		return str(b)
	}
	blob := append(append(str([]byte("ssh-rsa")), mpint(big.NewInt(int64(key.E)).Bytes())...), mpint(key.N.Bytes())...)
	d := t.TempDir()
	p := filepath.Join(d, "k.pub")
	_ = os.WriteFile(p, []byte("ssh-rsa "+base64.StdEncoding.EncodeToString(blob)+" c\n"), 0o644)
	if got := rsaKeyBits(p); got != 1024 {
		t.Fatalf("bits %d, want 1024", got)
	}
	_ = os.WriteFile(p, []byte("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA c\n"), 0o644)
	if got := rsaKeyBits(p); got != 0 {
		t.Fatalf("non-rsa key reported %d bits", got)
	}
}

func realRSAPub(t *testing.T, bits int) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, bits)
	if err != nil {
		t.Fatal(err)
	}
	str := func(b []byte) []byte {
		var l [4]byte
		binary.BigEndian.PutUint32(l[:], uint32(len(b)))
		return append(l[:], b...)
	}
	mpint := func(b []byte) []byte {
		if len(b) > 0 && b[0]&0x80 != 0 {
			b = append([]byte{0}, b...)
		}
		return str(b)
	}
	blob := append(append(str([]byte("ssh-rsa")), mpint(big.NewInt(int64(key.E)).Bytes())...), mpint(key.N.Bytes())...)
	return "ssh-rsa " + base64.StdEncoding.EncodeToString(blob)
}

func TestReseedReportsWhatAnIdentityStepWouldFind(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	f.write(t, "etc/ssh/ssh_host_rsa_key.pub", realRSAPub(t, 1024)+" root@builder\n", 0o644)
	f.write(t, "etc/pt-identity", "sbx_builder\n", 0o644)
	res, err := reseedGuest(entropy(64), "", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Marker != "sbx_builder" || res.RSAHostBits != 1024 || res.IdentityChanged || len(f.keygens) != 0 {
		t.Fatalf("result %+v keygens %v", res, f.keygens)
	}
}

func TestReseedUsesAHostKeyOfTheSameSize(t *testing.T) {
	f := newFakeIdentityGuest(t)
	f.seedCopiedImage(t)
	f.write(t, "etc/ssh/ssh_host_rsa_key.pub", realRSAPub(t, 1024)+" root@builder\n", 0o644)
	given := map[string]providedKey{"rsa": {Private: "HOST rsa private", Public: "ssh-rsa HOSTKEY", Bits: 1024}}
	res, err := reseedGuest(entropy(64), "sbx_new", true, given)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.SSHKeys) != 2 || strings.Join(f.keygens, ",") != "ed25519" {
		t.Fatalf("ssh keys %v keygens %v: rsa should come from the host", res.SSHKeys, f.keygens)
	}
	if got := f.read(t, "etc/ssh/ssh_host_rsa_key"); got != "HOST rsa private" {
		t.Fatalf("rsa private %q", got)
	}
	if got := f.read(t, "etc/ssh/ssh_host_rsa_key.pub"); got != "ssh-rsa HOSTKEY root@builder\n" {
		t.Fatalf("rsa public %q", got)
	}
	// A different size is not used: the guest keeps the image's key size.
	f2 := newFakeIdentityGuest(t)
	f2.seedCopiedImage(t)
	f2.write(t, "etc/ssh/ssh_host_rsa_key.pub", realRSAPub(t, 1024)+" root@builder\n", 0o644)
	given["rsa"] = providedKey{Private: "HOST rsa private", Public: "ssh-rsa HOSTKEY", Bits: 3072}
	if _, err := reseedGuest(entropy(64), "sbx_new", true, given); err != nil {
		t.Fatal(err)
	}
	if f2.read(t, "etc/ssh/ssh_host_rsa_key") == "HOST rsa private" {
		t.Fatal("used a host RSA key of a different size")
	}
}
