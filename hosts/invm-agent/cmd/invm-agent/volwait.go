package main

// An app's program starts once its volumes are mounted.
//
// The host mounts a VM's volumes when this agent answers, and pt-init starts
// the image's program at about the same moment. A quick program then found the
// bare folder underneath (8 of 100 boots, 2026-12-27), and what it wrote there
// went to the VM's own disk. After a kernel reset inside the VM it always did:
// the reset drops the mounts, and only the host makes them, as it boots a VM.
//
// So in a VM that was given PT_APP_AFTER, a JSON list of paths, the image's
// launcher (/sbin/pt-app, infra/scripts/template-from-docker.sh) first runs
//
//	pt-vol await '["/data"]'
//
// which returns once a volume is mounted at each of them. It is a word of the
// pt-vol helper because an agent without it answers that name with its usage
// and ends. Under the agent's own name it would start as a second agent.
//
// There is no time limit. A mount that fails ends the VM (host-agent
// vol_attach.go), and where nobody makes one the program does not answer,
// which its health check is for.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const (
	volAwaitVerb  = "await"
	volAwaitUsage = "usage: pt-vol await '[\"/data\"]'"
	// volAwaitCap: this VM's launcher waits when it is told to. The launcher is
	// the image's own and stays as old as the image when the agent is replaced,
	// so it is asked, not assumed.
	volAwaitCap = "vol1.await"
	volAwaitVar = "PT_APP_AFTER"
	// How long a wait goes without a word in the program's log.
	volAwaitQuiet = 5 * time.Second
)

// Seams for tests.
var (
	volAwaitLauncher  = "/sbin/pt-app"
	volAwaitMountinfo = "/proc/self/mountinfo"
	volAwaitIsVolume  = func(m mountEntry) bool {
		return m.fsType == "fuse.nodefs" || len(volMountPoints([]mountEntry{m})) > 0
	}
	// The VM's own disk without what is mounted on it.
	volAwaitOwnDisk = func() (int, error) {
		return unix.OpenTree(unix.AT_FDCWD, "/", unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC)
	}
)

func launcherAwaitsVolumes() bool {
	b, err := os.ReadFile(volAwaitLauncher)
	return err == nil && bytes.Contains(b, []byte(volAwaitVar))
}

// runVolAwait returns once the volumes are mounted. What it prints is in the program's log.
func runVolAwait(args []string, stderr io.Writer) int {
	var paths []string
	if len(args) != 1 || json.Unmarshal([]byte(args[0]), &paths) != nil {
		fmt.Fprintln(stderr, volAwaitUsage)
		return volExitUsage
	}
	awaitVolumes(paths, func(format string, a ...any) { fmt.Fprintf(stderr, "[platinum] "+format+"\n", a...) })
	return volExitOK
}

// awaitVolumes returns once a volume is mounted at every one of these paths.
func awaitVolumes(paths []string, say func(format string, a ...any)) {
	start, said := time.Now(), false
	for {
		missing := withoutVolume(paths)
		if len(missing) == 0 {
			break
		}
		every := 10 * time.Millisecond
		if time.Since(start) >= volAwaitQuiet {
			if every = 100 * time.Millisecond; !said {
				said = true
				say("The program starts once its volumes are mounted. Not mounted yet: %s.", strings.Join(missing, ", "))
			}
		}
		time.Sleep(every)
	}
	if said {
		say("The volumes were mounted after %.0f s. The program starts now.", time.Since(start).Seconds())
	}
	for _, p := range imageFilesUnder(paths) {
		say("The image has files of its own in %s. The volume mounted there hides them.", p)
	}
}

// withoutVolume returns the paths that have no volume mounted exactly there. The last mount on a path is the one a
// program sees.
func withoutVolume(paths []string) []string {
	mounts, err := readMountinfo(volAwaitMountinfo)
	if err != nil {
		return paths
	}
	top := map[string]mountEntry{}
	for _, m := range mounts {
		top[m.mountPoint] = m
	}
	var missing []string
	for _, p := range paths {
		at := filepath.Clean(p)
		// The kernel follows a link on the way to a mount point and names where it leads. The mount point itself is
		// not looked at: a share that does not answer would hold this process.
		if dir, err := filepath.EvalSymlinks(filepath.Dir(at)); err == nil {
			at = filepath.Join(dir, filepath.Base(at))
		}
		if m, ok := top[at]; !ok || !volAwaitIsVolume(m) {
			missing = append(missing, p)
		}
	}
	return missing
}

// imageFilesUnder returns the paths where the image has files: a program that is among them is not found once the volume
// is there, and its log would not say why.
func imageFilesUnder(paths []string) []string {
	disk, err := volAwaitOwnDisk()
	if err != nil {
		return nil
	}
	defer unix.Close(disk)
	var out []string
	for _, p := range paths {
		fd, err := unix.Openat2(disk, p, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_IN_ROOT})
		if err != nil {
			continue
		}
		f := os.NewFile(uintptr(fd), p)
		if names, _ := f.Readdirnames(1); len(names) > 0 {
			out = append(out, p)
		}
		f.Close()
	}
	return out
}
