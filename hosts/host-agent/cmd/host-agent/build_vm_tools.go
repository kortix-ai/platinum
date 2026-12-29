package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// The tools disk of a build VM: this agent itself, which runs the build there, and
// what template-from-docker.sh takes from the host. The builder image has none of
// it, as it changes with every release and the image does not. The kernel's modules
// are on the module disk every VM has (guestkmod_disk.go).
const buildToolsMount = "/run/pt-tools"

// buildTools is what is on the disk, by its name there.
func buildTools() (map[string]string, error) {
	script, err := templateBuilder()
	if err != nil {
		return nil, err
	}
	tools := map[string]string{
		"host-agent":              "/proc/self/exe", // this one, whatever is installed by now
		"template-from-docker.sh": script,
		"kernel-lib.sh":           filepath.Join(filepath.Dir(script), "kernel-lib.sh"),
		"invm-agent":              buildsFile("INVM_AGENT", "invm-agent"),
		"pt-ka":                   buildsFile("PT_KA", "pt-ka"),
		"vmlinux":                 canonicalKernelPath(),
	}
	if p, err := exec.LookPath("nixpacks"); err == nil { // plans a repository without a Dockerfile
		tools["nixpacks"] = p
	}
	return tools, nil
}

// buildsFile is where template-from-docker.sh takes the file name from.
func buildsFile(env, name string) string {
	if p := os.Getenv(env); p != "" {
		return p
	}
	return filepath.Join(dataRoot, "builds", name)
}

var buildToolsMu sync.Mutex

// ensureBuildTools is the disk with what this host has now, built when any of it
// changed. The name is a hash of the content, and there is only ever one.
func ensureBuildTools() (string, error) {
	buildToolsMu.Lock()
	defer buildToolsMu.Unlock()
	tools, err := buildTools()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(dataRoot, "builds")
	disk, err := buildToolsPath(dir, tools)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(disk); err == nil {
		return disk, nil
	}
	stage, err := os.MkdirTemp(dir, ".build-tools-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	copies := map[string]string{}
	for name, from := range tools {
		copies[name] = filepath.Join(stage, name)
		if err := copyFileTo(from, copies[name], 0o755); err != nil {
			return "", fmt.Errorf("build tools: %w", err)
		}
	}
	// Of the copies: a file may have been replaced since.
	if disk, err = buildToolsPath(dir, copies); err != nil {
		return "", err
	}
	tmp := stage + ".sqfs"
	defer os.Remove(tmp)
	if out, err := exec.Command("mksquashfs", stage, tmp, "-noappend", "-no-compression", "-no-xattrs",
		"-all-root", "-root-mode", "755", "-quiet", "-no-progress").CombinedOutput(); err != nil {
		return "", fmt.Errorf("build tools: mksquashfs: %w (%s)", err, lastLine(string(out)))
	}
	old, _ := filepath.Glob(filepath.Join(dir, "build-tools-*.sqfs"))
	if err := os.Rename(tmp, disk); err != nil {
		return "", err
	}
	for _, p := range old { // each VM has a copy of its own
		if p != disk {
			_ = os.Remove(p)
		}
	}
	return disk, nil
}

// buildToolsPath names the disk that holds files.
func buildToolsPath(dir string, files map[string]string) (string, error) {
	all := sha256.New()
	for _, name := range slices.Sorted(maps.Keys(files)) {
		sum, err := fileSHA256(files[name])
		if err != nil {
			return "", fmt.Errorf("build tools: %w", err)
		}
		fmt.Fprintln(all, name, sum)
	}
	return filepath.Join(dir, "build-tools-"+hex.EncodeToString(all.Sum(nil))[:16]+".sqfs"), nil
}

func copyFileTo(from, to string, mode os.FileMode) (err error) {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, dst.Close()) }()
	_, err = io.Copy(dst, src)
	return err
}

// putBuildTools gives the VM with this jail its own copy, which goes to the VM's user.
func putBuildTools(jail string) error {
	disk, err := ensureBuildTools()
	if err != nil {
		return err
	}
	// Not in the background class: that waits behind whole sandbox disks, and this is over
	// at once.
	if out, _, _, err := runReflink("build-tools", false, "cp", "--reflink=auto", "--", disk, filepath.Join(jail, "build-tools.ro.raw")); err != nil {
		return fmt.Errorf("build tools: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}
