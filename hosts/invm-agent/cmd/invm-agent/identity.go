package main

// reseed: give a guest that may share its past with other guests its own
// randomness and identity.
//
// A sandbox restored from a captured RUNNING memory image (a warm seed, a
// stateful template) wakes up with the kernel CRNG state, /etc/machine-id and
// the on-disk SSH host keys of the builder that was captured, and so does every
// other sandbox restored from the same image: the first /dev/urandom bytes,
// getrandom(2) output and /proc/sys/kernel/random/uuid after resume are the
// same across copies until the kernel's next scheduled reseed (up to 60 s on a
// guest captured after two minutes of uptime). A disk-only fork or a create
// from a template boots its own CRNG but still carries the source disk's
// machine-id and host keys.
//
// The host sends this op before the sandbox is reported running:
//
//	entropy       64 bytes from the host's getrandom. Mixed into the input pool
//	              with RNDADDENTROPY (credited) and then RNDRESEEDCRNG, so every
//	              read after the reply comes from a key no other copy holds.
//	identity      the sandbox id the disk should belong to.
//	new_identity  true: this is a new sandbox, so a disk whose identity marker
//	              names anyone else (or nothing) gets a new machine-id and new
//	              host keys. false: keep whatever the disk has; a disk with no
//	              marker adopts this id, one marked for another sandbox is
//	              regenerated.
//
// The marker (/etc/pt-identity) makes it idempotent: a retried command, or a
// stop and start of the same sandbox, finds its own id and changes nothing.
// The same verb runs through an older agent's exec as `--reseed @<file>`
// (legacy.go), so a guest whose memory image carries an agent from before this
// op is reseeded the same way.

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// reseedCap is the agent_info tag of an agent that knows the op.
const reseedCap = "reseed"

// <linux/random.h>: RNDADDENTROPY = _IOW('R', 0x03, int[2]),
// RNDRESEEDCRNG = _IO('R', 0x07). Spelled out: the x/sys this module pins
// predates the second.
const (
	ioctlRNDADDENTROPY  = 0x40085203
	ioctlRNDRESEEDCRNG  = 0x5207
	reseedMinEntropy    = 32
	reseedMaxEntropy    = 512
	identityMarkerPath  = "/etc/pt-identity"
	machineIDPath       = "/etc/machine-id"
	dbusMachineIDPath   = "/var/lib/dbus/machine-id"
	sshHostKeyGlob      = "/etc/ssh/ssh_host_*_key"
	sshKeygenTimeout    = 20 * time.Second
	reseedRequestPrefix = "/tmp/.pt-reseed-"
)

// identityRoot prefixes every identity path: "" in the guest, a fake root in
// tests.
var identityRoot = ""

// Seams for tests: the two ioctls and ssh-keygen.
var (
	rngAddEntropy = func(buf []byte) error { return rngIoctl(ioctlRNDADDENTROPY, buf) }
	rngReseed     = func() error { return rngIoctl(ioctlRNDRESEEDCRNG, nil) }
	sshKeygen     = runSSHKeygen
	reloadSSHD    = hupSSHDListeners
)

func rngIoctl(op uintptr, buf []byte) error {
	f, err := os.OpenFile("/dev/urandom", os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	var arg unsafe.Pointer
	if op == ioctlRNDADDENTROPY {
		// struct rand_pool_info { int entropy_count; int buf_size; __u32 buf[]; }
		info := make([]byte, 8+len(buf))
		*(*int32)(unsafe.Pointer(&info[0])) = int32(len(buf) * 8)
		*(*int32)(unsafe.Pointer(&info[4])) = int32(len(buf))
		copy(info[8:], buf)
		arg = unsafe.Pointer(&info[0])
		_, _, e := unix.Syscall(unix.SYS_IOCTL, f.Fd(), op, uintptr(arg))
		// Zero the copy: it is the guest's seed material.
		for i := range info {
			info[i] = 0
		}
		if e != 0 {
			return e
		}
		return nil
	}
	if _, _, e := unix.Syscall(unix.SYS_IOCTL, f.Fd(), op, 0); e != 0 {
		return e
	}
	return nil
}

// reseedResult is the op's report, in the reply and in the guest log.
type reseedResult struct {
	Reseeded        bool     `json:"reseeded"`
	IdentityChanged bool     `json:"identity_changed"`
	MachineID       bool     `json:"machine_id,omitempty"` // a machine-id existed and was replaced
	SSHKeys         []string `json:"ssh_keys,omitempty"`   // host key types regenerated
	Warnings        []string `json:"warnings,omitempty"`   // identity steps that could not be done
	TookUs          int64    `json:"took_us"`
	// On a reseed without an identity: what an identity step would find, so
	// the host can skip it (the disk is already this sandbox's) or bring a
	// pre-generated RSA key instead of making this guest's vCPU find primes.
	Marker      string `json:"marker,omitempty"`
	RSAHostBits int    `json:"rsa_host_bits,omitempty"` // 0: no RSA host key on the disk
}

// providedKey is a host key the host generated for this guest: an OpenSSH
// private key and the "<type> <base64>" public half.
type providedKey struct {
	Private string `json:"private"`
	Public  string `json:"public"`
	Bits    int    `json:"bits,omitempty"`
}

func doReseed(r req) resp {
	res, err := reseedGuest(r.Entropy, r.Identity, r.NewIdentity, r.SSHHostKeys)
	if err != nil {
		return resp{OK: false, Error: "reseed: " + err.Error(), Reseed: res}
	}
	return resp{OK: true, Reseed: res}
}

// reseedGuest is the verb. The CRNG half is the one the host fails closed on,
// so its error is returned; the identity half reports what it could not do as
// warnings and never undoes the reseed.
func reseedGuest(entropy []byte, identity string, newIdentity bool, provided map[string]providedKey) (*reseedResult, error) {
	t0 := time.Now()
	res := &reseedResult{}
	defer func() { res.TookUs = time.Since(t0).Microseconds() }()
	if err := crngReseed(entropy); err != nil {
		return res, err
	}
	res.Reseeded = true
	if identity == "" {
		res.Marker, res.RSAHostBits = identityFacts()
		return res, nil
	}
	return res, applyIdentity(res, identity, newIdentity, provided)
}

// crngReseed credits entropy to the kernel's input pool and forces a CRNG
// reseed: every read after it returns comes from a key no other copy holds.
func crngReseed(entropy []byte) error {
	if len(entropy) < reseedMinEntropy || len(entropy) > reseedMaxEntropy {
		return fmt.Errorf("entropy must be %d-%d bytes, got %d", reseedMinEntropy, reseedMaxEntropy, len(entropy))
	}
	if err := rngAddEntropy(entropy); err != nil {
		return fmt.Errorf("RNDADDENTROPY: %w", err)
	}
	if err := rngReseed(); err != nil {
		return fmt.Errorf("RNDRESEEDCRNG: %w", err)
	}
	return nil
}

// identityFacts is what an identity step would find on the disk: its marker,
// and the size of its RSA host key (0: none; -1: one whose size cannot be read).
func identityFacts() (marker string, rsaBits int) {
	m, _ := os.ReadFile(identityRoot + identityMarkerPath)
	marker = strings.TrimSpace(string(m))
	if _, err := os.Stat(identityRoot + "/etc/ssh/ssh_host_rsa_key"); err == nil {
		rsaBits = rsaKeyBits(identityRoot + "/etc/ssh/ssh_host_rsa_key.pub")
		if rsaBits == 0 {
			rsaBits = -1 // a key whose size cannot be read: generated here
		}
	}
	return marker, rsaBits
}

// applyIdentity is the identity half: the disk's machine-id and SSH host keys,
// made this sandbox's unless they already are. What it could not do comes back
// as warnings; only a malformed identity is an error.
func applyIdentity(res *reseedResult, identity string, newIdentity bool, provided map[string]providedKey) error {
	if strings.ContainsAny(identity, "/\x00\n") || len(identity) > 128 {
		return fmt.Errorf("bad identity %q", identity)
	}
	marker, _ := os.ReadFile(identityRoot + identityMarkerPath)
	have := strings.TrimSpace(string(marker))
	switch {
	case have == identity:
		return nil // this disk is already this sandbox's: a retry, or a resume
	case have == "" && !newIdentity:
		// A disk that predates the marker, booted as itself: adopt it.
		res.Warnings = appendErr(res.Warnings, "marker", writeFileReplace(identityRoot+identityMarkerPath, []byte(identity+"\n"), 0o644))
		return nil
	}
	regenerateIdentity(res, provided)
	// Last, so an interrupted regeneration is redone by the next attempt.
	res.Warnings = appendErr(res.Warnings, "marker", writeFileReplace(identityRoot+identityMarkerPath, []byte(identity+"\n"), 0o644))
	res.IdentityChanged = true
	return nil
}

func appendErr(w []string, what string, err error) []string {
	if err != nil {
		return append(w, what+": "+err.Error())
	}
	return w
}

// regenerateIdentity replaces what identifies a machine on its disk: the
// machine-id (and the D-Bus copy of it) and the SSH host keys. Only what the
// image already has is replaced; nothing is created where there was nothing.
func regenerateIdentity(res *reseedResult, provided map[string]providedKey) {
	id, err := newMachineID()
	if err != nil {
		res.Warnings = append(res.Warnings, "machine-id: "+err.Error())
	} else {
		changed, err := replaceMachineID(identityRoot+machineIDPath, id)
		res.Warnings = appendErr(res.Warnings, "machine-id", err)
		res.MachineID = changed
		changedDbus, err := replaceMachineID(identityRoot+dbusMachineIDPath, id)
		res.Warnings = appendErr(res.Warnings, "dbus machine-id", err)
		res.MachineID = res.MachineID || changedDbus
	}
	types, warns := regenerateSSHHostKeys(provided)
	res.SSHKeys = types
	res.Warnings = append(res.Warnings, warns...)
	if len(types) > 0 {
		res.Warnings = appendErr(res.Warnings, "sshd reload", reloadSSHD())
	}
}

// newMachineID is a random 128-bit id in machine-id(5) form: 32 lowercase hex
// digits, formatted as a v4 UUID the way systemd generates one.
func newMachineID() (string, error) {
	var b [16]byte
	if _, err := io.ReadFull(rand.Reader, b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return hex.EncodeToString(b[:]), nil
}

// replaceMachineID writes id over an existing machine-id file. Absent, empty,
// "uninitialized" (systemd's first-boot marker) or a symlink (dbus's usual
// link to /etc/machine-id): left alone, there is no copied identity in it.
func replaceMachineID(path, id string) (bool, error) {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		return false, nil
	}
	cur, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	c := strings.TrimSpace(string(cur))
	if c == "" || c == "uninitialized" {
		return false, nil
	}
	return true, writeFileReplace(path, []byte(id+"\n"), st.Mode().Perm())
}

// writeFileReplace lands content at path by rename, keeping mode. A path that
// cannot be renamed over (systemd bind-mounts a transient machine-id onto
// /etc/machine-id when /etc is read-only) is rewritten in place.
func writeFileReplace(path string, content []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.pt-new-%d", path, os.Getpid())
	if err := os.WriteFile(tmp, content, mode); err == nil {
		_ = os.Chmod(tmp, mode)
		if err := os.Rename(tmp, path); err == nil {
			return nil
		}
		_ = os.Remove(tmp)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_TRUNC|os.O_CREATE, mode)
	if err != nil {
		return err
	}
	_, werr := f.Write(content)
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	return werr
}

// regenerateSSHHostKeys replaces every /etc/ssh/ssh_host_<type>_key with a new
// key of the same type, all types at once (an RSA key is the slow one). A
// guest without ssh-keygen keeps its keys and says so: deleting them instead
// would leave an sshd that refuses to start on images that only generate keys
// at package install (Debian, Ubuntu).
func regenerateSSHHostKeys(provided map[string]providedKey) (types []string, warns []string) {
	keys, _ := filepath.Glob(identityRoot + sshHostKeyGlob)
	if len(keys) == 0 {
		return nil, nil
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, k := range keys {
		typ := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(k), "ssh_host_"), "_key")
		if typ == "" || strings.ContainsAny(typ, "/. ") {
			continue
		}
		wg.Add(1)
		go func(path, typ string) {
			defer wg.Done()
			err := replaceSSHHostKey(path, typ, provided[typ])
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				warns = append(warns, "ssh "+typ+": "+err.Error())
				return
			}
			types = append(types, typ)
		}(k, typ)
	}
	wg.Wait()
	return types, warns
}

func replaceSSHHostKey(path, typ string, given providedKey) error {
	tmp := fmt.Sprintf("%s.pt-new-%d", path, os.Getpid())
	_ = os.Remove(tmp)
	_ = os.Remove(tmp + ".pub")
	comment := ""
	if pub, err := os.ReadFile(path + ".pub"); err == nil {
		if f := strings.Fields(string(pub)); len(f) >= 3 {
			comment = strings.Join(f[2:], " ")
		}
	}
	bits := 0
	if typ == "rsa" {
		bits = rsaKeyBits(path + ".pub")
	}
	// A key the host brought is used when it is the same kind (and, for RSA,
	// size) as the one it replaces; otherwise this guest makes its own.
	if given.Private != "" && strings.HasPrefix(given.Public, "ssh-"+typ+" ") && (typ != "rsa" || given.Bits == bits) {
		pub := strings.TrimSpace(given.Public)
		if comment != "" {
			pub += " " + comment
		}
		if err := os.WriteFile(tmp, []byte(given.Private), 0o600); err != nil {
			return err
		}
		if err := os.WriteFile(tmp+".pub", []byte(pub+"\n"), 0o644); err != nil {
			_ = os.Remove(tmp)
			return err
		}
	} else if err := sshKeygen(typ, bits, comment, tmp); err != nil {
		_ = os.Remove(tmp)
		_ = os.Remove(tmp + ".pub")
		return err
	}
	if st, err := os.Stat(path); err == nil {
		_ = os.Chmod(tmp, st.Mode().Perm())
		if s, ok := st.Sys().(*syscall.Stat_t); ok {
			_ = os.Chown(tmp, int(s.Uid), int(s.Gid))
		}
	}
	// The private key first: a reader that pairs the two by name sees a
	// mismatched pair for a moment either way, and the public half is the one
	// nothing on the guest authenticates with.
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return os.Rename(tmp+".pub", path+".pub")
}

// rsaKeyBits is the modulus size of an OpenSSH RSA public key (0 = unknown,
// ssh-keygen's default).
func rsaKeyBits(pubPath string) int {
	b, err := os.ReadFile(pubPath)
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b))
	if len(f) < 2 || f[0] != "ssh-rsa" {
		return 0
	}
	raw, err := base64.StdEncoding.DecodeString(f[1])
	if err != nil {
		return 0
	}
	// string "ssh-rsa", mpint e, mpint n
	var parts [][]byte
	for len(raw) >= 4 && len(parts) < 3 {
		n := int(raw[0])<<24 | int(raw[1])<<16 | int(raw[2])<<8 | int(raw[3])
		raw = raw[4:]
		if n > len(raw) {
			return 0
		}
		parts = append(parts, raw[:n])
		raw = raw[n:]
	}
	if len(parts) != 3 {
		return 0
	}
	n := parts[2]
	for len(n) > 0 && n[0] == 0 {
		n = n[1:]
	}
	return len(n) * 8
}

func sshKeygenPath() string {
	if p, err := exec.LookPath("ssh-keygen"); err == nil {
		return p
	}
	for _, p := range []string{"/usr/bin/ssh-keygen", "/bin/ssh-keygen", "/usr/local/bin/ssh-keygen", "/usr/sbin/ssh-keygen"} {
		if st, err := os.Stat(identityRoot + p); err == nil && st.Mode().IsRegular() {
			return identityRoot + p
		}
	}
	return ""
}

func runSSHKeygen(typ string, bits int, comment, out string) error {
	bin := sshKeygenPath()
	if bin == "" {
		return errors.New("ssh-keygen not found; host key kept")
	}
	args := []string{"-q", "-t", typ, "-N", "", "-f", out, "-C", comment}
	if bits > 0 {
		args = append(args, "-b", strconv.Itoa(bits))
	}
	cmd := exec.Command(bin, args...)
	cmd.Stdin = nil
	done := make(chan error, 1)
	var outb strings.Builder
	cmd.Stdout, cmd.Stderr = &outb, &outb
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("%v: %s", err, strings.TrimSpace(outb.String()))
		}
		return nil
	case <-time.After(sshKeygenTimeout):
		_ = cmd.Process.Kill()
		<-done
		return errors.New("ssh-keygen timed out")
	}
}

// hupSSHDListeners makes a running sshd pick up the new host keys: SIGHUP has
// the listening daemon re-exec itself, which re-reads them. Only listeners (an
// sshd whose parent is not an sshd); per-connection children are left alone.
func hupSSHDListeners() error {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return err
	}
	comm := func(pid string) string {
		b, _ := os.ReadFile("/proc/" + pid + "/comm")
		return strings.TrimSpace(string(b))
	}
	ppid := func(pid string) string {
		b, _ := os.ReadFile("/proc/" + pid + "/stat")
		s := string(b)
		if i := strings.LastIndexByte(s, ')'); i >= 0 && i+2 < len(s) {
			if f := strings.Fields(s[i+2:]); len(f) >= 2 {
				return f[1]
			}
		}
		return ""
	}
	var firstErr error
	for _, e := range ents {
		pid := e.Name()
		if _, err := strconv.Atoi(pid); err != nil || comm(pid) != "sshd" {
			continue
		}
		if comm(ppid(pid)) == "sshd" {
			continue
		}
		n, _ := strconv.Atoi(pid)
		if err := syscall.Kill(n, syscall.SIGHUP); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// ── through an older agent's exec ───────────────────────────────────────────

// runReseedExec is `--reseed @<request file>`: the host writes the request
// (entropy included) to a 0600 file rather than an argument, which any guest
// process could read from /proc/<pid>/cmdline.
func runReseedExec(args []string, stdout io.Writer) int {
	var r req
	var out resp
	if len(args) != 1 || !strings.HasPrefix(args[0], "@") {
		out = resp{OK: false, Error: "usage: --reseed @" + reseedRequestPrefix + "<id>.json"}
	} else if body, err := reseedRequestBody(args[0][1:]); err != nil {
		out = resp{OK: false, Error: "reseed request: " + err.Error()}
	} else if err := json.Unmarshal(body, &r); err != nil {
		out = resp{OK: false, Error: "reseed request: " + err.Error()}
	} else {
		out = doReseed(r)
	}
	b, _ := json.Marshal(out)
	fmt.Fprintf(stdout, "%s\n", b)
	return 0
}

func reseedRequestBody(p string) ([]byte, error) {
	if filepath.Clean(p) != p || !strings.HasPrefix(p, reseedRequestPrefix) || strings.Contains(p[len(reseedRequestPrefix):], "/") {
		return nil, fmt.Errorf("request file must be %s*", reseedRequestPrefix)
	}
	b, err := os.ReadFile(p)
	_ = os.Remove(p)
	return b, err
}
