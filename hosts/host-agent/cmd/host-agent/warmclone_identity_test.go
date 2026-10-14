package main

import (
	"encoding/base64"
	"testing"
)

func TestWarmcloneFreshIdentityGate(t *testing.T) {
	t.Setenv("PT_WARMCLONE_FRESH_IDENTITY", "")
	if warmcloneFreshIdentityEnabled() {
		t.Fatal("gate should be OFF when unset")
	}
	t.Setenv("PT_WARMCLONE_FRESH_IDENTITY", "0")
	if warmcloneFreshIdentityEnabled() {
		t.Fatal("gate should be OFF for 0")
	}
	t.Setenv("PT_WARMCLONE_FRESH_IDENTITY", "true")
	if warmcloneFreshIdentityEnabled() {
		t.Fatal("gate should be OFF for anything but exactly 1 (matches sibling flags)")
	}
	t.Setenv("PT_WARMCLONE_FRESH_IDENTITY", "1")
	if !warmcloneFreshIdentityEnabled() {
		t.Fatal("gate should be ON for 1")
	}
}

// TestMintFreshIdentityDistinct is the host-side pin: every clone gets an id and
// a seed drawn from the HOST crypto/rand, so no two clones collide. This is the
// property that makes the whole fix sound — the entropy source is the host, not
// the guest's shared pool.
func TestMintFreshIdentityDistinct(t *testing.T) {
	const n = 64
	ids := make(map[string]bool, n)
	seeds := make(map[string]bool, n)
	for i := 0; i < n; i++ {
		id, entB64, err := mintFreshIdentity()
		if err != nil {
			t.Fatalf("mintFreshIdentity: %v", err)
		}
		if len(id) != 32 {
			t.Fatalf("machine-id len = %d, want 32 (%q)", len(id), id)
		}
		for _, c := range id {
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				t.Fatalf("machine-id has non-lowercase-hex char: %q", id)
			}
		}
		seed, err := base64.StdEncoding.DecodeString(entB64)
		if err != nil {
			t.Fatalf("entropy not base64: %v", err)
		}
		if len(seed) != freshIdentitySeedBytes {
			t.Fatalf("seed len = %d, want %d", len(seed), freshIdentitySeedBytes)
		}
		if ids[id] {
			t.Fatalf("duplicate machine-id across clones: %q", id)
		}
		if seeds[entB64] {
			t.Fatalf("duplicate crng seed across clones: %q", entB64)
		}
		ids[id] = true
		seeds[entB64] = true
	}
}
