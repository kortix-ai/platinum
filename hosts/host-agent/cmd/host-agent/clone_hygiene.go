package main

// Clone hygiene: a sandbox that shares its past with other sandboxes gets its
// own randomness and identity before it is handed out.
//
// Restoring a captured RUNNING memory image (restore_clone from a warm seed or
// a stateful template, or a fork of a legacy memory snapshot) resumes the
// builder's kernel CRNG in every copy: until the guest kernel's next scheduled
// reseed (up to 60 s) /dev/urandom, getrandom(2) and
// /proc/sys/kernel/random/uuid return the same bytes in each of them. Every copy
// also carries the builder's /etc/machine-id and SSH host keys, and so does a
// disk-only fork or a create from a template that has them.
//
// The fix runs over the existing vsock channel, with no hypervisor change: the
// host sends the guest 64 bytes from its own getrandom, the guest agent credits
// them to the kernel pool and forces a CRNG reseed (RNDADDENTROPY +
// RNDRESEEDCRNG), and, for a new sandbox, replaces the machine-id and the SSH
// host keys the disk already has (invm-agent identity.go). A guest whose agent
// predates the op (a memory image captured with an older agent, or a template
// without platform boot) is reached through its exec with the host's agent
// staged in it, the way vol_legacy.go reaches it for volumes.
//
// A stop and start of the same sandbox never calls this: it is the same
// machine, and its memory image is consumed by the one resume it serves.
//
// A VM generation ID device would let the guest kernel reseed on its own at
// resume. That needs a hypervisor change; this needs none.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// hygieneMode says what kind of start the guest is coming out of.
type hygieneMode int

const (
	// hygieneSharedImage: resumed from a memory image other sandboxes may
	// resume from too. A new sandbox. The CRNG reseed is mandatory: the
	// caller refuses the start without it.
	hygieneSharedImage hygieneMode = iota
	// hygieneNewDisk: a new sandbox cold-booted from a copied disk (a create
	// from a template, a disk-only fork). Its CRNG is its own; the disk's
	// identity is not. Best effort.
	hygieneNewDisk
	// hygieneAdoptDisk: a cold boot of a disk that may already be this
	// sandbox's (a root volume: sandbox.create also starts an existing
	// volume-rooted sandbox). Reseed, and keep the identity unless the disk is
	// marked for a different sandbox. Best effort.
	hygieneAdoptDisk
	// hygieneReplayedImage: the SAME sandbox restored in place from a memory
	// snapshot it may be restored from again. Reseed only, mandatory; the
	// identity is its own.
	hygieneReplayedImage
)

func (m hygieneMode) String() string {
	switch m {
	case hygieneSharedImage:
		return "shared-image"
	case hygieneNewDisk:
		return "new-disk"
	case hygieneAdoptDisk:
		return "adopt-disk"
	case hygieneReplayedImage:
		return "replayed-image"
	}
	return "unknown"
}

// reseedRequired: the guest resumed a memory image another start can resume
// too, so the start is refused without a reseed.
func (m hygieneMode) reseedRequired() bool {
	return m == hygieneSharedImage || m == hygieneReplayedImage
}

const hygieneEntropyBytes = 64

// hygieneBudget bounds the whole step. The guest's part is two ioctls and,
// on a new identity, a few ssh-keygen runs; the budget is for a slow
// RSA key on a loaded host, and for the exec fallback's agent staging.
var hygieneBudget = 30 * time.Second

type reseedReq struct {
	Op          string `json:"op"`
	Entropy     []byte `json:"entropy"`
	Identity    string `json:"identity,omitempty"`
	NewIdentity bool   `json:"new_identity,omitempty"`
	// Host keys generated here, by type; the guest uses one only in place of
	// a key of the same type and size.
	SSHHostKeys map[string]providedKey `json:"ssh_host_keys,omitempty"`
}

type providedKey struct {
	Private string `json:"private"`
	Public  string `json:"public"`
	Bits    int    `json:"bits,omitempty"`
}

type reseedReport struct {
	Reseeded        bool     `json:"reseeded"`
	IdentityChanged bool     `json:"identity_changed"`
	MachineID       bool     `json:"machine_id,omitempty"`
	SSHKeys         []string `json:"ssh_keys,omitempty"`
	Warnings        []string `json:"warnings,omitempty"`
	TookUs          int64    `json:"took_us"`
	Marker          string   `json:"marker,omitempty"`        // the disk's identity marker (reseed-only reply)
	RSAHostBits     int      `json:"rsa_host_bits,omitempty"` // its RSA host key's size, 0 = none
}

type reseedResp struct {
	OK     bool          `json:"ok"`
	Error  string        `json:"error,omitempty"`
	Reseed *reseedReport `json:"reseed,omitempty"`
}

// hygieneOutcome is what one call did, for the log line and tests.
type hygieneOutcome struct {
	path   string // "native" or "exec" (an agent from before the op)
	report reseedReport
	took   time.Duration
}

// Seams for tests.
var (
	hygieneNative = reseedNative
	hygieneExec   = reseedViaExec
)

// guestCloneHygiene reseeds the guest's CRNG and, for a new sandbox, gives its
// disk a new identity. The error is about the reseed only: identity steps that
// could not be done come back as warnings in the outcome (and the log), since a
// sandbox with a fresh CRNG and a copied machine-id is still safe to run.
func guestCloneHygiene(sandboxID string, mode hygieneMode) (hygieneOutcome, error) {
	finish, err := startCloneHygiene(sandboxID, mode)
	if err != nil {
		return hygieneOutcome{}, err
	}
	return finish(), nil
}

// startCloneHygiene does the CRNG reseed now and returns a finish that waits
// for the identity half, which runs in the background. The warm-restore path
// overlaps that half (ssh-keygen, when the image has host keys) with its
// network bring-up; the sandbox is still not reported running until finish
// returns. The reseed's reply says what the identity half would find, so a
// disk that is already this sandbox's costs no second call, and an RSA host
// key is brought pre-generated instead of searched for on the guest's vCPU.
func startCloneHygiene(sandboxID string, mode hygieneMode) (finish func() hygieneOutcome, err error) {
	return startCloneHygieneOpt(sandboxID, mode, false)
}

// startCloneHygieneOpt is startCloneHygiene; with serialOnExec, an identity
// half that needs exec runs before it returns, because exec stages the host's
// agent into the guest and a second such call at the same moment would race it.
func startCloneHygieneOpt(sandboxID string, mode hygieneMode, serialOnExec bool) (finish func() hygieneOutcome, err error) {
	first, err := hygieneCall(sandboxID, mode, "crng", reseedReq{Op: "reseed"}, false)
	if err != nil {
		return nil, err
	}
	r := reseedReq{Op: "reseed"}
	switch mode {
	case hygieneSharedImage, hygieneNewDisk:
		r.Identity, r.NewIdentity = sandboxID, true
	case hygieneAdoptDisk:
		r.Identity = sandboxID
	}
	if r.Identity == "" || first.report.Marker == r.Identity {
		return func() hygieneOutcome { return first }, nil
	}
	if bits := first.report.RSAHostBits; bits == rsaHostKeyBits && (r.NewIdentity || first.report.Marker != "") {
		if k, ok := rsaHostKeys.take(); ok {
			r.SSHHostKeys = map[string]providedKey{"rsa": k}
		}
	}
	if serialOnExec && first.path == "exec" {
		out, _ := hygieneCall(sandboxID, mode, "identity", r, true)
		return func() hygieneOutcome { return out }, nil
	}
	done := make(chan hygieneOutcome, 1)
	go func() {
		// An agent that needed exec for the reseed needs it for this too.
		out, _ := hygieneCall(sandboxID, mode, "identity", r, first.path == "exec")
		done <- out
	}()
	return func() hygieneOutcome { return <-done }, nil
}

func hygieneCall(sandboxID string, mode hygieneMode, phase string, r reseedReq, viaExec bool) (hygieneOutcome, error) {
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), hygieneBudget)
	defer cancel()
	r.Entropy = make([]byte, hygieneEntropyBytes)
	if _, err := rand.Read(r.Entropy); err != nil {
		return hygieneOutcome{}, fmt.Errorf("host entropy: %w", err)
	}
	out := hygieneOutcome{path: "native"}
	var resp reseedResp
	var err error
	if viaExec {
		out.path = "exec"
		resp, err = hygieneExec(ctx, sandboxID, r)
	} else if resp, err = hygieneNative(ctx, sandboxID, r); err == nil && !resp.OK && strings.HasPrefix(resp.Error, "unknown op") {
		if mode.reseedRequired() {
			// The resident agent predates the op: run the same verb in the
			// host's agent, staged in the guest, through the old agent's exec.
			out.path = "exec"
			resp, err = hygieneExec(ctx, sandboxID, r)
		} else {
			// A cold boot's CRNG is already its own, and staging a 7 MB agent
			// into every create from an old template to fix only its identity
			// is not worth its cost; rebuilding the template (or platform boot)
			// brings the op.
			out.path = "none"
		}
	}
	for i := range r.Entropy {
		r.Entropy[i] = 0
	}
	out.took = time.Since(t0)
	if resp.Reseed != nil {
		out.report = *resp.Reseed
	}
	if err == nil && !resp.OK {
		err = errors.New(resp.Error)
	}
	if err == nil && !out.report.Reseeded {
		err = errors.New("guest did not confirm the CRNG reseed")
	}
	logHygiene(sandboxID, mode, phase, out, err)
	return out, err
}

func logHygiene(sandboxID string, mode hygieneMode, phase string, out hygieneOutcome, err error) {
	result := "ok"
	switch {
	case err != nil && out.path == "none" && !mode.reseedRequired():
		// Best effort, and expected: the guest's agent predates the op (a root
		// volume keeps the agent its disk was made with) and a cold boot's CRNG
		// is its own. Not FAILED (main2 2026-11-04 read like a broken start).
		result = "skipped (the guest's agent is older than this op; a cold boot needs no reseed): " + err.Error()
	case err != nil:
		result = "FAILED: " + err.Error()
	}
	warn := ""
	if len(out.report.Warnings) > 0 {
		warn = " warnings=" + strings.Join(out.report.Warnings, "; ")
	}
	log.Printf("[perf] %s clone-hygiene mode=%s phase=%s path=%s took=%dms guest=%dus reseeded=%t identity_changed=%t machine_id=%t ssh_keys=%v result=%s%s",
		sandboxID, mode, phase, out.path, out.took.Milliseconds(), out.report.TookUs, out.report.Reseeded,
		out.report.IdentityChanged, out.report.MachineID, out.report.SSHKeys, result, warn)
}

// reseedNative sends the op to the resident agent.
func reseedNative(ctx context.Context, sandboxID string, r reseedReq) (reseedResp, error) {
	var out reseedResp
	err := legacyGuestJSON(ctx, sandboxID, r, &out, 25*time.Second)
	return out, err
}

// reseedViaExec runs `<staged agent> --reseed @<file>` under the old agent's
// exec. The request (entropy included) goes in a 0600 file the staged agent
// reads and removes, never on a command line another guest process can read.
func reseedViaExec(ctx context.Context, sandboxID string, r reseedReq) (reseedResp, error) {
	var out reseedResp
	b, err := json.Marshal(r)
	if err != nil {
		return out, err
	}
	p := fmt.Sprintf("/tmp/.pt-reseed-%s.json", strings.ToLower(randomToken(12)))
	if err := guestWriteFile(ctx, sandboxID, p, 0o600, bytes.NewReader(b), int64(len(b))); err != nil {
		return out, fmt.Errorf("reseed through exec: write the request: %w", err)
	}
	for i := range b {
		b[i] = 0
	}
	line, err := legacyRun(ctx, sandboxID, []string{"--reseed", "@" + p}, 20*time.Second)
	if err != nil {
		return out, fmt.Errorf("reseed through exec: %w", err)
	}
	if err := json.Unmarshal([]byte(line), &out); err != nil {
		return out, fmt.Errorf("reseed through exec: unreadable reply %q", truncate(line, 200))
	}
	return out, nil
}

// snapshotIsDiskOnly reports whether a per-sandbox snapshot is the disk-only
// kind every snapshot since 2026-06-10 is (snapshotVM), which restoreVM
// cold-boots. Anything else is a memory image.
func snapshotIsDiskOnly(sourceSandboxID, snapshotID string) bool {
	var meta struct {
		DiskOnly bool `json:"diskOnly"`
	}
	b, err := os.ReadFile(filepath.Join(dataRoot, "snapshots", sourceSandboxID, snapshotID, "snap-meta.json"))
	if err != nil || json.Unmarshal(b, &meta) != nil {
		return false
	}
	return meta.DiskOnly
}

// reseedReplayedImage reseeds a sandbox restored IN PLACE from its own memory
// snapshot. It is the same sandbox, so its identity stays; but the snapshot
// outlives the restore, and a second restore of it would replay the same CRNG
// output the first one produced. A disk-only snapshot cold-boots: nothing to do.
func reseedReplayedImage(sandboxID, snapshotID string) error {
	if snapshotIsDiskOnly(sandboxID, snapshotID) {
		return nil
	}
	_, err := guestCloneHygiene(sandboxID, hygieneReplayedImage)
	return err
}

// ── pre-generated RSA host keys ─────────────────────────────────────────────
//
// An RSA-3072 key is a prime search: 100-450 ms on a sandbox's one vCPU (rig,
// 2026-10-26), against a few ms for ed25519 and ECDSA. The host makes them
// ahead of time instead, a few at a time, starting the first time a guest
// turns out to have one; a host whose images carry no RSA host key never
// generates any. Each key is handed to exactly one guest. An empty pool is not
// an error: that guest generates its own.

const rsaHostKeyBits = 3072

var rsaHostKeys = &hostKeyPool{size: 4, gen: newRSAHostKey}

type hostKeyPool struct {
	size int
	gen  func() (providedKey, error)
	once sync.Once
	ch   chan providedKey
}

func (p *hostKeyPool) take() (providedKey, bool) {
	p.once.Do(func() {
		p.ch = make(chan providedKey, p.size)
		go p.fill()
	})
	select {
	case k := <-p.ch:
		return k, true
	default:
		return providedKey{}, false
	}
}

func (p *hostKeyPool) fill() {
	for {
		k, err := p.gen()
		if err != nil {
			log.Printf("[host-agent] clone hygiene: pre-generating an RSA host key: %v", err)
			time.Sleep(time.Minute)
			continue
		}
		p.ch <- k // blocks while the pool is full
	}
}

func newRSAHostKey() (providedKey, error) {
	key, err := rsa.GenerateKey(rand.Reader, rsaHostKeyBits)
	if err != nil {
		return providedKey{}, err
	}
	block, err := ssh.MarshalPrivateKey(key, "")
	if err != nil {
		return providedKey{}, err
	}
	pub, err := ssh.NewPublicKey(&key.PublicKey)
	if err != nil {
		return providedKey{}, err
	}
	return providedKey{
		Private: string(pem.EncodeToMemory(block)),
		Public:  strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub))),
		Bits:    rsaHostKeyBits,
	}, nil
}

// hygieneTouchedPaths are the guest paths the identity half reads and writes
// (identity.go): a volume mounted over, or under the directories of, any of
// them would change what it finds.
var hygieneTouchedPaths = []string{
	"/etc/pt-identity", "/etc/machine-id", "/var/lib/dbus/machine-id", "/etc/ssh", "/tmp",
	"/usr/bin", "/usr/sbin", "/usr/local/bin", "/bin", "/sbin",
}

// hygieneDirs are the entries of hygieneTouchedPaths that are directories the
// identity half creates files in, so a mount beneath one hides them too.
var hygieneDirs = map[string]bool{"/etc/ssh": true, "/tmp": true, "/usr/bin": true, "/usr/sbin": true, "/usr/local/bin": true, "/bin": true, "/sbin": true}

// volMountOverlapsHygiene reports whether a volume at mountPath can change what
// the identity half sees.
func volMountOverlapsHygiene(mountPath string) bool {
	p := filepath.Clean(mountPath)
	under := func(child, parent string) bool {
		return child == parent || parent == "/" || strings.HasPrefix(child, parent+"/")
	}
	for _, t := range hygieneTouchedPaths {
		if under(t, p) || (hygieneDirs[t] && under(p, t)) {
			return true
		}
	}
	return false
}

// startHygieneBesideVolumes starts the clone hygiene of a cold boot and
// returns the wait for its end. The reseed is done before it returns; the
// identity half then runs in the guest while the caller mounts the volumes.
// A volume mounted over a path that half touches keeps the two in order, as
// does a guest that needed exec for the reseed.
func startHygieneBesideVolumes(sandboxID string, mode hygieneMode) (wait func()) {
	overlap := false
	volBootMu.Lock()
	for _, d := range volBootDisks[sandboxID] {
		if !d.Mount.Root && volMountOverlapsHygiene(d.Mount.MountPath) {
			overlap = true
		}
	}
	volBootMu.Unlock()
	for _, a := range volSharesOf(sandboxID) {
		if volMountOverlapsHygiene(a.MountPath) {
			overlap = true
		}
	}
	if overlap {
		_, _ = guestCloneHygiene(sandboxID, mode)
		return func() {}
	}
	finish, err := startCloneHygieneOpt(sandboxID, mode, true)
	if err != nil {
		return func() {}
	}
	return func() { finish() }
}
