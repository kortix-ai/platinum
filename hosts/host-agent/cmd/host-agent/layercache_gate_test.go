package main

// The layer-cache eviction gate must measure the filesystem it is protecting.
//
// PROD 2026-08-11, and this was a live incident, not a theory:
//
//   ams-1   graphroot=/var/platinum/data/podman-storage  (6.8 TB XFS)  root 32% used
//   ams-2   graphroot=/var/lib/containers/storage        (98 GB root)  root 99% USED, 1.7 GB free
//   ams-3   graphroot=/var/lib/containers/storage        (98 GB root)  root 91% used, 8.7 GB free
//
// ams-2 held 1401 images / 85 GB, 100% reclaimable, 0 containers. The sweep that
// exists to reclaim exactly that had NEVER ONCE RUN on either host, because
// shouldEvictLayerCache() was fed dataDiskFreePct() — the DATA root, sitting at
// 64% free. The scheduler's disk gate reads the same metric and believed ams-2
// had 4,424 GB free.
//
// A full OS root loses the node outright: systemd cannot write, sshd cannot
// fork. Kortix's own images are 5.47 GB and 5.65 GB; the next build could not
// have landed in 1.7 GB. Manual prune recovered 1.7 GB -> 56 GB and
// 8.7 GB -> 65 GB, which buys weeks, not a fix.
//
// The class: a guard measuring a different resource than the one it protects.
// Same shape as the duplicate-IP, snapshot-sweep, delete-during-command and
// status-page bugs found the same day.

import (
	"os"
	"strings"
	"testing"
)

func TestFreePctOfIsSaneForARealPath(t *testing.T) {
	// The probe must actually work, or every guard built on it silently reads -1
	// and the callers' "unreadable statfs is not evidence of pressure" rule makes
	// the gate permanently open.
	if pct := freePctOf(os.TempDir()); pct < 0 || pct > 100 {
		t.Fatalf("freePctOf(tmp) = %d, want 0..100", pct)
	}
}

func TestFreePctOfRefusesToInventPressure(t *testing.T) {
	// An unreadable path must read -1, NOT 0. Zero would mean "disk is full" and
	// would make every host aggressively evict its layer cache on a typo.
	if pct := freePctOf("/nonexistent/definitely/not/here"); pct != -1 {
		t.Fatalf("freePctOf(missing) = %d, want -1", pct)
	}
	if shouldEvictLayerCache(-1) {
		t.Fatal("an unreadable filesystem is being treated as disk pressure")
	}
}

func TestLayerCacheFreePctFallsBackRatherThanFailing(t *testing.T) {
	// podman may be absent (CI, a stripped image) or the config unreadable. The
	// gate must degrade to the old dataRoot behaviour, never to -1/0, or a host
	// without a resolvable graphroot stops evicting entirely — reintroducing the
	// bug on a different axis.
	prev := dataRoot
	dataRoot = os.TempDir()
	t.Cleanup(func() { dataRoot = prev })

	got := layerCacheFreePct()
	if got < 0 || got > 100 {
		t.Fatalf("layerCacheFreePct() = %d with no usable graphroot, want a real percentage "+
			"from the dataRoot fallback", got)
	}
}

func TestSourceGuardTheGateReadsTheGraphroot(t *testing.T) {
	// The behavioural tests above exercise the probes directly, so they would all
	// pass even if the caller still used dataDiskFreePct(). Assert the wiring,
	// with comments stripped — the fix's own comment names what it replaced.
	raw, err := os.ReadFile("gc_build.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	if strings.Contains(src, "free := dataDiskFreePct()") {
		t.Fatal("the layer-cache gate reads the DATA root again — on a host whose graphroot is " +
			"elsewhere it can never fire, which is how ams-2 reached 99% on its OS root")
	}
	if !strings.Contains(src, "free := layerCacheFreePct()") || !strings.Contains(src, "shouldEvictLayerCache(free)") ||
		!strings.Contains(src, "shouldYieldRootfulCache(free)") {
		t.Fatal("the gates no longer measure the layer cache's own filesystem")
	}
	if !strings.Contains(src, "podmanGraphRoot()") {
		t.Fatal("the graphroot is no longer resolved from podman's running config — the whole " +
			"point is that assuming where it lives was wrong on 2 of 3 prod hosts")
	}
}
