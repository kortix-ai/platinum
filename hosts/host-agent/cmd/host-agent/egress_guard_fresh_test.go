package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ensureEgressGuardFresh lets the per-sandbox path skip re-proving a guard that
// was read back moments ago; ensureEgressGuard itself (the 60s ticker) always
// re-proves it, and any failure leaves the guard unproven.

// countingNft puts an `nft` on PATH that logs each call and exits with rc.
func countingNft(t *testing.T, rc string) (calls func() int) {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "nft.log")
	script := "#!/bin/sh\necho \"$*\" >> " + logPath + "\nexit " + rc + "\n"
	if err := os.WriteFile(filepath.Join(dir, "nft"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("PT_EGRESS_GUARD", "")
	return func() int {
		b, err := os.ReadFile(logPath)
		if err != nil {
			return 0
		}
		return strings.Count(string(b), "\n")
	}
}

func withGuardProvenAt(t *testing.T, at time.Time) {
	t.Helper()
	egressGuardMu.Lock()
	prev := guardProvenAt
	guardProvenAt = at
	egressGuardMu.Unlock()
	t.Cleanup(func() {
		egressGuardMu.Lock()
		guardProvenAt = prev
		egressGuardMu.Unlock()
	})
}

func TestEgressGuardFreshSkipsAGuardProvenMomentsAgo(t *testing.T) {
	calls := countingNft(t, "1")
	withGuardProvenAt(t, time.Now())
	if err := ensureEgressGuardFresh(); err != nil {
		t.Fatalf("fresh guard: %v", err)
	}
	if n := calls(); n != 0 {
		t.Fatalf("a guard proven just now ran nft %d time(s)", n)
	}
}

func TestEgressGuardFreshReprovesAStaleOrNeverProvenGuard(t *testing.T) {
	for name, at := range map[string]time.Time{
		"stale": time.Now().Add(-guardFreshFor - time.Second),
		"never": {},
	} {
		t.Run(name, func(t *testing.T) {
			calls := countingNft(t, "1")
			withGuardProvenAt(t, at)
			_ = ensureEgressGuardFresh()
			if calls() == 0 {
				t.Fatal("the guard was not re-checked")
			}
		})
	}
}

func TestEgressGuardFailureLeavesItUnproven(t *testing.T) {
	countingNft(t, "1") // every nft call fails: the chain cannot be listed or added
	withGuardProvenAt(t, time.Now())
	if err := ensureEgressGuard(); err == nil {
		t.Fatal("ensureEgressGuard succeeded with nft failing")
	}
	egressGuardMu.Lock()
	proven := guardProvenAt
	egressGuardMu.Unlock()
	if !proven.IsZero() {
		t.Fatalf("a failed check left the guard proven at %v", proven)
	}
}

func TestSourceGuardOnlyThePerSandboxPathTakesTheShortcut(t *testing.T) {
	src, err := os.ReadFile("egress.go")
	if err != nil {
		t.Fatal(err)
	}
	fn := string(src)[strings.Index(string(src), "func applyEgressPolicyToTapGated("):]
	fn = fn[:strings.Index(fn, "\n}\n")]
	if !strings.Contains(fn, "ensureEgressGuardFresh()") {
		t.Fatal("applyEgressPolicyToTapGated no longer uses ensureEgressGuardFresh")
	}
	mainSrc, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(mainSrc), "ensureEgressGuardFresh") {
		t.Fatal("the 60s ticker must re-prove the guard every tick, not take the shortcut")
	}
}
