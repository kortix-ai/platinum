package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A detector that fails N times, then answers.
func flakyDetector(failures int, answer string) (func() string, *int) {
	calls := 0
	return func() string {
		calls++
		if calls <= failures {
			return ""
		}
		return answer
	}, &calls
}

func TestPublicIPFallsBackToTheLastKnownAddress(t *testing.T) {
	cache := filepath.Join(t.TempDir(), "public-ip")
	if err := os.WriteFile(cache, []byte("51.159.221.6\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	detect, calls := flakyDetector(100, "unused")
	got := resolvePublicIP(detect, cache, 3, 0)
	if got != "51.159.221.6" {
		t.Fatalf("detection failed every time and a last-known address exists; got %q, want the cached 51.159.221.6 — "+
			"registering with '' is what blanked the dev host's row on 2026-09-05", got)
	}
	if *calls != 3 {
		t.Fatalf("the detector was tried %d time(s), want 3 before falling back", *calls)
	}
}

func TestPublicIPRetriesAndRemembersASuccess(t *testing.T) {
	cache := filepath.Join(t.TempDir(), "public-ip")
	detect, calls := flakyDetector(1, "62.210.94.136")
	if got := resolvePublicIP(detect, cache, 3, 0); got != "62.210.94.136" {
		t.Fatalf("second attempt answered; got %q", got)
	}
	if *calls != 2 {
		t.Fatalf("stopped after %d call(s), want 2 (the first failed, the second answered)", *calls)
	}
	b, err := os.ReadFile(cache)
	if err != nil || string(b) != "62.210.94.136\n" {
		t.Fatalf("a successful detection must be remembered for the next boot; cache=%q err=%v", string(b), err)
	}
}

func TestPublicIPWithNothingKnownIsEmpty(t *testing.T) {
	cache := filepath.Join(t.TempDir(), "public-ip")
	detect, _ := flakyDetector(100, "unused")
	if got := resolvePublicIP(detect, cache, 2, 0); got != "" {
		t.Fatalf("no detection and no history: got %q, want empty (the control plane keeps a known address on re-register)", got)
	}
	if err := os.WriteFile(cache, []byte("not an ip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := resolvePublicIP(detect, cache, 1, 0); got != "" {
		t.Fatalf("a corrupt cache must not be registered as an address; got %q", got)
	}
}
