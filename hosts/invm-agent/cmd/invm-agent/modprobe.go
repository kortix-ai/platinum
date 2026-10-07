package main

// The guest's module loader, and the disk it loads from.
//
// The host can attach its guest kernel's whole module tree as a read-only disk
// (serial pt-kmod; host-agent guestkmod_disk.go). At cold start the agent
// mounts it beside the template's own tree and makes this binary, invoked as
// `pt-modprobe`, the kernel's module loader (kernel.modprobe). Without the disk
// nothing changes. Only the agent sets kernel.modprobe, so an agent without
// this file never ends up named as a loader it is not. The image's entrypoint
// starts beside the agent and does not wait for it: something it runs in its
// first milliseconds can find the loader not yet set.
//
// Most images ship no modprobe (ubuntu:24.04 and debian need `kmod`), and the
// host's tree is Ubuntu's zstd-compressed .ko that busybox and older kmod cannot
// read. finit_module(2) with MODULE_INIT_COMPRESSED_FILE has the kernel
// decompress them itself, so this needs neither. The host's tree also shows
// through the template's own /lib/modules/<kver> (overlayModuleTree), so an
// image's modprobe finds every module as well: a script that runs
// `set -e; modprobe br_netfilter` needs kmod with zstd, which ubuntu and debian
// have. kernel.modprobe is set last, so a boot script that waits for it (pt-init
// does) finds both loaders ready.
//
// A name is looked up first in the template's own /lib/modules/<kver> (a GPU
// driver or a DKMS build lives there), then in the host's tree. Resolution
// follows kmod: a name in modules.dep loads its dependencies right to left,
// then itself; a name in modules.builtin is already loaded; anything else is an
// alias from modules.alias, all of whose matches load. An alias never resolves
// to a module Ubuntu's blacklist-rare-network.conf names, so an unprivileged
// socket(2) cannot pull those protocols in; asking by name still loads them, as
// with kmod. /etc/modprobe.d is not read.

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	moduleDiskSerial         = "pt-kmod" // host-agent guestKmodSerial
	sharedModDir             = "/lib/modules/.pt-kmod"
	modprobeLink             = "/usr/local/bin/pt-modprobe"
	moduleInitCompressedFile = 4 // MODULE_INIT_COMPRESSED_FILE, linux/module.h
)

// rareNetModules is Ubuntu's /etc/modprobe.d/blacklist-rare-network.conf.
var rareNetModules = map[string]bool{
	"ax25": true, "netrom": true, "x25": true, "rose": true, "decnet": true,
	"econet": true, "rds": true, "af_802154": true, "ipx": true, "appletalk": true,
	"psnap": true, "p8023": true, "p8022": true, "can": true, "atm": true,
}

// setupModuleDisk runs once per cold start; a respawned agent finds the disk
// already mounted. Every failure leaves the guest as it was without the disk.
func setupModuleDisk() {
	d, ok := findVolDisk(moduleDiskSerial)
	if !ok {
		return
	}
	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		log.Printf("[invm-agent] module disk: %v", err)
		return
	}
	mounted := false
	for _, m := range mounts {
		mounted = mounted || m.dev == d.dev
	}
	if !mounted {
		if err := os.MkdirAll(sharedModDir, 0o755); err != nil {
			log.Printf("[invm-agent] module disk: %v", err)
			return
		}
		flags := uintptr(unix.MS_RDONLY | unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
		if err := unix.Mount(d.node(), sharedModDir, "squashfs", flags, ""); err != nil {
			log.Printf("[invm-agent] module disk: mount %s: %v", d.node(), err)
			return
		}
	}
	if err := os.Symlink("invm-agent", modprobeLink); err != nil && !errors.Is(err, fs.ErrExist) {
		log.Printf("[invm-agent] module disk: %v", err)
		return
	}
	overlayModuleTree(kernelRelease(), mounts)
	if err := os.WriteFile("/proc/sys/kernel/modprobe", []byte(modprobeLink+"\n"), 0o644); err != nil {
		log.Printf("[invm-agent] module disk: %v", err)
		return
	}
	log.Printf("[invm-agent] module disk %s on %s; kernel.modprobe=%s", d.node(), sharedModDir, modprobeLink)
}

// overlayModuleTree mounts the host's tree under the template's own
// /lib/modules/<kver> as an overlay whose upper layer is that same directory:
// the template's files win, and whatever writes there (depmod, dpkg, DKMS)
// lands on the root disk as it always did. A read-only root gets a read-only
// overlay. Skipped when the template has no tree for this kernel, or already
// shows the host's (a respawned agent).
func overlayModuleTree(kver string, mounts []mountEntry) {
	dir := "/lib/modules/" + kver
	if st, err := os.Stat(dir); kver == "" || err != nil || !st.IsDir() {
		return
	}
	for _, m := range mounts {
		if m.mountPoint == dir {
			return
		}
	}
	if err := probeModule("overlay", "", []string{dir, sharedModDir}, finitModule); err != nil {
		log.Printf("[invm-agent] module disk: overlay: %v", err)
		return
	}
	work := "/lib/modules/.pt-kmod-work"
	err := os.MkdirAll(work, 0o700)
	if err == nil {
		err = unix.Mount("overlay", dir, "overlay", 0, moduleOverlayOpts(dir, work, false))
	}
	if err != nil {
		err = unix.Mount("overlay", dir, "overlay", unix.MS_RDONLY, moduleOverlayOpts(dir, work, true))
	}
	if err != nil {
		log.Printf("[invm-agent] module disk: overlay on %s: %v", dir, err)
	}
}

func moduleOverlayOpts(dir, work string, readOnly bool) string {
	if readOnly {
		return "lowerdir=" + dir + ":" + sharedModDir
	}
	return "lowerdir=" + sharedModDir + ",upperdir=" + dir + ",workdir=" + work
}

func kernelRelease() string {
	var u unix.Utsname
	_ = unix.Uname(&u)
	return unix.ByteSliceToString(u.Release[:])
}

func maybeRunModprobe() {
	if len(os.Args) == 0 {
		return
	}
	switch filepath.Base(os.Args[0]) {
	case "pt-modprobe", "modprobe":
		dirs := []string{"/lib/modules/" + kernelRelease(), sharedModDir}
		os.Exit(runModprobe(os.Args[1:], dirs, finitModule, os.Stderr))
	}
}

// runModprobe accepts what the kernel (`-q -- NAME`), iptables (`NAME [-q]`) and
// dockerd (`-va NAME...`) pass. Without -a, words after the name are its
// parameters. Removal and the query options are refused, not ignored.
func runModprobe(args, dirs []string, load func(path, params string) error, stderr io.Writer) int {
	var names []string
	quiet, all := false, false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--":
			names = append(names, args[i+1:]...)
			i = len(args)
		case a == "--quiet":
			quiet = true
		case a == "--all":
			all = true
		case a == "--verbose" || a == "--use-blacklist" || a == "--syslog":
		case len(a) > 1 && a[0] == '-':
			for _, f := range a[1:] {
				switch f {
				case 'q':
					quiet = true
				case 'a':
					all = true
				case 'v', 'b', 's':
				default:
					fmt.Fprintf(stderr, "modprobe: unsupported option %s\n", a)
					return 1
				}
			}
		default:
			names = append(names, a)
		}
	}
	if len(names) == 0 {
		fmt.Fprintln(stderr, "modprobe: no module name given")
		return 1
	}
	params := ""
	if !all {
		names, params = names[:1], strings.Join(names[1:], " ")
	}
	rc := 0
	for _, name := range names {
		if err := probeModule(name, params, dirs, load); err != nil {
			if !quiet {
				fmt.Fprintf(stderr, "modprobe: %s: %v\n", name, err)
			}
			rc = 1
		}
	}
	return rc
}

// probeModule scans the index files in place on every call rather than
// parsing them: the kernel waits on each request, and a miss (a socket family
// or filesystem nobody provides) is never cached, so it repeats.
func probeModule(name, params string, dirs []string, load func(path, params string) error) error {
	err := fmt.Errorf("not found in %s", strings.Join(dirs, " or "))
	for _, dir := range dirs {
		dep, rerr := readIndex(filepath.Join(dir, "modules.dep"))
		if rerr != nil {
			continue
		}
		builtin, _ := readIndex(filepath.Join(dir, "modules.builtin"))
		isBuiltin := func(m string) bool {
			return eachLine(builtin, func(l []byte) bool { return isModule(l, m) })
		}
		mods := []string{modName(name)}
		if depEntry(dep, mods[0]) == nil {
			if isBuiltin(mods[0]) {
				return nil
			}
			mods = resolveAlias(dir, name)
		}
		loaded, failed := 0, error(nil)
		for _, m := range mods {
			paths := depEntry(dep, m)
			if paths == nil {
				if isBuiltin(m) {
					loaded++
				}
				continue
			}
			if failed = loadChain(dir, paths, params, load); failed == nil {
				loaded++
			}
		}
		if loaded > 0 {
			return nil
		}
		if failed != nil {
			err = failed
		}
	}
	return err
}

// depEntry is module m's modules.dep entry: its path, then its dependencies.
func depEntry(dep []byte, m string) []string {
	var entry []string
	eachLine(dep, func(l []byte) bool {
		p, rest, ok := bytes.Cut(l, []byte(":"))
		if ok && isModule(p, m) {
			entry = append([]string{string(p)}, strings.Fields(string(rest))...)
		}
		return entry != nil
	})
	return entry
}

// loadChain loads a modules.dep entry: dependencies right to left, then the
// module. A file this tree lists but does not hold (a template's copy of the
// full index beside its few .ko) fails the whole chain before anything loads,
// so the next tree gets the name.
func loadChain(dir string, paths []string, params string, load func(path, params string) error) error {
	for _, p := range paths {
		if _, err := os.Stat(filepath.Join(dir, p)); err != nil {
			return err
		}
	}
	for i := len(paths) - 1; i >= 0; i-- {
		pp := ""
		if i == 0 {
			pp = params
		}
		if err := load(filepath.Join(dir, paths[i]), pp); err != nil {
			return fmt.Errorf("%s: %w", paths[i], err)
		}
	}
	return nil
}

func resolveAlias(dir, name string) []string {
	b, err := readIndex(filepath.Join(dir, "modules.alias"))
	if err != nil {
		return nil
	}
	want := normAlias(name)
	var mods []string
	eachLine(b, func(l []byte) bool {
		rest, ok := bytes.CutPrefix(l, []byte("alias "))
		pat, mod, _ := bytes.Cut(rest, []byte(" "))
		if !ok || !literalPrefixMatches(pat, want) {
			return false
		}
		m := modName(string(bytes.TrimSpace(mod)))
		if ok, _ := path.Match(normAlias(string(pat)), want); ok && !rareNetModules[m] {
			mods = append(mods, m)
		}
		return false
	})
	return mods
}

// literalPrefixMatches compares pattern with name up to the pattern's first
// wildcard. Most patterns (pci:, usb:, of:) fail on their first byte, so the
// full match runs on only a handful of lines.
func literalPrefixMatches(pattern []byte, name string) bool {
	for i, c := range pattern {
		if c == '*' || c == '?' || c == '[' {
			return true
		}
		if c == '-' {
			c = '_'
		}
		if i >= len(name) || c != name[i] {
			return false
		}
	}
	return len(pattern) == len(name)
}

// readIndex maps an index file rather than copying it: the files are
// megabytes, every request reads them, and the process exits right after.
func readIndex(p string) ([]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() == 0 {
		return nil, err
	}
	return unix.Mmap(int(f.Fd()), 0, int(st.Size()), unix.PROT_READ, unix.MAP_SHARED)
}

// eachLine calls f on each line of b until f returns true, and says whether it did.
func eachLine(b []byte, f func(line []byte) bool) bool {
	for len(b) > 0 {
		line := b
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			line, b = b[:i], b[i+1:]
		} else {
			b = nil
		}
		if f(line) {
			return true
		}
	}
	return false
}

// isModule reports whether the file at p (a modules.dep or modules.builtin
// path) is module m: modName of its base name, without allocating.
func isModule(p []byte, m string) bool {
	p = p[bytes.LastIndexByte(p, '/')+1:]
	if i := bytes.IndexByte(p, '.'); i >= 0 {
		p = p[:i]
	}
	return len(p) == len(m) && sameName(p, m)
}

// sameName compares a with b, reading '-' in a as '_'.
func sameName(a []byte, b string) bool {
	for i, c := range a {
		if c == '-' {
			c = '_'
		}
		if c != b[i] {
			return false
		}
	}
	return true
}

// modName is kmod's module name: everything before the first '.', '-' read as
// '_'. A requested name is never read as a path: the kernel builds requests
// like "fs-%s" from strings a mount(2) caller chooses.
func modName(s string) string {
	if i := strings.IndexByte(s, '.'); i >= 0 {
		s = s[:i]
	}
	return strings.ReplaceAll(s, "-", "_")
}

// normAlias reads '-' as '_' outside bracket expressions, as kmod does.
func normAlias(s string) string {
	b, inClass := []byte(s), false
	for i, c := range b {
		switch {
		case c == '[':
			inClass = true
		case c == ']':
			inClass = false
		case c == '-' && !inClass:
			b[i] = '_'
		}
	}
	return string(b)
}

func finitModule(p, params string) error {
	f, err := os.Open(p)
	if err != nil {
		return err
	}
	defer f.Close()
	flags := 0
	if !strings.HasSuffix(p, ".ko") {
		flags = moduleInitCompressedFile
	}
	if err := unix.FinitModule(int(f.Fd()), params, flags); err != nil && err != unix.EEXIST {
		return err
	}
	return nil
}
