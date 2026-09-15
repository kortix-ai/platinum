package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The key file must say which control plane minted it, or a re-home has no way
// to announce itself before the first refusal.
func TestSavedHostKeyRecordsItsControlPlane(t *testing.T) {
	dir := t.TempDir()
	oldFile, oldURL := hostKeyFile, cpURL
	hostKeyFile, cpURL = filepath.Join(dir, "host-api-key"), "http://cp-a.example:3000"
	t.Cleanup(func() { hostKeyFile, cpURL = oldFile, oldURL })

	saveHostKey("pt_live_abc")
	if got, err := os.ReadFile(hostKeyFile); err != nil || strings.TrimSpace(string(got)) != "pt_live_abc" {
		t.Fatalf("the key was not persisted: %q %v", got, err)
	}
	if got := loadHostKeyControlPlane(); got != "http://cp-a.example:3000" {
		t.Fatalf("the minting control plane was not recorded: %q", got)
	}
	if !hostKeyBelongsToAnotherControlPlane(loadHostKeyControlPlane(), "http://cp-b.example:3082") {
		t.Fatal("a changed control plane was not detected")
	}
	// A trailing slash is the same control plane.
	if hostKeyBelongsToAnotherControlPlane("http://cp-a.example:3000/", "http://cp-a.example:3000") {
		t.Fatal("a trailing slash was read as a different control plane")
	}
	// An agent that predates this record must keep working unchanged.
	if hostKeyBelongsToAnotherControlPlane("", "http://cp-b.example:3082") {
		t.Fatal("an unrecorded key was treated as a re-home")
	}
}

func TestReHomeAdviceNamesTheFileAndBothControlPlanes(t *testing.T) {
	advice := hostCredentialRehomeAdvice("http://cp-a.example:3000", "http://cp-b.example:3082")
	for _, want := range []string{hostKeyFile, "cp-a.example:3000", "cp-b.example:3082", "ADMIN_TOKEN", "htok_"} {
		if !strings.Contains(advice, want) {
			t.Fatalf("the advice does not mention %q: %s", want, advice)
		}
	}
	if got := hostCredentialRehomeAdvice("", "http://cp-b.example:3082"); !strings.Contains(got, "unrecorded") {
		t.Fatalf("an unrecorded origin produced a misleading advice line: %s", got)
	}
}
