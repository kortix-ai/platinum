package main

// Scratch paths on a volume mount: regenerable directories (node_modules,
// .next, .turbo) kept off the volume, so they are neither committed nor
// uploaded nor stored.
//
// Opt-in, by a file in the volume itself: <mount>/.pt/scratch lists one
// relative path per line (blank lines and # comments ignored). A volume
// without the file is mounted exactly as before. There is no platform flag:
// the list travels with the volume, so every sandbox that mounts it applies
// the same answer.
//
// Conservative by construction, because a hidden file is data loss:
//   - only paths whose last element is node_modules, .next or .turbo;
//   - relative, inside the mount, no symlink on the way, depth at most 6;
//   - a path that already holds anything in the volume is left alone (it is
//     never shadowed);
//   - a path a git repository above it tracks is left alone: the repository's
//     index (any version) is searched for the path's name with a trailing
//     slash, and one hit refuses it;
//   - read-only mounts are left alone.
//
// Each accepted path becomes a bind mount of a per-sandbox directory on the
// guest's own disk (/scratch when the box has one, else under
// /var/lib/pt-vol-scratch). The mount point is an empty directory in the
// volume. Nothing here can fail a mount: a path that cannot be set up is
// logged and skipped, and a volume mounted on another box starts those
// directories empty, which is what a reinstall expects.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	volScratchFile     = ".pt/scratch"
	volScratchMaxDepth = 6
	volScratchMaxLines = 32
	volScratchHome     = "/var/lib/pt-vol-scratch"
)

var volScratchNames = map[string]bool{"node_modules": true, ".next": true, ".turbo": true}

// volScratchMounts are the bind mounts made per volume serial, so an unmount
// removes exactly them.
var (
	volScratchMu     sync.Mutex
	volScratchMounts = map[string][]string{}
	// volScratchBase is where the backing directories live; a test points it
	// at a temp dir.
	volScratchBase = func() string {
		if st, err := os.Stat("/scratch"); err == nil && st.IsDir() {
			if mi, err := readMountinfo("/proc/self/mountinfo"); err == nil {
				for _, m := range mi {
					if m.mountPoint == "/scratch" {
						return "/scratch/vol"
					}
				}
			}
		}
		return volScratchHome
	}
	volScratchBind = func(src, dst string) error {
		return unix.Mount(src, dst, "", unix.MS_BIND|unix.MS_NOSUID|unix.MS_NODEV, "")
	}
)

// volScratchParse returns the valid relative paths of a list file.
func volScratchParse(data []byte) []string {
	var out []string
	seen := map[string]bool{}
	for i, line := range strings.Split(string(data), "\n") {
		if i >= volScratchMaxLines {
			break
		}
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		p := filepath.Clean(strings.TrimPrefix(line, "./"))
		if !volScratchPathOK(p) || seen[p] {
			log.Printf("[invm-agent] vol scratch: ignoring %q", line)
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	return out
}

func volScratchPathOK(p string) bool {
	if p == "" || p == "." || filepath.IsAbs(p) || p == ".." || strings.HasPrefix(p, "../") {
		return false
	}
	parts := strings.Split(p, "/")
	if len(parts) > volScratchMaxDepth {
		return false
	}
	for _, s := range parts {
		if s == "" || s == "." || s == ".." {
			return false
		}
	}
	// ".pt" itself is never a scratch path or a parent of one.
	if parts[0] == ".pt" || parts[0] == ".git" {
		return false
	}
	return volScratchNames[parts[len(parts)-1]]
}

// volScratchTracked reports whether a git repository at or above rel (inside
// root) may track something under rel. Any doubt answers true.
func volScratchTracked(root, rel string) bool {
	dir := filepath.Join(root, filepath.Dir(rel))
	for {
		idx := filepath.Join(dir, ".git", "index")
		if st, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
			if st.IsDir() {
				data, err := os.ReadFile(idx)
				if err != nil {
					if errors.Is(err, os.ErrNotExist) {
						return false // a repository with nothing staged tracks nothing
					}
					return true
				}
				sub, _ := filepath.Rel(dir, filepath.Join(root, rel))
				return bytes.Contains(data, []byte(sub+"/"))
			}
			return true // a .git file (worktree, submodule): cannot tell, refuse
		}
		if dir == root || !pathWithin(dir, root) {
			return false
		}
		dir = filepath.Dir(dir)
	}
}

// volScratchWalkOK is true when no element of rel below root is a symlink and
// every existing element is a directory.
func volScratchWalkOK(root, rel string) bool {
	cur := root
	for _, s := range strings.Split(rel, "/") {
		cur = filepath.Join(cur, s)
		st, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			return true
		}
		if err != nil || !st.IsDir() {
			return false
		}
	}
	return true
}

func volScratchEmptyDir(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	defer f.Close()
	_, err = f.Readdirnames(1)
	return err == io.EOF
}

// applyVolScratch binds the opted-in paths of a freshly mounted volume. It
// never fails the mount.
func applyVolScratch(serial, mountPath string, readOnly bool) {
	if readOnly {
		return
	}
	data, err := os.ReadFile(filepath.Join(mountPath, volScratchFile))
	if err != nil {
		return
	}
	paths := volScratchParse(data)
	if len(paths) == 0 {
		return
	}
	base := volScratchBase()
	for _, rel := range paths {
		dst := filepath.Join(mountPath, rel)
		switch {
		case !volScratchWalkOK(mountPath, rel):
			log.Printf("[invm-agent] vol scratch: %s: a symlink or file is in the way; left on the volume", rel)
			continue
		case volScratchTracked(mountPath, rel):
			log.Printf("[invm-agent] vol scratch: %s: git may track files there; left on the volume", rel)
			continue
		case !volScratchEmptyDir(dst):
			log.Printf("[invm-agent] vol scratch: %s: not empty on the volume; left on the volume", rel)
			continue
		}
		sum := sha256.Sum256([]byte(rel))
		src := filepath.Join(base, serial, hex.EncodeToString(sum[:8]))
		if err := os.MkdirAll(src, 0o755); err != nil {
			log.Printf("[invm-agent] vol scratch: %s: backing dir: %v", rel, err)
			continue
		}
		if err := os.MkdirAll(dst, 0o755); err != nil {
			log.Printf("[invm-agent] vol scratch: %s: mount point: %v", rel, err)
			continue
		}
		// The backing directory looks like the empty directory it covers.
		if st, err := os.Stat(dst); err == nil {
			_ = os.Chmod(src, st.Mode().Perm())
			if sys, ok := st.Sys().(*syscall.Stat_t); ok {
				_ = os.Chown(src, int(sys.Uid), int(sys.Gid))
			}
		}
		if err := volScratchBind(src, dst); err != nil {
			log.Printf("[invm-agent] vol scratch: %s: bind: %v", rel, err)
			continue
		}
		volScratchMu.Lock()
		volScratchMounts[serial] = append(volScratchMounts[serial], dst)
		volScratchMu.Unlock()
		log.Printf("[invm-agent] vol scratch: %s kept off the volume (%s)", dst, src)
	}
}

// releaseVolScratch unmounts the binds made for a volume, deepest first. It
// returns an error when one is busy, which the caller reports as the volume
// being busy.
func releaseVolScratch(serial string) error {
	volScratchMu.Lock()
	list := append([]string(nil), volScratchMounts[serial]...)
	volScratchMu.Unlock()
	var left []string
	var first error
	for i := len(list) - 1; i >= 0; i-- {
		if err := unix.Unmount(list[i], 0); err != nil && !errors.Is(err, unix.EINVAL) && !errors.Is(err, unix.ENOENT) {
			left = append([]string{list[i]}, left...)
			if first == nil {
				first = fmt.Errorf("%s: %w", list[i], err)
			}
		}
	}
	volScratchMu.Lock()
	if len(left) == 0 {
		delete(volScratchMounts, serial)
	} else {
		volScratchMounts[serial] = left
	}
	volScratchMu.Unlock()
	return first
}
