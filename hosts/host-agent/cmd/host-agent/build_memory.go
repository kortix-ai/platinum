package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// What one build may hold in memory: a quarter of the host's, and at most 32 GiB.
// With buildGate's two at a time that is at most half of a small host and far
// less of a large one. Page cache counts too, but the kernel drops it before it
// kills, so only what a build cannot give back can end it: its processes' own memory
// and its tmpfs files. A build over the limit is killed whole (memory.oom.group), not
// slowed: past a memory.high it would crawl on to buildActiveCeiling in its slot.
const buildMemoryMostGiB = 32

var buildMemoryGiB = func() int {
	total := hostMemTotalMB() / 1024
	if total == 0 { // unreadable
		return buildMemoryMostGiB
	}
	return min(buildMemoryMostGiB, max(1, total/4))
}

// buildLimitsSlice is an empty slice in the build slice. systemd gives a slice's
// children the memory controller only while one of its own units there uses it. A
// build's leaf is not such a unit, so its memory.max was gone, without a word, once
// the last systemd-run scope next to it ended. This slice stays, and so does the
// controller. It needs no unit file.
var buildLimitsSlice = strings.TrimSuffix(filepath.Base(l2iso.BuildSlice), ".slice") + "-limits.slice"

// buildLeaf is the build's own cgroup that argv's podman runs in, or "". The two
// options are pt-builder-podman.sh's.
func buildLeaf(argv []string) string {
	for i := 1; i < len(argv); i++ {
		leaf := argv[i]
		switch argv[i-1] {
		case "--cgroup":
		case "--store":
			leaf = buildStoreLeaf(leaf)
		default:
			continue
		}
		if _, ok := buildLeafTime(filepath.Base(leaf)); ok && leaf == buildStoreLeaf(filepath.Base(leaf)) {
			return leaf
		}
	}
	return ""
}

// limitBuildMemory makes the leaf and sets its limit. A host that cannot still
// builds, under the slice's limit alone.
func limitBuildMemory(leaf string) {
	if leaf == "" {
		return
	}
	err := startSlice(buildLimitsSlice)
	if err == nil {
		err = os.MkdirAll(leaf, 0o755)
	}
	for _, limit := range [][2]string{
		{"memory.oom.group", "1"},
		{"memory.swap.max", "0"},
		{"memory.max", strconv.Itoa(buildMemoryGiB() << 30)},
	} {
		if err == nil {
			err = os.WriteFile(filepath.Join(leaf, limit[0]), []byte(limit[1]), 0o644)
		}
	}
	if err != nil {
		log.Printf("[host-agent] WARN build memory: %s has no limit of its own: %v", filepath.Base(leaf), err)
	}
}

// errBuildMemory is a build that was killed at its limit. Its text is all the tenant
// reads, and what the control plane goes by (buildRetry.ts build_memory).
type errBuildMemory struct{ gib int }

const buildMemoryPrefix = "the build needed more memory than the "

func (e errBuildMemory) Error() string {
	return fmt.Sprintf("%s%d GiB a build may use", buildMemoryPrefix, e.gib)
}

// explainBuildMemory is err, or errBuildMemory when the leaf's own limit is what
// killed the build. A kill for the slice's limit or the host's counts as an oom_kill
// of the leaf too, but only its own limit as an oom.
func explainBuildMemory(leaf string, err error) error {
	if leaf == "" || err == nil {
		return err
	}
	b, _ := os.ReadFile(filepath.Join(leaf, "memory.events"))
	events := map[string]int{}
	for _, l := range strings.Split(string(b), "\n") {
		if name, n, ok := strings.Cut(l, " "); ok {
			events[name], _ = strconv.Atoi(n)
		}
	}
	if events["oom"] == 0 || events["oom_kill"] == 0 {
		return err
	}
	return errBuildMemory{buildMemoryGiB()}
}

// removeBuildLeaf removes the leaf of a build that ended. The processes of one that was
// killed take a moment to go; a leaf with one that stays is left (reapBuildLeaves).
func removeBuildLeaf(leaf string) {
	for end := time.Now().Add(2 * time.Second); errors.Is(os.Remove(leaf), syscall.EBUSY) && time.Now().Before(end); {
		time.Sleep(20 * time.Millisecond)
	}
}

// podmanBuildError is what a failed `podman build` is told as.
func podmanBuildError(err error, logs string) error {
	if errors.As(err, &errBuildMemory{}) {
		return err
	}
	if d := buildFailureDetail(logs); d != "" {
		return fmt.Errorf("podman build: %w — %s", err, d)
	}
	return fmt.Errorf("podman build: %w", err)
}
