package main

// Warm-pool (restore_clone) per-clone identity regeneration — HOST side.
//
// A warm fork CoW-reflinks ONE baked template rootfs and symlinks ONE shared
// memory image (see restoreClone), so without intervention every clone of a
// template on a host shares:
//
//   - /etc/machine-id (a byte-copy of the single baked file), and
//   - the kernel CRNG state (the guest kernel is 6.8 with no CONFIG_VMGENID and
//     the restore symlinks memory-ranges, so the kernel never detects the
//     restore and never reseeds) → identical getrandom()/urandom output across
//     same-host clones.
//
// Both are cross-tenant hazards. The fix: the HOST mints a fresh machine-id and
// a block of fresh entropy from its OWN crypto/rand (NOT the guest's shared
// pool, which is the very thing being replaced) and ships them to the guest's
// invm-agent fresh_identity op, which installs the id and reseeds the CRNG.
//
// WHY THE HOST IS THE ENTROPY SOURCE. If the guest drew the replacement id or
// the reseed bytes from its own /dev/urandom, two same-host clones would draw
// the SAME bytes (that pool is shared) and the "fix" would reproduce the
// collision it is meant to remove. The host's CRNG is independent per call.
//
// GATED, DEFAULT OFF. Enable with PT_WARMCLONE_FRESH_IDENTITY=1. Off, restore
// preserves today's behavior exactly (no new op is sent). The default is off,
// not on, for one concrete reason: the fresh_identity op only exists in an
// invm-agent that has been re-baked into the template's MEMORY image (the
// running agent answers from the snapshot, not from the reflinked rootfs
// binary). On a template baked before this change the op is "unknown op", and
// because the gate FAILS CLOSED (an enabled gate that cannot regen fails the
// clone rather than serve a box that still shares an id), turning it on against
// an un-rebaked template would fail every warm spawn. Deploy order is therefore:
// ship the agent → re-bake the template → set PT_WARMCLONE_FRESH_IDENTITY=1 →
// flip the warm pool on. After that, any clone that cannot regen fails closed,
// which is the correct tenant-isolation posture.

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"time"
)

// warmcloneFreshIdentityEnabled reports whether a restore_clone must regenerate
// per-clone guest identity before the clone is served. Default OFF.
func warmcloneFreshIdentityEnabled() bool {
	return os.Getenv("PT_WARMCLONE_FRESH_IDENTITY") == "1"
}

// freshIdentitySeedBytes is how many bytes of host entropy are mixed into the
// guest pool before the forced reseed. 32 bytes = 256 bits, comfortably more
// than the 128-bit ChaCha key the reseed derives.
const freshIdentitySeedBytes = 32

// mintFreshIdentity draws a per-clone machine-id (32 lowercase hex / 128 bits)
// and a CRNG seed (base64 of freshIdentitySeedBytes) from the HOST's crypto/rand
// — independent per call, so two clones never collide. This is the whole point:
// the entropy source is the host, not the guest's shared pool.
func mintFreshIdentity() (machineID, entropyB64 string, err error) {
	mid := make([]byte, 16) // 128-bit machine-id
	if _, err := rand.Read(mid); err != nil {
		return "", "", fmt.Errorf("mint machine-id: %w", err)
	}
	seed := make([]byte, freshIdentitySeedBytes)
	if _, err := rand.Read(seed); err != nil {
		return "", "", fmt.Errorf("mint crng seed: %w", err)
	}
	return hex.EncodeToString(mid), base64.StdEncoding.EncodeToString(seed), nil
}

// regenGuestIdentity mints a fresh machine-id and CRNG seed from the HOST's
// crypto/rand and drives the guest's fresh_identity op. Returns an error (so the
// caller fails the clone) when the gate is on and regen cannot be proven to have
// landed — serving a box that still shares an id/CRNG is not an acceptable
// fallback.
//
// MUST be called while the clone's TAP is still DETACHED from the bridge, i.e.
// BEFORE attachTAPBridge: that is what makes the reseed race-free. The guest has
// no egress path until the bridge attach, so nothing it derived from the shared
// CRNG between resume and this reseed can have left the VM, and everything it
// derives after this call uses the reseeded, per-clone-distinct stream.
func regenGuestIdentity(sandboxID string) error {
	machineID, entropyB64, err := mintFreshIdentity()
	if err != nil {
		return err
	}
	payload := map[string]any{
		"op":         "fresh_identity",
		"machine_id": machineID,
		"entropy":    entropyB64,
	}
	// Short, bounded: the op is a 33-byte write plus two ioctls. A failure here
	// (including "unknown op" from a pre-rebake agent) propagates to the caller.
	if err := guestSendRaw(sandboxID, payload, 3*time.Second); err != nil {
		return fmt.Errorf("fresh_identity op: %w", err)
	}
	// machine-id is a world-readable identifier (/etc/machine-id, 0444), not a
	// secret — logging it proves per-clone uniqueness in the journal (the bug was
	// found by three clones logging one shared id). The entropy is never logged.
	log.Printf("[host-agent] %s restoreClone fresh-identity machine-id=%s (crng reseeded)", sandboxID, machineID)
	return nil
}
