package main

// A host that cannot reflink has NO BACKUPS, and says so nowhere.
//
// #596 left the backup path cloning a live rootfs with no pause, correctly
// refusing to fall back to a byte copy — a byte copy of a running VM's disk
// reads a moving target and stores a torn image. That makes reflink a hard
// requirement rather than an optimisation, and nothing checked it. Measured on
// a dev host whose data root is ext4 (2026-08-11): the pre-#593 agent backed a
// live sandbox up fine, and the current agent returns
//
//	cp: failed to clone ...: Operation not supported
//
// for every backup, hourly, for ever. Each failure looks like a one-off; the
// host stays `ready` and keeps serving sandboxes; the fleet view says nothing.
// You find out at restore time.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func reflinkProbeSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("reflinkprobe.go")
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		// Read CODE, not the prose explaining it — every claim below is about
		// what executes, and this file's comments quote the very flags it guards.
		if s := strings.TrimSpace(line); s == "" || strings.HasPrefix(s, "//") {
			continue
		}
		out.WriteString(line + "\n")
	}
	return out.String()
}

func TestProbeCloneMatchesTheBackupClone(t *testing.T) {
	// THE LOAD-BEARING GUARD. The probe's promise is "backups will work here",
	// and it can only keep that promise while it clones exactly the way the
	// backup clones. If someone relaxes the probe to --reflink=auto it starts
	// passing on every filesystem on earth — GNU cp falls back to a byte copy
	// and exits 0 — so the host advertises a capability it does not have and
	// the silent-no-backups bug returns wearing a green check.
	if p := reflinkProbeSrc(t); !strings.Contains(p, `"cp", "--reflink=always"`) {
		t.Fatal("probe no longer clones with `cp --reflink=always` — it cannot predict the backup path any more")
	}
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"cp", "--reflink=always", liveRootfs, stagingRootfs`) {
		t.Fatal("the backup path's clone changed — the probe in reflinkprobe.go must be changed to match")
	}
}

func TestProbeClonesAcrossTheDirectoriesTheBackupUses(t *testing.T) {
	// Reflink cannot cross a filesystem boundary. A host that put vms/ and
	// backups/ on separate mounts is exactly as broken as an ext4 host, and a
	// probe that clones within one directory passes on it.
	src := reflinkProbeSrc(t)
	if !strings.Contains(src, `filepath.Join(dataRoot, "vms")`) || !strings.Contains(src, `filepath.Join(dataRoot, "backups")`) {
		t.Fatal("probe no longer clones vms/ → backups/ — a split-mount data root would pass it and still fail every backup")
	}
}

func TestProbeNeverKillsTheHost(t *testing.T) {
	// Spawning, exec and templates all work fine without reflink, and the spawn
	// path's cloneRootfs still byte-copies by design. Refusing to boot would
	// turn "no backups on this host" into "no host", a strictly larger outage
	// than the one being reported.
	src := reflinkProbeSrc(t)
	for _, fatal := range []string{"log.Fatal", "os.Exit", "panic("} {
		if strings.Contains(src, fatal) {
			t.Fatalf("probe calls %s — an unbackupable host must keep serving sandboxes", fatal)
		}
	}
}

func TestProbeLeavesNothingBehind(t *testing.T) {
	// A probe that litters the data root is a probe someone eventually deletes.
	// Asserted on BOTH outcomes: the cleanup must not hang off the success path.
	was := reflinkCapable.Load()
	defer reflinkCapable.Store(was)

	root := t.TempDir()
	probeReflinkCapable(root) // result depends on the test host's filesystem; both are fine

	for _, dir := range []string{"vms", "backups"} {
		ents, err := os.ReadDir(filepath.Join(root, dir))
		if err != nil {
			t.Fatalf("probe did not create %s/: %v", dir, err)
		}
		for _, e := range ents {
			t.Errorf("probe left %s behind in %s/", e.Name(), dir)
		}
	}
}

func TestProbeReportsCapabilityToTheControlPlane(t *testing.T) {
	// Logging it on one host's console is not fleet-visible. The heartbeat is
	// the only channel that reaches the host row, so the capability has to ride
	// it or the fact stays trapped on the box that cannot act on it.
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"reflinkCapable": reflinkCapable.Load()`) {
		t.Fatal("heartbeat no longer advertises reflinkCapable — a host with no backups is invisible to the fleet again")
	}
}

func TestUnbackupableHostRaisesAnAlertNotJustALogLine(t *testing.T) {
	// The failure mode being fixed is silence, so a log line alone would leave
	// it: nobody reads a healthy host's journal. It must reach the same channel
	// the backup failures themselves use.
	src := reflinkProbeSrc(t)
	if !strings.Contains(src, "captureErr(") || !strings.Contains(src, `"backup.reflink.unavailable"`) {
		t.Fatal("an unbackupable host no longer raises backup.reflink.unavailable — the fact is silent again")
	}
}
