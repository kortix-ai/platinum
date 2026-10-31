package main

import (
	"strings"
	"testing"
)

// A build must not destroy the cache that makes the NEXT build fast.
//
// `podman image prune -af` ran after EVERY build (four defer sites in
// templates.go), justified as "our build images are only needed for the duration
// of a single build, so keeping any past the build is pure waste". That misses
// the LAYER CACHE: -af also evicts the pulled base images and every cached
// layer, so the next build re-pulls its base and redoes every step.
//
// Measured on prod 2026-08-05: template.build_from_context p50 352.5s, p90
// 644.6s, max 2701.4s — with "[build-gc] pruned 51 unused podman image(s)"
// after each one. Every build was a cold build, by construction. One production
// kortix.com session waited 381s end-to-end, and the build was 369.7s of it.
//
// The -f / -af distinction IS the whole fix, so it is pinned here: getting it
// backwards silently restores the old behaviour with no visible symptom except
// slow builds.

func TestPruneArgs_PerBuildKeepsTheLayerCache(t *testing.T) {
	got := strings.Join(podmanPruneArgs(false, true), " ")
	if got != "podman image prune -f" {
		t.Fatalf("per-build prune = %q, want dangling-only `podman image prune -f`", got)
	}
	if strings.Contains(got, "-af") {
		t.Fatal("per-build prune must NOT be -af — that evicts the base images and every cached layer, making every build cold")
	}
}

func TestPruneArgs_AggressiveStillReclaimsEverything(t *testing.T) {
	// The ENOSPC protection (2026-07-07) must still exist; it just moved behind
	// a disk-pressure gate.
	got := strings.Join(podmanPruneArgs(true, true), " ")
	if got != "podman image prune -af" {
		t.Fatalf("aggressive prune = %q, want `podman image prune -af`", got)
	}
}

func TestPruneArgs_SudoOnlyWhenNotRoot(t *testing.T) {
	root := podmanPruneArgs(false, true)
	if root[0] != "podman" {
		t.Fatalf("as root, argv[0] = %q, want podman (no sudo)", root[0])
	}
	notRoot := podmanPruneArgs(false, false)
	if notRoot[0] != "sudo" || notRoot[1] != "podman" {
		t.Fatalf("as non-root, argv = %v, want sudo-prefixed", notRoot)
	}
	// The flag must survive the sudo prefix.
	if strings.Join(notRoot, " ") != "sudo podman image prune -f" {
		t.Fatalf("non-root dangling prune = %q", strings.Join(notRoot, " "))
	}
}

func TestShouldEvictLayerCache_OnlyUnderRealPressure(t *testing.T) {
	cases := []struct {
		freePct int64
		want    bool
		why     string
	}{
		{100, false, "empty disk: keep the cache"},
		{50, false, "healthy: keep the cache"},
		{buildCacheEvictPct, false, "exactly at the threshold is not yet pressure"},
		{buildCacheEvictPct - 1, true, "just under the threshold: reclaim"},
		{5, true, "near-full: reclaim"},
		{0, true, "full: reclaim"},
		// statfs failed. Unknown is NOT pressure — destroying the cache on a bad
		// reading would make every build cold for a reason nobody can see.
		{-1, false, "unknown free space must not trigger eviction"},
	}
	for _, c := range cases {
		if got := shouldEvictLayerCache(c.freePct); got != c.want {
			t.Fatalf("shouldEvictLayerCache(%d) = %v, want %v — %s", c.freePct, got, c.want, c.why)
		}
	}
}

func TestEvictThresholdSitsAboveTheEnospcAlarm(t *testing.T) {
	// The cache must be released BEFORE the low-water smoke alarm fires, not
	// after — otherwise the first signal of disk trouble is a failed build.
	if buildCacheEvictPct <= buildDiskLowWaterPct {
		t.Fatalf("buildCacheEvictPct (%d) must exceed buildDiskLowWaterPct (%d) so the cache is dropped before the ENOSPC warning",
			buildCacheEvictPct, buildDiskLowWaterPct)
	}
}

// The rootful store yields at the stop-snapshot line, under the rootless
// store's own (deeper) eviction threshold, so a disk on its way to the line
// gives up build layers before stopped sandboxes' memory images.
func TestRootfulCacheYieldsAtTheStopSnapshotLine(t *testing.T) {
	if want := int64(100 - (stopSnapLongTTLMaxDiskPct - stopSnapLineHysteresisPct)); rootfulCacheYieldPct != want {
		t.Fatalf("rootfulCacheYieldPct = %d, want %d (the stop-snapshot line's hysteresis target)", rootfulCacheYieldPct, want)
	}
	if rootfulCacheYieldPct <= buildCacheEvictPct {
		t.Fatalf("rootfulCacheYieldPct (%d) must exceed buildCacheEvictPct (%d): the rootful store yields first", rootfulCacheYieldPct, buildCacheEvictPct)
	}
	cases := []struct {
		freePct int64
		want    bool
	}{
		{50, false}, {rootfulCacheYieldPct, false}, {rootfulCacheYieldPct - 1, true}, {buildCacheEvictPct - 1, true}, {-1, false},
	}
	for _, c := range cases {
		if got := shouldYieldRootfulCache(c.freePct); got != c.want {
			t.Fatalf("shouldYieldRootfulCache(%d) = %v, want %v", c.freePct, got, c.want)
		}
	}
}

// Stale working containers are listed with --external (podman ps hides them
// otherwise), only past twice the build ceiling, and removed with --force,
// since a killed build leaves its container mounted.
func TestStaleBuildContainerArgs(t *testing.T) {
	if staleBuildContainerAge < buildWallCeiling {
		t.Fatalf("staleBuildContainerAge %s is under buildWallCeiling %s: a live build's container could be reaped", staleBuildContainerAge, buildWallCeiling)
	}
	list := strings.Join(staleBuildContainerArgs(true), " ")
	if want := "podman ps -a --external -q --filter until=" + staleBuildContainerAge.String(); list != want {
		t.Fatalf("list = %q, want %q", list, want)
	}
	rm := strings.Join(staleBuildContainerRmArgs(true, []string{"a1", "b2"}), " ")
	if rm != "podman rm --storage --force a1 b2" {
		t.Fatalf("rm = %q", rm)
	}
	if got := staleBuildContainerArgs(false)[0]; got != "sudo" {
		t.Fatalf("non-root list must sudo, got %q", got)
	}
}
