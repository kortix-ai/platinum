package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// testCacheScope is a well-formed scope, as the CP sends one.
const testCacheScope = "0123456789abcdef"

// withBuildCacheDirs points the rootful cache base, pt-builder's home and the
// legacy shared dirs at temp dirs (TestMain points them nowhere) and returns
// the rootful base and the rootless one ($home/tmp).
func withBuildCacheDirs(t *testing.T) (rootful, rootless string) {
	t.Helper()
	root := t.TempDir()
	rootful = filepath.Join(root, "data", "build-cache")
	home := filepath.Join(root, "pt-builder")
	rootless = filepath.Join(home, "tmp")
	if err := os.MkdirAll(rootless, 0o700); err != nil {
		t.Fatal(err)
	}
	oldBase, oldHome, oldLegacy := rootfulBuildCacheBase, rootlessHome, legacyRootfulBuildCaches
	rootfulBuildCacheBase = func() string { return rootful }
	rootlessHome = home
	legacyRootfulBuildCaches = func() []string { return nil }
	t.Cleanup(func() { rootfulBuildCacheBase, rootlessHome, legacyRootfulBuildCaches = oldBase, oldHome, oldLegacy })
	return rootful, rootless
}

// A well-formed scope is used as sent; anything else falls back to the
// template's, which is stable and differs per template; with no template id
// either, every build gets one of its own.
func TestResolveBuildCacheScope(t *testing.T) {
	if got := resolveBuildCacheScope(testCacheScope, "tpl_test"); got != testCacheScope {
		t.Fatalf("a valid scope was replaced: %q", got)
	}
	// Pinned outside this code (python3 hashlib, sha256("pt-build-cache:tpl:tpl_test")[:16]):
	// a formula change would cold-start every old-CP build's cache.
	const tplScope = "65a6ae3f61139aa8"
	if got := templateBuildCacheScope("tpl_test"); got != tplScope {
		t.Fatalf("templateBuildCacheScope(tpl_test) = %q, want %q", got, tplScope)
	}
	for _, bad := range []string{
		"", "0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "0123456789abcdeg",
		"../../../../etc/x", "s-0123456789abcdef", "0123456789abcde\n", " 0123456789abcdef",
		"0123456789abcdef/", ".", "..", "/", "buildah-cache-995", "global",
	} {
		if got := resolveBuildCacheScope(bad, "tpl_test"); got != tplScope {
			t.Fatalf("scope %q: resolved %q, want the template's %q", bad, got, tplScope)
		}
	}
	if a, b := templateBuildCacheScope("tpl_a"), templateBuildCacheScope("tpl_b"); a == b || !validBuildCacheScope(a) || !validBuildCacheScope(b) {
		t.Fatalf("template scopes %q, %q: want two distinct valid scopes", a, b)
	}
	seen := map[string]bool{templateBuildCacheScope(""): true}
	for i := 0; i < 50; i++ {
		s := resolveBuildCacheScope("", "")
		if !validBuildCacheScope(s) || seen[s] {
			t.Fatalf("no template id, no scope: %q (repeated or malformed); every such build needs its own", s)
		}
		seen[s] = true
	}
}

// Rootful and rootless, whatever the command carried, the build's TMPDIR is
// one scope's own directory, never the shared one podman used before.
func TestPodmanBuildArgvScopesTheCache(t *testing.T) {
	recordChowns(t)
	rootful, rootless := withBuildCacheDirs(t)
	cf := plainContainerfile(t)
	shared := map[string]bool{
		rootful: true, rootless: true, "/var/tmp": true, "/tmp": true, os.TempDir(): true,
		"/var/lib/pt-builder/tmp": true,
	}
	tplScope := templateBuildCacheScope("tpl_scope")
	cases := []struct{ payload, want string }{
		{testCacheScope, testCacheScope},
		{"", tplScope},
		{"0123456789ABCDEF", tplScope},
		{"../../escape", tplScope},
		{"0123456789abcdef --network=none", tplScope},
	}
	t.Run("rootful", func(t *testing.T) {
		t.Setenv(buildRootlessEnv, "")
		withBuildSlice(t, false)
		for _, c := range cases {
			before := time.Now().Add(-time.Second)
			got, done, err := podmanBuildArgv("tpl_scope", c.payload, t.TempDir(), cf, nil)
			done()
			if err != nil {
				t.Fatalf("scope %q: %v", c.payload, err)
			}
			if len(got) < 3 || got[0] != "env" || !strings.HasPrefix(got[1], "TMPDIR=") || got[2] != "podman" {
				t.Fatalf("scope %q: argv %q, want env TMPDIR=<dir> podman ...", c.payload, got)
			}
			dir := strings.TrimPrefix(got[1], "TMPDIR=")
			if shared[filepath.Clean(dir)] || dir != filepath.Join(rootful, "s-"+c.want) {
				t.Fatalf("scope %q: TMPDIR %s, want %s", c.payload, dir, filepath.Join(rootful, "s-"+c.want))
			}
			st, err := os.Lstat(dir)
			if err != nil || !st.IsDir() || st.Mode().Perm() != 0o700 || st.ModTime().Before(before) {
				t.Fatalf("scope %q: %s: %v %v; want a 0700 dir stamped now", c.payload, dir, st, err)
			}
		}
	})
	t.Run("rootless", func(t *testing.T) {
		t.Setenv(buildRootlessEnv, "1")
		launcherDir(t)
		withBuildSlice(t, false)
		for _, c := range cases {
			got, done, err := podmanBuildArgv("tpl_scope", c.payload, t.TempDir(), cf, nil)
			done()
			if err != nil {
				t.Fatalf("scope %q: %v", c.payload, err)
			}
			if len(got) < 5 || got[2] != "--cache-scope" || got[3] != c.want || got[4] != "build" {
				t.Fatalf("scope %q: argv %q, want [bash <launcher> --cache-scope %s build ...]", c.payload, got, c.want)
			}
			for _, a := range got {
				if strings.HasPrefix(a, "TMPDIR=") {
					t.Fatalf("scope %q: rootless argv sets %s itself; the launcher owns it", c.payload, a)
				}
			}
		}
	})
}

// The rootful dir refuses what it should never make: a malformed scope, and a
// name some other process put a link at.
func TestRootfulBuildCacheDirRefuses(t *testing.T) {
	rootful, _ := withBuildCacheDirs(t)
	for _, bad := range []string{"", "../x", "0123456789ABCDEF"} {
		if d, err := rootfulBuildCacheDir(bad); err == nil {
			t.Fatalf("scope %q: made %s", bad, d)
		}
	}
	if err := os.MkdirAll(rootful, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(rootful, "s-"+testCacheScope)); err != nil {
		t.Fatal(err)
	}
	if d, err := rootfulBuildCacheDir(testCacheScope); err == nil {
		t.Fatalf("a link at the scope's name was used: %s", d)
	}
}

// The prune keeps what a build used in the last buildCacheIdle and removes the
// rest, plus the shared dirs of the builds before scopes, whatever their age.
// It touches nothing that is not a real directory of exactly those names, and
// never follows a link out.
func TestReapBuildCaches(t *testing.T) {
	rootful, rootless := withBuildCacheDirs(t)
	legacyRootful := filepath.Join(t.TempDir(), "buildah-cache-0")
	legacyRootfulBuildCaches = func() []string { return []string{legacyRootful} }
	now := time.Now()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "host-file"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	mk := func(p string, age time.Duration) string {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(p, "buildah-cache-0", "pip"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(p, "buildah-cache-0", "pip", "wheel"), []byte("w"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
		return p
	}
	day := 24 * time.Hour
	fresh := mk(filepath.Join(rootful, "s-aaaaaaaaaaaaaaaa"), time.Minute)
	recent := mk(filepath.Join(rootful, "s-bbbbbbbbbbbbbbbb"), 13*day)
	stale := mk(filepath.Join(rootful, "s-cccccccccccccccc"), 15*day)
	other := mk(filepath.Join(rootful, "keep-me"), 30*day)
	rlFresh := mk(filepath.Join(rootless, "s-dddddddddddddddd"), day)
	rlStale := mk(filepath.Join(rootless, "s-eeeeeeeeeeeeeeee"), 20*day)
	legacy := mk(filepath.Join(rootless, "buildah-cache-995"), time.Minute) // fresh, and removed anyway
	legacyRootful = mk(legacyRootful, time.Minute)
	link := filepath.Join(rootless, "s-ffffffffffffffff")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootless, "s-1111111111111111"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * day)
	_ = os.Chtimes(filepath.Join(rootless, "s-1111111111111111"), old, old)

	if n := reapBuildCaches(now, false, false); n != 4 {
		t.Fatalf("removed %d, want 4 (two stale scopes, two legacy shared dirs)", n)
	}
	exists := func(p string) bool { _, err := os.Lstat(p); return err == nil }
	for _, p := range []string{fresh, recent, other, rlFresh, link, filepath.Join(rootless, "s-1111111111111111"), filepath.Join(outside, "host-file")} {
		if !exists(p) {
			t.Fatalf("%s was removed; only stale scope dirs and the legacy shared dirs go", p)
		}
	}
	for _, p := range []string{stale, rlStale, legacy, legacyRootful} {
		if exists(p) {
			t.Fatalf("%s survived the prune", p)
		}
	}

	// A build that starts stamps its dir, and the prune then keeps it.
	_ = os.Chtimes(recent, now.Add(-20*day), now.Add(-20*day))
	if _, err := rootfulBuildCacheDir("bbbbbbbbbbbbbbbb"); err != nil {
		t.Fatal(err)
	}
	if reapBuildCaches(now, false, false); !exists(recent) {
		t.Fatal("a dir a build just used was removed")
	}

	// Disk pressure on the rootless store evicts every rootless scope, and
	// leaves the rootful ones to the rootful decision.
	reapBuildCaches(now, false, true)
	if exists(rlFresh) || !exists(fresh) || !exists(recent) {
		t.Fatalf("evict rootless: rootless fresh exists=%v, rootful fresh exists=%v", exists(rlFresh), exists(fresh))
	}
	reapBuildCaches(now, true, false)
	if exists(fresh) || exists(recent) || !exists(other) {
		t.Fatal("evict rootful: every rootful scope dir goes, nothing else")
	}
	if !exists(filepath.Join(outside, "host-file")) {
		t.Fatal("followed a link out of the cache base")
	}
}

// The prune runs only with every build slot: while a build holds one, nothing
// is removed, however stale.
func TestBuildCachePruneWaitsForBuilds(t *testing.T) {
	rootful, _ := withBuildCacheDirs(t)
	stale := filepath.Join(rootful, "s-cccccccccccccccc")
	if err := os.MkdirAll(stale, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-60 * 24 * time.Hour)
	if err := os.Chtimes(stale, old, old); err != nil {
		t.Fatal(err)
	}
	buildGate <- struct{}{} // a build in flight
	podmanImagePrune(true, true)
	releaseBuildSlot()
	if _, err := os.Stat(stale); err != nil {
		t.Fatalf("a prune during a build removed a cache dir: %v", err)
	}
	// The same cache reap the prune runs, once the build is done.
	if !tryAcquireAllBuildSlots() {
		t.Fatal("slots still held")
	}
	reapBuildCaches(time.Now(), false, false)
	releaseAllBuildSlots()
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale dir kept once idle: %v", err)
	}
}
