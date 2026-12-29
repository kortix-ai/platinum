package main

// The host's half of the nested cache id fix (build_cache_guard.go): links an
// earlier build left on a cache's path are removed before podman runs, and
// builds of one org whose caches nest never run at once.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// mkLink makes a symlink, failing the test on error.
func mkLink(t *testing.T, target, at string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		t.Fatal(err)
	}
}

// isLink reports whether p is a symlink (Lstat).
func isLink(p string) bool {
	st, err := os.Lstat(p)
	return err == nil && st.Mode()&os.ModeSymlink != 0
}

// outsideDir is a directory standing for the build host's own files, holding
// one file, which every test checks is still there afterwards.
func outsideDir(t *testing.T) (dir, file string) {
	t.Helper()
	dir = t.TempDir()
	file = filepath.Join(dir, "cell-s3-host-secret")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, file
}

func TestSanitizeBuildCacheRemovesLinksOnCachePaths(t *testing.T) {
	outside, secret := outsideDir(t)
	base := t.TempDir()
	scope := filepath.Join(base, "s-"+testCacheScope)
	parent := filepath.Join(scope, "buildah-cache-0")
	rootless := filepath.Join(scope, "buildah-cache-995") // another uid's parent, same scope

	// What earlier builds of the org left: links where directories belong,
	// on the paths this build's caches take.
	mkLink(t, outside, filepath.Join(parent, "root/.cache"))                   // the Dev reproduction
	mkLink(t, outside, filepath.Join(parent, "buildah-cache-lockfiles/root"))  // buildah's lock tree
	mkLink(t, outside, filepath.Join(rootless, "root"))                        // the first component
	mkLink(t, filepath.Join(outside, "gone"), filepath.Join(parent, "dangle")) // dangling, still a link
	if err := os.MkdirAll(filepath.Join(parent, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parent, "a/b"), []byte("x"), 0o644); err != nil { // a file where a dir belongs
		t.Fatal(err)
	}
	// What must stay: a link INSIDE a cache (resolved in the RUN's own root),
	// a link on no path of this build, and real directories with their files.
	if err := os.MkdirAll(filepath.Join(parent, "pip/http"), 0o755); err != nil {
		t.Fatal(err)
	}
	mkLink(t, outside, filepath.Join(parent, "pip/http/root-link"))
	mkLink(t, outside, filepath.Join(parent, "unrelated"))

	ids := []string{"root/.cache/pip", "a/b/c", "pip", "dangle/x"}
	if err := sanitizeBuildCache("tpl_test", base, []string{"s-" + testCacheScope}, ids); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"root/.cache", "buildah-cache-lockfiles/root", "a/b", "dangle"} {
		if _, err := os.Lstat(filepath.Join(parent, p)); !os.IsNotExist(err) {
			t.Errorf("%s still there (%v); want it removed", p, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(rootless, "root")); !os.IsNotExist(err) {
		t.Errorf("buildah-cache-995/root still there (%v)", err)
	}
	for _, p := range []string{"pip/http/root-link", "unrelated"} {
		if !isLink(filepath.Join(parent, p)) {
			t.Errorf("%s is gone; a link on no cache path must stay", p)
		}
	}
	if st, err := os.Lstat(filepath.Join(parent, "root")); err != nil || !st.IsDir() {
		t.Errorf("the real directory root was touched: %v %v", st, err)
	}
	if b, err := os.ReadFile(secret); err != nil || string(b) != "x" {
		t.Fatalf("the link's target was touched: %q %v", b, err)
	}
	if es, _ := os.ReadDir(outside); len(es) != 1 {
		t.Fatalf("the link's target dir changed: %v", es)
	}
}

// A link in place of the scope's own directory, or of a cache parent, is
// removed without being followed: nothing outside base is ever touched.
func TestSanitizeBuildCacheNeverLeavesTheBase(t *testing.T) {
	outside, secret := outsideDir(t)
	mkLink(t, outside, filepath.Join(outside, "buildah-cache-0", "root")) // what following would reach
	base := t.TempDir()
	mkLink(t, outside, filepath.Join(base, "s-"+testCacheScope))
	if err := sanitizeBuildCache("tpl_test", base, []string{"s-" + testCacheScope}, []string{"root/x"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(base, "s-"+testCacheScope)); !os.IsNotExist(err) {
		t.Fatalf("the scope link is still there: %v", err)
	}
	if !isLink(filepath.Join(outside, "buildah-cache-0", "root")) {
		t.Fatal("followed the scope link and removed a link outside the base")
	}

	base = t.TempDir()
	scope := filepath.Join(base, "s-"+testCacheScope)
	mkLink(t, filepath.Join(outside, "buildah-cache-0"), filepath.Join(scope, "buildah-cache-0"))
	if err := sanitizeBuildCache("tpl_test", base, []string{"s-" + testCacheScope}, []string{"root/x"}); err != nil {
		t.Fatal(err)
	}
	if isLink(filepath.Join(scope, "buildah-cache-0")) || !isLink(filepath.Join(outside, "buildah-cache-0", "root")) {
		t.Fatal("a linked cache parent was followed, or left in place")
	}
	if _, err := os.Stat(secret); err != nil {
		t.Fatal(err)
	}
	// Nothing made yet: nothing to do.
	if err := sanitizeBuildCache("tpl_test", filepath.Join(t.TempDir(), "missing"), []string{"s-" + testCacheScope}, []string{"x"}); err != nil {
		t.Fatalf("a missing base: %v", err)
	}
}

// A link the host cannot remove fails the build: it must not run over it.
func TestSanitizeBuildCacheFailsWhenALinkStays(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root removes the link from a read-only directory")
	}
	outside, _ := outsideDir(t)
	base := t.TempDir()
	parent := filepath.Join(base, "s-"+testCacheScope, "buildah-cache-0")
	mkLink(t, outside, filepath.Join(parent, "root/.cache"))
	if err := os.Chmod(filepath.Join(parent, "root"), 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(parent, "root"), 0o755) })
	err := sanitizeBuildCache("tpl_test", base, []string{"s-" + testCacheScope}, []string{"root/.cache"})
	if err == nil || !strings.Contains(err.Error(), "could not be removed") {
		t.Fatalf("got %v, want the build refused", err)
	}
	if !isLink(filepath.Join(parent, "root/.cache")) {
		t.Fatal("the link is gone after all")
	}
}

// Rootful and rootless, podmanBuildArgv removes the link a previous build of
// the org left before it hands back the argv; podman never sees it.
func TestPodmanBuildArgvRemovesLinksOnTheBuildsCachePaths(t *testing.T) {
	recordChowns(t)
	rootful, rootlessTmp := withBuildCacheDirs(t)
	outside, secret := outsideDir(t)
	df := filepath.Join(t.TempDir(), "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM busybox\nRUN --mount=type=cache,id=/root/.cache,target=/host ls /host\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ rootless, parent string }{
		{"", filepath.Join(rootful, "s-"+testCacheScope, "buildah-cache-0")},
		{"1", filepath.Join(rootlessTmp, "s-"+testCacheScope, "buildah-cache-995")},
	} {
		t.Setenv(buildRootlessEnv, c.rootless)
		launcherDir(t)
		withBuildSlice(t, false)
		link := filepath.Join(c.parent, "root/.cache")
		mkLink(t, outside, link)
		argv, done, err := podmanBuildArgv("tpl_test", testCacheScope, t.TempDir(), df, nil)
		done()
		if err != nil || argv == nil {
			t.Fatalf("rootless=%q: %v", c.rootless, err)
		}
		if _, err := os.Lstat(link); !os.IsNotExist(err) {
			t.Fatalf("rootless=%q: the link at %s is still there for podman to follow (%v)", c.rootless, link, err)
		}
	}
	if _, err := os.Stat(secret); err != nil {
		t.Fatal(err)
	}
}

// returnsWithin runs f and reports whether it returned before d.
func returnsWithin(d time.Duration, f func()) (returned <-chan struct{}, ok func() bool) {
	ch := make(chan struct{})
	go func() { f(); close(ch) }()
	return ch, func() bool {
		select {
		case <-ch:
			return true
		case <-time.After(d):
			return false
		}
	}
}

// Two builds of one org whose caches nest do not run at once: the second waits
// in podmanBuildArgv until the first one's podman has exited (done). Builds
// whose caches do not nest, builds with no cache mount and builds of another
// org go ahead.
func TestPodmanBuildArgvKeepsNestingBuildsOfAScopeApart(t *testing.T) {
	recordChowns(t)
	withBuildCacheDirs(t)
	t.Setenv(buildRootlessEnv, "")
	withBuildSlice(t, false)
	write := func(body string) string {
		p := filepath.Join(t.TempDir(), "Dockerfile")
		if err := os.WriteFile(p, []byte("FROM busybox\n"+body), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	outer := write("RUN --mount=type=cache,id=/root,target=/r ln -sfn / /r/.cache\n")
	inner := write("RUN --mount=type=cache,id=/root/.cache,target=/h ls /h\n")
	other := write("RUN --mount=type=cache,id=pip,target=/p true\n")
	none := write("RUN true\n")
	build := func(scope, df string) func() {
		_, done, err := podmanBuildArgv("tpl_test", scope, t.TempDir(), df, nil)
		if err != nil {
			t.Error(err)
		}
		return done
	}

	doneOuter := build(testCacheScope, outer)
	var doneInner func()
	got, ok := returnsWithin(300*time.Millisecond, func() { doneInner = build(testCacheScope, inner) })
	if ok() {
		t.Fatal("a build whose cache lies inside a running build's went ahead")
	}
	for name, f := range map[string]func(){
		"caches that do not nest": func() { build(testCacheScope, other)() },
		"no cache mount":          func() { build(testCacheScope, none)() },
		"another org":             func() { build("fedcba9876543210", inner)() },
	} {
		if _, ok := returnsWithin(10*time.Second, f); !ok() {
			t.Fatalf("%s: waited for the running build", name)
		}
	}
	doneOuter()
	select {
	case <-got:
	case <-time.After(10 * time.Second):
		t.Fatal("the waiting build never went ahead after the first one's done")
	}
	doneInner()
}

// claimBuildCache serves the builds of a scope in the order they asked: one
// that waits is not overtaken by a later one its caches nest with.
func TestBuildCacheClaimsWaitInOrder(t *testing.T) {
	scope := "00000000000000aa"
	a := claimBuildCache("a", scope, &cfScan{ids: []string{"root"}})
	var order []string
	bDone, bOK := returnsWithin(300*time.Millisecond, func() {
		release := claimBuildCache("b", scope, &cfScan{ids: []string{"root/.cache"}})
		order = append(order, "b")
		release()
	})
	if bOK() {
		t.Fatal("b went ahead while a, whose cache b's lies inside, runs")
	}
	// c does not nest with a, but with b, which asked first.
	cDone, cOK := returnsWithin(300*time.Millisecond, func() {
		release := claimBuildCache("c", scope, &cfScan{ids: []string{"root/.cache/pip"}})
		order = append(order, "c")
		release()
	})
	if cOK() {
		t.Fatal("c overtook b")
	}
	// A cache with no known path nests with every other.
	if _, ok := returnsWithin(300*time.Millisecond, func() { claimBuildCache("d", "00000000000000bb", &cfScan{unplaced: true})() }); !ok() {
		t.Fatal("an unplaced claim of another scope waited")
	}
	a()
	a() // idempotent
	for _, ch := range []<-chan struct{}{bDone, cDone} {
		select {
		case <-ch:
		case <-time.After(10 * time.Second):
			t.Fatal("a waiting claim never went ahead")
		}
	}
	if strings.Join(order, ",") != "b,c" {
		t.Fatalf("order %v, want b then c", order)
	}
	buildCacheClaims.Lock()
	left := len(buildCacheClaims.scope)
	buildCacheClaims.Unlock()
	if left != 0 {
		t.Fatalf("%d scopes still listed after every claim was released", left)
	}
}
