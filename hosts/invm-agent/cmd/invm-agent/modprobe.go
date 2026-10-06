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
// decompress them itself, so this needs neither. An image's own modprobe sees
// only the template's tree; `pt-modprobe NAME` sees both.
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
	if err := os.WriteFile("/proc/sys/kernel/modprobe", []byte(modprobeLink+"\n"), 0o644); err != nil {
		log.Printf("[invm-agent] module disk: %v", err)
		return
	}
	log.Printf("[invm-agent] module disk %s on %s; kernel.modprobe=%s", d.node(), sharedModDir, modprobeLink)
}

func maybeRunModprobe() {
	if len(os.Args) == 0 {
		return
	}
	switch filepath.Base(os.Args[0]) {
	case "pt-modprobe", "modprobe":
		var u unix.Utsname
		_ = unix.Uname(&u)
		dirs := []string{"/lib/modules/" + unix.ByteSliceToString(u.Release[:]), sharedModDir}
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

func probeModule(name, params string, dirs []string, load func(path, params string) error) error {
	err := fmt.Errorf("not found in %s", strings.Join(dirs, " or "))
	for _, dir := range dirs {
		dep, rerr := os.ReadFile(filepath.Join(dir, "modules.dep"))
		if rerr != nil {
			continue
		}
		deps := map[string][]string{}
		for _, line := range strings.Split(string(dep), "\n") {
			p, rest, ok := strings.Cut(line, ":")
			if ok {
				deps[modName(filepath.Base(p))] = append([]string{p}, strings.Fields(rest)...)
			}
		}
		builtin, _ := os.ReadFile(filepath.Join(dir, "modules.builtin"))
		isBuiltin := func(m string) bool {
			for _, l := range strings.Fields(string(builtin)) {
				if modName(filepath.Base(l)) == m {
					return true
				}
			}
			return false
		}
		mods := []string{modName(name)}
		if _, ok := deps[mods[0]]; !ok {
			if isBuiltin(mods[0]) {
				return nil
			}
			mods = resolveAlias(dir, name)
		}
		loaded, failed := 0, error(nil)
		for _, m := range mods {
			paths, ok := deps[m]
			if !ok {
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
	b, err := os.ReadFile(filepath.Join(dir, "modules.alias"))
	if err != nil {
		return nil
	}
	want := normAlias(name)
	var mods []string
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) != 3 || f[0] != "alias" || rareNetModules[modName(f[2])] {
			continue
		}
		if ok, _ := path.Match(normAlias(f[1]), want); ok {
			mods = append(mods, modName(f[2]))
		}
	}
	return mods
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
