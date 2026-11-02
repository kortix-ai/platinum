package main

// The guest file verbs, served on this host for a node replica
// (docs/internal/volume-node-share-plan.md, P2).
//
// A drive sync and a change-log apply write into a mount through the
// in-VM agent's file verbs (volGuestFS.call: exec, stat_file, delete_path,
// mkdir, write_file, replace_file, stage_files). A node replica has no VM: its
// filesystem is mounted by this host's kernel. For a replica's owner id
// (vold.ReplicaOwner) volGuestFS.call answers the same verbs here, against
// the replica's mountpoint, so every planner, guard and script of the sync and
// the log runs unchanged.
//
// The replica holds tenant files, and its tree changes under the host while
// it works (the node's sandboxes write it through nodefs), so nothing here
// may follow a tenant's symlink out of it:
//
//   - The native verbs resolve every path beneath the mountpoint
//     (openat2 RESOLVE_BENEATH; RESOLVE_NO_SYMLINKS for the folders of a
//     write, as the guest agent does with req.Root), and refuse a path not
//     under it.
//   - exec runs its command in a jail (volJailChild): a private mount
//     namespace whose root is a read-only tmpfs holding read-only binds of
//     the host's /usr (and /bin, /lib... or their symlinks), a /dev with a
//     private null device, and the replica bound at its own path (nosuid,
//     nodev, noexec). A symlink in the volume resolves inside that root:
//     at most into the read-only system files, never into the host's data,
//     another volume or a device. The host's other mounts are detached from
//     the namespace before the command starts.
//
// After a verb changes paths, the node's sandboxes that cache them are told
// (nodefs Hub.Changed through volShareInvalidate).

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/procspawn"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
	"golang.org/x/sys/unix"
)

// volJailSubcommand runs one command in a replica's jail (main.go).
const volJailSubcommand = "__vol-jail"

// volJailMarker starts the jail's own failure on stderr (exit 125).
const volJailMarker = "pt-vol-jail:"

// volJailDir is the empty host directory a jail mounts its root over, inside
// its own mount namespace (the host never sees anything mounted there).
func volJailDir() string { return filepath.Join(dataRoot, "vol-jail") }

// volLocalChanged is told the volume-relative paths a verb changed under a
// replica's mountpoint (volShareInvalidate; a variable for tests).
var volLocalChanged = func(root string, rels []string) { volShareInvalidate(root, rels) }

// volLocalExecOut bounds what one exec's stdout or stderr keeps.
const volLocalExecOut = 16 << 20

// volLocalCall is volGuestFS.call for a replica: the verb runs here, on the
// filesystem mounted at root.
func volLocalCall(ctx context.Context, root string, r volGuestFileReq, body func(io.Writer) error, timeout time.Duration) (volGuestFileResp, error) {
	root = filepath.Clean(root)
	if !filepath.IsAbs(root) || root == "/" {
		return volGuestFileResp{}, fmt.Errorf("replica verb %s: bad root %q", r.Op, root)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	switch r.Op {
	case "exec":
		out, err := volLocalExec(ctx, root, r.Cmd, r.TimeoutMs)
		if err == nil && (len(r.Cmd) < 3 || r.Cmd[2] != volStatAllScript) {
			volLocalChanged(root, volLocalArgPaths(root, r.Cmd))
		}
		return out, err
	case "stat_file":
		return volLocalStat(root, r.Path), nil
	case "delete_path":
		out := volLocalDelete(root, r.Path)
		if out.OK {
			volLocalChanged(root, volLocalArgPaths(root, []string{r.Path}))
		}
		return out, nil
	case "mkdir":
		out := volLocalMkdir(root, r.Path, r.Mode)
		if out.OK {
			volLocalChanged(root, volLocalArgPaths(root, []string{r.Path}))
		}
		return out, nil
	case "write_file", "replace_file", "stage_files":
		return volLocalWithBody(root, r, body)
	}
	return volGuestFileResp{OK: false, Error: "unknown op: " + r.Op}, nil
}

// volLocalArgPaths are the arguments that name a path under root, as
// volume-relative paths, temp files left out.
func volLocalArgPaths(root string, args []string) []string {
	var out []string
	for _, a := range args {
		if !strings.HasPrefix(a, root+"/") {
			continue
		}
		rel := strings.TrimPrefix(filepath.Clean(a), root+"/")
		if rel == "" || rel == "." || strings.HasPrefix(rel, "../") || volimg.IsTransient(rel) || strings.HasPrefix(path.Base(rel), ".pt-repl.") {
			continue
		}
		out = append(out, rel)
	}
	return out
}

// ---- exec, in the jail ----

func volLocalExec(ctx context.Context, root string, argv []string, timeoutMs int) (volGuestFileResp, error) {
	if len(argv) == 0 {
		return volGuestFileResp{OK: false, Error: "empty cmd"}, nil
	}
	if timeoutMs <= 0 {
		timeoutMs = 30_000
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	if err := os.MkdirAll(volJailDir(), 0o700); err != nil {
		return volGuestFileResp{}, err
	}
	args := append([]string{volJailSubcommand, volJailDir(), root, "--"}, argv...)
	cmd := exec.CommandContext(ctx, "/proc/self/exe", args...)
	cmd.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C"}
	cmd.Dir = "/"
	// Its own mount namespace (Unshareflags: the Go runtime makes "/" private
	// in it), and its own PID, network, IPC and UTS namespaces: a command in the
	// jail can see or signal no host process and reach no network.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Unshareflags: syscall.CLONE_NEWNS,
		Cloneflags:   syscall.CLONE_NEWPID | syscall.CLONE_NEWNET | syscall.CLONE_NEWIPC | syscall.CLONE_NEWUTS,
		Pdeathsig:    syscall.SIGKILL, Setpgid: true,
	}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	var stdout, stderr capWriter
	stdout.max, stderr.max = volLocalExecOut, volLocalExecOut
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	// Forked from the spawn thread: Pdeathsig would kill the jail when the
	// thread that forked it exits, not when the agent does.
	err := procspawn.Start(ctx, cmd)
	if err == nil {
		err = cmd.Wait()
	}
	out := volGuestFileResp{OK: true, Stdout: stdout.String(), Stderr: stderr.String()}
	var ee *exec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &ee):
		out.ExitCode = ee.ExitCode()
		if ctx.Err() != nil {
			return volGuestFileResp{OK: false, Error: "timeout", ExitCode: -1, Stdout: out.Stdout, Stderr: out.Stderr}, nil
		}
		if out.ExitCode == 125 && strings.HasPrefix(out.Stderr, volJailMarker) {
			return volGuestFileResp{}, fmt.Errorf("replica exec jail: %s", strings.TrimSpace(strings.TrimPrefix(out.Stderr, volJailMarker)))
		}
		if out.ExitCode == 127 && strings.HasPrefix(out.Stderr, volJailMarker) {
			return volGuestFileResp{OK: false, Error: strings.TrimSpace(strings.TrimPrefix(out.Stderr, volJailMarker)), ExitCode: 127}, nil
		}
	default:
		return volGuestFileResp{}, fmt.Errorf("replica exec: %w", err)
	}
	return out, nil
}

// capWriter keeps the first max bytes written to it.
type capWriter struct {
	buf bytes.Buffer
	max int
}

func (w *capWriter) Write(p []byte) (int, error) {
	if room := w.max - w.buf.Len(); room > 0 {
		w.buf.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}

func (w *capWriter) String() string { return w.buf.String() }

// runVolJailChild is this binary run as `__vol-jail <jail> <root> -- argv...`
// by volLocalExec, already in a mount namespace of its own (CLONE_NEWNS, with
// "/" made private by the Go runtime). It builds the jail and execs argv in it.
func runVolJailChild() {
	a := os.Args
	if len(a) < 6 || a[4] != "--" {
		fmt.Fprintf(os.Stderr, "%s usage: %s <jail> <root> -- cmd...\n", volJailMarker, volJailSubcommand)
		os.Exit(125)
	}
	if err := volJailEnter(a[2], a[3]); err != nil {
		fmt.Fprintf(os.Stderr, "%s %v\n", volJailMarker, err)
		os.Exit(125)
	}
	argv := a[5:]
	bin := argv[0]
	if !strings.Contains(bin, "/") {
		p, err := exec.LookPath(bin)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%s %s: not found\n", volJailMarker, bin)
			os.Exit(127)
		}
		bin = p
	}
	if err := volJailDropPrivs(); err != nil {
		fmt.Fprintf(os.Stderr, "%s %v\n", volJailMarker, err)
		os.Exit(125)
	}
	err := syscall.Exec(bin, argv, os.Environ())
	fmt.Fprintf(os.Stderr, "%s exec %s: %v\n", volJailMarker, bin, err)
	os.Exit(127)
}

// volJailKeepCaps are the only capabilities a jailed command keeps: what a
// sync needs to write tenant files as their owners (chown, override file
// modes and directory search, act as the owner, keep setgid bits). No mount,
// mknod, ptrace, module, raw I/O, network or namespace capability survives.
var volJailKeepCaps = []uintptr{unix.CAP_CHOWN, unix.CAP_DAC_OVERRIDE, unix.CAP_DAC_READ_SEARCH, unix.CAP_FOWNER, unix.CAP_FSETID}

// volJailDropPrivs runs last before the exec, once the jail is built:
// no_new_privs (no setuid or file-capability gain across exec), then every
// capability outside volJailKeepCaps leaves the bounding set and the
// effective, permitted and inheritable sets, so the exec'd root process holds
// exactly those.
func volJailDropPrivs() error { return jailDropPrivs(volJailKeepCaps) }

// jailDropPrivs is volJailDropPrivs for any keep list (guestfs_jail.go keeps
// none). Per-thread state: the caller execs from the same OS thread.
func jailDropPrivs(keepCaps []uintptr) error {
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("no_new_privs: %w", err)
	}
	keep := map[uintptr]bool{}
	var mask [2]uint32
	for _, c := range keepCaps {
		keep[c] = true
		mask[c/32] |= 1 << (c % 32)
	}
	for c := uintptr(0); c <= 63; c++ {
		if keep[c] {
			continue
		}
		if err := unix.Prctl(unix.PR_CAPBSET_DROP, c, 0, 0, 0); err != nil && err != unix.EINVAL {
			return fmt.Errorf("drop capability %d: %w", c, err)
		}
	}
	hdr := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	data := [2]unix.CapUserData{{Effective: mask[0], Permitted: mask[0], Inheritable: mask[0]}, {Effective: mask[1], Permitted: mask[1], Inheritable: mask[1]}}
	if err := unix.Capset(&hdr, &data[0]); err != nil {
		return fmt.Errorf("capset: %w", err)
	}
	return nil
}

// volJailSystemDirs are bound (or, where the host has a symlink, linked) into
// a jail read-only: what sh and coreutils need.
var volJailSystemDirs = []string{"usr", "bin", "sbin", "lib", "lib32", "lib64", "libx32"}

// volJailEnter turns this process's (private) mount namespace into the jail
// and makes it the root.
func volJailEnter(jail, root string) error {
	root = filepath.Clean(root)
	if !filepath.IsAbs(root) || root == "/" || !filepath.IsAbs(jail) {
		return fmt.Errorf("bad jail %q or root %q", jail, root)
	}
	if st, err := os.Lstat(root); err != nil || !st.IsDir() {
		return fmt.Errorf("root %s: not a directory (%v)", root, err)
	}
	if err := unix.Mount("tmpfs", jail, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, "size=1m,mode=0755"); err != nil {
		return fmt.Errorf("tmpfs on %s: %w", jail, err)
	}
	bindRO := func(src, dst string) error {
		if err := unix.Mount(src, dst, "", unix.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s: %w", src, err)
		}
		return unix.Mount("", dst, "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV, "")
	}
	for _, d := range volJailSystemDirs {
		src, dst := "/"+d, filepath.Join(jail, d)
		st, err := os.Lstat(src)
		switch {
		case err != nil:
			continue
		case st.Mode()&os.ModeSymlink != 0:
			t, err := os.Readlink(src)
			if err != nil {
				return err
			}
			if err := os.Symlink(t, dst); err != nil {
				return err
			}
		case st.IsDir():
			if err := os.Mkdir(dst, 0o755); err != nil {
				return err
			}
			if err := bindRO(src, dst); err != nil {
				return err
			}
		}
	}
	dev := filepath.Join(jail, "dev")
	if err := os.Mkdir(dev, 0o755); err != nil {
		return err
	}
	if err := unix.Mount("tmpfs", dev, "tmpfs", unix.MS_NOSUID|unix.MS_NOEXEC, "size=64k,mode=0755"); err != nil {
		return fmt.Errorf("tmpfs on %s: %w", dev, err)
	}
	if err := unix.Mknod(filepath.Join(dev, "null"), unix.S_IFCHR|0o666, int(unix.Mkdev(1, 3))); err != nil {
		return fmt.Errorf("mknod null: %w", err)
	}
	_ = os.Chmod(filepath.Join(dev, "null"), 0o666)
	in := filepath.Join(jail, root)
	if err := os.MkdirAll(in, 0o755); err != nil {
		return err
	}
	if err := unix.Mount(root, in, "", unix.MS_BIND, ""); err != nil {
		return fmt.Errorf("bind %s: %w", root, err)
	}
	if err := unix.Mount("", in, "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, ""); err != nil {
		return fmt.Errorf("remount %s: %w", root, err)
	}
	old := filepath.Join(jail, ".old")
	if err := os.Mkdir(old, 0o700); err != nil {
		return err
	}
	if err := unix.PivotRoot(jail, old); err != nil {
		return fmt.Errorf("pivot_root: %w", err)
	}
	if err := unix.Chdir("/"); err != nil {
		return err
	}
	// Every host mount leaves the namespace here: nothing the command does
	// can reach one, and none stays pinned by it.
	if err := unix.Unmount("/.old", unix.MNT_DETACH); err != nil {
		return fmt.Errorf("detach the host's mounts: %w", err)
	}
	_ = os.Remove("/.old")
	if err := unix.Mount("", "/", "", unix.MS_REMOUNT|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV, ""); err != nil {
		return fmt.Errorf("remount / read-only: %w", err)
	}
	return nil
}

// ---- native verbs, beneath the root ----

// volLocalRel is p (absolute, clean) relative to root ("" root itself).
func volLocalRel(root, p string) (string, error) {
	if p == "" || !filepath.IsAbs(p) || filepath.Clean(p) != p {
		return "", fmt.Errorf("bad path %q", p)
	}
	if p == root {
		return "", nil
	}
	if !strings.HasPrefix(p, root+"/") {
		return "", fmt.Errorf("path %q is not under %q", p, root)
	}
	return p[len(root)+1:], nil
}

// volLocalOpenDir opens dir (root or under it) as an O_PATH directory fd
// without following a symlink anywhere below root. mk creates missing
// folders (0755), one component at a time, each relative to the last.
func volLocalOpenDir(root, dir string, mk bool) (int, error) {
	rel, err := volLocalRel(root, dir)
	if err != nil {
		return -1, err
	}
	const dflags = unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC
	rfd, err := unix.Open(root, dflags, 0)
	if err != nil {
		return -1, &os.PathError{Op: "open", Path: root, Err: err}
	}
	if rel == "" {
		return rfd, nil
	}
	fd, err := unix.Openat2(rfd, rel, &unix.OpenHow{Flags: dflags,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_XDEV})
	if err == nil {
		unix.Close(rfd)
		return fd, nil
	}
	if !mk || !errors.Is(err, unix.ENOENT) {
		unix.Close(rfd)
		return -1, &os.PathError{Op: "resolve", Path: dir, Err: err}
	}
	fd = rfd
	for _, c := range strings.Split(rel, "/") {
		nfd, err := unix.Openat(fd, c, dflags|unix.O_NOFOLLOW, 0)
		if errors.Is(err, unix.ENOENT) {
			if err = unix.Mkdirat(fd, c, 0o755); err == nil || errors.Is(err, unix.EEXIST) {
				nfd, err = unix.Openat(fd, c, dflags|unix.O_NOFOLLOW, 0)
			}
		}
		unix.Close(fd)
		if err != nil {
			return -1, &os.PathError{Op: "resolve", Path: dir, Err: err}
		}
		fd = nfd
	}
	return fd, nil
}

func volLocalFail(err error) volGuestFileResp { return volGuestFileResp{OK: false, Error: err.Error()} }

// volLocalStat stats p, following a symlink only while it stays beneath root.
func volLocalStat(root, p string) volGuestFileResp {
	rel, err := volLocalRel(root, p)
	if err != nil {
		return volLocalFail(err)
	}
	rfd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return volLocalFail(&os.PathError{Op: "stat", Path: p, Err: err})
	}
	defer unix.Close(rfd)
	fd := rfd
	if rel != "" {
		fd, err = unix.Openat2(rfd, rel, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC,
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_XDEV})
		if err != nil {
			return volLocalFail(&os.PathError{Op: "stat", Path: p, Err: err})
		}
		defer unix.Close(fd)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return volLocalFail(&os.PathError{Op: "stat", Path: p, Err: err})
	}
	return volGuestFileResp{OK: true, Size: st.Size, IsDir: st.Mode&unix.S_IFMT == unix.S_IFDIR,
		Mtime: time.Unix(st.Mtim.Sec, st.Mtim.Nsec).UnixMilli()}
}

// volLocalDelete removes the file, link or empty folder at p.
func volLocalDelete(root, p string) volGuestFileResp {
	if p == root {
		return volLocalFail(fmt.Errorf("refusing to remove the root"))
	}
	if _, err := volLocalRel(root, p); err != nil {
		return volLocalFail(err)
	}
	fd, err := volLocalOpenDir(root, filepath.Dir(p), false)
	if err != nil {
		return volLocalFail(err)
	}
	defer unix.Close(fd)
	err = unix.Unlinkat(fd, filepath.Base(p), 0)
	if errors.Is(err, unix.EISDIR) || errors.Is(err, unix.EPERM) {
		err = unix.Unlinkat(fd, filepath.Base(p), unix.AT_REMOVEDIR)
	}
	if err != nil {
		return volLocalFail(&os.PathError{Op: "remove", Path: p, Err: err})
	}
	return volGuestFileResp{OK: true}
}

// volLocalMkdir makes the folder p and any missing parents; one already
// there is fine.
func volLocalMkdir(root, p string, mode uint32) volGuestFileResp {
	if p == root {
		return volGuestFileResp{OK: true}
	}
	if _, err := volLocalRel(root, p); err != nil {
		return volLocalFail(err)
	}
	if mode == 0 {
		mode = 0o755
	}
	fd, err := volLocalOpenDir(root, filepath.Dir(p), true)
	if err != nil {
		return volLocalFail(err)
	}
	defer unix.Close(fd)
	base := filepath.Base(p)
	if err := unix.Mkdirat(fd, base, mode&0o7777); err != nil {
		var st unix.Stat_t
		if !errors.Is(err, unix.EEXIST) || unix.Fstatat(fd, base, &st, unix.AT_SYMLINK_NOFOLLOW) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR {
			return volLocalFail(&os.PathError{Op: "mkdir", Path: p, Err: err})
		}
		return volGuestFileResp{OK: true}
	}
	// mkdirat is narrowed by this process's umask; the guest agent's chmod
	// follows in the caller (volGuestFS.chown) where head's mode needs it.
	return volGuestFileResp{OK: true}
}

// volLocalWithBody runs write_file, replace_file and stage_files: the
// caller's body streams into the verb through a pipe, as it would over the
// guest's connection. A body that fails is the call's error, and a verb that
// stops reading early unblocks it.
func volLocalWithBody(root string, r volGuestFileReq, body func(io.Writer) error) (volGuestFileResp, error) {
	pr, pw := io.Pipe()
	bodyErr := make(chan error, 1)
	go func() {
		var err error
		if body != nil {
			cw := &countWriter{w: pw}
			err = body(cw)
			if err == nil && cw.n != r.Size {
				err = fmt.Errorf("%s %s: sent %d of %d bytes", r.Op, r.Path, cw.n, r.Size)
			}
		}
		pw.CloseWithError(err)
		bodyErr <- err
	}()
	var out volGuestFileResp
	var connErr error
	switch r.Op {
	case "write_file":
		out, connErr = volLocalWrite(root, r, pr, false)
	case "replace_file":
		out, connErr = volLocalWrite(root, r, pr, true)
	case "stage_files":
		out, connErr = volLocalStage(root, r, pr)
	}
	pr.CloseWithError(errors.New("replica verb done"))
	if err := <-bodyErr; err != nil && connErr != nil {
		return volGuestFileResp{}, err
	}
	if connErr != nil {
		return volGuestFileResp{}, connErr
	}
	if out.OK && r.Op != "stage_files" {
		volLocalChanged(root, volLocalArgPaths(root, []string{r.Path}))
	}
	return out, nil
}

// volLocalWrite is write_file (in place) or replace_file (a temp file beside
// p, fsynced, renamed over it). The folders are made as needed and never
// followed through a symlink. connErr: the body broke off.
func volLocalWrite(root string, r volGuestFileReq, body io.Reader, replace bool) (_ volGuestFileResp, connErr error) {
	if r.Size < 0 {
		return volGuestFileResp{OK: false, Error: "negative size"}, nil
	}
	if _, err := volLocalRel(root, r.Path); err != nil || r.Path == root {
		return volLocalFail(fmt.Errorf("bad path %q under %q", r.Path, root)), nil
	}
	mode := r.Mode & 0o7777
	if mode == 0 {
		mode = 0o644
	}
	fd, err := volLocalOpenDir(root, filepath.Dir(r.Path), true)
	if err != nil {
		return volLocalFail(err), nil
	}
	defer unix.Close(fd)
	base := filepath.Base(r.Path)
	name, flags := base, unix.O_CREAT|unix.O_TRUNC|unix.O_WRONLY
	if replace {
		var st unix.Stat_t
		if unix.Fstatat(fd, base, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFDIR {
			return volLocalFail(&os.PathError{Op: "replace_file", Path: r.Path, Err: syscall.EISDIR}), nil
		}
		var b [8]byte
		_, _ = rand.Read(b[:])
		name, flags = ".pt-repl.local."+hex.EncodeToString(b[:])+".tmp", unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY
	}
	nfd, err := unix.Openat(fd, name, flags|unix.O_NOFOLLOW|unix.O_CLOEXEC, mode)
	if err != nil {
		return volLocalFail(&os.PathError{Op: "open", Path: r.Path, Err: err}), nil
	}
	f := os.NewFile(uintptr(nfd), name)
	drop := func() {
		f.Close()
		if replace {
			_ = unix.Unlinkat(fd, name, 0)
		}
	}
	if r.Size > 0 {
		if _, err := io.CopyN(f, body, r.Size); err != nil {
			drop()
			return volGuestFileResp{}, err
		}
	}
	if replace {
		if err := f.Sync(); err != nil {
			drop()
			return volLocalFail(err), nil
		}
	}
	if err := f.Close(); err != nil {
		if replace {
			_ = unix.Unlinkat(fd, name, 0)
		}
		return volLocalFail(err), nil
	}
	if replace {
		if err := unix.Renameat(fd, name, fd, base); err != nil {
			_ = unix.Unlinkat(fd, name, 0)
			return volLocalFail(&os.LinkError{Op: "rename", Old: name, New: r.Path, Err: err}), nil
		}
	}
	return volGuestFileResp{OK: true, Size: r.Size}, nil
}

// volLocalStage is stage_files: each temp copy created (it must not exist),
// filled from the body, given its owner, mode and mtime, and fsynced. One
// answer per file, "" staged; a file that fails has its bytes drained so the
// rest stay framed. connErr: the body broke off (every copy is removed).
func volLocalStage(root string, r volGuestFileReq, body io.Reader) (_ volGuestFileResp, connErr error) {
	if len(r.Files) == 0 || len(r.Files) > 1024 {
		return volGuestFileResp{OK: false, Error: "1 to 1024 files"}, nil
	}
	for _, sf := range r.Files {
		b := filepath.Base(sf.Path)
		if _, err := volLocalRel(root, sf.Path); err != nil || !strings.HasPrefix(b, ".pt-repl.") || !strings.HasSuffix(b, ".tmp") || sf.Size < 0 {
			return volGuestFileResp{OK: false, Error: fmt.Sprintf("bad temp path %q", sf.Path)}, nil
		}
	}
	type staged struct {
		dir  int
		name string
	}
	results := make([]string, len(r.Files))
	var done []staged
	abort := func() {
		for _, s := range done {
			_ = unix.Unlinkat(s.dir, s.name, 0)
			unix.Close(s.dir)
		}
	}
	buf := make([]byte, 64<<10)
	zero := make([]byte, 4096)
	for i, sf := range r.Files {
		f, dir, err := volLocalStageOpen(root, sf.Path)
		if err != nil {
			results[i] = err.Error()
			if _, err := io.CopyN(io.Discard, body, sf.Size); err != nil {
				abort()
				return volGuestFileResp{}, err
			}
			continue
		}
		name := filepath.Base(sf.Path)
		werr, cerr := volLocalStageCopy(f, body, sf, buf, zero)
		if cerr != nil {
			f.Close()
			_ = unix.Unlinkat(dir, name, 0)
			unix.Close(dir)
			abort()
			return volGuestFileResp{}, cerr
		}
		if werr == nil {
			werr = volLocalStageFinish(f, dir, name, sf)
		} else {
			f.Close()
		}
		if werr != nil {
			_ = unix.Unlinkat(dir, name, 0)
			unix.Close(dir)
			results[i] = werr.Error()
			continue
		}
		done = append(done, staged{dir: dir, name: name})
	}
	for _, s := range done {
		unix.Close(s.dir)
	}
	return volGuestFileResp{OK: true, Results: results}, nil
}

func volLocalStageOpen(root, p string) (*os.File, int, error) {
	dir, err := volLocalOpenDir(root, filepath.Dir(p), false)
	if err != nil {
		return nil, -1, err
	}
	fd, err := unix.Openat(dir, filepath.Base(p), unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		unix.Close(dir)
		return nil, -1, &os.PathError{Op: "open", Path: p, Err: err}
	}
	return os.NewFile(uintptr(fd), p), dir, nil
}

// volLocalStageCopy copies sf.Size bytes of body into f, leaving whole
// all-zero 4 KiB blocks as holes when sf.Sparse.
func volLocalStageCopy(f *os.File, body io.Reader, sf volStageFileReq, buf, zero []byte) (werr, connErr error) {
	left, off := sf.Size, int64(0)
	for left > 0 {
		n := int64(len(buf))
		if left < n {
			n = left
		}
		if _, err := io.ReadFull(body, buf[:n]); err != nil {
			return nil, err
		}
		left -= n
		if werr == nil {
			p := buf[:n]
			if !sf.Sparse {
				_, werr = f.WriteAt(p, off)
			} else {
				for i := 0; i < len(p) && werr == nil; i += len(zero) {
					end := min(i+len(zero), len(p))
					if end-i == len(zero) && bytes.Equal(p[i:end], zero) {
						continue
					}
					_, werr = f.WriteAt(p[i:end], off+int64(i))
				}
			}
		}
		off += n
	}
	if werr == nil && sf.Sparse {
		werr = f.Truncate(sf.Size)
	}
	return werr, nil
}

// volLocalStageFinish: owner, then mode (a chown clears setuid and setgid),
// fsync, close, then the mtime, set on the name in its folder (never
// followed).
func volLocalStageFinish(f *os.File, dir int, name string, sf volStageFileReq) error {
	fd := int(f.Fd())
	mode := sf.Mode & 0o7777
	if mode == 0 {
		mode = 0o644
	}
	err := func() error {
		if sf.Own {
			if err := unix.Fchown(fd, sf.UID, sf.GID); err != nil {
				return err
			}
		}
		if err := unix.Fchmod(fd, mode); err != nil {
			return err
		}
		return f.Sync()
	}()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if sf.MtimeNs != 0 {
		ts := []unix.Timespec{{Sec: 0, Nsec: unix.UTIME_OMIT}, unix.NsecToTimespec(sf.MtimeNs)}
		return unix.UtimesNanoAt(dir, name, ts, unix.AT_SYMLINK_NOFOLLOW)
	}
	return nil
}

// ---- replica owners in the guest paths ----

// volReplicaGates: replica id -> the gate its applies run under.
var (
	volReplicaGatesMu sync.Mutex
	volReplicaGates   = map[string]*volReplicaGate{}
)

// volReplicaGate keeps a replica's applies (volume.logapply, volume.sync)
// and its close apart: a close first stops and waits out every apply, so no
// jail holds the replica's filesystem while the daemon unmounts it, and no
// apply starts on a replica that is closing.
type volReplicaGate struct {
	mu      sync.Mutex
	closing bool
	n       int
	cancels map[int]context.CancelFunc
	next    int
	idle    chan struct{} // closed when n drops to 0 while closing
}

func volReplicaGateOf(id string) *volReplicaGate {
	volReplicaGatesMu.Lock()
	defer volReplicaGatesMu.Unlock()
	g := volReplicaGates[id]
	if g == nil {
		g = &volReplicaGate{cancels: map[int]context.CancelFunc{}}
		volReplicaGates[id] = g
	}
	return g
}

// enter starts an apply on the replica: ctx is cancelled when a close comes.
// ok is false while the replica is closing.
func (g *volReplicaGate) enter(ctx context.Context) (context.Context, func(), bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closing {
		return ctx, func() {}, false
	}
	ctx, cancel := context.WithCancel(ctx)
	k := g.next
	g.next++
	g.n++
	g.cancels[k] = cancel
	return ctx, func() {
		cancel()
		g.mu.Lock()
		defer g.mu.Unlock()
		delete(g.cancels, k)
		g.n--
		if g.n == 0 && g.idle != nil {
			close(g.idle)
			g.idle = nil
		}
	}, true
}

// drain stops the replica's applies and waits up to wait for them to end.
// The returned func lets applies in again (after the close).
func (g *volReplicaGate) drain(wait time.Duration) func() {
	g.mu.Lock()
	g.closing = true
	for _, c := range g.cancels {
		c()
	}
	var idle chan struct{}
	if g.n > 0 {
		if g.idle == nil {
			g.idle = make(chan struct{})
		}
		idle = g.idle
	}
	g.mu.Unlock()
	if idle != nil {
		select {
		case <-idle:
		case <-time.After(wait):
		}
	}
	return func() {
		g.mu.Lock()
		g.closing = false
		g.mu.Unlock()
	}
}

// volReplicaIDOf is the replica id of a replica owner id, "" for a sandbox.
func volReplicaIDOf(owner string) string {
	if !vold.IsReplicaOwner(owner) {
		return ""
	}
	return strings.TrimPrefix(owner, vold.ReplicaOwnerPrefix)
}
