package main

// Platform boot: the host boots every guest with a small initramfs whose /init
// is THIS binary, the host's current agent. It mounts the sandbox's root disk,
// puts itself at /usr/local/bin/invm-agent when the disk holds anything else,
// and hands the boot to the disk's own init exactly as a direct boot would.
//
// Why: the agent used to come only from the template's disk, so a template
// built before a feature (volumes, for one) ran an agent without it for as long
// as the template lived, and the only fix was a rebuild. With the agent booted
// from the platform, every cold boot runs the platform's agent. The template's
// init script, packages and files are untouched.
//
// The kernel runs /init with the command line's unknown arguments as argv and
// its unknown key=value pairs as the environment; both pass through unchanged
// to the disk's init, which also reads /proc/cmdline itself as before.
//
// Before the hand-off it also gives the root a clean /run and drops the last
// boot's pid and lock files (platformboot_cleanroot.go).

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// platformBootABI is what `--platform-boot-abi` prints. The host only boots
// guests through an initramfs whose agent answers it: an agent without this
// file would start as PID 1 of an empty initramfs and never find the disk.
const platformBootABI = "1"

const (
	platformBootNewRoot   = "/newroot"
	platformBootAgentPath = "/usr/local/bin/invm-agent"
	platformBootRootWait  = 5 * time.Second
)

// maybeRunPlatformBoot takes over when this process is the initramfs init.
// A booted agent is never PID 1 with argv[0] "/init": pt-init runs it as
// /usr/local/bin/invm-agent from the root disk.
func maybeRunPlatformBoot() {
	if len(os.Args) == 2 && os.Args[1] == "--platform-boot-abi" {
		fmt.Println(platformBootABI)
		os.Exit(0)
	}
	if os.Getpid() != 1 || os.Args[0] != "/init" {
		return
	}
	runPlatformBoot()
}

func platformBootLog(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "pt-boot: "+format+"\n", a...)
}

// runPlatformBoot never returns: it execs the disk's init or, if the disk
// cannot be mounted at all, exits, which panics the kernel and (panic=-1)
// reboots into the host's boot watchdog like any other unbootable disk.
func runPlatformBoot() {
	_ = os.MkdirAll("/dev", 0o755)
	_ = os.MkdirAll("/proc", 0o555)
	if err := unix.Mount("devtmpfs", "/dev", "devtmpfs", 0, ""); err != nil && !errors.Is(err, unix.EBUSY) {
		platformBootLog("mount /dev: %v", err)
	}
	if err := unix.Mount("proc", "/proc", "proc", 0, ""); err != nil && !errors.Is(err, unix.EBUSY) {
		platformBootLog("mount /proc: %v", err)
	}
	cmdline, _ := os.ReadFile("/proc/cmdline")
	opts := parsePlatformBootCmdline(string(cmdline))

	if err := mountPlatformRoot(opts); err != nil {
		platformBootLog("%v", err)
		os.Exit(1)
	}
	if opts.readOnly {
		platformBootLog("root is read-only; keeping the disk's agent")
	} else if changed, err := installPlatformAgent("/init", filepath.Join(platformBootNewRoot, platformBootAgentPath)); err != nil {
		// The disk's own agent still boots; volumes and newer verbs may be missing.
		platformBootLog("install agent: %v; keeping the disk's agent", err)
	} else if changed {
		platformBootLog("installed agent %s", agentVersion)
	}
	// A clean /run and no stale pid files (platformboot_cleanroot.go). The
	// tmpfs is mounted under /newroot and moves to / with it.
	cr := prepareCleanRoot(cleanRootEnv{
		root:       platformBootNewRoot,
		bootID:     readBootID(platformBootIDPath),
		readOnly:   opts.readOnly,
		mountTmpfs: mountRunTmpfs,
		logf:       platformBootLog,
	})
	platformBootLog("clean root: %s, /run tmpfs %v, %d stale files removed", cr.Reason, cr.RunTmpfs, len(cr.Removed))

	_ = unix.Unmount("/proc", unix.MNT_DETACH)
	_ = unix.Unmount("/dev", unix.MNT_DETACH)
	freeInitramfs()

	if err := unix.Chdir(platformBootNewRoot); err != nil {
		platformBootLog("chdir: %v", err)
		os.Exit(1)
	}
	if err := unix.Mount(".", "/", "", unix.MS_MOVE, ""); err != nil {
		platformBootLog("move root: %v", err)
		os.Exit(1)
	}
	if err := unix.Chroot("."); err != nil {
		platformBootLog("chroot: %v", err)
		os.Exit(1)
	}
	_ = unix.Chdir("/")
	argv := append([]string{opts.init}, os.Args[1:]...)
	err := unix.Exec(opts.init, argv, os.Environ())
	platformBootLog("exec %s: %v", opts.init, err)
	os.Exit(1)
}

type platformBootOpts struct {
	root, fstype, init string
	readOnly           bool
}

func parsePlatformBootCmdline(cmdline string) platformBootOpts {
	o := platformBootOpts{root: "/dev/vda", fstype: "ext4", init: "/sbin/init"}
	for _, f := range strings.Fields(cmdline) {
		k, v, _ := strings.Cut(f, "=")
		switch k {
		case "root":
			o.root = v
		case "rootfstype":
			o.fstype = v
		case "init":
			o.init = v
		case "ro":
			o.readOnly = true
		case "rw":
			o.readOnly = false
		}
	}
	return o
}

func mountPlatformRoot(o platformBootOpts) error {
	// virtio-blk is built into the kernel, but its node can trail /init by a
	// few milliseconds.
	deadline := time.Now().Add(platformBootRootWait)
	for {
		if _, err := os.Stat(o.root); err == nil {
			break
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("root device %s did not appear", o.root)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := os.MkdirAll(platformBootNewRoot, 0o755); err != nil {
		return err
	}
	var flags uintptr
	if o.readOnly {
		flags |= unix.MS_RDONLY
	}
	if err := unix.Mount(o.root, platformBootNewRoot, o.fstype, flags, ""); err != nil {
		return fmt.Errorf("mount %s on %s: %w", o.root, platformBootNewRoot, err)
	}
	return nil
}

// installPlatformAgent puts src at dst unless dst already has the same bytes,
// so a disk that is current is not written at all (every write is a dirty
// block the next stop uploads). The copy is renamed into place after an fsync,
// so a crash leaves either agent whole, never half of one.
func installPlatformAgent(src, dst string) (bool, error) {
	want, err := os.ReadFile(src)
	if err != nil {
		return false, err
	}
	if have, err := os.ReadFile(dst); err == nil && bytes.Equal(have, want) {
		return false, nil
	}
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false, err
	}
	tmp := filepath.Join(dir, ".invm-agent.pt-boot")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return false, err
	}
	if _, err := io.Copy(f, bytes.NewReader(want)); err != nil {
		f.Close()
		os.Remove(tmp)
		return false, err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return false, err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return false, err
	}
	if err := os.Rename(tmp, dst); err != nil {
		os.Remove(tmp)
		return false, err
	}
	fsyncDir(dir)
	return true, nil
}

// freeInitramfs deletes the initramfs's files before the switch, as
// switch_root does: the initramfs is RAM the guest would otherwise keep for
// its whole life. It stays on the initramfs and never enters the new root.
func freeInitramfs() {
	var rootSt unix.Stat_t
	if err := unix.Lstat("/", &rootSt); err != nil {
		return
	}
	var walk func(dir string)
	walk = func(dir string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			p := filepath.Join(dir, e.Name())
			if p == platformBootNewRoot {
				continue
			}
			var st unix.Stat_t
			if unix.Lstat(p, &st) != nil || st.Dev != rootSt.Dev {
				continue
			}
			if e.IsDir() {
				walk(p)
				_ = unix.Rmdir(p)
			} else {
				_ = unix.Unlink(p)
			}
		}
	}
	walk("/")
}
