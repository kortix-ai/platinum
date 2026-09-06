package main

import (
	"errors"
	"io/fs"
	"os"
	"strings"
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
	if intruder != "" {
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
		if leaf == "cmdline" {
			switch pid {
			case "10":
				return []byte("/usr/bin/bash\x00/opt/platinum/infra/scripts/juicefs-mount.sh"), nil
			case "30":
				return []byte("awk\x00" + juicefsClosureSafeProgram), nil
			case "40":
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
			return []byte(pid + " (juicefs) S " + parent + " 0 0 0 0 0 0 0"), nil
		}
		return nil, errors.New("unexpected proc read")
	}
	juicefsClosureInventoryReadlink = func(path string) (string, error) {
		if strings.Contains(path, "/fd/") {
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
