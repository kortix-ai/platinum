package main

import (
	"errors"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestJuiceFSClosureInventoryFailsClosed(t *testing.T) {
	oldR, oldD := juicefsClosureInventoryRead, juicefsClosureInventoryReadDir
	defer func() { juicefsClosureInventoryRead, juicefsClosureInventoryReadDir = oldR, oldD }()
	juicefsClosureInventoryRead = func(string) ([]byte, error) { return nil, errors.New("no") }
	juicefsClosureInventoryReadDir = func(string) ([]fs.DirEntry, error) { return nil, nil }
	if juicefsCompletePhysicalEmptyInventory(juicefsConfig{MountRoot: "/canonical"}) == nil {
		t.Fatal("unreadable inventory accepted")
	}
}

type juicefsClosureTestDirEntry string

func (e juicefsClosureTestDirEntry) Name() string               { return string(e) }
func (e juicefsClosureTestDirEntry) IsDir() bool                { return false }
func (e juicefsClosureTestDirEntry) Type() fs.FileMode          { return 0 }
func (e juicefsClosureTestDirEntry) Info() (fs.FileInfo, error) { return nil, nil }

type juicefsClosureTestFileInfo struct {
	stat syscall.Stat_t
	mode fs.FileMode
}

func (i juicefsClosureTestFileInfo) Name() string       { return "juicefs" }
func (i juicefsClosureTestFileInfo) Size() int64        { return 0 }
func (i juicefsClosureTestFileInfo) Mode() fs.FileMode  { return i.mode }
func (i juicefsClosureTestFileInfo) ModTime() time.Time { return time.Time{} }
func (i juicefsClosureTestFileInfo) IsDir() bool        { return false }
func (i juicefsClosureTestFileInfo) Sys() any           { return &i.stat }

const juicefsClosureSafeProgram = "\n{ print }\n"

func juicefsClosureProcFixture(t *testing.T, topology, intruder string) {
	t.Helper()
	oldRead, oldDir, oldLink, oldStat, oldScriptRead, oldScriptStat := juicefsClosureInventoryRead, juicefsClosureInventoryReadDir, juicefsClosureInventoryReadlink, juicefsClosureInventoryStat, juicefsClosureInventoryScriptRead, juicefsClosureInventoryScriptStat
	t.Cleanup(func() {
		juicefsClosureInventoryRead, juicefsClosureInventoryReadDir, juicefsClosureInventoryReadlink, juicefsClosureInventoryStat, juicefsClosureInventoryScriptRead, juicefsClosureInventoryScriptStat = oldRead, oldDir, oldLink, oldStat, oldScriptRead, oldScriptStat
	})
	entries := []fs.DirEntry{juicefsClosureTestDirEntry("10"), juicefsClosureTestDirEntry("20"), juicefsClosureTestDirEntry("30")}
	if topology == "guardian" {
		entries = append(entries, juicefsClosureTestDirEntry("12"))
	}
	// "fd-vanished" is not an intruder: it perturbs a descriptor of the
	// canonical client, so the topology stays exactly the healthy one and a
	// failed proof can only mean the vanished descriptor.
	if intruder != "" && intruder != "fd-vanished" {
		entries = append(entries, juicefsClosureTestDirEntry("40"))
	}
	juicefsClosureInventoryReadDir = func(path string) ([]fs.DirEntry, error) {
		if path == "/proc" {
			return entries, nil
		}
		if strings.HasSuffix(path, "/fd") {
			return []fs.DirEntry{juicefsClosureTestDirEntry("7"), juicefsClosureTestDirEntry("8")}, nil
		}
		return nil, errors.New("unexpected directory")
	}
	juicefsClosureInventoryRead = func(path string) ([]byte, error) {
		parts := strings.Split(path, "/")
		pid, leaf := parts[2], parts[3]
		// A task that exits between the /proc listing and the read answers
		// ENOENT or ESRCH. That is a vanished process, not an unreadable one.
		if pid == "40" && strings.HasPrefix(intruder, "vanished") {
			gone := error(syscall.ENOENT)
			if intruder == "vanished-esrch" {
				gone = syscall.ESRCH
			}
			return nil, &fs.PathError{Op: "open", Path: path, Err: gone}
		}
		if leaf == "cmdline" {
			switch pid {
			case "10":
				return []byte("/usr/bin/bash\x00/opt/platinum/infra/scripts/juicefs-mount.sh"), nil
			case "30":
				return []byte("awk\x00" + juicefsClosureSafeProgram), nil
			case "40":
				switch intruder {
				case "hypervisor":
					return []byte("/usr/bin/cloud-hypervisor\x00--api-socket\x00/run/pt/vm.sock"), nil
				case "kthread":
					return nil, nil // kernel threads carry no argv
				}
				return []byte("innocuous-name\x00--quiet"), nil
			default:
				return []byte("/usr/local/bin/juicefs\x00mount"), nil
			}
		}
		if leaf == "cgroup" {
			if pid == "40" && intruder == "foreign" {
				return []byte("0::/user.slice\n"), nil
			}
			return []byte("0::/system.slice/platinum-juicefs-mount.service\n"), nil
		}
		if leaf == "stat" {
			parent := "1"
			if pid == "20" {
				parent = "10"
				if topology == "guardian" {
					parent = "12"
				}
			} else if pid == "12" || pid == "30" {
				parent = "10"
			}
			state, flags := "S", "0"
			if pid == "40" {
				switch intruder {
				case "dstate":
					state = "D"
				case "kthread":
					// D as well, but PF_KTHREAD: no mm, so nothing to block on.
					state, flags = "D", strconv.Itoa(juicefsClosureKernelThreadFlag)
				}
			}
			// state, ppid, pgrp, session, tty_nr, tpgid, flags.
			return []byte(pid + " (juicefs) " + state + " " + parent + " 0 0 0 0 " + flags + " 0 0"), nil
		}
		return nil, errors.New("unexpected proc read")
	}
	juicefsClosureInventoryReadlink = func(path string) (string, error) {
		if strings.Contains(path, "/fd/") {
			// A descriptor closed between the readdir and this readlink. Live
			// hosts do this constantly; it must be skipped, not fail the proof.
			// It is one of the canonical client's own descriptors, and the
			// client keeps fd 7 as its FUSE evidence, so nothing else about the
			// topology changes when it goes away.
			if intruder == "fd-vanished" && strings.HasSuffix(path, "/20/fd/8") {
				return "", &fs.PathError{Op: "readlink", Path: path, Err: syscall.ENOENT}
			}
			if strings.Contains(path, "/20/") || (topology == "guardian" && strings.Contains(path, "/12/")) || (intruder == "foreign" && strings.Contains(path, "/40/")) {
				return "/dev/fuse", nil
			}
			if strings.Contains(path, "/8") || strings.Contains(path, "/30/") {
				return "pipe:[42]", nil
			}
			return "/dev/null", nil
		}
		if strings.Contains(path, "/10/") {
			return "/usr/bin/bash", nil
		}
		if strings.Contains(path, "/30/") {
			return "/usr/bin/mawk", nil
		}
		if strings.Contains(path, "/40/") && intruder == "foreign" {
			return "/opt/renamed-client", nil
		}
		if strings.Contains(path, "/40/") && intruder == "hypervisor" {
			return "/usr/bin/cloud-hypervisor", nil
		}
		return "/usr/local/bin/juicefs", nil
	}
	juicefsClosureInventoryStat = func(path string) (os.FileInfo, error) {
		if strings.Contains(path, "/10/") {
			return juicefsClosureTestFileInfo{stat: syscall.Stat_t{Dev: 1, Ino: 8}}, nil
		}
		if strings.Contains(path, "/30/") {
			return juicefsClosureTestFileInfo{stat: syscall.Stat_t{Dev: 2, Ino: 22}}, nil
		}
		if strings.Contains(path, "/40/") && intruder == "foreign" {
			return juicefsClosureTestFileInfo{stat: syscall.Stat_t{Dev: 2, Ino: 44}}, nil
		}
		return juicefsClosureTestFileInfo{stat: syscall.Stat_t{Dev: 1, Ino: 9}}, nil
	}
	juicefsClosureInventoryScriptRead = func(string) ([]byte, error) {
		return []byte("#!/bin/bash\nexec awk '" + juicefsClosureSafeProgram + "'\n"), nil
	}
	juicefsClosureInventoryScriptStat = func(path string) (os.FileInfo, error) {
		if path == juicefsClosureSafeLogScript {
			return juicefsClosureTestFileInfo{stat: syscall.Stat_t{Uid: 0, Dev: 1, Ino: 31}, mode: 0755}, nil
		}
		return juicefsClosureTestFileInfo{stat: syscall.Stat_t{Dev: 2, Ino: 22}, mode: 0755}, nil
	}
}

func TestJuiceFSClosureInventoryAllowsCanonicalGuardianAndProbedClient(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "")
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureService{mainPID: 10, controlGroup: "/system.slice/platinum-juicefs-mount.service"}); err != nil {
		t.Fatalf("canonical guardian/client topology was rejected: %v", err)
	}
}

func TestJuiceFSClosureInventoryRejectsForeignRenamedFuseClient(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "foreign")
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureService{mainPID: 10, controlGroup: "/system.slice/platinum-juicefs-mount.service"}); err == nil {
		t.Fatal("foreign renamed FUSE client was accepted as canonical topology")
	}
}

func TestJuiceFSClosureInventoryRejectsUnconfiguredServiceSibling(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "sibling")
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureService{mainPID: 10, controlGroup: "/system.slice/platinum-juicefs-mount.service"}); err == nil {
		t.Fatal("unconfigured service-cgroup sibling was accepted")
	}
}

func TestJuiceFSClosureInventoryAllowsDirectProbedClientWithoutGuardian(t *testing.T) {
	juicefsClosureProcFixture(t, "direct", "")
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureService{mainPID: 10, controlGroup: "/system.slice/platinum-juicefs-mount.service"}); err != nil {
		t.Fatalf("direct configured client topology was rejected: %v", err)
	}
}

func juicefsClosureShortReadBound(t *testing.T, d time.Duration) {
	t.Helper()
	old := juicefsClosureInventoryReadTimeout
	t.Cleanup(func() { juicefsClosureInventoryReadTimeout = old })
	juicefsClosureInventoryReadTimeout = d
}

func juicefsClosureCanonicalService() juicefsClosureService {
	return juicefsClosureService{mainPID: 10, controlGroup: "/system.slice/platinum-juicefs-mount.service"}
}

// The live wedge on em-trusting-jang: one task the scan could not read parked
// the agent thread in D state forever. The scan must give up and fail the proof.
func TestJuiceFSClosureInventoryFailsClosedWhenAProcessReadBlocks(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "stuck")
	// Long enough that the four healthy PIDs cannot trip the bound on a loaded
	// -race runner (a spurious timeout on the /proc listing fails the scan with
	// an error that does not wrap the sentinel), short enough to stay quick.
	juicefsClosureShortReadBound(t, 250*time.Millisecond)
	prompt := juicefsClosureInventoryRead
	// Released at cleanup, which runs before the fixture restores the readers,
	// so the abandoned reader is not left parked for the life of the binary. It
	// is still unjoinable: it holds the reader snapshot taken before it was
	// spawned and touches no package state, which is what keeps it race-free
	// once the fixture reassigns the stubs underneath it.
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	juicefsClosureInventoryRead = func(path string) ([]byte, error) {
		if strings.HasPrefix(path, "/proc/40/") {
			<-release // stands in for a reader taken by the target's mm lock
			return nil, errors.New("released")
		}
		return prompt(path)
	}
	done := make(chan error, 1)
	go func() {
		done <- juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService())
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errJuiceFSClosureUnprovable) {
			t.Fatalf("a process that could not be read in bounded time did not fail the proof: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the scan blocked on an unreadable process instead of failing closed")
	}
}

// A userspace task already in uninterruptible sleep is refused from the cheap
// stat field alone: touching cmdline or the exe link is what wedges the agent,
// so the scan must never reach them.
func TestJuiceFSClosureInventoryFailsClosedOnUninterruptibleProcess(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "dstate")
	prompt := juicefsClosureInventoryRead
	mmLocked := false
	juicefsClosureInventoryRead = func(path string) ([]byte, error) {
		if path == "/proc/40/cmdline" {
			mmLocked = true
		}
		return prompt(path)
	}
	err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService())
	if !errors.Is(err, errJuiceFSClosureUnprovable) {
		t.Fatalf("a task in uninterruptible sleep did not fail the proof: %v", err)
	}
	if mmLocked {
		t.Fatal("the scan read an mm-locked field of a task already known to be stuck")
	}
}

// Kernel threads have no mm and sit in D routinely on a healthy host, so the
// gate above must not turn every md/xfsaild thread into a failed proof.
func TestJuiceFSClosureInventoryAllowsKernelThreadInUninterruptibleSleep(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "kthread")
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService()); err != nil {
		t.Fatalf("a kernel thread parked in D state failed the proof: %v", err)
	}
}

func TestJuiceFSClosureInventoryAcceptsPromptReadsUnderTheBound(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "")
	juicefsClosureShortReadBound(t, 2*time.Second)
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService()); err != nil {
		t.Fatalf("bounding the per-process reads rejected a canonical topology: %v", err)
	}
}

// Bounding the reads must not open a path where a stuck guest transport is
// skipped and the closure then certifies emptiness.
func TestJuiceFSClosureInventoryRejectsLiveGuestTransport(t *testing.T) {
	juicefsClosureProcFixture(t, "guardian", "hypervisor")
	err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService())
	if err == nil {
		t.Fatal("a live guest transport was accepted as physical emptiness")
	}
	if !strings.Contains(err.Error(), "live guest transport") {
		t.Fatalf("a live guest transport failed for the wrong reason: %v", err)
	}
}

// A process that exits between the /proc listing and the read is absence, not
// uncertainty, and must stay a skip.
func TestJuiceFSClosureInventorySkipsProcessThatVanishesMidScan(t *testing.T) {
	for _, mode := range []string{"vanished", "vanished-esrch"} {
		t.Run(mode, func(t *testing.T) {
			juicefsClosureProcFixture(t, "guardian", mode)
			if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService()); err != nil {
				t.Fatalf("a process that exited mid-scan failed the proof: %v", err)
			}
		})
	}
}

// A file descriptor that closes mid-scan is ordinary and must not fail the
// proof. Every host hit this within seconds of the bounded reads landing:
// "FUSE descriptor inventory is unreadable for pid N: readlink /proc/N/fd/8:
// no such file or directory", which failed every transport closure.
func TestJuiceFSClosureVanishedDescriptorIsSkipped(t *testing.T) {
	// The same topology this suite already proves canonical, with one single
	// change: fd 8 of the probed client closes between the readdir and the
	// readlink. Anything else that could fail the proof is held out, so a
	// failure here can only be the vanishing descriptor.
	juicefsClosureProcFixture(t, "guardian", "")
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService()); err != nil {
		t.Fatalf("the control topology was not already canonical: %v", err)
	}

	juicefsClosureProcFixture(t, "guardian", "fd-vanished")
	var vanished atomic.Bool
	fixtureReadlink := juicefsClosureInventoryReadlink
	juicefsClosureInventoryReadlink = func(path string) (string, error) {
		link, err := fixtureReadlink(path)
		if err != nil && strings.HasSuffix(path, "/20/fd/8") {
			vanished.Store(true)
		}
		return link, err
	}
	if err := juicefsClosureProcInventory(juicefsConfig{}, 20, juicefsClosureCanonicalService()); err != nil {
		t.Fatalf("a descriptor that closed mid-scan failed the proof: %v", err)
	}
	if !vanished.Load() {
		t.Fatal("the fixture never presented a descriptor that closed mid-scan")
	}
}
