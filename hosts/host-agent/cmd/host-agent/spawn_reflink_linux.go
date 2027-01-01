//go:build linux

package main

import (
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// trySpawnReflink runs only inside runReflinkAdmitted's existing slot. All
// other commands (notably backup's freeze hook and --reflink=auto) keep cp.
// Declining or failing leaves the original cp responsible for diagnostics and
// fallback; no direct-copy fallback may silently turn this into byte I/O.
//
// Two foreground callers take it: a cold create's overlay ("spawn ", main.go)
// and a warm fork's rootfs ("fork ", cloneForkRootfs). The fork clone is on the
// restore's critical path and holds one of reflinkGate's two foreground slots
// while it runs, so a cp process per restore lengthened every slot hold and the
// queue behind it under a burst (prod c100 2026-12-10: clone= 36-47 ms at p50
// against 14 ms alone, 33 restores a host).
func trySpawnReflink(what string, background bool, argv []string) bool {
	if background || !directReflinkCaller(what) || len(argv) != 4 || argv[0] != "cp" || argv[1] != "--reflink=always" {
		return false
	}
	return cloneSpawnFile(argv[2], argv[3], func(dst, src *os.File) error {
		return spawnFileClone(dst, src)
	})
}

// directReflinkCaller reports whether a runReflink label may take the in-process
// FICLONE: the foreground spawn and warm-fork clones.
func directReflinkCaller(what string) bool {
	return strings.HasPrefix(what, "spawn ") || strings.HasPrefix(what, "fork ")
}

// spawnFileClone is the FICLONE ioctl; a var so a test can see which path a
// clone took on a filesystem without reflink.
var spawnFileClone = func(dst, src *os.File) error {
	return unix.IoctlFileClone(int(dst.Fd()), int(src.Fd()))
}

func cloneSpawnFile(srcPath, dstPath string, clone func(dst, src *os.File) error) bool {
	// cp's richer overwrite/symlink/metadata behavior stays with cp. The fast
	// path handles only a regular source and a destination we create exclusively.
	fi, err := os.Lstat(srcPath)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return false
	}
	defer src.Close()
	opened, err := src.Stat()
	if err != nil || !os.SameFile(fi, opened) {
		return false
	}
	dst, err := os.OpenFile(dstPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, fi.Mode().Perm())
	if err != nil {
		return false
	}
	err = clone(dst, src)
	closeErr := dst.Close()
	if err != nil || closeErr != nil {
		// Only this call created dst. Never remove an existing overlay merely
		// because the fast path declined to overwrite it.
		_ = os.Remove(dstPath)
		return false
	}
	return true
}
