// In-VM agent — runs as PID 1 (or invoked by /sbin/pt-init) inside the guest.
// Listens on AF_VSOCK port 18047. The host agent reaches us through Cloud
// Hypervisor's vsock unix-socket using the `CONNECT <port>\n` handshake. No
// TCP listener is opened — taking the agent off the bridge network was the
// security win we wanted (anything on the L2 bridge would otherwise have
// been able to ping/exec/read-files via the agent).

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/creack/pty"
	"github.com/mdlayher/vsock"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/shellpick"
)

// Reserved vsock port for the in-VM agent control channel.
// Docs: customer code MUST NOT bind to this AF_VSOCK port (will collide
// with the agent's listener and break /exec /files etc).
const guestPort = 18047

type req struct {
	Op        string   `json:"op"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
	// grow_rootfs_to: the root filesystem's new size in bytes.
	Bytes int64 `json:"bytes,omitempty"`
	// reconfigure_net params:
	IP      string `json:"ip,omitempty"`
	Mask    int    `json:"mask,omitempty"`
	Gateway string `json:"gateway,omitempty"`
	Iface   string `json:"iface,omitempty"`
	Mac     string `json:"mac,omitempty"` // unique per-clone MAC; restore clones share the baked one otherwise
	// IPv6 half (netconf.go). Both absent: an older host agent, and the
	// guest's IPv6 is left alone.
	IP6      string `json:"ip6,omitempty"`       // cidr, e.g. fd11:17ec:184c::a2a:105/64
	Gateway6 string `json:"gateway6,omitempty"`  // on-link next hop
	ClearIP6 bool   `json:"clear_ip6,omitempty"` // drop any global IPv6 (a clone the host gives none)
	// LiveMAC: change the MAC on the running link, no bounce (netmove.go).
	// Sent by a host with flags.restore_one_trip only; absent, the move is
	// netconfApply's, as before.
	LiveMAC bool `json:"live_mac,omitempty"`
	// restore_init (restoreinit.go): the /etc/pt-env body to land, and the
	// guest guard's kind ("browser") to record beside it.
	EnvFile   []byte `json:"env_file,omitempty"`
	GuardKind string `json:"guard_kind,omitempty"`
	// file ops
	Path    string `json:"path,omitempty"`
	Size    int64  `json:"size,omitempty"`
	Mode    uint32 `json:"mode,omitempty"`
	Recurse bool   `json:"recurse,omitempty"`
	// write_file / replace_file: SetMode applies Mode to the file exactly
	// (fchmod, so no umask, and an existing file takes it too). Without it Mode
	// is only the mode a NEW file is created with, as it always was: an
	// overwrite keeps the file's mode. Absent from every older caller.
	SetMode bool `json:"set_mode,omitempty"`
	// ranged read_file (OPTIONAL). Both absent/0 → whole-file read, byte-for-byte
	// unchanged. Offset = start byte; Limit = max bytes to stream (>0 to range).
	Offset int64 `json:"offset,omitempty"`
	Limit  int64 `json:"limit,omitempty"`
	// prep_snapshot params (optional secret/state scrub before the snapshot)
	ScrubEnv     []string `json:"scrub_env,omitempty"`      // env keys to unset in /etc/environment
	ClearTmp     bool     `json:"clear_tmp,omitempty"`      // rm -rf /tmp/* /var/tmp/*
	ClearSSHKeys bool     `json:"clear_ssh_keys,omitempty"` // truncate /root/.ssh/authorized_keys
	// managed processes (proc_*) — every field OPTIONAL so an older caller's
	// requests parse exactly as before. Cmd/TimeoutMs/Offset/Limit/Path above
	// are reused rather than duplicated.
	Cwd          string   `json:"cwd,omitempty"`
	Env          []string `json:"env,omitempty"` // KEY=VALUE, appended to the agent's environ
	PTY          bool     `json:"pty,omitempty"`
	Cols         int      `json:"cols,omitempty"`
	Rows         int      `json:"rows,omitempty"`
	Handle       string   `json:"handle,omitempty"`
	StderrOffset int64    `json:"stderr_offset,omitempty"` // proc_logs: absolute, per-stream
	Data         string   `json:"data,omitempty"`          // proc_stdin: BASE64, never raw text
	CloseStdin   bool     `json:"close_stdin,omitempty"`
	Signal       int      `json:"signal,omitempty"`
	// clock_set (clock.go): the host's time in ns, and the drift below which an
	// in-sync guest is left alone (0 = always set).
	UnixNs     int64 `json:"unix_ns,omitempty"`
	MinDriftNs int64 `json:"min_drift_ns,omitempty"`
	// reseed (identity.go): host entropy for the CRNG, and the sandbox id the
	// disk should carry; new_identity says this is a new sandbox.
	Entropy     []byte `json:"entropy,omitempty"`
	Identity    string `json:"identity,omitempty"`
	NewIdentity bool   `json:"new_identity,omitempty"`
	// Host keys the host generated for this guest, by type (identity.go).
	SSHHostKeys map[string]providedKey `json:"ssh_host_keys,omitempty"`
	// Group is a POINTER because its default is true: absent must mean "signal
	// the whole process group", which is the only form that stops a shell's
	// children, while an explicit false must still mean the direct child only.
	Group  *bool  `json:"group,omitempty"`
	SHA256 string `json:"sha256,omitempty"` // agent_upgrade: hex digest of the staged binary
	// fs_freeze: how long the guest may hold the freeze before thawing itself.
	// The caller names it because only the caller knows how long its capture
	// takes; the agent clamps it (see freezeMaxHold). Absent/0 takes the clamp,
	// which is the safe direction — a freeze with no deadline is the one thing
	// this verb must never be able to express.
	FreezeTimeoutMs int `json:"freeze_timeout_ms,omitempty"`
	// Refreeze (vol_freeze): a volume frozen already under FreezeID keeps
	// that freeze, its watchdog re-armed, instead of being refused (cap
	// vol1.refreeze). FreezeID tags a freeze; only a refreeze naming it
	// keeps it.
	Refreeze bool   `json:"refreeze,omitempty"`
	FreezeID string `json:"freeze_id,omitempty"`
	// vol_* verbs (vol.go): the volume disk is named by its virtio serial.
	Serial    string `json:"serial,omitempty"`
	MountPath string `json:"mount_path,omitempty"`
	ReadOnly  bool   `json:"read_only,omitempty"`
	// View (vol_mount, read_only): mount the disk writable at a private path
	// and show it read-only at mount_path (cap vol1.roview, see vol.go).
	View bool `json:"view,omitempty"`
	// Hold (vol_unmount): leave a read-only placeholder on mount_path while
	// the volume is away, for a pull (volhold.go). Without it an unmount also
	// removes a placeholder left there.
	Hold bool `json:"hold,omitempty"`
	// vol_share_mount / vol_share_unmount (volshare.go): the node attachment.
	AttachmentID string `json:"attachment_id,omitempty"`
	// vol_apply: file changes applied under Root, a view path, in order.
	Root string       `json:"root,omitempty"`
	Ops  []volApplyOp `json:"ops,omitempty"`
	// stage_files: the temp copies, their bytes following in order.
	Files []stagedCopy `json:"files,omitempty"`
	// swap_files: the files to put in place or remove under Root, and the
	// label of a conflict copy.
	Swaps []fileSwap `json:"swaps,omitempty"`
	Label string     `json:"label,omitempty"`
	// swap_sqlite (swapsqlite.go): the databases to change under Root.
	Sets []sqliteSet `json:"sets,omitempty"`
	// run_env (runenv.go): Env is the whole run env when RunEnvSet; the CA
	// is installed from CACert or withdrawn by ClearCA.
	RunEnvSet bool   `json:"run_env_set,omitempty"`
	CACert    string `json:"ca_cert,omitempty"`
	ClearCA   bool   `json:"clear_ca,omitempty"`
	// exec: the most the reply may hold (execcap.go). Absent: no cap here, as
	// always (the host holds the frame to 16 MiB). Sent only for an org allowed
	// more than 16 MiB.
	MaxOutputBytes int64 `json:"max_output_bytes,omitempty"`
}
type resp struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error,omitempty"`
	// TimedOut is a POINTER because false is a meaningful answer on the proc_*
	// verbs and an absent field on the legacy ones.
	//
	// `bool` + omitempty cannot express both: false vanishes, so a proc_wait
	// reply that meant "the wait did NOT time out, trust the exit code" was
	// indistinguishable from a reply that never mentioned the field at all —
	// and a client had to guess. Meanwhile `exec` has answered without a
	// `timed_out` key since the beginning whenever it did not time out, and a
	// reply that suddenly grows one is a shape change for callers that predate
	// managed processes. A pointer gives both: nil on the legacy paths (byte
	// identical), an explicit true/false on every proc_* reply.
	TimedOut *bool `json:"timed_out,omitempty"` // exec hit timeout_ms (process group killed)
	// file ops
	Size    int64       `json:"size,omitempty"`
	Mode    uint32      `json:"mode,omitempty"`
	IsDir   bool        `json:"is_dir,omitempty"`
	Mtime   int64       `json:"mtime,omitempty"`
	Entries []fileEntry `json:"entries,omitempty"`
	// replace_file only: the bytes became visible by rename, so no reader ever
	// saw a partial file. omitempty keeps every other reply byte-for-byte what
	// it has always been — write_file must never grow this key.
	Atomic bool `json:"atomic,omitempty"`
	// write_file / replace_file: the permission bits (with setuid, setgid and
	// sticky) the written file has, read back from it after the write. Mode
	// above is what was ASKED for, which is not what an overwrite without
	// set_mode leaves (prod 2026-11-16: PUT mode=0755 onto a 0644 file answered
	// "755" and left 644). A pointer so 0000 is sent; absent from an agent that
	// predates it, which is how the CP knows to read the mode back itself.
	FileMode *uint32 `json:"file_mode,omitempty"`
	// ranged read_file: Returned = bytes actually streamed after this ack (Size
	// stays the FULL file size). Both omitted on a whole-file read, so that ack
	// is byte-for-byte identical to before — the reader falls back to Size there.
	Returned int64 `json:"returned,omitempty"`
	EOF      bool  `json:"eof,omitempty"`
	// disk_stats — rootfs visibility from inside the VM. Without this, the
	// host has no idea that the guest's / is at 100% and every in-VM service
	// is failing with ENOSPC. Forwarded by host-agent into heartbeat metadata.
	Disk *diskStats `json:"disk,omitempty"`
	// free_temp_space — bytes freed by the safe-cleanup sweep.
	FreedBytes int64 `json:"freed_bytes,omitempty"`
	// cpu_online (compute.go) — the guest's vCPUs and memory after a live
	// resize. omitempty: no other verb's reply ever carries it.
	Compute *computeStats `json:"compute,omitempty"`
	// ping — TRUE readiness of the in-VM runtime (the Kortix opencode daemon),
	// distinct from "this agent's HTTP surface is up". A `ping` proving the
	// agent is alive used to be flattened by the host into agent_ready=true even
	// while the runtime inside the VM had failed to initialize and could never
	// become ready (Kortix incident: /kortix/health answered
	// {"reason":"initial_opencode_session_failed"} yet the CP showed a plain
	// healthy running box). We now probe the runtime's own readiness endpoint on
	// loopback and report it here so the host/CP can surface "running but runtime
	// NOT ready" with the reason instead of a bare agent_ready:true.
	//
	// RuntimeReady is a tri-state pointer: nil = UNKNOWN (no runtime endpoint on
	// this image, e.g. a generic non-Kortix template — do NOT false-flag it),
	// true = runtime reports itself ready, false = runtime reports not-ready
	// (RuntimeReason carries why, e.g. "initial_opencode_session_failed").
	RuntimeReady  *bool  `json:"runtime_ready,omitempty"`
	RuntimeReason string `json:"runtime_reason,omitempty"`
	// managed processes + agent upgrade. ALL omitempty: these fields must never
	// appear in a reply to one of the older verbs, so those replies stay
	// byte-for-byte what they have always been. Stdout/Stderr above are reused
	// by proc_logs, where they carry BASE64 rather than a raw JSON string.
	Handle        string     `json:"handle,omitempty"`
	Pid           int        `json:"pid,omitempty"`
	Procs         []procInfo `json:"procs,omitempty"`
	StdoutOffset  int64      `json:"stdout_offset,omitempty"`
	StderrOffset  int64      `json:"stderr_offset,omitempty"`
	StdoutDropped int64      `json:"stdout_dropped,omitempty"`
	StderrDropped int64      `json:"stderr_dropped,omitempty"`
	// Running is a POINTER for the same reason TimedOut is, and it is the field
	// where the omission actually bit: `running:false` — "this process has
	// exited, the exit code next to it is real" — serialized as NOTHING, so a
	// client could not distinguish an exited process from an agent that had
	// never heard of the field. It is now always present on proc_logs and
	// proc_wait, and still absent everywhere else.
	Running *bool `json:"running,omitempty"`
	// Drained is explicit on proc_logs: false means an output pump can still
	// append bytes even though the direct process has exited.
	Drained *bool `json:"drained,omitempty"`
	// Signal carries WHICH signal terminated the process, alongside the 128+N
	// in ExitCode. omitempty is safe here where it is not for the bools: 0 is
	// not a signal a process can die from, so absent and 0 both mean "not
	// signal-terminated" and nothing is lost.
	Signal       int      `json:"signal,omitempty"`
	Written      int      `json:"written,omitempty"`
	AgentVersion string   `json:"agent_version,omitempty"`
	ImageSHA256  string   `json:"image_sha256,omitempty"`
	Caps         []string `json:"caps,omitempty"`
	UptimeSec    int64    `json:"uptime_sec,omitempty"`
	ProcCount    int      `json:"proc_count,omitempty"`
	// vol_* verbs. omitempty like everything added after the first release.
	Holders []holder `json:"holders,omitempty"`
	Device  string   `json:"device,omitempty"`
	// vol_mount in view mode: the private writable path behind the mount.
	ViewPath string `json:"view_path,omitempty"`
	// vol_apply: one entry per op, "" for done, else why it failed.
	// swap_files: one entry per file (swapfiles.go). swap_sqlite: one per
	// act (swapsqlite.go).
	Results []string `json:"results,omitempty"`
	// clock_set (clock.go): the guest's wall clock before and after, in ns.
	ClockBeforeNs int64 `json:"clock_before_ns,omitempty"`
	ClockAfterNs  int64 `json:"clock_after_ns,omitempty"`
	ClockStepped  *bool `json:"clock_stepped,omitempty"`
	// reseed (identity.go): what the reseed and the identity step did.
	Reseed *reseedResult `json:"reseed,omitempty"`
	// reconfigure_net with live_mac: this agent moves without a link bounce.
	LiveMAC bool `json:"live_mac,omitempty"`
	// restore_init (restoreinit.go): the network move as the kernel now has it
	// (the first reply), and the env and guard writes (the second).
	Move *moveReport `json:"move,omitempty"`
	Init *initReport `json:"init,omitempty"`
	// run_env: the keys refused because they are not POSIX names.
	Rejected []string `json:"rejected,omitempty"`

	// exec with max_output_bytes only (execcap.go): the output was over the cap
	// and is not in this reply; OutputBytes is how much there was (at least).
	// omitempty: absent from every other reply.
	OutputTooLarge bool  `json:"output_too_large,omitempty"`
	OutputBytes    int64 `json:"output_bytes,omitempty"`
}

// boolPtr is how a reply says false OUT LOUD. Every use of it is a field where
// false is an answer rather than a default; a plain bool with omitempty would
// drop it on the floor.
func boolPtr(b bool) *bool { return &b }

type fileEntry struct {
	Name  string `json:"name"`
	Size  int64  `json:"size"`
	Mode  uint32 `json:"mode"`
	IsDir bool   `json:"is_dir"`
}

// diskStats is reported by the disk_stats op. Rootfs only — that's the one
// that matters: it's where opencode/kortix-master/sqlite WALs live, and the
// one that wedges with ENOSPC. Add per-mount entries here later if needed.
type diskStats struct {
	TotalBytes int64 `json:"total_bytes"`
	AvailBytes int64 `json:"avail_bytes"`
	UsedPct    int   `json:"used_pct"`
}

func main() {
	// The initramfs /init of a platform boot (platformboot.go). It never
	// returns: it hands the boot to the root disk's own init.
	maybeRunPlatformBoot()
	// `--version` and exit, before ANY side effect. agent_upgrade proves a
	// staged binary can actually run by executing it with this flag inside a
	// live guest — see verifyStagedAgent — so the flag must be answered by a
	// process that has touched nothing.
	maybePrintVersion()
	// The same binary is the in-guest `pt vol` helper (volhelper.go). Also
	// answered before any side effect: it is a short-lived client, not an agent.
	maybeRunVolHelper()
	// The guest's module loader (modprobe.go), run by the kernel itself.
	maybeRunModprobe()
	// Short-lived helpers the host runs through an older agent's exec
	// (legacy.go). Also before any side effect.
	maybeRunLegacyEntry()

	// Every child inherits these from the agent (childenv.go). Only the agent
	// itself: the helpers above are short-lived commands a user may ^C.
	handleJobControlSignals()
	// The last process the kernel's OOM killer takes; what it starts for the
	// user is not protected with it.
	protectAgentFromOOM() // control.go
	// A root freeze the agent this one replaced was holding (an execve, a
	// respawn) gets its watchdog back before anything else runs.
	adoptRootFreeze()
	waitMemoryLock := startAgentMemoryLock(lockAgentMemory) // control.go
	fixLoginEnv()
	if os.Getenv("PATH") == "" {
		os.Setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	}
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	// The host asks agent_info right after a boot's first ping, and its answer
	// carries a sha256 of this binary (~15 MB, ~8 ms in a 2-vCPU guest) that is
	// computed once, on first use. With a spare CPU, start it now, beside the
	// boot work below, so the create's completion does not wait for it; a
	// 1-vCPU guest starts it once the listener is up instead, so it never
	// competes with the path to that listener.
	hashEarly := runtime.NumCPU() > 1
	if hashEarly {
		go currentAgentImageSHA256()
	}

	// An agent_upgrade re-execs THIS pid with PT_AGENT_HANDOFF pointing at a
	// state file. On that path the guest is already configured — modules
	// loaded, eth0 up — and the vsock listener is an
	// inherited descriptor. Redoing the boot work would at best waste time and
	// at worst try to re-bind a port this very process still holds, so the
	// whole cold-start block below is skipped when adoption succeeds.
	var l net.Listener
	if adopted, err := adoptHandoff(); err != nil {
		log.Printf("[invm-agent] handoff adopt failed (%v) — falling back to a cold start", err)
	} else if adopted != nil {
		l = adopted
	}
	if l == nil {
		l = coldListen()
	}
	defer l.Close()
	initVolumeBootCheck()
	// Preparation may overlap faulting in the control pages, but no request
	// can run until the same best-effort lock as before has finished. This
	// also covers the inherited-listener path during an agent upgrade.
	waitMemoryLock()
	if !hashEarly {
		go currentAgentImageSHA256()
	}

	// Retention sweep for exited managed processes. Deliberately not tied to
	// any connection: records must expire whether or not anyone is still
	// talking to us.
	startProcJanitor()

	// Put `pt-vol` (and `pt`, when free) on PATH. Off the accept path: a slow
	// or read-only rootfs must not delay the control channel.
	go installVolHelper()

	log.Printf("[invm-agent] ready on vsock:%d (cid=any) version=%s", guestPort, agentVersion)

	for {
		c, err := l.Accept()
		if err != nil {
			log.Printf("[invm-agent] accept: %v", err)
			continue
		}
		go handle(c)
	}
}

// coldListen is the ordinary boot path: prepare the guest, then bind the vsock
// control port.
func coldListen() net.Listener {
	// The host's module disk, if attached (modprobe.go). Beside the listen
	// path, never in it: nothing here may delay or stop the agent.
	// virtio_mem rides on the module disk (compute.go), so it loads after it.
	go func() {
		setupModuleDisk()
		ensureVirtioMem(loadModuleByName)
	}()
	// Load the vsock module chain ourselves before listening. This works for
	// any base image (alpine, ubuntu, webtop, scratch) — no dependency on
	// guest-side `modprobe`/`insmod`, no zstd handling at boot (modules are
	// pre-decompressed to plain .ko by template-from-docker.sh).
	loadKernelModules()
	openFuseDevice()
	// Bring up eth0 from the kernel cmdline if pt-init's userland tools
	// (ip / pt-ip / python) all failed — slim images ship none of them.
	// Native netlink, idempotent (no-op when an IPv4 is already present).
	bootNetconf()

	// Vsock listen. Retries cover the boot-time race where the kernel hasn't
	// finished probing virtio-vsock yet (/dev/vsock appears after the device is
	// bound). The old 50×20 ms = 1 s budget was TOO TIGHT: on some host/CH/kernel
	// combos the probe lands right at ~1 s, making this a coin flip — invm-agent
	// Fatalf'd and killed the guest ("not ready after 15s") about half the time
	// while binding fine (~1.3 s) the rest. Waiting costs nothing; dying costs a
	// failed spawn — so retry GENEROUSLY (up to 30 s) and only give up if vsock is
	// genuinely never coming.
	var l net.Listener
	{
		deadline := time.Now().Add(30 * time.Second)
		for attempt := 1; ; attempt++ {
			var err error
			l, err = vsock.Listen(uint32(guestPort), nil)
			if err == nil {
				break
			}
			if time.Now().After(deadline) {
				log.Fatalf("vsock listen %d: not ready after 30s: %v", guestPort, err)
			}
			if attempt%40 == 0 {
				log.Printf("[invm-agent] waiting for vsock (attempt %d): %v", attempt, err)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	return l
}

// loadKernelModules insmods the vsock + virtio chain via the init_module(2)
// syscall directly. The path list is the order they need to load in; we look
// under /lib/modules/<uname-r>/kernel/... at the standard locations. Errors
// are ignored — modules may already be loaded or built into the kernel.
func loadKernelModules() {
	var uts syscall.Utsname
	if err := syscall.Uname(&uts); err != nil {
		return
	}
	kver := make([]byte, 0, 64)
	for _, c := range uts.Release {
		if c == 0 {
			break
		}
		kver = append(kver, byte(c))
	}
	base := "/lib/modules/" + string(kver) + "/kernel"
	candidates := []string{
		base + "/drivers/virtio/virtio.ko",
		base + "/drivers/virtio/virtio_ring.ko",
		base + "/drivers/virtio/virtio_pci.ko",
		base + "/net/vmw_vsock/vsock.ko",
		base + "/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko",
		base + "/net/vmw_vsock/vmw_vsock_virtio_transport.ko",
		base + "/drivers/net/virtio_net.ko",
		base + "/drivers/block/virtio_blk.ko",
		// FUSE + virtio-fs: fuse first (virtiofs depends on it). Only the module
		// load, so an image that skips pt-init still has them in-kernel.
		base + "/fs/fuse/fuse.ko",
		base + "/fs/fuse/virtiofs.ko",
	}
	// Empty params string for init_module's uargs.
	emptyParams := [...]byte{0}
	for _, p := range candidates {
		// pt-init has normally loaded these already, and init_module checks a
		// module's signature before it finds the copy already loaded: reading
		// and re-submitting all four that exist cost ~15 ms of every cold boot,
		// in front of the vsock listen (prod 2026-10-30). A loaded module, or a
		// built-in one with parameters, has a /sys/module entry; skip those.
		if moduleLoaded(strings.TrimSuffix(filepath.Base(p), ".ko")) {
			continue
		}
		buf, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		// init_module(void *image, unsigned long len, const char *uargs)
		// syscall #175 on amd64.
		const sysInitModule = 175
		_, _, errno := syscall.Syscall(sysInitModule,
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			uintptr(unsafe.Pointer(&emptyParams[0])))
		if errno != 0 && errno != syscall.EEXIST {
			// EEXIST = already loaded — silent. Other errors worth logging
			// (e.g. ENOEXEC means we got a .ko.zst that wasn't pre-decompressed).
			log.Printf("[invm-agent] init_module %s: %v", p, errno)
		}
	}
}

// sysModuleDir lists the modules the running kernel has loaded or built in. A
// var for tests.
var sysModuleDir = "/sys/module"

// sysVirtioDriversDir lists the virtio drivers the kernel has registered. A var
// for tests.
var sysVirtioDriversDir = "/sys/bus/virtio/drivers"

// builtinVirtioDriver names, for a module the boot path loads, the virtio
// driver that is registered when that code is built into the kernel. A built-in
// without parameters has no /sys/module entry, so the Platinum guest kernel's
// built-in vsock and virtiofs read as absent there, and their .ko files (which
// templates still carry) were read and refused on every boot, in front of the
// vsock listen. The vsock core and its common half come with the transport.
var builtinVirtioDriver = map[string]string{
	"vsock":                             "vmw_vsock_virtio_transport",
	"vmw_vsock_virtio_transport_common": "vmw_vsock_virtio_transport",
	"vmw_vsock_virtio_transport":        "vmw_vsock_virtio_transport",
	"virtiofs":                          "virtiofs",
}

// moduleLoaded reports whether the kernel already has the named module.
func moduleLoaded(name string) bool {
	if _, err := os.Stat(filepath.Join(sysModuleDir, name)); err == nil {
		return true
	}
	if drv, ok := builtinVirtioDriver[name]; ok {
		if _, err := os.Stat(filepath.Join(sysVirtioDriversDir, drv)); err == nil {
			return true
		}
	}
	return false
}

// openFuseDevice gives /dev/fuse the 0666 udev gives it on every distribution;
// devtmpfs creates it 0600, so a non-root user could not mount FUSE (sshfs,
// rclone mount, AppImage). Only a node still at the devtmpfs mode is touched.
func openFuseDevice() {
	if st, err := os.Stat("/dev/fuse"); err == nil && st.Mode()&os.ModeCharDevice != 0 && st.Mode().Perm() == 0o600 {
		_ = os.Chmod("/dev/fuse", 0o666)
	}
}

func handle(c net.Conn) {
	defer c.Close()
	for {
		var r req
		if err := readJSON(c, &r, 0); err != nil {
			if err != io.EOF {
				log.Printf("[invm-agent] read: %v", err)
			}
			return
		}
		// Before the streaming verbs take over the connection. Close after
		// refusal so any trailing payload cannot be parsed as another request.
		if userVolumeOp(r.Op) && bootVolumes.pending() {
			_ = writeJSON(c, resp{Error: volErrVolumeBusy + ": an attached volume is not mounted after boot; restart the sandbox from the control plane"})
			return
		}
		// pty + file modes hijack the connection — after handshake reply, raw bytes flow.
		if r.Op == "pty" {
			handlePTY(c, r)
			return
		}
		if r.Op == "read_file" {
			handleReadFile(c, r)
			return
		}
		if r.Op == "write_file" {
			handleWriteFile(c, r)
			return
		}
		if r.Op == "replace_file" {
			handleReplaceFile(c, r)
			return
		}
		if r.Op == "stage_files" {
			handleStageFiles(c, r)
			return
		}
		// agent_upgrade replaces this process image with execve, so it cannot
		// go through the switch below: the reply has to be on the wire BEFORE
		// the handover, otherwise the caller sees a dropped connection and
		// cannot tell a successful upgrade from a crashed agent. prepare…
		// returns the handover as a closure precisely so the reply can go
		// first, and everything that can fail happens before it.
		if r.Op == "agent_upgrade" {
			out, commit, abort := prepareAgentUpgrade(r)
			if err := writeJSON(c, out); err != nil {
				log.Printf("[invm-agent] upgrade reply: %v", err)
				// The reply never left. Do NOT hand over on a connection the
				// caller is no longer reading — it would look like a crash.
				// abort() is mandatory here, not tidy-up: prepare has already
				// cleared FD_CLOEXEC on the vsock listener and on every managed
				// process's pipes so they would survive the exec that is now not
				// going to happen. Without the rollback, every process this
				// agent forks from here on — including the customer's own
				// `exec` — inherits a live handle on the control channel.
				if abort != nil {
					abort()
				}
				return
			}
			if commit != nil {
				commit() // execve; only returns if the handover failed
			}
			continue
		}
		// restore_init answers twice on this connection: once the guest is
		// reseeded and moved, then once its env and identity are in place
		// (restoreinit.go).
		if r.Op == "restore_init" {
			if err := handleRestoreInit(c, r); err != nil {
				log.Printf("[invm-agent] restore_init write: %v", err)
				return
			}
			continue
		}
		// exec with a reply cap writes its own frame, streamed from the capture
		// (execcap.go). Without one, exec answers below as it always has.
		if r.Op == "exec" && r.MaxOutputBytes > 0 {
			if err := handleExecCapped(c, r); err != nil {
				log.Printf("[invm-agent] write: %v", err)
				return
			}
			continue
		}
		var out resp
		switch r.Op {
		case "ping":
			// OK:true just proves THIS agent answered. The host reuses the
			// ping as its per-sandbox liveness probe, but liveness of the agent
			// is NOT the same as the in-VM runtime being ready — so we also
			// attach the runtime's own readiness (best-effort, loopback HTTP).
			out = resp{OK: true}
			if bootVolumes.pending() {
				out.RuntimeReady = new(bool)
				out.RuntimeReason = "volume_not_mounted"
			} else if ready, reason := probeRuntimeReady(); ready != nil {
				out.RuntimeReady = ready
				out.RuntimeReason = reason
			}
		case "exec":
			out = doExec(r.Cmd, r.TimeoutMs)
		case "reconfigure_net":
			out = doReconfigureNet(r)
		case "stat_file":
			out = doStatFile(r.Path)
		case "list_dir":
			out = doListDir(r.Path)
		case "delete_path":
			out = doDeletePath(r.Path, r.Recurse)
		case "mkdir":
			out = doMkdir(r.Path, r.Mode)
		case "prep_snapshot":
			out = doPrepSnapshot(r)
		// Quiesce the root filesystem so a host-side clone lands on a consistent
		// image rather than one that merely was consistent a moment ago. See
		// fsfreeze.go for the 2026-08-20 backup this exists for. Always paired:
		// the caller thaws, and the guest thaws itself if the caller never does.
		case "fs_freeze":
			out = doFsFreeze(r)
		case "fs_thaw":
			out = doFsThaw()
		case "disk_stats":
			out = doDiskStats()
		case "free_temp_space":
			out = doFreeTempSpace()
		case "grow_rootfs":
			out = doGrowRootfs() // growfs.go
		case "grow_rootfs_to":
			out = doGrowRootfsTo(r.Bytes) // growfs.go
		case "cpu_online":
			out = doCPUOnline() // compute.go
		// Managed processes. Unlike exec, these outlive the connection that
		// started them — the registry owns them, not this socket. See
		// procmgr.go and docs/internal/guest-proc-protocol.md.
		case "proc_start":
			out = doProcStart(r)
		case "proc_list":
			out = doProcList()
		case "proc_logs":
			out = doProcLogs(r)
		case "proc_stdin":
			out = doProcStdin(r)
		case "proc_signal":
			out = doProcSignal(r)
		case "proc_kill":
			out = doProcKill(r)
		case "proc_resize":
			out = doProcResize(r)
		case "proc_wait":
			out = doProcWait(r)
		case "agent_info":
			out = doAgentInfo()
		case "clock_set":
			out = doClockSet(r)
		case "reseed":
			out = doReseed(r)
		// A volume root's env and egress CA, kept in a tmpfs. See runenv.go.
		case "run_env":
			out = doRunEnv(r)
		// Volume disks, addressed by serial. See vol.go.
		case "vol_mount":
			out = doVolMount(r)
		case "vol_unmount":
			out = doVolUnmount(r)
		case "vol_busy":
			out = doVolBusy(r)
		case "vol_sync":
			out = doVolSync(r)
		case "vol_freeze":
			out = doVolFreeze(r)
		case "vol_thaw":
			out = doVolThaw(r)
		case "vol_apply":
			out = doVolApply(r)
		case "swap_files":
			out = doSwapFiles(r)
		case "swap_sqlite":
			out = doSwapSQLite(r)
		// Node shares: a volume's host replica over nodefs, no disk. See volshare.go.
		case "vol_share_mount":
			out = doVolShareMount(r)
		case "vol_share_unmount":
			out = doVolShareUnmount(r)
		default:
			out = resp{OK: false, Error: "unknown op: " + r.Op}
		}
		if err := writeJSON(c, out); err != nil {
			log.Printf("[invm-agent] write: %v", err)
			return
		}
	}
}

// How a terminal is given back when its shell has ended while something else still holds it: what is in it goes out, until
// nothing came for ptyQuiet. One that is written to all the time, or a caller that does not read, has ptyDrainMax.
const (
	ptyQuiet    = 100 * time.Millisecond
	ptyDrainMax = 5 * time.Second
)

// ptySize is the size that was asked for. A caller that names none, or none that a terminal can have, gets 80x24.
func ptySize(r req) *pty.Winsize {
	size := &pty.Winsize{Rows: 24, Cols: 80}
	if r.Rows > 0 && r.Rows <= math.MaxUint16 {
		size.Rows = uint16(r.Rows)
	}
	if r.Cols > 0 && r.Cols <= math.MaxUint16 {
		size.Cols = uint16(r.Cols)
	}
	return size
}

// handlePTY: after sending one ack JSON, the connection becomes a raw bidirectional
// PTY stream. Caller writes keystrokes; we write PTY output. It ends with the
// caller, or with the shell: a job that the shell left in the background keeps
// the terminal open for as long as it runs, but not the connection.
func handlePTY(c net.Conn, r req) {
	cmd := ptyShellCmd()
	if len(r.Cmd) > 0 {
		cmd = exec.Command(r.Cmd[0], r.Cmd[1:]...)
	} // caller-specified command overrides the default shell
	cmd.Env = append(childEnv(os.Environ()), "TERM=xterm-256color")
	var ptmx *os.File
	var err error
	if cmd, err = startWork(cmd, func(cmd *exec.Cmd) (err error) { ptmx, err = pty.StartWithSize(cmd, ptySize(r)); return err }); err != nil { // control.go
		writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	ended := make(chan struct{})
	go func() { _, _ = cmd.Process.Wait(); close(ended) }()
	defer func() { _ = ptmx.Close(); _ = cmd.Process.Kill(); <-ended }()
	_ = writeJSON(c, resp{OK: true})

	// Pipe both directions.
	gone, closed := make(chan struct{}), make(chan struct{})
	var steps atomic.Uint64                                 // of pty → user: odd while something that was read is not written yet
	go func() { _, _ = io.Copy(ptmx, c); close(gone) }()    // user → pty
	go func() { copyPTY(c, ptmx, &steps); close(closed) }() // pty → user
	select {
	case <-gone:
	case <-closed:
	case <-ended:
		drainPTY(closed, &steps)
	}
}

// copyPTY copies what is written to the terminal until it or the caller is gone, and counts each read and each write.
func copyPTY(to io.Writer, ptmx io.Reader, steps *atomic.Uint64) {
	buf := make([]byte, 32<<10)
	for {
		n, err := ptmx.Read(buf)
		if n > 0 {
			steps.Add(1)
			if _, werr := to.Write(buf[:n]); werr != nil {
				return
			}
			steps.Add(1)
		}
		if err != nil {
			return
		}
	}
}

// drainPTY returns when the terminal is empty: closed, or nothing under way for ptyQuiet.
func drainPTY(closed <-chan struct{}, steps *atomic.Uint64) {
	tick, end := time.NewTicker(ptyQuiet), time.After(ptyDrainMax)
	defer tick.Stop()
	for was := steps.Load(); ; {
		select {
		case <-closed:
			return
		case <-end:
			return
		case <-tick.C:
		}
		is := steps.Load()
		if is == was && is%2 == 0 {
			return
		}
		was = is
	}
}

// ptyShellCmd picks an interactive login shell for a terminal session, resilient
// to a user who deleted /bin in their own sandbox. On merged-usr images /bin is
// just a symlink to /usr/bin, so `rm -rf /bin` removes the symlink while the
// real shell survives at /usr/bin — but the old code hard-coded /bin/bash →
// /bin/sh, so the terminal would connect then instantly disconnect (pty.Start
// ENOENT). The selection logic lives in internal/shellpick so it is unit-tested
// independently of this Linux-only package.
func ptyShellCmd() *exec.Cmd {
	return exec.Command(shellpick.Resolve(shellpick.DefaultNames, shellpick.DefaultAbsPaths), "-l")
}

// doExec runs a command and returns its captured output. It is strictly
// synchronous (request/response): a command that backgrounds a child
// (`server & `) returns as soon as the FOREGROUND command exits — the whole
// process group is then killed, so a backgrounded grandchild does NOT keep the
// call hanging until timeout_ms. (To keep work running past the call, use a
// session/PTY, not run-code/exec.)
//
// Two design points that the old version got wrong:
//  1. We wait on the MAIN PROCESS exiting (cmd.Process.Wait), not on stdout
//     EOF. The old code set cmd.Stdout to a non-*os.File writer, which makes
//     Go's exec spawn an internal copy goroutine that cmd.Wait() blocks on
//     until EVERY descendant closes the inherited pipe — so `foo & ` hung the
//     full timeout even though foo's parent had already exited.
//  2. We run in a fresh process group (Setpgid) and kill the whole group
//     (negative pgid) on both exit and timeout, so no grandchild lingers.
//
// Either way we ALWAYS return a structured resp — never an empty body.
// outputDrainGrace bounds how long finish() waits for the command's output
// pipes to reach EOF after the command itself is done. The foreground command
// has already exited by then, so no further legitimate output is being
// produced and anything already written drains in microseconds; this only ever
// elapses when a setsid(2)-detached process is still holding the write end,
// where the alternative is blocking until that process exits. See finish().
const outputDrainGrace = 1 * time.Second

// detachGrace bounds how long finish() lets processes still in a finished
// command's group leave it (setsid) before the group is killed.
const detachGrace = 300 * time.Millisecond

// waitGroupDrain returns once no live process but the leader is left in pgid,
// or after max, polling every 5 ms.
func waitGroupDrain(pgid int, max time.Duration) {
	deadline := time.Now().Add(max)
	for processGroupHasLiveMembers(pgid) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
}

// execOut is one exec stream's capture. finish() seals it once the reply is
// built. Bytes that arrive later come from a detached process still holding the
// inherited pipe. They are read and discarded, never refused: closing the read
// end instead kills that process with SIGPIPE on its next write.
type execOut struct {
	mu     sync.Mutex
	buf    bytes.Buffer
	sealed bool
	// capture, when set, holds the bytes in chunks instead and counts them
	// against a cap shared by both streams (execcap.go). nil: buf, as always.
	capture *execCapture
	chunks  [][]byte
}

func (o *execOut) Write(p []byte) (int, error) {
	o.mu.Lock()
	if !o.sealed {
		if o.capture != nil {
			o.writeCapped(p)
		} else {
			o.buf.Write(p)
		}
	}
	o.mu.Unlock()
	return len(p), nil
}

// seal returns what was captured and discards everything after it.
func (o *execOut) seal() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.sealed = true
	return o.buf.String()
}

func doExec(args []string, timeoutMs int) resp {
	d := runExec(args, timeoutMs, nil)
	if d.early != nil {
		return *d.early
	}
	return d.reply(d.so.seal(), d.se.seal())
}

// execDone is a finished exec: its exit and both captures, not yet sealed.
// early is the whole answer when the command never ran.
type execDone struct {
	early    *resp
	exit     int
	timedOut bool
	so, se   *execOut
}

// reply is exec's answer for this run with these outputs.
func (d execDone) reply(stdout, stderr string) resp {
	out := resp{OK: !d.timedOut, ExitCode: d.exit, Stdout: stdout, Stderr: stderr}
	if d.timedOut {
		// Set ONLY when true. exec has never emitted a `timed_out` key on a
		// command that finished, and this reply is parsed by host agents and
		// CP builds older than this binary — a guest is upgraded independently
		// of everything that talks to it. exit_code also stays -1 here rather
		// than becoming 128+SIGKILL: on this verb -1 is the long-standing
		// "we killed it, there is no status" value and callers key off it.
		out.TimedOut = boolPtr(true)
		out.Error = "timeout"
	}
	return out
}

// runExec runs one command to completion (see doExec). capture, when set,
// bounds what both streams keep (execcap.go); nil keeps everything, as always.
func runExec(args []string, timeoutMs int, capture *execCapture) execDone {
	early := func(r resp) execDone { return execDone{early: &r} }
	if len(args) == 0 {
		return early(resp{OK: false, Error: "empty cmd"})
	}
	if timeoutMs == 0 {
		timeoutMs = 30000
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Env = childEnv(os.Environ())
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	outR, outW, e1 := os.Pipe()
	errR, errW, e2 := os.Pipe()
	if e1 != nil || e2 != nil {
		if outR != nil {
			outR.Close()
			outW.Close()
		}
		if errR != nil {
			errR.Close()
			errW.Close()
		}
		return early(resp{OK: false, Error: "pipe alloc failed", ExitCode: -1})
	}
	cmd.Stdout, cmd.Stderr = outW, errW

	// Shell convention: 127 = command not found. Without this, "bad-binary"
	// returned {ok:false, exit_code:0} — callers that check exit_code instead
	// of ok would think the command succeeded.
	var err error
	if cmd, err = startWork(cmd, (*exec.Cmd).Start); err != nil { // control.go
		outR.Close()
		outW.Close()
		errR.Close()
		errW.Close()
		return early(resp{OK: false, Error: err.Error(), ExitCode: 127})
	}
	// Parent drops its write ends; only the child tree holds them now, so the
	// read ends EOF exactly when the group's last fd-holder is gone.
	outW.Close()
	errW.Close()

	// Each copy owns its read end and closes it at EOF, which can be long after
	// the reply when a detached process holds the write end (see finish()).
	so, se := &execOut{capture: capture}, &execOut{capture: capture}
	var cw sync.WaitGroup
	cw.Add(2)
	go func() { defer cw.Done(); _, _ = io.Copy(so, outR); outR.Close() }()
	go func() { defer cw.Done(); _, _ = io.Copy(se, errR); errR.Close() }()

	pgid := cmd.Process.Pid // == new pgid (Setpgid with Pgid 0)
	killGroup := func() { _ = syscall.Kill(-pgid, syscall.SIGKILL) }

	done := make(chan *os.ProcessState, 1)
	go func() { st, _ := cmd.Process.Wait(); done <- st }()

	finish := func(st *os.ProcessState, timedOut bool) execDone {
		// A command that ended normally may have just forked the documented
		// detach, `setsid nohup cmd … &`: its child is still in our group until
		// it has exec'd setsid and called setsid(2), a millisecond or two after
		// the shell exits. Killing the group at once killed it first most of the
		// time (prod 2026-11-16: 4-6 of 20 such servers survived; the docs
		// recommend this form for a server behind a preview URL). Give whatever
		// is left in the group up to detachGrace to leave it; a plain `cmd &`
		// stays and is killed as before, a command that left nothing pays nothing.
		if !timedOut {
			waitGroupDrain(pgid, detachGrace)
		}
		killGroup() // reap backgrounded grandchildren so they can't linger/leak the pipe
		// kill(-pgid) canNOT reach a child that called setsid(2) — it left the
		// process group, which is the entire point of setsid. Such a process
		// keeps the pipe write end open, so waiting unconditionally for EOF
		// blocks until IT exits.
		//
		// Prod 2026-07-30, sbx_01KYS7ERCGSJK6K6SCP2VJ3VSG: a customer ran
		// `setsid nohup env … sh -c "cargo test … > /tmp/T.log 2>&1"` on a
		// perfectly healthy box. The command finished; this wait did not. The
		// reply never came and the host's read deadline fired 30s later, so the
		// customer saw `read unix @->…/vsock.sock: i/o timeout` — a hang
		// reported as a broken sandbox. Both this path and the timeout path go
		// through finish(), so both wedged.
		//
		// Drain what the command actually wrote, then stop waiting. `setsid
		// nohup … &` is how you start a long-running server, so the detached
		// process is deliberate and must be left alone: we return when the
		// COMMAND finishes, not when the last fd-holder does.
		//
		// Left alone includes its stdout. This used to close the read ends here,
		// and the detached process then died of SIGPIPE at its first write after
		// the reply. The server printed its banner, then vanished 10–60 s later
		// with no exit status, while launches that wrote nothing survived (prod,
		// 2026-10-18). nohup does not help, because it redirects only a terminal,
		// not a pipe. So the copies keep reading into sealed buffers until the
		// process lets go of the pipe.
		drained := make(chan struct{})
		go func() { cw.Wait(); close(drained) }()
		select {
		case <-drained:
			// Everything closed the pipe: the normal path, no added latency.
		case <-time.After(outputDrainGrace):
		}
		exit := 0
		if timedOut {
			exit = -1
		} else if st != nil {
			exit = st.ExitCode()
		}
		// The caller seals both captures at once, before anything else runs.
		return execDone{exit: exit, timedOut: timedOut, so: so, se: se}
	}

	select {
	case st := <-done:
		return finish(st, false)
	case <-time.After(time.Duration(timeoutMs) * time.Millisecond):
		killGroup()
		<-done // reap the now-killed main process
		return finish(nil, true)
	}
}

// doPrepSnapshot maximises KSM dedup yield on clones by:
//  1. sync(2) — flush dirty page cache to disk so it's not unique-dirty in the snapshot
//  2. drop_caches=3 — release page/dentry/inode caches; recoverable from disk on demand
//  3. madvise(MADV_DONTNEED) on a large zero-buffer — proactively releases physical pages
//
// Net effect after restore: each clone's memory image is mostly zero pages, which KSM
// merges to a single shared page across all clones. Per-clone unique bytes drops
// substantially.
func doPrepSnapshot(r req) resp {
	// 0. Optional secret/state scrub before the memory image is taken. Caller
	//    decides what to wipe — keeping this opt-in keeps the default behaviour
	//    fork-faithful (E2B semantic) while making it trivial for a
	//    caller that knows it's about to publish a template to nuke secrets.
	if r.ClearTmp {
		// Strip /tmp and /var/tmp contents but keep the dirs. ENOENT is fine
		// (tmpfs may have been freshly mounted).
		_ = exec.Command("sh", "-c", "rm -rf /tmp/* /tmp/.[!.]* /var/tmp/* /var/tmp/.[!.]* 2>/dev/null").Run()
	}
	// Both fail the op when they could not remove what was asked: the host then
	// refuses the snapshot rather than capture the secret (snapscrub.go).
	if r.ClearSSHKeys {
		if err := clearSSHKeysOnDisk(scrubRoot); err != nil {
			return resp{OK: false, Error: fmt.Sprintf("prep_snapshot clear_ssh_keys: %v", err)}
		}
	}
	if len(r.ScrubEnv) > 0 {
		if err := scrubEnvOnDisk(scrubRoot, r.ScrubEnv); err != nil {
			return resp{OK: false, Error: fmt.Sprintf("prep_snapshot scrub_env: %v", err)}
		}
	}

	// 1. Sync filesystem caches to disk. This is the crash-consistency point for
	// the host's atomic reflink backup; reporting OK after a failed sync creates
	// an archive that can need structural fsck repair only when a host is gone.
	if err := exec.Command(binPath("sync")).Run(); err != nil {
		return resp{OK: false, Error: fmt.Sprintf("prep_snapshot sync: %v", err)}
	}
	// 2. Drop page/dentry/inode caches (root-only proc file).
	_ = os.WriteFile("/proc/sys/vm/drop_caches", []byte("3"), 0644)
	// 3. Allocate a big zero buffer then MADV_DONTNEED it back. Forces the kernel to
	//    keep physical pages backed by the shared zero-page, which KSM trivially dedups.
	const buf = 64 * 1024 * 1024 // 64 MB
	mem, err := syscall.Mmap(-1, 0, buf, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANON)
	if err == nil {
		// Touch every page once to force allocation, then advise we don't need them.
		for i := 0; i < buf; i += 4096 {
			mem[i] = 0
		}
		_ = syscall.Madvise(mem, syscall.MADV_DONTNEED)
		_ = syscall.Munmap(mem)
	}
	return resp{OK: true}
}

// doReconfigureNet swaps the guest's network identity after a snapshot restore.
//
// CRITICAL: we run the ip commands in a goroutine AFTER the handler returns,
// because `ip addr flush` immediately tears down the TCP connection the host
// is reading the response on. So we MUST reply before changing the IP. The
// host serializes restores per snapshot (mutex), then verifies the new IP by
// dialing it — that's the actual confirmation, not the OK we return here.
//
// Inputs are validated before any `ip` command is shelled out: although
// exec.Command bypasses /bin/sh (no shell metachar parsing), `ip` itself
// can be coerced into surprising behaviour by malformed args (e.g.
// `ip route replace default via -h` prints help instead of failing).
// Reject anything that doesn't parse as IPv4 / a sane iface name.
var ifaceRe = regexp.MustCompile(`^[a-zA-Z0-9_.@-]{1,15}$`)

// binPath resolves a command to an absolute path across the usual sbin/bin
// dirs. CRITICAL: pt-init launches the invm-agent with an EMPTY $PATH, so
// bare exec.Command("ip") fails LookPath even though iproute2 IS installed —
// that silently broke reconfigure_net (the IP never applied → a warm-restored
// clone kept its snapshot-baked IP → unreachable at its routed IP → 502). Never
// rely on inherited PATH here.
func binPath(name string) string {
	for _, d := range []string{"/sbin", "/usr/sbin", "/bin", "/usr/bin", "/usr/local/sbin", "/usr/local/bin"} {
		p := filepath.Join(d, name)
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return p
		}
	}
	return name
}

// reconfigureNetMu serialises reconfigure_net's network changes (see its goroutine).
var reconfigureNetMu sync.Mutex

// netReqValid checks reconfigure_net's (and restore_init's) network fields and
// answers the interface and prefix length to apply, or what is wrong.
func netReqValid(r req) (iface string, mask int, bad string) {
	iface = r.Iface
	if iface == "" {
		iface = "eth0"
	}
	if !ifaceRe.MatchString(iface) {
		return "", 0, "invalid iface"
	}
	mask = r.Mask
	if mask == 0 {
		mask = 24
	}
	if mask < 0 || mask > 32 {
		return "", 0, "invalid mask"
	}
	if r.IP == "" {
		return "", 0, "ip required"
	}
	if ip := net.ParseIP(r.IP); ip == nil || ip.To4() == nil {
		return "", 0, "invalid ip"
	}
	if r.Gateway != "" {
		if gw := net.ParseIP(r.Gateway); gw == nil || gw.To4() == nil {
			return "", 0, "invalid gateway"
		}
	}
	if r.Mac != "" {
		if _, err := net.ParseMAC(r.Mac); err != nil {
			return "", 0, "invalid mac"
		}
	}
	return iface, mask, ""
}

func doReconfigureNet(r req) resp {
	iface, mask, bad := netReqValid(r)
	if bad != "" {
		return resp{OK: false, Error: bad}
	}
	if r.LiveMAC {
		go reconfigureNetLive(iface, mask, r)
		return resp{OK: true, LiveMAC: true}
	}

	steps := [][]string{}
	if r.Mac != "" {
		// A restored clone keeps the snapshot's baked MAC, shared by every clone
		// → the host bridge can deliver unicast to only one of them and the rest
		// stall on inbound. Re-stamp the host-allocated unique MAC. The change
		// needs the link down; the "up" step below re-raises it.
		steps = append(steps,
			[]string{"ip", "link", "set", iface, "down"},
			[]string{"ip", "link", "set", iface, "address", r.Mac},
		)
	}
	steps = append(steps,
		[]string{"ip", "addr", "flush", "dev", iface},
		[]string{"ip", "addr", "add", fmt.Sprintf("%s/%d", r.IP, mask), "dev", iface},
		[]string{"ip", "link", "set", iface, "up"},
	)
	if r.Gateway != "" {
		steps = append(steps, []string{"ip", "route", "replace", "default", "via", r.Gateway, "dev", iface})
	}
	go func() {
		// brief delay so the OK response makes it back over the now-doomed connection
		time.Sleep(20 * time.Millisecond)
		// One at a time: the host re-sends reconfigure_net every ~50 ms until it
		// sees the guest, and a copy that finds the MAC already stamped must not
		// put IPv4 on while the first is still waiting for the bounced link.
		reconfigureNetMu.Lock()
		// IPv6 before IPv4 (netconfApply's beforeIPv4): the host's verify reads
		// IPv4, so once it passes the guest's whole network is final.
		v6 := false
		// Native netlink first — works in EVERY image (no iproute2/python
		// dependency; slim images ship neither and used to silently end up
		// with no network at all). The `ip` command chain stays as fallback.
		if nerr := netconfApply(iface, r.IP, mask, r.Gateway, r.Mac, func() { netconf6Reconfigure(iface, r); v6 = true }); nerr != nil {
			log.Printf("[reconfigure_net] native netconf failed (%v) — falling back to ip(8)", nerr)
			for _, s := range steps {
				// Bounded: the lock is held, and a hung command would hold every
				// later reconfigure_net behind it.
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				out, err := exec.CommandContext(ctx, binPath(s[0]), s[1:]...).CombinedOutput()
				cancel()
				if err != nil {
					log.Printf("[reconfigure_net] %s failed: %v: %s", strings.Join(s, " "), err, string(out))
				}
			}
			// `ip addr flush` drops every family and a MAC step takes the link down,
			// so whatever IPv6 the hook put on is gone: apply it again.
			v6 = false
		}
		// The ip(8) fallback, or a native failure before the hook: IPv6 still
		// follows IPv4, never instead of it (the host's verify gate and every
		// ingress path are IPv4).
		if !v6 {
			netconf6Reconfigure(iface, r)
		}
		reconfigureNetMu.Unlock()
		// Provoke a gratuitous ARP so the host bridge learns the new IP→MAC binding immediately.
		_ = exec.Command(binPath("arping"), "-q", "-c", "1", "-A", "-I", iface, r.IP).Run()
	}()
	return resp{OK: true}
}

// reconfigureNetLive is reconfigure_net with live_mac (netmove.go): the move
// without a link bounce, at once (the reply travels over vsock, which the move
// does not touch), with its gratuitous ARP sent by the agent itself. The host
// sends it only as a verify's re-send after restore_init, to a guest that has
// usually moved already, so every step is one the guest still needs: the
// ip(8) fallback bounces only a MAC that is still wrong (with DAD off, and the
// link settled before IPv4), and touches IPv4 only when the address is not
// there. The address the host verifies stays the last change.
func reconfigureNetLive(iface string, mask int, r req) {
	reconfigureNetMu.Lock()
	defer reconfigureNetMu.Unlock()
	v6 := false
	rep, err := netconfApplyLive(iface, r.IP, mask, r.Gateway, r.Mac, func() { netconf6ReconfigureLive(iface, r); v6 = true })
	if err == nil {
		log.Printf("[reconfigure_net] live move: mac %s live=%t bounced=%t settled=%t link-local=%s garp=%t %dus", rep.MAC, rep.Live, rep.Bounced, rep.Settled, rep.LinkLocal, rep.GARP, rep.TookUs)
		return
	}
	log.Printf("[reconfigure_net] native live move failed (%v) — falling back to ip(8)", err)
	run := func(s ...string) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out, err := exec.CommandContext(ctx, binPath(s[0]), s[1:]...).CombinedOutput()
		cancel()
		if err != nil {
			log.Printf("[reconfigure_net] %s failed: %v: %s", strings.Join(s, " "), err, string(out))
		}
	}
	bounce := false
	if r.Mac != "" {
		if ifi, ierr := net.InterfaceByName(iface); ierr != nil || !strings.EqualFold(ifi.HardwareAddr.String(), r.Mac) {
			bounce = true
			dadOff(iface)
			run("ip", "link", "set", iface, "down")
			run("ip", "link", "set", iface, "address", r.Mac)
		}
	}
	has := hasIPv4(iface, r.IP)
	if !has {
		run("ip", "-4", "addr", "flush", "dev", iface)
	}
	var a6 *ip6Announce
	if ifi, ierr := net.InterfaceByName(iface); ierr == nil {
		a6 = startIP6Announce(ifi.Index)
		defer a6.close()
	}
	run("ip", "link", "set", iface, "up")
	if bounce {
		waitLinkSettled(iface)
	}
	if !v6 || bounce {
		netconf6ReconfigureLive(iface, r)
	}
	if a6 != nil {
		a6.wait()
	}
	if !has {
		run("ip", "addr", "add", fmt.Sprintf("%s/%d", r.IP, mask), "dev", iface)
	}
	if r.Gateway != "" {
		run("ip", "route", "replace", "default", "via", r.Gateway, "dev", iface)
	}
	if ifi, ierr := net.InterfaceByName(iface); ierr == nil {
		_ = nlSendGARP(ifi.Index, net.ParseIP(r.IP), ifi.HardwareAddr)
	}
}

func writeJSON(c net.Conn, v any) error {
	b, _ := json.Marshal(v)
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(b)))
	if _, err := c.Write(hdr); err != nil {
		return err
	}
	_, err := c.Write(b)
	return err
}

func readJSON(c net.Conn, v any, deadline time.Duration) error {
	if deadline > 0 {
		c.SetReadDeadline(time.Now().Add(deadline))
	} else {
		c.SetReadDeadline(time.Time{})
	}
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(c, hdr); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(hdr)
	if n > 16*1024*1024 {
		return fmt.Errorf("too large: %d", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(c, buf); err != nil {
		return err
	}
	return json.Unmarshal(buf, v)
}

// ───────────────────── file ops ─────────────────────
//
// Wire protocol for streaming reads/writes:
//   read_file:  client sends JSON req → server replies JSON {ok,size}; if ok, server
//               then writes `size` raw bytes followed by EOF (closes conn).
//               OPTIONAL ranged read: req may include {offset,limit}; when either
//               is >0 the ack is {ok,size,mode,returned,eof} where size = FULL file
//               size and returned = the byte count that follows (server seeks to
//               offset and streams min(limit, size-offset) bytes). Absent → the
//               whole-file ack/stream above, byte-for-byte unchanged.
//   write_file: client sends JSON req {path,size,mode} → server reads `size` raw bytes
//               from the conn → server replies JSON {ok}.
// stat/list/delete/mkdir are plain JSON request/response (no streaming).

func handleReadFile(c net.Conn, r req) {
	defer c.Close()
	if r.Path == "" {
		_ = writeJSON(c, resp{OK: false, Error: "path required"})
		return
	}
	if busy := volAwaitPath(r.Path); busy != "" {
		_ = writeJSON(c, resp{OK: false, Error: busy})
		return
	}
	f, err := os.Open(r.Path)
	if err != nil {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	if st.IsDir() {
		_ = writeJSON(c, resp{OK: false, Error: "is a directory"})
		return
	}
	// Ranged read — OPTIONAL. offset/limit absent (both 0) falls through to the
	// original whole-file path below, unchanged. When set, seek to offset and
	// stream at most `limit` bytes; Size stays the full file size (the total),
	// Returned reports how many bytes actually follow this ack.
	if r.Offset > 0 || r.Limit > 0 {
		full := st.Size()
		off := r.Offset
		if off < 0 {
			off = 0
		}
		if off > full {
			off = full
		}
		n := full - off
		if r.Limit > 0 && r.Limit < n {
			n = r.Limit
		}
		if _, err := f.Seek(off, io.SeekStart); err != nil {
			_ = writeJSON(c, resp{OK: false, Error: err.Error()})
			return
		}
		if err := writeJSON(c, resp{OK: true, Size: full, Mode: uint32(st.Mode().Perm()), Returned: n, EOF: off+n >= full}); err != nil {
			return
		}
		if n > 0 {
			_, _ = io.CopyN(c, f, n)
		}
		return
	}
	if err := writeJSON(c, resp{OK: true, Size: st.Size(), Mode: uint32(st.Mode().Perm())}); err != nil {
		return
	}
	// Stream raw bytes after the JSON ack.
	_, _ = io.Copy(c, f)
}

func handleWriteFile(c net.Conn, r req) {
	defer c.Close()
	if r.Path == "" {
		_ = writeJSON(c, resp{OK: false, Error: "path required"})
		return
	}
	if r.Root == "" {
		if busy := volAwaitPath(r.Path); busy != "" {
			_ = writeJSON(c, resp{OK: false, Error: busy})
			return
		}
	}
	if r.Size < 0 {
		_ = writeJSON(c, resp{OK: false, Error: "negative size"})
		return
	}
	// Root (volume sync): no symlink below the mount is followed (beneath.go).
	dir := plainDir()
	if r.Root != "" {
		d, err := beneathDir(r.Root, r.Path, true)
		if err != nil {
			_ = writeJSON(c, resp{OK: false, Error: err.Error()})
			return
		}
		defer d.close()
		dir = d
	} else if err := os.MkdirAll(filepathDir(r.Path), 0755); err != nil {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	mode := os.FileMode(r.Mode)
	if mode == 0 {
		mode = 0644
	}
	f, err := dir.open(r.Path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	// Read exactly r.Size bytes from the conn into the file.
	if r.Size > 0 {
		if _, err := io.CopyN(f, c, r.Size); err != nil {
			f.Close()
			_ = writeJSON(c, resp{OK: false, Error: err.Error()})
			return
		}
	}
	// O_CREATE's mode only reaches a file this open created; an overwrite
	// keeps the old mode. Applied after the bytes, so a refused chmod cannot
	// leave a truncated file behind it.
	got, err := writtenFileMode(f, r.Path, r.SetMode, r.Mode)
	if err != nil {
		f.Close()
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	if err := f.Close(); err != nil {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	_ = writeJSON(c, resp{OK: true, Size: r.Size, Mode: uint32(mode), FileMode: &got})
}

// writtenFileMode applies `mode` to an open file when `set` (fchmod: the exact
// bits, setuid/setgid/sticky included, with no umask) and returns the bits the
// file then has. Called on the open descriptor, so it is the file just written
// even when the name is a symlink or was renamed meanwhile.
func writtenFileMode(f *os.File, path string, set bool, mode uint32) (uint32, error) {
	rc, err := f.SyscallConn()
	if err != nil {
		return 0, err
	}
	var st syscall.Stat_t
	var opErr error
	if err := rc.Control(func(fd uintptr) {
		if set {
			if e := syscall.Fchmod(int(fd), mode&0o7777); e != nil {
				opErr = &os.PathError{Op: "chmod", Path: path, Err: e}
				return
			}
		}
		if e := syscall.Fstat(int(fd), &st); e != nil {
			opErr = &os.PathError{Op: "stat", Path: path, Err: e}
		}
	}); err != nil {
		return 0, err
	}
	if opErr != nil {
		return 0, opErr
	}
	return st.Mode & 0o7777, nil
}

// replaceTempName — the name replace_file writes into before the rename.
//
// FIXED WIDTH, 38 bytes, whatever the destination is called: ".pt-repl." + 8
// hex of the base name's digest + "." + 16 hex of randomness + ".tmp". An
// earlier shape embedded the base name itself, which made the temp name ~32
// bytes longer than the destination's — so a perfectly legal 230-character
// filename overran NAME_MAX (255) and the replace failed with ENAMETOOLONG on a
// file the plain write path handles without complaint. The digest keeps the
// hint (an orphan still points at what it was replacing, via the same hash) at
// a length that cannot grow.
//
// The ".pt-repl." prefix and ".tmp" suffix are the recognisable part: a sweep
// added later matches on those, not on the middle.
func replaceTempName(dir, base, nonce string) string {
	sum := sha256.Sum256([]byte(base))
	return dir + "/.pt-repl." + hex.EncodeToString(sum[:4]) + "." + nonce + ".tmp"
}

// replaceTempNonce names the temp file's random suffix. A var so a test can pin
// it and drive the O_EXCL collision path deterministically; nothing else should
// replace it.
var replaceTempNonce = func() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// How many names to try before giving up on O_EXCL. A collision needs a 64-bit
// guess, so >1 attempt only ever fires for a pinned nonce or a hostile guest.
const replaceTempAttempts = 8

// handleReplaceFile — `replace_file`: an atomic whole-file replace.
//
// Same wire shape as write_file (JSON header, then exactly r.Size raw bytes),
// but the destination is NEVER opened in place. The bytes land in a sibling
// temp file, which is fsynced and then renamed over the target. A concurrent
// reader — possibly another sandbox on a shared mount —
// therefore observes either the whole old file or the whole new one. write_file
// opens O_TRUNC first, so the same reader can observe a zero-length or
// half-written file, and two writers to one path tear each other's bytes, with
// both writes reporting success.
//
// This is a SEPARATE op rather than a flag on write_file on purpose: an agent
// that predates it answers "unknown op: replace_file" and the caller fails
// closed, instead of silently getting the in-place write it asked not to have.
//
// Deliberate behavioural differences from write_file — they are why atomic
// replace is NOT the default:
//
//   - a symlink at `path` is REPLACED by a regular file; write_file follows the
//     link and writes through to its target.
//   - hard links to the old inode keep the OLD bytes; write_file updates every
//     link, because it keeps writing the same inode.
//   - ownership and permissions of the old file are NOT inherited: the new file
//     is created fresh with the requested mode (0644 by default, less the
//     umask; exactly the requested mode with set_mode) and this agent's uid/gid.
//   - anything holding an open fd on the old file keeps reading the old bytes
//     forever, since it is now an unlinked inode rather than a truncated one.
//   - a directory at `path` is an error (EISDIR) — write_file also fails there,
//     but here we refuse before creating anything at all.
//
// Crash recovery: if the agent dies between creating the temp file and the
// rename, the target is untouched and an orphan ".pt-repl.<hash>.<hex>.tmp"
// stays in the directory. Cleaning those up is the CALLER's job in this
// version; the naming convention is fixed precisely so a sweep can be added
// later. No sweep is done here on purpose — a guest that deleted temp files it
// did not create would race a replace in flight from another writer to the
// same directory.
func handleReplaceFile(c net.Conn, r req) {
	defer c.Close()
	fail := func(err error) {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
	}
	if r.Path == "" {
		_ = writeJSON(c, resp{OK: false, Error: "path required"})
		return
	}
	if r.Size < 0 {
		_ = writeJSON(c, resp{OK: false, Error: "negative size"})
		return
	}
	if r.Root == "" {
		if busy := volAwaitPath(r.Path); busy != "" {
			_ = writeJSON(c, resp{OK: false, Error: busy})
			return
		}
	}
	// A trailing slash and an existing directory are both "the target is a
	// directory". Checked BEFORE MkdirAll so a refused request creates nothing:
	// filepathDir("/a/b/") is "/a/b", and MkdirAll would otherwise conjure the
	// very directory we are about to reject.
	if strings.HasSuffix(r.Path, "/") {
		fail(&os.PathError{Op: "replace_file", Path: r.Path, Err: syscall.EISDIR})
		return
	}
	if st, err := os.Lstat(r.Path); err == nil && st.IsDir() {
		fail(&os.PathError{Op: "replace_file", Path: r.Path, Err: syscall.EISDIR})
		return
	}
	dir := filepathDir(r.Path)
	// Root (volume sync): the temp file and the rename are both relative to
	// the directory resolved beneath the mount, never through a symlink.
	at := plainDir()
	if r.Root != "" {
		d, err := beneathDir(r.Root, r.Path, true)
		if err != nil {
			fail(err)
			return
		}
		defer d.close()
		at = d
	} else if err := os.MkdirAll(dir, 0755); err != nil {
		fail(err)
		return
	}
	mode := os.FileMode(r.Mode)
	if mode == 0 {
		mode = 0644
	}
	// The temp file MUST live in the destination's own directory: rename() is
	// only the metadata-only, atomic operation we are relying on within one
	// directory of one filesystem. A cross-directory temp risks EXDEV (and on a
	// network mount, a copy that is exactly the torn write we are removing).
	var tmp *os.File
	var tmpPath string
	for attempt := 0; ; attempt++ {
		nonce, err := replaceTempNonce()
		if err != nil {
			fail(err)
			return
		}
		candidate := replaceTempName(dir, filepath.Base(r.Path), nonce)
		f, err := at.open(candidate, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err == nil {
			tmp, tmpPath = f, candidate
			break
		}
		// O_EXCL lost to an existing name: try another nonce. Any other error
		// (ENOENT, EACCES, EROFS, ENOSPC) is the request's answer.
		if !os.IsExist(err) {
			fail(err)
			return
		}
		if attempt+1 >= replaceTempAttempts {
			fail(err)
			return
		}
	}
	// Everything from here removes the temp file on the way out: the target has
	// not been touched yet, and must stay untouched on every failure.
	if r.Size > 0 {
		if _, err := io.CopyN(tmp, c, r.Size); err != nil {
			tmp.Close()
			_ = at.remove(tmpPath)
			fail(err)
			return
		}
	}
	// The mode, on the temp file before it is published: a refused chmod
	// leaves the target untouched like every other failure here.
	got, err := writtenFileMode(tmp, r.Path, r.SetMode, r.Mode)
	if err != nil {
		tmp.Close()
		_ = at.remove(tmpPath)
		fail(err)
		return
	}
	// fsync BEFORE the rename, not after: the rename is what publishes the
	// bytes, so the winner has to be durable before it becomes visible. The
	// other order can leave a renamed file full of zeroes after a crash.
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		_ = at.remove(tmpPath)
		fail(err)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = at.remove(tmpPath)
		fail(err)
		return
	}
	if err := at.rename(tmpPath, r.Path); err != nil {
		_ = at.remove(tmpPath)
		fail(err)
		return
	}
	_ = writeJSON(c, resp{OK: true, Size: r.Size, Mode: uint32(mode), Atomic: true, FileMode: &got})
}

func doStatFile(path string) resp {
	if path == "" {
		return resp{OK: false, Error: "path required"}
	}
	if busy := volAwaitPath(path); busy != "" {
		return resp{OK: false, Error: busy}
	}
	st, err := os.Stat(path)
	if err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true, Size: st.Size(), Mode: uint32(st.Mode().Perm()), IsDir: st.IsDir(), Mtime: st.ModTime().UnixMilli()}
}

func doListDir(path string) resp {
	if path == "" {
		return resp{OK: false, Error: "path required"}
	}
	if busy := volAwaitPath(path); busy != "" {
		return resp{OK: false, Error: busy}
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	out := make([]fileEntry, 0, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, fileEntry{
			Name:  e.Name(),
			Size:  info.Size(),
			Mode:  uint32(info.Mode().Perm()),
			IsDir: info.IsDir(),
		})
	}
	return resp{OK: true, Entries: out}
}

func doDeletePath(path string, recurse bool) resp {
	if path == "" || path == "/" {
		return resp{OK: false, Error: "refusing"}
	}
	if busy := volAwaitPath(path); busy != "" {
		return resp{OK: false, Error: busy}
	}
	var err error
	if recurse {
		err = os.RemoveAll(path)
	} else {
		err = os.Remove(path)
	}
	if err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

func doMkdir(path string, mode uint32) resp {
	if path == "" {
		return resp{OK: false, Error: "path required"}
	}
	if busy := volAwaitPath(path); busy != "" {
		return resp{OK: false, Error: busy}
	}
	m := os.FileMode(mode)
	if m == 0 {
		m = 0755
	}
	if err := os.MkdirAll(path, m); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

// doDiskStats returns the guest rootfs statfs snapshot. Called every few
// seconds by the host-agent from outside the VM and forwarded to the CP so
// the reconciler can emit vm_disk_pressure events well before in-VM services
// start ENOSPC-ing. statfs is a ~µs syscall; safe to poll at ≤5 s intervals.
func doDiskStats() resp {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	// f_blocks/f_bavail are uint32 on some archs and uint64 on others;
	// converting via int64() keeps the JSON shape consistent.
	total := int64(st.Blocks) * int64(st.Bsize)
	avail := int64(st.Bavail) * int64(st.Bsize)
	used := total - avail
	pct := 0
	if total > 0 {
		pct = int((used * 100) / total)
	}
	return resp{OK: true, Disk: &diskStats{TotalBytes: total, AvailBytes: avail, UsedPct: pct}}
}

// runtimeHealthURL is the in-VM runtime's own readiness endpoint, reached over
// loopback from inside the guest. This is the surface a wake/claim ultimately
// depends on: the Kortix opencode daemon exposes /kortix/health here and answers
// 200 only once its initial opencode session has come up. The same port+path is
// what seedBaker's readyHttp gates a warm-pool snapshot on. Hardcoded (project
// rule: no env knobs) — a missing/other-image runtime simply yields UNKNOWN.
const runtimeHealthURL = "http://127.0.0.1:8000/kortix/health"

// runtimeProbeClient is a dedicated short-timeout client so a wedged runtime
// (accepts the TCP connection but never responds) can't stall the ping reply —
// the host's guestProbe waits at most ~2s on the whole vsock exchange.
var runtimeProbeClient = &http.Client{Timeout: 1200 * time.Millisecond}

// probeRuntimeReady reports the TRUE readiness of the in-VM runtime, distinct
// from "this agent is alive". Tri-state:
//
//	nil                       — UNKNOWN: no runtime endpoint on this image
//	                            (connection refused / no listener / unparseable),
//	                            e.g. a generic non-Kortix template. The caller
//	                            MUST treat this as "no opinion", never as dead —
//	                            otherwise every plain sandbox false-flags.
//	(&true, "")               — runtime answered ready (HTTP 2xx).
//	(&false, "<reason>")      — runtime answered but reports NOT ready. reason is
//	                            the body's "reason" field when present (e.g.
//	                            "initial_opencode_session_failed"), else a short
//	                            synthetic reason derived from the status code.
//
// This is the crux of the fix: a runtime that has failed to initialize and can
// never become ready keeps its agent HTTP surface up and answers readiness
// probes with {"error":"sandbox runtime not ready","reason":...}. By surfacing
// that reason here — instead of the host flattening a live agent to
// agent_ready:true — an operator can diagnose runtime_not_ready_timeout wakes
// without exec'ing into the VM.
func probeRuntimeReady() (ready *bool, reason string) {
	resp, err := runtimeProbeClient.Get(runtimeHealthURL)
	if err != nil {
		// Connection refused / no listener / timeout dialing → this image has
		// no known runtime health surface, or it isn't up yet. UNKNOWN, not dead.
		return nil, ""
	}
	defer resp.Body.Close()
	// Cap the read so a misbehaving endpoint can't stream unbounded data into
	// the agent (which forwards this reason all the way to the CP row).
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	return interpretRuntimeHealth(resp.StatusCode, body)
}

// interpretRuntimeHealth turns one /kortix/health response into the tri-state
// verdict. Split out as a pure function so the test drives the REAL decision
// with the REAL bodies the daemon emits — a sibling guard in this codebase was
// tested against a re-implementation and shipped a regression as a result.
func interpretRuntimeHealth(statusCode int, body []byte) (ready *bool, reason string) {
	// THE VERDICT IS IN THE BODY, NOT THE STATUS LINE.
	//
	// This used to return true for ANY 2xx — it read the body and then discarded
	// it on the success path. But /kortix/health is the DAEMON's own liveness
	// probe, and it answers 200 unconditionally by design; its source says so
	// outright: "Always returns 200 even when opencode is down — this is the
	// daemon's own liveness probe, not opencode's."
	//
	// So the check could only ever answer true. Measured on prod 2026-08-06:
	// across 4286 sandboxes, runtimeReady=false had NEVER been recorded once and
	// runtimeReason was null 4286/4286. Reproduced live by killing opencode in a
	// real sandbox: 149 of 150 samples were
	//     200 {"status":"starting","runtimeReady":false}
	// — i.e. the runtime was telling us it was not ready, in the body, and we
	// reported ready anyway. That is the exact wedged-runtime case this field was
	// added for (a runtime whose initial session failed keeps its agent up and
	// answering while every wake times out), and it was invisible the whole time.
	//
	// Note the daemon emits boot_error, NOT reason/error — so the old non-2xx
	// parse below would have missed the explanation even when it did fire.
	f := false
	var parsed struct {
		RuntimeReady *bool  `json:"runtimeReady"`
		Status       string `json:"status"`
		BootError    string `json:"boot_error"`
		Reason       string `json:"reason"`
		Error        string `json:"error"`
	}
	parsedOK := json.Unmarshal(body, &parsed) == nil

	// firstReason picks the most specific explanation the runtime offered.
	firstReason := func(fallback string) string {
		for _, s := range []string{parsed.BootError, parsed.Reason, parsed.Error, parsed.Status} {
			if strings.TrimSpace(s) != "" {
				return truncReason(s)
			}
		}
		return fallback
	}

	if statusCode >= 200 && statusCode < 300 {
		// No runtimeReady field → this is not a health surface we know how to
		// read (a foreign image that merely happens to serve :8000). UNKNOWN,
		// never false: turning "I can't tell" into "broken" would false-flag
		// every non-Kortix template.
		if !parsedOK || parsed.RuntimeReady == nil {
			return nil, ""
		}
		if *parsed.RuntimeReady {
			t := true
			return &t, ""
		}
		return &f, firstReason("runtime_not_ready")
	}

	// Non-2xx: the runtime is up enough to answer but declares itself not ready.
	if parsedOK {
		if r := firstReason(""); r != "" {
			return &f, r
		}
	}
	return &f, fmt.Sprintf("runtime_http_%d", statusCode)
}

// truncReason bounds the reason string so a hostile/buggy runtime can't bloat
// the metadata row the CP persists per heartbeat.
func truncReason(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 200 {
		return s[:200]
	}
	return s
}

// doFreeTempSpace runs a conservative, image-agnostic cleanup of paths
// every Linux distro treats as ephemeral by convention: /tmp and /var/tmp.
//
// What we DO NOT do:
//   - touch /workspace (user data — never)
//   - pattern-match on specific runtime detritus (bun PTY .so, opencode
//     WAL, browser caches, etc). Those are application bugs to fix in the
//     image; coding their paths in here is hot-patch slop and only helps
//     one image's flavor of leak. If a template repeatedly fills /tmp
//     within the threshold, the right fix is on the template (mount /tmp
//     as tmpfs in pt-init — we do that since this commit) or on the
//     leaking app.
//
// What we DO:
//   - regular files (not directories) in /tmp and /var/tmp
//   - that haven't been modified for > 24 h (tunable via env in pt-init
//     if a template ever wants a different window)
//
// Skipping directories is deliberate: many services keep per-run state
// dirs in /tmp (s6 holders, X11 sockets, dnf locks). Conservative beats
// clever for a self-heal triggered from outside the VM.
func doFreeTempSpace() resp {
	var freed int64
	cutoff := time.Now().Add(-24 * time.Hour)
	for _, dir := range []string{"/tmp", "/var/tmp"} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			p := dir + "/" + e.Name()
			fi, err := os.Stat(p)
			if err != nil || fi.ModTime().After(cutoff) {
				continue
			}
			if err := os.Remove(p); err == nil {
				freed += fi.Size()
			}
		}
	}
	return resp{OK: true, FreedBytes: freed}
}

// filepathDir returns the directory portion of a path without importing path/filepath
// (kept tiny on purpose; in-VM agent is meant to be small).
func filepathDir(p string) string {
	for i := len(p) - 1; i >= 0; i-- {
		if p[i] == '/' {
			if i == 0 {
				return "/"
			}
			return p[:i]
		}
	}
	return "."
}
