package main

// e2fsprogs over a guest's filesystem runs in a jail (security review H2).
//
// A guest is root in its VM and its rootfs is a plain file on this host, so
// every byte of that ext4 is the guest's to write, metadata included. The host
// then parses it with e2fsprogs, as root:
//
//   - the backup integrity gate: e2fsck -fy on a clone of the live rootfs,
//     every backup (repairBackupRootfs, template_patch.go);
//   - the restore gate: e2fsck -fy on an image back from S3 (fsckExt4);
//   - the cold-boot repair: e2fsck -fy on the kept rootfs (rootfs_repair.go),
//     which a tenant reaches with stop -> start;
//   - every cold boot of a kept or restored rootfs (cloneRootfs): resize2fs
//     and e2fsck when it grows, e2fsck -E journal_only and tune2fs for the
//     journal (rootfs_journal.go), debugfs for /etc/pt-env and the egress CA.
//
// The template-side runs (template.patch, template_journal.go,
// template_pregrow.go) parse images this host built with mkfs.ext4 -d, not a
// guest; they share the same helpers and so the same jail, as does the seed
// image of a root volume (volImageTool, for internal/volgw MkRootfs). Out of
// this jail's class: the volume helper pt-volfs (already nobody + seccomp + no
// env, volimg/volfs.go).
//
// Until this file, that e2fsprogs ran with everything the agent holds: root
// with every capability, the host's filesystem and network, every host
// process, and the agent's environment, credentials included
// (guestfs_confine_linux_test.go measures each). A parser bug reached by a
// crafted image was a host compromise.
//
// THE JAIL has nothing writable but the image:
//
//   - its own mount, PID, network, IPC and UTS namespaces;
//   - a read-only tmpfs root holding read-only binds of /usr (and /bin, /lib,
//     ... or their symlinks), the few /etc files e2fsprogs and the loader read,
//     and a read-only /dev of null, zero and urandom; no /proc, no /sys, no
//     /run, so no D-Bus or systemd socket (a socket on a read-only mount still
//     accepts a connect);
//   - the image bound at its own path, read-write (read-only for a tool that
//     only reads it), plus exactly the extra files a debugfs script names;
//   - every host mount detached; no_new_privs; an empty capability bounding
//     set and no capabilities; an environment of PATH, LC_ALL=C and
//     EXT2FS_NO_MTAB_OK=1 only.
//
// EXT2FS_NO_MTAB_OK: with no /proc/mounts, libext2fs's "is it mounted?" check
// would fail instead of answering. The answer it gives without the variable is
// "not mounted" for every image here — they are virtio-blk backing files, never
// mounted by this host — so the variable changes nothing but the failure.
//
// EXIT STATUS IS THE TOOL'S, EXACTLY. The jail is this binary re-run as
// `__guestfs-jail <spec>`; once the jail is built it execve()s the tool in its
// own place, so the process the agent waits on IS the tool and its exit status
// (e2fsck's 0/1/2/4/8/16 bitmask, a signal death) arrives unchanged. Its own
// failures cannot be confused with one: they are written to a status pipe
// (fd 3, close-on-exec) that a successful execve closes unwritten, and only a
// non-empty status pipe (or a failed spawn) is a jail failure.
//
// WHEN THE JAIL CANNOT BE BUILT, the root tool does not run. Backups, restores
// and cold boots must report that setup failure instead of parsing guest bytes
// with the agent's filesystem, credentials and privileges. Failures still log
// and page at most once per 10 minutes per host.
//
// PT_GUESTFS_JAIL=off remains an explicit, unsafe operator override; it is
// never selected automatically after a failed jailed launch. Non-root agents
// retain their existing direct execution path.
//
// Measured on a Dev host (Ubuntu 24.04, 6.8, e2fsprogs 1.47.0): see the PR.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// guestFSJailSubcommand runs one e2fsprogs command in its jail (main.go).
const guestFSJailSubcommand = "__guestfs-jail"

// guestFSJailExit is the jail's own exit status (it is never read: the status
// pipe, not the code, says the jail failed).
const guestFSJailExit = 125

// guestFSTool is one e2fsprogs run over an ext4 image.
type guestFSTool struct {
	Image    string   // the image; absolute, and named verbatim in Argv
	ReadOnly bool     // the tool only reads Image (e2fsck -n, debugfs without -w)
	Reads    []string // other host files it reads (debugfs `write <src>`)
	Writes   []string // other host files it writes (debugfs `dump`); created empty first
	Argv     []string // program and arguments, as exec.Command would take them
	Env      []string // added to the environment
	Stdin    []byte   // nil: none
	// Timeout kills the tool (the whole jail: its PID namespace dies with its
	// init) once it has run this long; 0 never does.
	Timeout time.Duration
	// Ctx, when set, kills it the same way when it ends.
	Ctx context.Context
	// Lines, when set, sees every line of the output as it streams past,
	// including the middle that the returned output leaves out
	// (guestFSOutput). line is only valid during the call; cut means it ran
	// past guestFSLineMax and line holds its first guestFSLineMax bytes.
	Lines func(line []byte, cut bool)
}

// guestFSOutputKeep is how much of a tool's combined output is returned from
// each end; the middle of a longer output is replaced by a count of what was
// left out. The output is the guest's to make as long as it likes: e2fsck -fy
// prints a line or more per thing it corrects in an image the guest wrote, and
// all of it used to be held in the agent's memory.
const guestFSOutputKeep = 64 << 10

// guestFSLineMax bounds one line handed to a tool's Lines hook.
const guestFSLineMax = 1 << 20

// guestFSOutput is the bounded capture of a tool's stdout and stderr (one
// writer for both, as CombinedOutput does).
type guestFSOutput struct {
	head, tail []byte
	total      int64
	lines      func(line []byte, cut bool)
	line       []byte
	cut        bool
}

func newGuestFSOutput(lines func([]byte, bool)) *guestFSOutput {
	return &guestFSOutput{lines: lines}
}

func (o *guestFSOutput) Write(p []byte) (int, error) {
	n := len(p)
	o.total += int64(n)
	if o.lines != nil {
		o.feed(p)
	}
	if room := guestFSOutputKeep - len(o.head); room > 0 {
		if room > len(p) {
			room = len(p)
		}
		o.head = append(o.head, p[:room]...)
		p = p[room:]
	}
	switch {
	case len(p) >= guestFSOutputKeep:
		o.tail = append(o.tail[:0], p[len(p)-guestFSOutputKeep:]...)
	case len(p) > 0:
		o.tail = append(o.tail, p...)
		if len(o.tail) > 2*guestFSOutputKeep {
			o.tail = append(o.tail[:0], o.tail[len(o.tail)-guestFSOutputKeep:]...)
		}
	}
	return n, nil
}

// feed splits p into lines for the Lines hook, exactly where
// strings.Split(output, "\n") would.
func (o *guestFSOutput) feed(p []byte) {
	for len(p) > 0 {
		i := bytes.IndexByte(p, '\n')
		chunk := p
		if i >= 0 {
			chunk = p[:i]
		}
		if room := guestFSLineMax - len(o.line); room < len(chunk) {
			o.line = append(o.line, chunk[:room]...)
			o.cut = true
		} else {
			o.line = append(o.line, chunk...)
		}
		if i < 0 {
			return
		}
		o.lines(o.line, o.cut)
		o.line, o.cut = o.line[:0], false
		p = p[i+1:]
	}
}

// done hands the Lines hook the last line (one with no newline after it) and
// returns the output: all of it, or its first and last guestFSOutputKeep bytes
// around a count of the bytes between them.
func (o *guestFSOutput) done() []byte {
	if o.lines != nil && (len(o.line) > 0 || o.cut) {
		o.lines(o.line, o.cut)
		o.line, o.cut = nil, false
	}
	if o.total == 0 {
		return nil
	}
	tail := o.tail
	if len(tail) > guestFSOutputKeep {
		tail = tail[len(tail)-guestFSOutputKeep:]
	}
	head := o.head
	if o.total-int64(len(head))-int64(len(tail)) > 0 {
		// Cut both ends at a line boundary: a caller that parses the output
		// (debugfs stat's extent list) must never read half a line as a whole
		// one, e.g. "(0-16383):108" from "(0-16383):1081344-1097727".
		if i := bytes.LastIndexByte(head, '\n'); i >= 0 {
			head = head[:i+1]
		}
		if i := bytes.IndexByte(tail, '\n'); i >= 0 {
			tail = tail[i+1:]
		}
	}
	out := append([]byte(nil), head...)
	if omitted := o.total - int64(len(head)) - int64(len(tail)); omitted > 0 {
		out = fmt.Appendf(out, "[... %d bytes of output omitted ...]\n", omitted)
	}
	return append(out, tail...)
}

// guestFS is the common case: a tool that may write the image it names.
func guestFS(image string, argv ...string) guestFSTool {
	return guestFSTool{Image: image, Argv: argv}
}

// volImageTool is guestFS for the volume gateway (volgw.Config.ImageTool). The
// tool is ended at ctx's deadline.
func volImageTool(ctx context.Context, image string, argv ...string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	t := guestFS(image, argv...)
	if d, ok := ctx.Deadline(); ok {
		t.Timeout = max(time.Until(d), time.Millisecond)
	}
	return t.combinedOutput()
}

// readOnly marks a tool that only reads its image.
func (t guestFSTool) readOnly() guestFSTool { t.ReadOnly = true; return t }

// until makes the tool end with ctx.
func (t guestFSTool) until(ctx context.Context) guestFSTool { t.Ctx = ctx; return t }

// guestFSJailError is a failure to build the jail: the tool never ran.
type guestFSJailError struct{ err error }

func (e *guestFSJailError) Error() string { return "guestfs jail: " + e.err.Error() }
func (e *guestFSJailError) Unwrap() error { return e.err }

// Seams for the tests.
var (
	guestFSAsRoot = func() bool { return os.Geteuid() == 0 }
	// guestFSOwnerOf is the owner of the file path names (following a link), and
	// whether it is a regular file; ok false when it cannot be read.
	guestFSOwnerOf = func(path string) (uid, gid int, regular, ok bool) {
		fi, err := os.Stat(path)
		if err != nil {
			return 0, 0, false, false
		}
		st, isSys := fi.Sys().(*syscall.Stat_t)
		if !isSys {
			return 0, 0, false, false
		}
		return int(st.Uid), int(st.Gid), fi.Mode().IsRegular(), true
	}
	guestFSChown     = os.Chown
	guestFSRunJailed = func(t guestFSTool, bin string) ([]byte, error) { return t.jailed(bin) }
	// guestFSRunHook, when set, runs every e2fsprogs tool in its place.
	guestFSRunHook func(t guestFSTool) ([]byte, error)
)

// combinedOutput runs t and returns what exec.Cmd.CombinedOutput would: the
// output (bounded, guestFSOutput), and nil, an *exec.ExitError carrying the
// tool's own status, or a failure to start it.
func (t guestFSTool) combinedOutput() ([]byte, error) {
	if len(t.Argv) == 0 {
		return nil, errors.New("guestfs: empty command")
	}
	if guestFSRunHook != nil {
		out, err := guestFSRunHook(t)
		o := newGuestFSOutput(t.Lines)
		_, _ = o.Write(out)
		return o.done(), err
	}
	if os.Getenv("PT_GUESTFS_JAIL") == "off" || !guestFSAsRoot() {
		return t.direct()
	}
	bin, err := exec.LookPath(t.Argv[0])
	if err != nil {
		return t.direct() // fails exactly as it always did: nothing ran, nothing to jail
	}
	t.reclaimForJail()
	out, err := guestFSRunJailed(t, bin)
	var je *guestFSJailError
	if !errors.As(err, &je) {
		return out, err
	}
	noteGuestFSJailFailure(t.Argv[0], je)
	return nil, err
}

// reclaimForJail gives the files the jailed tool opens back to root. The jail is
// root with an EMPTY capability set, so DAC applies to it in full: on a file
// another uid owns it is "other". Under PT_CH_UID every launched rootfs is
// platinum-vmm 0644 (chownJailForCH), so a jailed tool that WRITES one failed
// with EACCES. Prod 2026-11-15 11:34:50 on .121 (317 of 318 rootfs files there
// platinum-vmm 0644): a cell recreated under its own id cloned onto the kept
// rootfs, whose inode kept that owner, and its grow died with "resize2fs: open:
// Permission denied while opening .../rootfs.ext4" (failed_start, created again
// 100 s later). The same holds for a stopped /resize's grow and the cold-boot
// repair. The agent holds CAP_CHOWN outside the jail, and every launch hands
// the jail back to the CH user, so taking the file back is metadata only and
// lasts until the next launch. A file the agent cannot stat or chown is left as
// it is; the tool then fails as it would have.
func (t guestFSTool) reclaimForJail() {
	paths := append([]string{t.Image}, t.Reads...)
	paths = append(paths, t.Writes...)
	for _, p := range paths {
		if p == "" {
			continue
		}
		uid, gid, regular, ok := guestFSOwnerOf(p)
		if !ok || !regular || (uid == 0 && gid == 0) {
			continue
		}
		if err := guestFSChown(p, 0, 0); err != nil {
			log.Printf("[guestfs] %s is %d:%d and could not be given back to root for %s: %v", p, uid, gid, filepath.Base(t.Argv[0]), err)
		}
	}
}

// direct is the run as it was before the jail.
func (t guestFSTool) direct() ([]byte, error) {
	ctx := t.Ctx
	if ctx == nil {
		ctx = context.Background()
	}
	if t.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, t.Timeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, t.Argv[0], t.Argv[1:]...)
	if len(t.Env) > 0 {
		cmd.Env = append(os.Environ(), t.Env...)
	}
	if t.Stdin != nil {
		cmd.Stdin = bytes.NewReader(t.Stdin)
	}
	out := newGuestFSOutput(t.Lines)
	cmd.Stdout, cmd.Stderr = out, out
	err := cmd.Run()
	return out.done(), err
}

// guestFSJailSpec is what the jail child is told.
type guestFSJailSpec struct {
	Root  string        `json:"root"` // the empty host directory the jail mounts its root over
	Bin   string        `json:"bin"`  // the program, resolved by the agent
	Argv  []string      `json:"argv"`
	Binds []guestFSBind `json:"binds"`
}

type guestFSBind struct {
	Path string `json:"path"`
	RW   bool   `json:"rw"`
}

// cleanAbs: an absolute path with no "." or ".." to resolve, so joining it
// under the jail root cannot leave the jail root.
func cleanAbs(p string) bool { return filepath.IsAbs(p) && filepath.Clean(p) == p && p != "/" }

// spec builds the jail child's instructions, refusing any path it could not
// bind faithfully.
func (t guestFSTool) spec(bin, root string) (guestFSJailSpec, error) {
	if !cleanAbs(bin) || !cleanAbs(root) {
		return guestFSJailSpec{}, fmt.Errorf("bad program %q or jail root %q", bin, root)
	}
	// The tool opens the image by the path in its argv, and the jail binds it
	// at t.Image: a different spelling of the same file would be missing inside.
	if !cleanAbs(t.Image) || !slices.Contains(t.Argv[1:], t.Image) {
		return guestFSJailSpec{}, fmt.Errorf("image %q must be a clean absolute path named in the command", t.Image)
	}
	s := guestFSJailSpec{Root: root, Bin: bin, Argv: t.Argv, Binds: []guestFSBind{{Path: t.Image, RW: !t.ReadOnly}}}
	for _, p := range t.Reads {
		s.Binds = append(s.Binds, guestFSBind{Path: p})
	}
	for _, p := range t.Writes {
		s.Binds = append(s.Binds, guestFSBind{Path: p, RW: true})
	}
	for _, b := range s.Binds {
		if !cleanAbs(b.Path) {
			return guestFSJailSpec{}, fmt.Errorf("file %q must be a clean absolute path", b.Path)
		}
		// Not beneath what the jail itself builds: a mountpoint there would
		// land in a read-only system bind or through one of its symlinks.
		if top, _, _ := strings.Cut(b.Path[1:], "/"); slices.Contains(guestFSJailReservedTops, top) {
			return guestFSJailSpec{}, fmt.Errorf("file %q is under /%s, which the jail provides itself", b.Path, top)
		}
	}
	return s, nil
}

// guestFSJailReservedTops are the top-level names the jail root provides.
var guestFSJailReservedTops = append([]string{"dev", "etc", "proc", "sys", ".old"}, volJailSystemDirs...)

// guestFSJailEnv is the whole environment inside the jail.
func guestFSJailEnv(extra []string) []string {
	path := os.Getenv("PATH")
	if path == "" {
		path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	return append([]string{"PATH=" + path, "LC_ALL=C", "EXT2FS_NO_MTAB_OK=1"}, extra...)
}

// jailed runs t in its jail. A *guestFSJailError means the tool never ran.
func (t guestFSTool) jailed(bin string) ([]byte, error) {
	spec, err := t.spec(bin, volJailDir())
	if err != nil {
		return nil, &guestFSJailError{err}
	}
	for _, p := range t.Writes {
		f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return nil, &guestFSJailError{err}
		}
		f.Close()
	}
	if err := os.MkdirAll(spec.Root, 0o700); err != nil {
		return nil, &guestFSJailError{err}
	}
	arg, err := json.Marshal(spec)
	if err != nil {
		return nil, &guestFSJailError{err}
	}
	statusR, statusW, err := os.Pipe()
	if err != nil {
		return nil, &guestFSJailError{err}
	}
	defer statusR.Close()
	cmd := exec.Command("/proc/self/exe", guestFSJailSubcommand, string(arg))
	cmd.Env = guestFSJailEnv(t.Env)
	cmd.Dir = "/"
	if t.Stdin != nil {
		cmd.Stdin = bytes.NewReader(t.Stdin)
	}
	out := newGuestFSOutput(t.Lines)
	cmd.Stdout, cmd.Stderr = out, out // one pipe: the tool's own interleaving, as CombinedOutput
	cmd.ExtraFiles = []*os.File{statusW}
	// As volLocalExec: the mount namespace through Unshareflags (the Go
	// runtime then makes "/" private in it), the rest at clone. No Pdeathsig:
	// it fires when the spawning OS THREAD exits, which can kill a healthy
	// e2fsck mid-repair; these tools always ran to completion and still do.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Unshareflags: syscall.CLONE_NEWNS,
		Cloneflags:   syscall.CLONE_NEWPID | syscall.CLONE_NEWNET | syscall.CLONE_NEWIPC | syscall.CLONE_NEWUTS,
	}
	err = cmd.Start()
	statusW.Close()
	if err != nil {
		return nil, &guestFSJailError{fmt.Errorf("spawn: %w", err)}
	}
	if t.Timeout > 0 {
		timer := time.AfterFunc(t.Timeout, func() { _ = cmd.Process.Kill() })
		defer timer.Stop()
	}
	if t.Ctx != nil {
		defer context.AfterFunc(t.Ctx, func() { _ = cmd.Process.Kill() })()
	}
	werr := cmd.Wait()
	// The child has exited: whatever it wrote is in the pipe buffer.
	status, _ := io.ReadAll(io.LimitReader(statusR, 4096))
	if len(status) > 0 {
		return nil, &guestFSJailError{errors.New(string(status))}
	}
	return out.done(), werr
}

var guestFSJailLastPage atomic.Int64

// noteGuestFSJailFailure logs every jail failure and pages the first in any
// 10 minutes: one broken host is one alert, not one per backup.
func noteGuestFSJailFailure(tool string, err error) {
	log.Printf("[guestfs-jail] %s: %v; refusing unjailed execution", tool, err)
	now := monoclock.Now()
	last := guestFSJailLastPage.Load()
	if now-last < int64(10*time.Minute) || !guestFSJailLastPage.CompareAndSwap(last, now) {
		return
	}
	captureErr(err, "guestfs-jail", map[string]string{"tool": tool})
}

// guestFSJailEtcFiles are the only host /etc files the jail can read: the
// loader's cache, e2fsprogs' own configuration, and the timezone e2fsck prints
// times in. Absent ones are skipped.
var guestFSJailEtcFiles = []string{"/etc/ld.so.cache", "/etc/e2fsck.conf", "/etc/mke2fs.conf", "/etc/localtime"}

// runGuestFSJailChild is this binary run as `__guestfs-jail <spec>` by
// guestFSTool.jailed, already in its own namespaces. It builds the jail and
// execs the tool in its own place.
func runGuestFSJailChild() {
	// Capabilities and no_new_privs are per-thread: build, drop and exec on one.
	runtime.LockOSThread()
	status := os.NewFile(3, "guestfs-jail-status")
	syscall.CloseOnExec(3)
	fail := func(err error) {
		fmt.Fprint(status, err.Error())
		os.Exit(guestFSJailExit)
	}
	if len(os.Args) != 3 {
		fail(fmt.Errorf("usage: %s <spec>", guestFSJailSubcommand))
	}
	var s guestFSJailSpec
	if err := json.Unmarshal([]byte(os.Args[2]), &s); err != nil {
		fail(fmt.Errorf("spec: %w", err))
	}
	if err := guestFSJailEnter(s); err != nil {
		fail(err)
	}
	if err := jailDropPrivs(nil); err != nil {
		fail(err)
	}
	err := syscall.Exec(s.Bin, s.Argv, os.Environ())
	fail(fmt.Errorf("exec %s: %w", s.Bin, err))
}

// guestFSJailEnter builds the jail over s.Root (in this process's private
// mount namespace) and makes it the root.
func guestFSJailEnter(s guestFSJailSpec) error {
	jail := s.Root
	if !cleanAbs(jail) || !cleanAbs(s.Bin) {
		return fmt.Errorf("bad jail %q or program %q", jail, s.Bin)
	}
	if err := unix.Mount("tmpfs", jail, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, "size=1m,mode=0755"); err != nil {
		return fmt.Errorf("tmpfs on %s: %w", jail, err)
	}
	bind := func(src, dst string, flags uintptr) error {
		if err := unix.Mount(src, dst, "", unix.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s: %w", src, err)
		}
		if err := unix.Mount("", dst, "", unix.MS_BIND|unix.MS_REMOUNT|flags, ""); err != nil {
			return fmt.Errorf("remount %s: %w", dst, err)
		}
		return nil
	}
	const ro = unix.MS_RDONLY | unix.MS_NOSUID | unix.MS_NODEV
	// A file mountpoint inside the jail, its folders made on the jail's tmpfs.
	mountpoint := func(p string) (string, error) {
		dst := filepath.Join(jail, p)
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return "", err
		}
		f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return "", err
		}
		return dst, f.Close()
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
			if err := bind(src, dst, ro); err != nil {
				return err
			}
		}
	}
	for _, f := range guestFSJailEtcFiles {
		if st, err := os.Stat(f); err != nil || !st.Mode().IsRegular() {
			continue
		}
		dst, err := mountpoint(f)
		if err != nil {
			return err
		}
		if err := bind(f, dst, ro); err != nil {
			return err
		}
	}
	// The image and the script's files, each at its own path and nothing
	// beside it. Regular files only: a directory would expose its siblings.
	for _, b := range s.Binds {
		if st, err := os.Stat(b.Path); err != nil || !st.Mode().IsRegular() {
			return fmt.Errorf("%s: not a regular file (%v)", b.Path, err)
		}
		dst, err := mountpoint(b.Path)
		if err != nil {
			return err
		}
		flags := uintptr(unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
		if !b.RW {
			flags |= unix.MS_RDONLY
		}
		if err := bind(b.Path, dst, flags); err != nil {
			return err
		}
	}
	dev := filepath.Join(jail, "dev")
	if err := os.MkdirAll(dev, 0o755); err != nil {
		return err
	}
	if err := unix.Mount("tmpfs", dev, "tmpfs", unix.MS_NOSUID|unix.MS_NOEXEC, "size=64k,mode=0755"); err != nil {
		return fmt.Errorf("tmpfs on %s: %w", dev, err)
	}
	for name, minor := range map[string]uint32{"null": 3, "zero": 5, "urandom": 9} {
		p := filepath.Join(dev, name)
		if err := unix.Mknod(p, unix.S_IFCHR|0o666, int(unix.Mkdev(1, minor))); err != nil {
			return fmt.Errorf("mknod %s: %w", name, err)
		}
		_ = os.Chmod(p, 0o666)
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
	// Every host mount leaves the namespace here.
	if err := unix.Unmount("/.old", unix.MNT_DETACH); err != nil {
		return fmt.Errorf("detach the host's mounts: %w", err)
	}
	_ = os.Remove("/.old")
	if err := unix.Mount("", "/dev", "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NOEXEC, ""); err != nil {
		return fmt.Errorf("remount /dev read-only: %w", err)
	}
	if err := unix.Mount("", "/", "", unix.MS_REMOUNT|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV, ""); err != nil {
		return fmt.Errorf("remount / read-only: %w", err)
	}
	if _, err := os.Stat(s.Bin); err != nil {
		return fmt.Errorf("%s is not reachable in the jail: %w", s.Bin, err)
	}
	return nil
}

// volJailDir is the empty host directory a jail mounts its root over, inside
// its own mount namespace (the host never sees anything mounted there).
func volJailDir() string { return filepath.Join(dataRoot, "vol-jail") }

// volJailSystemDirs are bound (or, where the host has a symlink, linked) into
// a jail read-only: what the jailed tools need.
var volJailSystemDirs = []string{"usr", "bin", "sbin", "lib", "lib32", "lib64", "libx32"}

// jailDropPrivs runs last before the exec, once the jail is built:
// no_new_privs (no setuid or file-capability gain across exec), then every
// capability outside keepCaps leaves the bounding set and the effective,
// permitted and inheritable sets. Per-thread state: the caller execs from the
// same OS thread.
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
