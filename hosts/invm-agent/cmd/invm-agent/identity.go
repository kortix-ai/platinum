package main

// Per-clone guest identity regeneration for warm-pool (restore_clone) spares.
//
// THE PROBLEM this op exists for. A warm fork is a CoW reflink of ONE baked
// template rootfs plus a SHARED (symlinked) memory image — see restoreClone in
// the host-agent. Two consequences make every same-host clone a cross-tenant
// hazard until this op runs:
//
//  1. /etc/machine-id is a byte-copy of the one baked file, so every clone on a
//     host carries the SAME machine-id (measured: 3 clones → one 22a81d51… id).
//  2. The guest kernel (6.8, no CONFIG_VMGENID / no ACPI vmgenid device) never
//     learns it was snapshot-restored, so it never reseeds its CRNG. Two clones
//     that restored from the same memory image resume with BYTE-IDENTICAL kernel
//     entropy, so getrandom()/urandom/`/dev/urandom` produce the same stream on
//     each — a collision hazard for every secret the guest mints after restore
//     (TLS ephemerals, tokens, UUIDs, lazily-generated SSH keys).
//
// Both are fixed here, and the fix is driven ENTIRELY by host-supplied bytes.
// This is the load-bearing detail: the guest must NOT draw the replacement
// machine-id or the reseed entropy from its OWN /dev/urandom — that pool is the
// very thing that is shared across clones, so a guest-generated id/seed would
// COLLIDE exactly like the thing it is meant to replace. The host (which has an
// independent, healthy CRNG per call) generates both and ships them in.
//
// Ordering guarantee (host side): the host sends this op while the clone's TAP
// is still DETACHED from the bridge — the guest has no egress path — and only
// attaches the bridge AFTER this op returns ok. So nothing the guest derived
// from the shared CRNG between resume and this reseed can ever have left the VM.

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	machineIDPath     = "/etc/machine-id"
	dbusMachineIDPath = "/var/lib/dbus/machine-id"
)

// doFreshIdentity installs a host-generated machine-id and reseeds the kernel
// CRNG from host-generated entropy. Both inputs come from r (the host's crypto/
// rand), never from the guest. Idempotent: a second call just overwrites with
// whatever the host sends.
//
// Failure policy: the machine-id write is MANDATORY — if it cannot be written
// the op fails and the host (when the gate is on) fails the clone rather than
// serve a box that still shares an id. The CRNG steps are reported in the status
// string but a reseed ioctl the kernel rejects does not by itself fail the op:
// the entropy is still mixed into the pool (the decorrelation floor), and the
// host logs the detail. See reseedCRNG for the exact guarantee.
func doFreshIdentity(r req) resp {
	return applyFreshIdentity(r.MachineID, r.Entropy, machineIDPath, dbusMachineIDPath)
}

// applyFreshIdentity is doFreshIdentity with the target paths injected, so a
// test drives it against temp files instead of the real /etc paths.
func applyFreshIdentity(rawID, entropyB64, etcPath, dbusPath string) resp {
	id, err := normalizeMachineID(rawID)
	if err != nil {
		return resp{OK: false, Error: fmt.Sprintf("fresh_identity: %v", err)}
	}
	var status []string

	if err := writeMachineID(etcPath, id); err != nil {
		return resp{OK: false, Error: fmt.Sprintf("fresh_identity: write %s: %v", etcPath, err)}
	}
	status = append(status, "machine-id=set")

	// D-Bus keeps its own copy; keep it in lock-step, but ONLY if the directory
	// already exists — a non-dbus image must not grow a stray file. Best-effort:
	// the authoritative id is /etc/machine-id and the host gate keys on that.
	if dir := filepath.Dir(dbusPath); dirExists(dir) {
		if err := writeMachineID(dbusPath, id); err != nil {
			status = append(status, "dbus-machine-id=ERR:"+err.Error())
		} else {
			status = append(status, "dbus-machine-id=set")
		}
	}

	if entropyB64 != "" {
		seed, derr := base64.StdEncoding.DecodeString(entropyB64)
		if derr != nil {
			return resp{OK: false, Error: fmt.Sprintf("fresh_identity: decode entropy: %v", derr)}
		}
		if len(seed) == 0 {
			return resp{OK: false, Error: "fresh_identity: empty entropy"}
		}
		status = append(status, "crng="+reseedCRNG(seed))
	} else {
		status = append(status, "crng=skipped(no-entropy)")
	}

	return resp{OK: true, Stdout: strings.Join(status, " ")}
}

// normalizeMachineID validates the host-sent id. systemd's machine-id is exactly
// 32 lowercase hex chars (128 bits). We refuse anything else rather than write a
// malformed id — a bad id is worse than the one we are replacing.
func normalizeMachineID(s string) (string, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if len(s) != 32 {
		return "", fmt.Errorf("machine-id must be 32 hex chars, got %d", len(s))
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return "", fmt.Errorf("machine-id has non-hex char at %d", i)
		}
	}
	return s, nil
}

// writeMachineID writes "<id>\n" to path IN PLACE (open+truncate), not via a
// temp+rename. machine-id is frequently a bind-mount (systemd mounts one from
// /run when /etc is read-only), and a rename over a bind-mount fails EBUSY; an
// in-place 33-byte write lands on whatever backs the path. The write is a single
// syscall of 33 bytes, so a concurrent reader sees all-or-nothing in practice,
// and machine-id is read once at early boot anyway. Perms 0444 per systemd.
func writeMachineID(path, id string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o444)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(id + "\n"); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	// O_CREATE honours umask, and an existing file keeps its old mode through
	// O_TRUNC; force 0444 either way so the result is deterministic.
	_ = os.Chmod(path, 0o444)
	return nil
}

// reseedCRNG mixes host entropy into the kernel pool and forces an immediate
// reseed of the ChaCha base CRNG, so every clone's getrandom()/urandom stream
// diverges from here on.
//
// Three steps, strongest-first, each reported:
//
//	RNDADDENTROPY  — mixes `seed` into the input pool AND credits len*8 bits.
//	                 Needs CAP_SYS_ADMIN (the agent is root). On failure we still
//	                 plain-write the bytes, which mixes them WITHOUT crediting —
//	                 the decorrelation floor: two clones' pools now differ.
//	RNDRESEEDCRNG  — forces crng_reseed() NOW, re-deriving the base key from the
//	                 (now per-clone-distinct) input pool. This is what makes the
//	                 divergence IMMEDIATE instead of waiting for the kernel's
//	                 ~minute reseed interval. Best-effort; needs CAP_SYS_ADMIN.
//
// Even if RNDRESEEDCRNG is somehow rejected, the mixed-in entropy guarantees the
// pools differ and the next scheduled reseed (≤ the kernel interval) pulls the
// distinct pool, so the streams still diverge — just not instantly. The host
// keeps the clone network-isolated until this op returns, so "instantly" is
// about correctness headroom, not a live leak window.
func reseedCRNG(seed []byte) string {
	f, err := os.OpenFile("/dev/urandom", os.O_RDWR, 0)
	if err != nil {
		// Fall back to /dev/random — same chardev, same ioctls.
		f, err = os.OpenFile("/dev/random", os.O_RDWR, 0)
		if err != nil {
			return "ERR:open:" + err.Error()
		}
	}
	defer f.Close()
	fd := int(f.Fd())

	var parts []string
	if err := rndAddEntropy(fd, seed); err != nil {
		// No credit — but still get the bytes into the pool so the clones diverge.
		if _, werr := f.Write(seed); werr != nil {
			return "ERR:mix:" + werr.Error()
		}
		parts = append(parts, "mixed(uncredited)")
	} else {
		parts = append(parts, "credited")
	}

	if err := rndReseedCRNG(fd); err != nil {
		parts = append(parts, "reseed=deferred("+err.Error()+")")
	} else {
		parts = append(parts, "reseed=now")
	}
	return strings.Join(parts, ",")
}

// randPoolInfoHeader is the fixed head of `struct rand_pool_info`
// (two C ints) that precedes the entropy bytes passed to RNDADDENTROPY.
const randPoolInfoHeader = 8 // sizeof(int)*2 on every Linux arch we build for

func rndAddEntropy(fd int, seed []byte) error {
	// struct rand_pool_info { int entropy_count; int buf_size; __u32 buf[]; }
	buf := make([]byte, randPoolInfoHeader+len(seed))
	// Native byte order; the backing array of a Go slice is pointer-aligned, so
	// the two leading ints are 4-byte aligned as the kernel requires.
	*(*int32)(unsafe.Pointer(&buf[0])) = int32(len(seed) * 8) // entropy_count, in BITS
	*(*int32)(unsafe.Pointer(&buf[4])) = int32(len(seed))     // buf_size, in bytes
	copy(buf[randPoolInfoHeader:], seed)
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), uintptr(unix.RNDADDENTROPY), uintptr(unsafe.Pointer(&buf[0])))
	if errno != 0 {
		return errno
	}
	return nil
}

func rndReseedCRNG(fd int) error {
	// RNDRESEEDCRNG is an _IO (no argument); the third word is ignored.
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), uintptr(unix.RNDRESEEDCRNG), 0)
	if errno != 0 {
		return errno
	}
	return nil
}

func dirExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}
