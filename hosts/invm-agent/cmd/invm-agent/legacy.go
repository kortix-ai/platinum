package main

// Guests whose agent is too old for volumes.
//
// A sandbox resumed from memory runs the agent it booted with, and an agent
// from before agent_upgrade cannot be replaced in place. Every agent that ever
// shipped does have `exec` and `write_file`, so the host stages this binary in
// the guest and reaches it through the old agent's exec:
//
//	--vol-exec <json>       runs ONE vol_* verb in this short-lived process and
//	                        prints the reply on stdout. The verbs are the
//	                        resident agent's own functions: the disk is found
//	                        by serial in sysfs and mounted with mount(2), so
//	                        nothing in the image (mount, fsfreeze, udev, blkid)
//	                        is used or trusted. The one piece of state a verb
//	                        keeps between calls, a freeze's watchdog, is a
//	                        detached process and a token file (see below).
//	--legacy-swap <tok> <s> replaces the running agent with this binary: puts it
//	                        on disk, stops the old agent, lets the guest's init
//	                        (or itself) start the new one, and puts the old one
//	                        back unless the host confirms the new one within s
//	                        seconds.
//
// Both entry points are answered before main touches anything, and never as
// PID 1.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

func maybeRunLegacyEntry() {
	if len(os.Args) < 2 || os.Getpid() == 1 {
		return
	}
	switch os.Args[1] {
	case "--vol-exec":
		os.Exit(runVolExec(os.Args[2:], os.Stdout))
	case "--vol-exec-watchdog":
		runVolExecWatchdog(os.Args[2:])
		os.Exit(0)
	case "--legacy-swap":
		os.Exit(runLegacySwap(os.Args[2:], os.Stdout))
	case "--reseed":
		os.Exit(runReseedExec(os.Args[2:], os.Stdout))
	case "--legacy-swap-run":
		runLegacySwapChild(os.Args[2:])
		os.Exit(0)
	}
}

// ───────────────────── --vol-exec ─────────────────────

func runVolExec(args []string, stdout io.Writer) int {
	var r req
	var out resp
	body, berr := volExecRequestBody(args)
	if berr != nil || json.Unmarshal(body, &r) != nil {
		out = volFail(volErrBadRequest, "usage: --vol-exec <json request> | @<request file>")
	} else {
		switch r.Op {
		case "vol_mount":
			out = doVolMount(r)
		case "vol_unmount":
			out = doVolUnmount(r)
		case "vol_busy":
			out = doVolBusy(r)
		case "vol_sync":
			out = doVolSync(r)
		case "vol_freeze":
			out = volExecFreeze(r)
		case "vol_thaw":
			out = doVolThaw(r)
		case "vol_rename":
			out = volExecRename(r)
		case "vol_apply":
			out = doVolApply(r)
		case "fs_freeze":
			out = volExecFsFreeze(r)
		case "fs_thaw":
			out = volExecFsThaw()
		case "agent_info":
			out = resp{OK: true, AgentVersion: agentVersion, ImageSHA256: currentAgentImageSHA256()}
		default:
			out = resp{OK: false, Error: "unknown op: " + r.Op}
		}
	}
	b, _ := json.Marshal(out)
	fmt.Fprintf(stdout, "%s\n", b)
	return 0
}

// volExecReqPrefix names the files a host leaves a request in when it is too
// big for one argument (Linux caps a single argv string at 128 KiB): beside
// the staged agent in /tmp, which the host already writes to.
const volExecReqPrefix = "/tmp/.pt-vol-req-"

// volExecRequestBody is the request of a --vol-exec: the argument itself, or
// with "@path" the contents of a request file the host wrote, which is
// removed once read.
func volExecRequestBody(args []string) ([]byte, error) {
	if len(args) != 1 {
		return nil, fmt.Errorf("one argument")
	}
	a := args[0]
	if !strings.HasPrefix(a, "@") {
		return []byte(a), nil
	}
	p := a[1:]
	if filepath.Clean(p) != p || !strings.HasPrefix(p, volExecReqPrefix) || strings.Contains(p[len(volExecReqPrefix):], "/") {
		return nil, fmt.Errorf("request file must be %s*", volExecReqPrefix)
	}
	b, err := os.ReadFile(p)
	_ = os.Remove(p)
	return b, err
}

// volExecRename lands a file the host wrote to a temp name beside its target
// (drive-mode sync on an agent without replace_file): chmod, then rename.
func volExecRename(r req) resp {
	from, to := r.Path, r.MountPath
	if !filepath.IsAbs(from) || !filepath.IsAbs(to) || filepath.Clean(from) != from || filepath.Clean(to) != to || filepath.Dir(from) != filepath.Dir(to) {
		return volFail(volErrBadRequest, "vol_rename: two clean absolute paths in one directory")
	}
	if r.Mode != 0 {
		if err := os.Chmod(from, os.FileMode(r.Mode&0o7777)); err != nil {
			return resp{OK: false, Error: "chmod: " + err.Error()}
		}
	}
	if err := os.Rename(from, to); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

// A freeze made by a --vol-exec process outlives it (FIFREEZE is a property
// of the superblock, not of the fd), so its watchdog is a detached process
// that thaws after the hold unless the freeze's token file is gone by then.
// Every thaw, and every later freeze, removes the token first
// (volLegacyDisarm), so a watchdog can only ever thaw the freeze it was
// started for.

// volLegacyStateDir holds the freeze tokens. A tmpfs when there is one: the
// root disk can be frozen itself (a backup), and a watchdog must never block
// on it.
func volLegacyStateDir() string {
	if volLegacyStateDirOverride != "" {
		return volLegacyStateDirOverride
	}
	for _, d := range []string{"/dev/shm", "/run"} {
		var st unix.Statfs_t
		if unix.Statfs(d, &st) == nil && st.Type == unix.TMPFS_MAGIC {
			return filepath.Join(d, ".pt-vol")
		}
	}
	return "/tmp/.pt-vol"
}

// volLegacyStateDirOverride is for tests.
var volLegacyStateDirOverride string

func volLegacyTokenPath(serial string) string {
	return filepath.Join(volLegacyStateDir(), "freeze-"+serial)
}

// volRootFreezeKey is the token name of a --vol-exec freeze of the root
// filesystem (fs_freeze, the backup's and the stop snapshot's), which has no
// serial.
const volRootFreezeKey = "root"

// volLegacyArm writes a fresh token for key and returns it, refusing while an
// earlier one is outstanding (that freeze keeps its own watchdog).
func volLegacyArm(key string) (string, resp, bool) {
	dir := volLegacyStateDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", volFail(volErrFreezeFailed, "state dir: "+err.Error()), false
	}
	tokPath := volLegacyTokenPath(key)
	if _, err := os.Stat(tokPath); err == nil {
		return "", volFail(volErrFreezeFailed, "already frozen"), false
	}
	tok := randomHex(12)
	if err := writeFileSync(tokPath, []byte(tok)); err != nil {
		return "", volFail(volErrFreezeFailed, "token: "+err.Error()), false
	}
	return tok, resp{}, true
}

// volLegacyClaim is a watchdog's check when its hold is up: it may thaw only
// if its own token is still there, and takes it so nothing else does.
func volLegacyClaim(key, tok string) bool {
	tokPath := volLegacyTokenPath(key)
	b, err := os.ReadFile(tokPath)
	if err != nil || string(b) != tok {
		return false // thawed, or a later freeze owns the slot
	}
	return os.Remove(tokPath) == nil
}

// volLegacyStartWatchdog starts the detached process that thaws key's freeze
// after hold unless its token is gone by then.
func volLegacyStartWatchdog(key, tok string, hold time.Duration) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	wd := exec.Command(self, "--vol-exec-watchdog", key, tok, strconv.FormatInt(hold.Milliseconds(), 10))
	wd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := wd.Start(); err != nil {
		return err
	}
	_ = wd.Process.Release()
	return nil
}

// volLegacyRootDisarm retires the watchdog of a --vol-exec freeze of the root
// filesystem and reports whether there was one: the resident fs_thaw then
// thaws it although it did not make it.
func volLegacyRootDisarm() bool {
	return os.Remove(volLegacyTokenPath(volRootFreezeKey)) == nil
}

// volExecFsFreeze is fs_freeze for an agent that predates it: the root
// filesystem frozen, with the same detached watchdog as a volume's.
func volExecFsFreeze(r req) resp {
	hold := time.Duration(r.FreezeTimeoutMs) * time.Millisecond
	if hold <= 0 || hold > freezeMaxHold {
		hold = freezeMaxHold
	}
	f, err := os.Open(freezeTarget)
	if err != nil {
		return resp{OK: false, Error: fmt.Sprintf("open %s: %v", freezeTarget, err)}
	}
	defer f.Close()
	tok, fail, ok := volLegacyArm(volRootFreezeKey)
	if !ok {
		return resp{OK: false, Error: "filesystem " + fail.Stderr}
	}
	if err := volLegacyStartWatchdog(volRootFreezeKey, tok, hold); err != nil {
		_ = os.Remove(volLegacyTokenPath(volRootFreezeKey))
		return resp{OK: false, Error: "watchdog: " + err.Error()}
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiFreeze), uintptr(unsafe.Pointer(new(int)))); errno != 0 {
		_ = os.Remove(volLegacyTokenPath(volRootFreezeKey))
		if errno == syscall.EBUSY {
			return resp{OK: false, Error: "filesystem already frozen"}
		}
		return resp{OK: false, Error: fmt.Sprintf("FIFREEZE %s: %v", freezeTarget, errno)}
	}
	return resp{OK: true}
}

// volExecFsThaw thaws the root filesystem. Like the resident fs_thaw it is
// idempotent: a filesystem that is not frozen answers EINVAL, which is fine.
func volExecFsThaw() resp {
	_ = volLegacyRootDisarm()
	if err := thawPath(freezeTarget); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

// volLegacyDisarm retires the watchdog of a --vol-exec freeze of serial, if
// there is one. Called by every freeze and thaw, resident or not.
func volLegacyDisarm(serial string) {
	if isVolSerial(serial) {
		_ = os.Remove(volLegacyTokenPath(serial))
	}
}

func volExecFreeze(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	hold := time.Duration(r.FreezeTimeoutMs) * time.Millisecond
	if hold <= 0 || hold > freezeMaxHold {
		hold = freezeMaxHold
	}
	mp, fail, ok := volMountPointForSerial(r.Serial)
	if !ok {
		return fail
	}
	f, err := os.Open(mp)
	if err != nil {
		return volFail(volErrFreezeFailed, "open "+mp+": "+err.Error())
	}
	defer f.Close()
	if err := unix.Syncfs(int(f.Fd())); err != nil {
		return volFail(volErrFreezeFailed, "syncfs "+mp+": "+err.Error())
	}
	// Arm the watchdog before freezing: a freeze without one is the state that
	// must never exist, and a watchdog without a freeze thaws nothing.
	tok, fail, ok := volLegacyArm(r.Serial)
	if !ok {
		return fail
	}
	tokPath := volLegacyTokenPath(r.Serial)
	if err := volLegacyStartWatchdog(r.Serial, tok, hold); err != nil {
		_ = os.Remove(tokPath)
		return volFail(volErrFreezeFailed, "watchdog: "+err.Error())
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiFreeze), uintptr(unsafe.Pointer(new(int)))); errno != 0 {
		_ = os.Remove(tokPath)
		if errno == syscall.EBUSY {
			return volFail(volErrFreezeFailed, "already frozen")
		}
		return volFail(volErrFreezeFailed, fmt.Sprintf("FIFREEZE %s: %v", mp, errno))
	}
	return resp{OK: true}
}

func runVolExecWatchdog(args []string) {
	if len(args) != 3 || !(isVolSerial(args[0]) || args[0] == volRootFreezeKey) {
		return
	}
	ms, err := strconv.ParseInt(args[2], 10, 64)
	if err != nil || ms <= 0 {
		return
	}
	time.Sleep(time.Duration(ms) * time.Millisecond)
	if !volLegacyClaim(args[0], args[1]) {
		return // thawed, or a later freeze owns the slot
	}
	mp := freezeTarget
	if args[0] != volRootFreezeKey {
		var ok bool
		if mp, _, ok = volMountPointForSerial(args[0]); !ok {
			return
		}
	}
	if err := thawPath(mp); err != nil {
		kmsg("pt-vol: watchdog thaw of %s at %s failed: %v", args[0], mp, err)
		return
	}
	kmsg("pt-vol: watchdog thawed %s at %s after %dms; the host never thawed it", args[0], mp, ms)
}

// ───────────────────── --legacy-swap ─────────────────────

const legacyAgentPath = "/usr/local/bin/invm-agent"

// legacySwapFile names the files a swap and its host talk through: <dir> is
// where the host staged this binary, so the host already knows it.
func legacySwapFile(dir, token, kind string) string {
	return filepath.Join(dir, ".pt-swap-"+token+"."+kind)
}

func validSwapToken(t string) bool {
	if len(t) < 8 || len(t) > 64 {
		return false
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

// runLegacySwap runs under the old agent's exec, which waits for it (and, on
// the oldest agents, for every holder of its output pipe). So it only starts
// the swap in a new session with no inherited descriptors, answers, and exits.
func runLegacySwap(args []string, stdout io.Writer) int {
	reply := func(ok bool, msg string, pid int) int {
		b, _ := json.Marshal(map[string]any{"ok": ok, "error": msg, "pid": pid})
		fmt.Fprintf(stdout, "%s\n", b)
		return 0
	}
	if len(args) != 2 || !validSwapToken(args[0]) {
		return reply(false, "usage: --legacy-swap <token> <commit-wait-sec>", 0)
	}
	wait, err := strconv.Atoi(args[1])
	if err != nil || wait < 5 || wait > 300 {
		return reply(false, "commit wait out of range", 0)
	}
	old := os.Getppid()
	if old <= 1 {
		// An agent that is PID 1 cannot be stopped without taking the guest down.
		return reply(false, "the agent is the guest's init", 0)
	}
	if !isAgentProcess(old) {
		return reply(false, "not started by the agent", 0)
	}
	self, err := os.Executable()
	if err != nil {
		return reply(false, err.Error(), 0)
	}
	c := exec.Command(self, "--legacy-swap-run", args[0], strconv.Itoa(old), args[1])
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := c.Start(); err != nil {
		return reply(false, err.Error(), 0)
	}
	pid := c.Process.Pid
	_ = c.Process.Release()
	return reply(true, "", pid)
}

func isAgentProcess(pid int) bool {
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		return false
	}
	return strings.HasPrefix(filepath.Base(strings.TrimSuffix(exe, " (deleted)")), "invm-agent")
}

func runLegacySwapChild(args []string) {
	if len(args) != 3 || !validSwapToken(args[0]) {
		return
	}
	token := args[0]
	old, err1 := strconv.Atoi(args[1])
	wait, err2 := strconv.Atoi(args[2])
	self, err3 := os.Executable()
	if err1 != nil || err2 != nil || err3 != nil || old <= 1 {
		return
	}
	dir := filepath.Dir(self)
	result := func(format string, a ...any) {
		msg := fmt.Sprintf(format, a...)
		kmsg("pt-agent swap %s: %s", token, msg)
		_ = writeFileSync(legacySwapFile(dir, token, "result"), []byte(msg+"\n"))
	}

	// Keep the exact image that is running, whatever the disk now holds.
	backup := legacyAgentPath + ".pre-swap"
	if err := copyFileSync(fmt.Sprintf("/proc/%d/exe", old), backup, 0o755); err != nil {
		result("failed: back up the running agent: %v", err)
		return
	}
	oldIno, _ := inodeOf(backup)
	if err := copyFileSync(self, legacyAgentPath, 0o755); err != nil {
		_ = os.Remove(backup)
		result("failed: install: %v", err)
		return
	}
	newIno, err := inodeOf(legacyAgentPath)
	if err != nil {
		result("failed: stat installed agent: %v", err)
		return
	}
	respawns := initRespawnsAgent(old)

	// The old agent goes; its listener is released when it exits.
	_ = syscall.Kill(old, syscall.SIGKILL)
	waitGone(old, 3*time.Second)
	startAgentUnlessRespawned(newIno, respawns)

	deadline := time.Now().Add(time.Duration(wait) * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(legacySwapFile(dir, token, "commit")); err == nil {
			_ = os.Remove(backup)
			_ = os.Remove(legacySwapFile(dir, token, "commit"))
			result("committed")
			return
		}
		time.Sleep(100 * time.Millisecond)
	}

	// No confirmation: put the old agent back.
	if err := os.Rename(backup, legacyAgentPath); err != nil {
		result("failed: roll back: %v (the new agent stays)", err)
		return
	}
	syncDir(filepath.Dir(legacyAgentPath))
	for _, pid := range pidsRunning(newIno) {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		waitGone(pid, 3*time.Second)
	}
	startAgentUnlessRespawned(oldIno, respawns)
	result("rolled back: the host did not confirm the new agent within %ds", wait)
}

// initRespawnsAgent: pt-init (every template-from-docker build since June)
// stays PID 1 and restarts /usr/local/bin/invm-agent within two seconds of it
// dying. Anything else (a customised init, an agent someone restarted by
// hand) will not, and the swap starts the agent itself.
// pid1IsInitScript: PID 1 is a shell running an init script ("/bin/sh
// /sbin/pt-init"), whatever that script now says on disk.
func pid1IsInitScript() bool {
	cmdline, err := os.ReadFile("/proc/1/cmdline")
	if err != nil {
		return false
	}
	for _, a := range bytes.Split(cmdline, []byte{0}) {
		if p := string(a); strings.HasPrefix(p, "/") && strings.HasSuffix(p, "-init") {
			return true
		}
	}
	return false
}

func initRespawnsAgent(agentPid int) bool {
	if ppidOf(agentPid) != 1 {
		return false
	}
	cmdline, err := os.ReadFile("/proc/1/cmdline")
	if err != nil {
		return false
	}
	for _, a := range bytes.Split(cmdline, []byte{0}) {
		p := string(a)
		if !strings.HasSuffix(p, "-init") || !strings.HasPrefix(p, "/") {
			continue
		}
		script, err := os.ReadFile(p)
		if err != nil {
			return false
		}
		return bytes.Contains(script, []byte(`kill -0 "$AGENT_PID"`)) && bytes.Contains(script, []byte(legacyAgentPath))
	}
	return false
}

func startAgentUnlessRespawned(ino uint64, respawns bool) {
	wait := 200 * time.Millisecond
	switch {
	case respawns:
		wait = 6 * time.Second
	case pid1IsInitScript():
		// The script on disk no longer reads like pt-init's loop, but PID 1
		// runs the copy it read at boot, which may still respawn the agent
		// (every 2 s). Starting one too early leaves two agents, the second
		// retrying the vsock bind for good. Give it a full loop first.
		wait = 3 * time.Second
	}
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		if len(pidsRunning(ino)) > 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(pidsRunning(ino)) > 0 {
		return
	}
	logf, _ := os.OpenFile("/var/log/invm-agent.log", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	c := exec.Command(legacyAgentPath)
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if logf != nil {
		c.Stdout, c.Stderr = logf, logf
	}
	if err := c.Start(); err != nil {
		kmsg("pt-agent swap: start %s: %v", legacyAgentPath, err)
	} else {
		_ = c.Process.Release()
	}
	if logf != nil {
		logf.Close()
	}
}

// pidsRunning lists live processes executing the inode ino of the agent's
// filesystem (renames keep the inode, so this still finds an image whose
// name was taken by another file).
func pidsRunning(ino uint64) []int {
	var dev uint64
	var st unix.Stat_t
	if unix.Stat(filepath.Dir(legacyAgentPath), &st) == nil {
		dev = uint64(st.Dev)
	}
	ents, _ := os.ReadDir("/proc")
	var out []int
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		var s unix.Stat_t
		if unix.Stat("/proc/"+e.Name()+"/exe", &s) != nil {
			continue
		}
		if s.Ino == ino && (dev == 0 || uint64(s.Dev) == dev) && !isZombie(pid) {
			out = append(out, pid)
		}
	}
	return out
}

func ppidOf(pid int) int {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return -1
	}
	s := string(b)
	i := strings.LastIndexByte(s, ')')
	if i < 0 {
		return -1
	}
	f := strings.Fields(s[i+1:])
	if len(f) < 2 {
		return -1
	}
	n, _ := strconv.Atoi(f[1])
	return n
}

func isZombie(pid int) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return true
	}
	s := string(b)
	i := strings.LastIndexByte(s, ')')
	return i < 0 || i+2 >= len(s) || s[i+2] == 'Z'
}

func waitGone(pid int, d time.Duration) {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) && !isZombie(pid) {
		time.Sleep(20 * time.Millisecond)
	}
}

func inodeOf(p string) (uint64, error) {
	var st unix.Stat_t
	if err := unix.Stat(p, &st); err != nil {
		return 0, err
	}
	return st.Ino, nil
}

// copyFileSync writes src to dst through a temp file in dst's directory and a
// rename, so dst is always either the old bytes or all of the new ones.
func copyFileSync(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp-" + randomHex(4)
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Chmod(mode); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		os.Remove(tmp)
		return err
	}
	syncDir(filepath.Dir(dst))
	return nil
}

func writeFileSync(p string, b []byte) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	tmp := p + ".tmp-" + randomHex(4)
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

func syncDir(d string) {
	if f, err := os.Open(d); err == nil {
		_ = f.Sync()
		f.Close()
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// kmsg leaves a line in the guest's kernel log: these processes have no
// stdout anyone reads, and the root disk may be frozen.
func kmsg(format string, a ...any) {
	if f, err := os.OpenFile("/dev/kmsg", os.O_WRONLY, 0); err == nil {
		fmt.Fprintf(f, "<5>"+format+"\n", a...)
		f.Close()
	}
}
