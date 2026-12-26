//go:build linux

package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestVolScratchParseKeepsOnlyTheShortSafeList(t *testing.T) {
	in := "# comment\nnode_modules\n./web/.next\n/etc/node_modules\n../x/node_modules\nsrc\ndist\n.pt/node_modules\n.git/.turbo\nnode_modules\n a//b/.turbo \n"
	got := volScratchParse([]byte(in))
	want := []string{"node_modules", "web/.next", "a/b/.turbo"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func scratchFixture(t *testing.T, list string) (mount string, binds *[][2]string) {
	t.Helper()
	mount = t.TempDir()
	if err := os.MkdirAll(filepath.Join(mount, ".pt"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mount, volScratchFile), []byte(list), 0o644); err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	var got [][2]string
	pb, pbind := volScratchBase, volScratchBind
	volScratchBase = func() string { return base }
	volScratchBind = func(src, dst string) error { got = append(got, [2]string{src, dst}); return nil }
	t.Cleanup(func() {
		volScratchBase, volScratchBind = pb, pbind
		volScratchMu.Lock()
		volScratchMounts = map[string][]string{}
		volScratchMu.Unlock()
	})
	return mount, &got
}

func TestVolScratchBindsAnEmptyOptedInPath(t *testing.T) {
	mount, binds := scratchFixture(t, "node_modules\n.next\n")
	applyVolScratch("ptvol0001", mount, false)
	if len(*binds) != 2 {
		t.Fatalf("want 2 binds, got %v", *binds)
	}
	for _, b := range *binds {
		if st, err := os.Stat(b[1]); err != nil || !st.IsDir() {
			t.Fatalf("mount point %s missing: %v", b[1], err)
		}
	}
}

func TestVolScratchNeverHidesAnythingTheVolumeHolds(t *testing.T) {
	mount, binds := scratchFixture(t, "node_modules\n.next\nweb/.turbo\nvendor/node_modules\n")
	// non-empty in the volume
	must(t, os.MkdirAll(filepath.Join(mount, "node_modules", "a"), 0o755))
	// tracked by a repository above it
	must(t, os.MkdirAll(filepath.Join(mount, "web", ".git"), 0o755))
	must(t, os.WriteFile(filepath.Join(mount, "web", ".git", "index"), []byte("DIRC\x00.turbo/cache.json\x00"), 0o644))
	// symlink in the way
	must(t, os.Symlink("/etc", filepath.Join(mount, "vendor")))
	applyVolScratch("ptvol0001", mount, false)
	if len(*binds) != 1 || filepath.Base((*binds)[0][1]) != ".next" {
		t.Fatalf("only .next may be bound, got %v", *binds)
	}
	if _, err := os.Stat(filepath.Join(mount, "node_modules", "a")); err != nil {
		t.Fatal("existing content must be untouched")
	}
}

func TestVolScratchRepoWithoutTrackedPathAndReadOnly(t *testing.T) {
	mount, binds := scratchFixture(t, "node_modules\n")
	must(t, os.MkdirAll(filepath.Join(mount, ".git"), 0o755))
	must(t, os.WriteFile(filepath.Join(mount, ".git", "index"), []byte("DIRC\x00src/a.ts\x00"), 0o644))
	applyVolScratch("ptvol0001", mount, true)
	if len(*binds) != 0 {
		t.Fatal("a read-only mount takes no scratch paths")
	}
	applyVolScratch("ptvol0001", mount, false)
	if len(*binds) != 1 {
		t.Fatalf("an untracked node_modules is bound, got %v", *binds)
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
