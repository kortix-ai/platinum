package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func TestBuildMemoryLimit(t *testing.T) {
	withBuildSlice(t, true) // also points buildCgroupRoot at a temp dir
	var started []string
	old := startSlice
	t.Cleanup(func() { startSlice = old })
	startSlice = func(s string) error { started = append(started, s); return nil }

	leaf := rootlessBuildCgroup()
	r := railpackRun{railpackBuild: &railpackBuild{leaf: leaf}, launcher: "/x/pt-builder-podman.sh"}
	store := &buildStore{filepath.Base(leaf)}
	own := railpackRun{railpackBuild: r.railpackBuild, launcher: r.launcher, store: store}
	for _, argv := range [][]string{
		lowPrioBuildCommand(own.podman("run")...).Args,
		lowPrioBuildCommand(append([]string{"bash", "/x/pt-builder-podman.sh"}, append(store.args(), "build")...)...).Args,
		lowPrioBuildCommand("bash", "/x/pt-builder-podman.sh", "--cgroup", leaf, "build").Args,
		lowPrioBuildCommand(r.podman("run")...).Args,
	} {
		if got := buildLeaf(argv); got != leaf {
			t.Errorf("leaf of %q is %q", argv, got)
		}
	}
	for _, argv := range [][]string{{"tar", "-x"}, {"podman", "--cgroup"}, {"bash", "x.sh", "--cgroup", "name"}, {"bash", "x.sh", "--store", "../x"}} {
		if got := buildLeaf(argv); got != "" {
			t.Errorf("leaf of %q is %q", argv, got)
		}
	}

	limitBuildMemory("")
	if started != nil {
		t.Fatalf("started %q for no leaf", started)
	}
	if err := os.MkdirAll(filepath.Join(buildCgroupRoot, l2iso.BuildSlice), 0o755); err != nil {
		t.Fatal(err)
	}
	buildMemory(t, 5)
	limitBuildMemory(leaf)
	if len(started) != 1 || started[0] != "pt-builds-limits.slice" {
		t.Errorf("started %q", started)
	}
	for name, want := range map[string]string{"memory.max": fmt.Sprint(5 << 30), "memory.oom.group": "1", "memory.swap.max": "0"} {
		if b, err := os.ReadFile(filepath.Join(leaf, name)); err != nil || string(b) != want {
			t.Errorf("%s = %q, %v; want %s", name, b, err, want)
		}
	}
	// A host that cannot limit builds still builds.
	startSlice = func(string) error { return errors.New("no systemd") }
	limitBuildMemory(rootlessBuildCgroup())
}

func TestExplainBuildMemory(t *testing.T) {
	leaf, killed := t.TempDir(), errors.New("signal: killed")
	buildMemory(t, 32)
	for _, c := range []struct {
		events string
		ours   bool
	}{
		{"low 0\nhigh 0\nmax 91\noom 1\noom_kill 7\noom_group_kill 1\n", true},
		{"low 0\nhigh 0\nmax 91\noom 0\noom_kill 0\noom_group_kill 0\n", false}, // page cache dropped at the limit
		{"low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\noom_group_kill 0\n", false},  // the host ran out
		{"", false},
	} {
		if err := os.WriteFile(filepath.Join(leaf, "memory.events"), []byte(c.events), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := explainBuildMemory(leaf, nil); got != nil {
			t.Errorf("a build that passed: %v", got)
		}
		err := explainBuildMemory(leaf, killed)
		if !c.ours {
			if err != killed {
				t.Errorf("%q: %v", c.events, err)
			}
			continue
		}
		// The words of buildRetry.ts build_memory, with nothing before or after them,
		// whatever the log says, and no page.
		const want = "the build needed more memory than the 32 GiB a build may use"
		logs := "error: something else\nKilled\n"
		for _, got := range []error{podmanBuildError(err, logs), railpackBuildError(err, logs, ""), railpackPlanError(err, "/none")} {
			if got.Error() != want {
				t.Errorf("told %q", got)
			}
			if !isTenantBuildInputFault("template.build_from_git", got.Error(), nil) {
				t.Errorf("%q pages", got)
			}
		}
	}
}

func buildMemory(t *testing.T, gib int) {
	old := buildMemoryGiB
	t.Cleanup(func() { buildMemoryGiB = old })
	buildMemoryGiB = func() int { return gib }
}

// The real thing, on a host set up for rootless builds (as TestRailpackE2E):
//
//	PT_BUILD_MEMORY_E2E=1 PT_BUILD_ROOTLESS=1 PT_TEMPLATE_BUILDER=... go test ./cmd/host-agent -run TestBuildMemoryE2E -v
func TestBuildMemoryE2E(t *testing.T) {
	if os.Getenv("PT_BUILD_MEMORY_E2E") != "1" {
		t.Skip("needs a build host: PT_BUILD_MEMORY_E2E=1 (see the comment)")
	}
	useBuildSliceV.Store(true)
	oldHome := rootlessHome // nowhere, by TestMain
	rootlessHome = "/var/lib/pt-builder"
	t.Cleanup(func() { rootlessHome = oldHome })
	buildMemory(t, 1)
	build := func(id, run string) (string, error) {
		return buildTemplateFromSpec(id, "", id, "mirror.gcr.io/library/python:3.12-slim",
			[]map[string]any{{"op": "run", "cmd": run}}, "", 0, 0, filepath.Join(dataRoot, "templates", id, "rootfs.ext4"))
	}
	const over = "the build needed more memory than the 1 GiB a build may use"
	hold := func(mib int) string {
		return fmt.Sprintf(`python3 -c "import time; b=bytearray(%d<<20); time.sleep(20)"`, mib)
	}
	leaves := func() []string {
		all, _ := filepath.Glob(filepath.Join(buildCgroupRoot, l2iso.BuildSlice, "r-*"))
		return all
	}
	before := leaves()
	// Two at a time, as buildGate lets them: one that ends must not take the other with it.
	var wg sync.WaitGroup
	for id, c := range map[string]struct {
		run  string
		over bool
	}{
		"mem-good":  {hold(700) + " && echo passed-$((40+2))", false},
		"mem-hog":   {hold(1500), true},
		"mem-files": {`python3 -c "import os; f=os.memfd_create('x'); [os.write(f,bytes(1<<20)) for _ in range(1500)]"`, true},
		"mem-cache": {"dd if=/dev/zero of=/x bs=1M count=4000 && cat /x > /dev/null && rm /x && echo passed-$((40+2))", false},
	} {
		wg.Go(func() {
			logs, err := build(id, c.run)
			if c.over && (err == nil || err.Error() != over) {
				t.Errorf("%s: %v\n%s", id, err, logs)
			}
			// Past podman, whatever this machine then makes of the image.
			if !c.over && (!strings.Contains(logs, "passed-42") || err != nil && strings.HasPrefix(err.Error(), "podman build")) {
				t.Errorf("%s: %v\n%s", id, err, logs)
			}
			t.Logf("%s: %v", id, err)
		})
	}
	wg.Wait()
	if left := leaves(); len(left) > len(before) {
		t.Errorf("leaves left: %q", left)
	}
}
