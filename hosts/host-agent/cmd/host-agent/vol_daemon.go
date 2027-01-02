package main

// The volume daemon (vold) runs as a child process of host-agent, started from
// this same binary as `host-agent __vold`. It serves every volume mount's ublk
// device, so it must outlive agent restarts: a device whose server dies does
// not fail IO, it stalls it until the server is back. The unit's
// KillMode=process means a restart signals the agent alone, and the child
// keeps serving. A new agent reconnects to the running daemon over its unix
// socket; if the daemon's build differs, the agent asks it to hand off and
// starts the new build, which recovers every device (~100 ms of stalled IO,
// once per deploy). The old daemon first finishes the commits it has in
// flight (vold.Daemon.Handoff), and holds its lock until it exits: exactly one
// daemon serves the mounts at any time, and no commit is split between two.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const voldSubcommand = "__vold"

var (
	volHelperPath = "/usr/local/bin/pt-volfs"

	// volClient is nil until the daemon is up; every volume path checks it.
	volClientMu sync.RWMutex
	volClientV  *vold.Client

	volCapable    atomic.Bool  // heartbeat volV
	volL1Bytes    atomic.Int64 // heartbeat volL1Bytes, refreshed by the supervisor
	volL1MaxBytes atomic.Int64 // the L1 limit: disk the cache may still take
	volOverlay    atomic.Int64 // bytes in the overlays of read/write mounts
	volDaemonPid  atomic.Int64 // the daemon the client talks to, watched for exit
	volLastL2Wire atomic.Pointer[regionalCacheHeartbeatConfig]
	// volUnflushedWire is the heartbeat's volUnflushed list, refreshed by the
	// supervisor: every generation on this host that holds data not yet on
	// the volume.
	volUnflushedWire atomic.Pointer[[]volUnflushedMount]
	// volSaveWire is the heartbeat's volSave list (volSaveList): every
	// writable mount's dirty bytes, and for the single-writer mounts whose
	// policy asks for it the age of their oldest unsaved write (ptxp-v2 P1,
	// the work RPO).
	volSaveWire atomic.Pointer[[]volSaveMount]
	// volSaveAt is when volSaveWire was last refreshed (a monoclock stamp).
	volSaveAt atomic.Int64
)

// volSaveFresh bounds the age of a volSave list the heartbeat calls complete
// (volSaveAll). The control plane reads a mount missing from a complete list
// as one this host no longer holds, and in time ends an unflushed row on it;
// a list left over from before the daemon stopped answering stats could miss
// a mount opened since.
const volSaveFresh = time.Minute

// volSaveListFresh reports whether volSaveWire was refreshed within
// volSaveFresh.
func volSaveListFresh() bool { return monoclock.Since(volSaveAt.Load()) < volSaveFresh }

// noteVolSaveFresh marks volSaveWire refreshed now.
func noteVolSaveFresh() { volSaveAt.Store(monoclock.Now()) }

// volSaveMount is one entry of the heartbeat's volSave.
type volSaveMount struct {
	MountID      string `json:"mountId"`
	Generation   int    `json:"generation"`
	DirtyBytes   int64  `json:"dirtyBytes"`
	UnsavedSince string `json:"unsavedSince,omitempty"` // RFC 3339; absent: every write is saved
	LastCommitAt string `json:"lastCommitAt,omitempty"`
	Backpressure bool   `json:"backpressure,omitempty"`
	Error        string `json:"error,omitempty"`
	// SaveSeq (vold MountStats.SaveSeq) orders this sample against the
	// figure a commit sent with its submit: the control plane keeps the
	// newer of the two.
	SaveSeq int64 `json:"saveSeq,omitempty"`
}

// volSaveList is the heartbeat's volSave: every writable mount the daemon
// holds, closed and unflushed ones included, with its dirty bytes. Those
// count the frozen epochs a commit is still uploading, so the control plane
// shows a big commit as unsaved until it lands; without them a non-RPO mount
// read dirty 0 for the whole upload. The unsaved age, backpressure and error
// stay with the mounts whose policy asks for them (ReportSave), and every
// mount with a bounded RPO (M0: RpoTargetS, the host default included).
func volSaveList(mounts []vold.MountInfo) []volSaveMount {
	save := []volSaveMount{}
	for _, m := range mounts {
		if m.ReadOnly || m.VolumeDeleted {
			continue // a deleted volume has nothing left to save
		}
		e := volSaveMount{MountID: m.MountID, Generation: m.Generation, DirtyBytes: m.DirtyBytes, SaveSeq: m.SaveSeq}
		if !m.LastCommitAt.IsZero() {
			e.LastCommitAt = m.LastCommitAt.UTC().Format(time.RFC3339Nano)
		}
		if !m.ReportSave && m.RpoTargetS <= 0 {
			// A clean mount's thaw noise (the superblocks a freeze rewrites)
			// is never committed: it is nothing to save.
			if m.Clean {
				e.DirtyBytes = 0
			}
			save = append(save, e)
			continue
		}
		e.Backpressure = m.Backpressure
		if !m.UnsavedSince.IsZero() && !m.Clean {
			e.UnsavedSince = m.UnsavedSince.UTC().Format(time.RFC3339Nano)
		}
		if len(m.LastError) > 500 {
			e.Error = m.LastError[:500]
		} else if !m.Clean {
			e.Error = m.LastError
		}
		save = append(save, e)
	}
	return save
}

// volUnflushedMount is one entry of the heartbeat's volUnflushed: a mount
// generation whose overlays or queued side commits are not yet on the
// volume's head. The CP keeps a mount's state from its mount reports; this
// list is the host's own view, for operators reading the heartbeat.
type volUnflushedMount struct {
	MountID     string `json:"mountId"`
	Generation  int    `json:"generation"`
	SandboxID   string `json:"sandboxId,omitempty"`
	DirtyBytes  int64  `json:"dirtyBytes"`
	PendingJobs int    `json:"pendingJobs"`
	Closed      bool   `json:"closed"`
	Error       string `json:"error,omitempty"`
	// Fenced: the mount's I/O fails, its state lock held for minutes (vold
	// Mount.Wedge); Error says why. Listed whatever it holds, so the
	// control plane never reads its sandbox as healthy with a dead disk.
	Fenced bool `json:"fenced,omitempty"`
}

// volReportUnflushed: m goes in the heartbeat's volUnflushed list.
func volReportUnflushed(m vold.MountInfo) bool {
	if m.VolumeDeleted {
		return false // nothing left to save: its volume was deleted
	}
	// A fenced mount, or a root disk stuck as long as one is fenced after
	// (it never is: volFenceStuckMounts), is reported whatever it holds.
	if m.Wedged || (volIsRootMount(m) && m.Stale && time.Duration(m.StaleMs)*time.Millisecond >= volMountLockedMax) {
		return true
	}
	if m.ReadOnly || (m.Clean && len(m.PendingJobIDs) == 0) {
		return false
	}
	// A live mount with fresh writes is left out: its commit is on its way.
	return m.Unflushed || m.Closed || len(m.PendingJobIDs) > 0
}

// voldEnvKey carries the spawning agent's env fingerprint into the daemon,
// which reports it back with its version.
const voldEnvKey = "PT_VOLD_ENV_FP"

// voldEnvFingerprint hashes the environment the daemon runs with: the object
// store credentials and endpoints, the volume and cache settings, anything
// host.env sets. A daemon adopted across an agent restart keeps the env it
// was spawned with, so a change (rotated S3 keys) must hand off to a new one.
func voldEnvFingerprint(env []string) string {
	var keep []string
	for _, kv := range env {
		k, _, _ := strings.Cut(kv, "=")
		if k == voldEnvKey {
			continue
		}
		if strings.HasPrefix(k, "PT_") || strings.HasPrefix(k, "AWS_") || k == "REGION" || k == "ZONE" || k == "HOST_ID" {
			keep = append(keep, kv)
		}
	}
	sort.Strings(keep)
	sum := sha256.Sum256([]byte(strings.Join(keep, "\x00")))
	return hex.EncodeToString(sum[:8])
}

// voldBuildID is what the daemon answers to a version probe: the agent build
// plus the env fingerprint it was spawned with.
func voldBuildID(version, envFP string) string {
	if envFP == "" {
		return version
	}
	return version + "+env." + envFP
}

func volDataDir() string { return filepath.Join(dataRoot, "vol") }

// volMetaDiskBytes bounds the on-disk index page cache: PT_VOLD_META_DISK_GB
// (0 turns it off), default 16 GiB.
func volMetaDiskBytes() int64 {
	if v := os.Getenv("PT_VOLD_META_DISK_GB"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
			return n << 30
		}
	}
	return 16 << 30
}

// volRunDir holds the daemon's socket and lock. It is on tmpfs, not the data
// disk: binding a unix socket creates an inode, and on a full data disk that
// failed with ENOSPC, so a daemon that died while the disk was full could not
// come back to serve its mounts until an operator freed space (rig,
// 2026-10-07: "bind: no space left on device" 120 times per 30 s). Everything
// else the daemon touches at startup only opens existing files or tolerates
// a failed write. A data root other than the default gets its own directory,
// so two agents on one machine keep separate daemons.
func volRunDir() string {
	if dataRoot == "/var/platinum/data" {
		return filepath.Join(volRunBase, "vol")
	}
	sum := sha256.Sum256([]byte(dataRoot))
	return filepath.Join(volRunBase, "vol-"+hex.EncodeToString(sum[:4]))
}

// volRunBase is the tmpfs directory volRunDir lives under (a var for tests).
var volRunBase = "/run/platinum"

func volSocketPath() string { return filepath.Join(volRunDir(), "vold.sock") }
func volLockPath() string   { return filepath.Join(volRunDir(), "vold.lock") }

// volLegacySocketPath and volLegacyLockPath are where builds before the move
// kept them. The agent still looks for a daemon there, so it can adopt or hand
// off a daemon started by an older build, and the daemon still answers and
// locks there, so an older agent (a rollback) finds it too and two daemons
// never serve the same mounts.
func volLegacySocketPath() string { return filepath.Join(volDataDir(), "vold.sock") }
func volLegacyLockPath() string   { return filepath.Join(volDataDir(), "vold.lock") }

// volLockDaemon takes the daemon's locks: the runtime one, created if needed,
// and the legacy one when it exists (never created, so a full disk cannot
// fail it). Holding both keeps a daemon of either layout from starting next to
// this one. The files stay open for the life of the process. It runs before
// Recover: a daemon that finds a lock held exits without touching a mount, as
// the one holding it may be mid-commit on them (Daemon.Handoff).
func volLockDaemon() error {
	if err := os.MkdirAll(volRunDir(), 0o700); err != nil {
		return err
	}
	lock, err := volFlock(volLockPath(), true)
	if err != nil {
		return err
	}
	volDaemonLocks = append(volDaemonLocks, lock)
	// The holder's pid, for the refusal of the next daemon and for operators,
	// and its start time: the agent's zombie watch acts on this process only
	// (vol_zombie.go), never on a later one that reused the pid.
	if err := lock.Truncate(0); err == nil {
		_, _ = lock.WriteAt([]byte(fmt.Sprintf("%d %d\n", os.Getpid(), volStartTime(os.Getpid()))), 0)
	}
	legacy, err := volFlock(volLegacyLockPath(), false)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	volDaemonLocks = append(volDaemonLocks, legacy)
	return nil
}

// volFlock opens path (creating it when create) and takes its exclusive
// flock without waiting. Refused, it names the holder's pid when the file
// has one (volLockDaemon writes it).
func volFlock(path string, create bool) (*os.File, error) {
	flags := os.O_RDWR
	if create {
		flags |= os.O_CREATE
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err != nil {
		return nil, fmt.Errorf("lock %s: %w", path, err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		holder := ""
		if b, rerr := os.ReadFile(path); rerr == nil {
			if f := strings.Fields(string(b)); len(f) > 0 {
				holder = " (pid " + f[0] + ")"
			}
		}
		return nil, fmt.Errorf("another daemon%s holds %s: %w", holder, path, err)
	}
	return f, nil
}

// volDaemonLocks keeps the daemon's lock files open, and so locked, for the
// life of the process: an unreferenced *os.File is closed by its finalizer at
// the next GC, and the flock goes with it.
var volDaemonLocks []*os.File

func volClient() *vold.Client {
	volClientMu.RLock()
	defer volClientMu.RUnlock()
	return volClientV
}

// errVolUnavailable is returned by volume paths on a host without a daemon.
var errVolUnavailable = &vold.CodedError{Code: "commit_failed", Msg: "volume daemon unavailable on this host", Retryable: true}

// voldConfig is what host-agent pushes to the daemon on connect and whenever
// it changes: the credential, the control plane, and the L2 topology.
type voldConfig struct {
	HostID string                        `json:"hostId"`
	Bearer string                        `json:"bearer"`
	CPURL  string                        `json:"cpUrl"`
	Region string                        `json:"region"`
	L2     *regionalCacheHeartbeatConfig `json:"l2,omitempty"`
}

// ---- daemon process ----

// runVoldChild is the daemon's main. It never returns.
func runVoldChild() {
	log.SetPrefix("")
	signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	if err := os.MkdirAll(volDataDir(), 0o700); err != nil {
		log.Fatalf("[vold] %v", err)
	}
	if err := volLockDaemon(); err != nil {
		log.Fatalf("[vold] %v", err)
	}
	hostID = loadHostID()
	if k := loadHostKey(); k != "" {
		adminToken = k
	}
	// The daemon's alerts (a mount unflushed for 15 minutes, a merged side
	// commit abandoned, a fast-acked block lost) page through the same error
	// tracking as the agent's.
	initObservability(agentVersion, hostID, region)
	if err := exec.Command("modprobe", "ublk_drv").Run(); err != nil && !ublk.Available() {
		log.Printf("[vold] modprobe ublk_drv: %v", err)
	}
	if n, err := ublk.EnsureLimit(ublk.DeviceCap); err != nil {
		log.Printf("[vold] ublk device cap: %v (cap in force %d)", err, n)
	} else {
		log.Printf("[vold] ublk device cap %d", n)
	}
	log.Printf("[vold] index walk budget %d MiB", volWalkBudget()>>20)
	if n := voldMemoryLimit(os.Getenv("GOMEMLIMIT"), memTotalBytes()); n > 0 {
		debug.SetMemoryLimit(n)
		log.Printf("[vold] soft memory limit %d MiB", n>>20)
	}
	// M0, the bounded RPO of every writable mount whose policy names none
	// (docs/internal/vol-rpo.md): mounts opened before the control plane
	// sent rpoTargetS get it the moment this host rolls. 0 turns it off.
	vold.SetDefaultRpoTargetS(int64(parseEnvInt("PT_VOL_RPO_TARGET_S", int(vold.DefaultRpoTargetS()))))
	log.Printf("[vold] default RPO target %ds", vold.DefaultRpoTargetS())
	l1Fixed, l1Derive := volL1Limits()
	cfg := vold.Config{
		DataDir: volDataDir(),
		// Backpressure's usable floor is a quarter of the guest disk's rate
		// when that is more than 64 MiB/s (vold backpressure.go bpUsable).
		GuestDiskBps: int64(vmRateLimitsFromEnv().DiskMBps) * 1_000_000,
		// A sandbox whose org has its own disk limits (vm_disklimits.go): this
		// is the vold child, so it reads them from the agent's store
		// (<data>/disk-limits/<id>.json, outside every jail).
		GuestDiskBpsFor:  voldGuestDiskBps,
		L1Dir:            filepath.Join(dataRoot, "vol-blocks"),
		L1MaxBytes:       l1Fixed,
		L1MaxFn:          l1Derive,
		L1EvictPassBytes: l1PassBytes(),
		CP:               volCP{},
		Guest:            volGuest{},
		Backend:          envOr("PT_VOL_BACKEND", "ublk"),
		Parallelism:      parseEnvInt("PT_VOL_PARALLELISM", 64),
		Helper:           volHelperPath,
		Alert: func(err error, tags map[string]string) {
			where := tags["where"]
			if where == "" {
				where = "vold"
			}
			captureErr(err, where, tags)
		},
		// The RPO's at-risk and backpressure states: the brake working on
		// a guest that writes faster than its saves drain. A journal line
		// (and the control plane's aec_vol_rpo_* metrics), not a report.
		Warn: func(err error, tags map[string]string) {
			logWarn(err, tags["where"], tags)
		},
		Lane: volimg.WithLane,
		// Format 2 volumes read recipes first (volimg/chunkstore.go).
		Format: volimg.WithFormat,
		// A chunked root disk's cold reads look for the template seed's
		// whole blocks right after the org's recipes.
		Seed:     volimg.WithSeed,
		Progress: volimg.WithProgress,
		// A commit's index and chunk write share the index walks' pool.
		Hold: func(ctx context.Context, r vold.HoldReq) (context.Context, func() int64, error) {
			return volimg.WithCommitHold(ctx, r.Since, r.Need, r.Blocks)
		},
		JournalMemory: func(ctx context.Context, n int64) error {
			if n < 0 {
				volimg.ReleaseHeld(ctx, -n)
				return nil
			}
			if err := volimg.ChargeHeld(ctx, n); err != nil {
				volimg.ReleaseHeld(ctx, n)
				return err
			}
			return nil
		},
		// The block cache yields to running guests and core lifecycle before
		// any core cache does (disk_reserve.go).
		CacheAdmit: volumeCacheWriteAllowed,
	}
	if s3cfg := s3.FromEnv(); s3cfg.Enabled() {
		c, err := s3.New(s3cfg)
		if err != nil {
			log.Printf("[vold] s3: %v", err)
		} else {
			root := "vol"
			if p := c.KeyPrefix(); p != "" {
				root = p + "/vol"
			}
			// The daemon's L1 is the block cache; the store keeps only its
			// small metadata cache.
			// File index pages also live on the data disk (metadisk.go): a
			// chunked commit's delta reads its base index on the save path,
			// and a restart must not leave it cold.
			st := volimg.NewS3Store(volimg.S3Config{Client: c.Mc(), Bucket: c.Bucket(), Root: root, Parallelism: cfg.Parallelism, BlockCache: -1,
				MetaDiskDir: filepath.Join(volDataDir(), "meta-cache"), MetaDiskBytes: volMetaDiskBytes(), MetaDiskAdmit: volumeCacheWriteAllowed})
			st.SetMetaFallback(volStoreMetaFallback)
			// Recipes of format 2 blocks, kept on disk across restarts.
			if err := st.SetRecipeCache(filepath.Join(volDataDir(), "recipes"), int64(envInt("VOLD_RECIPE_CACHE_BYTES", 1<<30))); err != nil {
				log.Printf("[vold] recipe cache: %v", err)
			}
			// Batched block reads hold their chunks and blocks in memory
			// until handed on: no more than a sixteenth of the L1 budget,
			// within 64-512 MiB, across the host.
			batchMem := cfg.L1MaxBytes / 16
			if batchMem < 64<<20 {
				batchMem = 64 << 20
			}
			if batchMem > 512<<20 {
				batchMem = 512 << 20
			}
			volimg.SetBatchMemory(batchMem)
			// A full index spills its ino rows to the data disk (fullstream.go).
			volimg.SetSpillDir(filepath.Join(volDataDir(), "index-spill"))
			cfg.Store, cfg.Objects, cfg.Index = st, volObjects{st}, volIndexer{st}
			// Format 2 commits (Policy.Format): recipes of chunks, deduplicated
			// through the control plane's chunk catalog.
			cfg.Chunks = volChunker{st: st, cat: func(volumeID string) volimg.ChunkCatalog { return volCatalog{volumeID: volumeID} }}
		}
	}
	cfg.Journal = volJournal{}
	l2, err := regionalcache.NewHostManagerFromEnv(os.Getenv)
	if err != nil {
		log.Printf("[vold] regional cache disabled: %v", err)
	} else {
		l2.SetVerifier(vold.L2Verify)
		cfg.L2 = l2
		if hc, err := regionalcache.DynamicHTTPConfig(os.Getenv); err == nil {
			hc.Class = regionalcache.VolCacheClass
			regionalCacheHTTPConfig = hc
		}
	}
	cfg.RootLost = voldFailRootVM
	// A ublk device no mount serves is stopped and deleted (on), only
	// reported (report), or left alone (off).
	cfg.UblkReap = vold.ParseReapMode(os.Getenv("PT_VOLD_UBLK_REAP"))
	d, err := vold.New(cfg)
	if err != nil {
		voldCannotStart(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	srv := vold.NewServer(d, vold.ServerHooks{
		Version: voldBuildID(agentVersion, os.Getenv(voldEnvKey)),
		Configure: func(raw json.RawMessage) error {
			var c voldConfig
			if err := json.Unmarshal(raw, &c); err != nil {
				return err
			}
			if c.HostID != "" {
				hostID = c.HostID
			}
			if c.Bearer != "" {
				adminToken = c.Bearer
			}
			if c.CPURL != "" {
				cpURL = c.CPURL
			}
			if c.L2 != nil && l2 != nil {
				if err := applyRegionalCacheHeartbeat(l2, regionalCacheHTTPConfig, hostID, c.Region, *c.L2); err != nil {
					log.Printf("[vold] l2 topology: %v", err)
				}
			}
			return nil
		},
		Handoff: func(drain time.Duration) {
			log.Printf("[vold] handing off (drain %s): settling the commits in flight; devices stay quiesced from exit until the next daemon recovers them", drain)
			d.Handoff(drain)
			cancel()
			os.Exit(0)
		},
	})
	// Served while Recover runs: a device whose previous server takes
	// minutes to let go must not get this daemon killed as unanswering. Until
	// Recover returns only version, config and handoff are answered.
	srv.SetRecovering(true)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		s := <-sig
		log.Printf("[vold] %v: settling the commits in flight, then exiting; devices stay quiesced until the next daemon recovers them", s)
		d.Handoff(vold.HandoffDrain)
		os.Exit(0)
	}()
	// The legacy socket is best effort: it is how an older agent finds this
	// daemon, and on a full data disk it cannot be bound, which only the new
	// path has to survive.
	go func() {
		if err := srv.Serve(ctx, volLegacySocketPath()); err != nil {
			log.Printf("[vold] legacy socket %s not served: %v", volLegacySocketPath(), err)
		}
	}()
	go func() {
		if err := srv.Serve(ctx, volSocketPath()); err != nil {
			log.Fatalf("[vold] serve: %v", err)
		}
		os.Exit(0)
	}()
	t0 := time.Now()
	ms, err := d.Recover(ctx)
	if err != nil {
		// Served from here, the host would have no mounts, and the reaper
		// below would fail the device of each.
		voldCannotStart(err)
	}
	log.Printf("[vold] v%s pid=%d recovered %d mounts in %s (l1 max %d bytes)", agentVersion, os.Getpid(), len(ms), time.Since(t0).Round(time.Millisecond), cfg.L1MaxBytes)
	// Every device of this daemon is registered now: one that is not is
	// an orphan (an earlier daemon's that would not delete), and its opener
	// may be stuck on I/O it holds.
	d.StartDeviceReaper()
	srv.SetRecovering(false)
	select {}
}

// voldCannotStart ends a volume daemon that cannot bring back the host's
// mounts, and says so. Their devices stay quiesced until the next daemon,
// which the supervisor starts, has them back.
func voldCannotStart(err error) {
	captureErr(err, "vold.start", nil)
	flushObservability()
	os.Exit(1)
}

// voldFailRootVM kills the hypervisor of a sandbox whose root disk is a
// volume whose device did not come back after a daemon restart
// (vold.Config.RootLost). With "/" failing its I/O the guest is gone in all but
// name: the VM fails, and the host-agent reports its death as for any
// hypervisor that dies, so its next start recovers it. A volume that is not
// the root disk only fails its own I/O; its sandbox runs on.
func voldFailRootVM(sandboxID string) {
	procs, sure := vmLook(sandboxID)
	if len(procs) == 0 && !sure {
		log.Printf("[vold] %s: its root disk's device is gone, but the hypervisors could not be listed; not failing the VM", sandboxID)
		return
	}
	for _, p := range procs {
		log.Printf("[vold] %s: its root disk's device is gone; failing the VM (hypervisor pid %d)", sandboxID, p.pid)
		if err := p.kill(); err != nil {
			log.Printf("[vold] %s: kill hypervisor pid %d: %v", sandboxID, p.pid, err)
		}
		p.release()
	}
}

// voldMemoryShare: without GOMEMLIMIT the daemon's heap is held to this
// share of the host's memory. The limit is soft: past it the collector runs
// more often, never fails an allocation. Without one, the heap of a commit
// of a few million files grew to about twice what it kept live before each
// collection, and a 30 GiB host's daemon was OOM-killed at 15 GiB.
const voldMemoryShare = 4

// voldMemoryLimit is the soft memory limit the daemon sets: none when
// GOMEMLIMIT is set (the runtime read it) or the host's memory is unknown.
func voldMemoryLimit(env string, memTotal int64) int64 {
	if env != "" || memTotal <= 0 {
		return 0
	}
	return memTotal / voldMemoryShare
}

// ---- supervisor (in host-agent) ----

// startVolSupervisor connects to (or starts) the daemon, then keeps it alive.
// It returns once the first connection attempt settled, so recovered mounts
// are served before command polling resumes.
func startVolSupervisor(ctx context.Context) {
	if !volHostSupported() {
		log.Printf("[host-agent] volumes: disabled on this host (ublk unavailable)")
		return
	}
	if err := volEnsureDaemon(ctx); err != nil {
		log.Printf("[host-agent] volumes: daemon not ready: %v", err)
	}
	volRefreshCapability()
	go func() {
		defer guard("volSupervisor")
		// Every volume device stalls while no daemon serves it, so a dead
		// daemon is noticed from its pid within a tick, not from three failed
		// health checks six seconds later. The health check still catches a
		// daemon that is alive but wedged.
		t := time.NewTicker(250 * time.Millisecond)
		defer t.Stop()
		fails, tick, checks := 0, 0, 0
		var keptPush, faultHandoff time.Time
		// rootBypassed: the faulted root mounts a handoff skipped the
		// throttle for (volFaultedRoot), once each.
		rootBypassed := map[string]bool{}
		// restart replaces a daemon judged wedged.
		restart := func(why string) {
			log.Printf("[host-agent] volumes: %s; restarting the daemon", why)
			if err := volRestartDaemon(ctx); err != nil {
				log.Printf("[host-agent] volumes: daemon not ready: %v", err)
			} else if volClient() != nil {
				go volShareResync()
			}
			volRefreshCapability()
		}
		var recoveringLogged time.Time
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			if pid := volDaemonPid.Load(); pid > 0 && volClient() != nil && (syscall.Kill(int(pid), 0) == syscall.ESRCH || volIsZombie(int(pid))) {
				log.Printf("[host-agent] volumes: daemon pid=%d exited; restarting it", pid)
				volSetClient(nil)
				volDaemonPid.Store(0)
			}
			if checks++; checks%8 != 0 && volClient() != nil {
				continue
			}
			c := volClient()
			if c == nil {
				if err := volEnsureDaemon(ctx); err != nil {
					if !errors.Is(err, errVoldRecovering) || time.Since(recoveringLogged) > 30*time.Second {
						log.Printf("[host-agent] volumes: daemon not ready: %v", err)
						if errors.Is(err, errVoldRecovering) {
							recoveringLogged = time.Now()
						}
					}
				} else if volClient() != nil {
					// A new daemon (or one that was unresponsive) serves no
					// share socket and knows no grant: give it the registry,
					// and remount the guests whose sessions went with the old.
					go volShareResync()
				}
				volRefreshCapability()
				continue
			}
			sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			st, err := c.Stats(sctx)
			cancel()
			if err != nil {
				if fails++; fails == 1 {
					// The baseline a wedge judgement compares the daemon's
					// disk work with.
					w, ok := volDaemonWork([]int{int(volDaemonPid.Load())})
					volLive.failing(time.Now(), w, ok)
				}
				if fails < 3 {
					continue
				}
				fails = 0
				// Stats is slow, which a busy disk explains: restart only a
				// daemon that answers nothing and does nothing, or whose
				// stats have failed far longer than a disk stalls.
				wedged, why := volJudgeSlowStats(ctx, c, int(volDaemonPid.Load()))
				if !wedged {
					log.Printf("[host-agent] volumes: daemon slow to report stats (%v); keeping it: %s", err, why)
					if time.Since(keptPush) >= time.Minute {
						// What the stats branch does every minute: the host
						// credential can be re-minted meanwhile.
						keptPush = time.Now()
						_ = volPushConfig(ctx)
						go volSharePushNoted()
					}
					continue
				}
				restart(fmt.Sprintf("daemon unresponsive (%v; %s)", err, why))
				continue
			}
			fails = 0
			volLive.answered()
			// A mount stuck on its state lock is fenced alone: its I/O fails
			// and every other mount is served on. Only one the daemon cannot
			// fence (a build that predates the call), or one still stuck long
			// after its fence, hands it off, as a faulted mount does, and as
			// rarely.
			why, replace := volFenceStuckMounts(ctx, st.Mounts, c.Wedge)
			if !replace {
				why, replace = volFaultedMount(st.Mounts)
			}
			// A faulted root disk holds its guest's I/O until the handoff:
			// it skips the throttle once, so a handoff just made for
			// another mount does not leave its guest hung for minutes.
			rootKey, rootWhy, rootFaulted := volFaultedRoot(st.Mounts)
			bypass := rootFaulted && !rootBypassed[rootKey]
			if bypass {
				why, replace = rootWhy, true
			}
			if replace && (bypass || time.Since(faultHandoff) >= volFaultHandoffEvery) {
				if bypass {
					rootBypassed[rootKey] = true
				}
				// A faulted mount's overlay files were unmapped under it: only
				// a new daemon, mapping them afresh, can serve it again.
				// Handed off, not killed: every other device stalls for one
				// recovery.
				faultHandoff = time.Now()
				log.Printf("[host-agent] volumes: %s; handing the daemon off so the next one reopens it", why)
				// Quick: every volume call of the host waits on it, so only
				// the commits already submitting are waited for; the rest
				// are cut and redone by the next daemon.
				pid := int(volDaemonPid.Load())
				hctx, cancel := context.WithTimeout(ctx, 30*time.Second)
				_ = c.HandoffQuick(hctx)
				cancel()
				volAwaitHandoff(pid) // waited out by volEnsureDaemon, tick by tick
				volSetClient(nil)
				volDaemonPid.Store(0)
				continue
			}
			volL1Bytes.Store(st.L1Bytes)
			volL1MaxBytes.Store(st.L1MaxBytes)
			volOverlay.Store(st.OverlayBytes)
			var unflushed []volUnflushedMount
			save := volSaveList(st.Mounts)
			for _, m := range st.Mounts {
				if m.VolumeDeleted {
					continue // nothing left to save: its volume was deleted
				}
				if !volReportUnflushed(m) {
					continue
				}
				unflushed = append(unflushed, volUnflushedMount{MountID: m.MountID, Generation: m.Generation, SandboxID: m.SandboxID,
					DirtyBytes: m.DirtyBytes, PendingJobs: len(m.PendingJobIDs), Closed: m.Closed, Error: m.LastError, Fenced: m.Wedged})
			}
			volUnflushedWire.Store(&unflushed)
			volSaveWire.Store(&save)
			noteVolSaveFresh()
			if tick++; tick%30 == 0 {
				_ = volPushConfig(ctx) // the host credential can be re-minted
				// A grant push that failed (the daemon was busy) is repaired
				// within a minute.
				go volSharePushNoted()
			}
		}
	}()
}

// volHoldsReleased: this process released the holds its predecessor left.
var volHoldsReleased atomic.Bool

// volReleaseOrphanHolds ends, once per process, the commit holds the agent
// that ran before this one left on the daemon's mounts: that process is gone
// (killed mid-sync or mid-apply), so they would last their whole lease (up to
// vold.MaxHold) with nothing behind them. Runs before this process takes a
// hold of its own (the client is installed after it).
func volReleaseOrphanHolds(ctx context.Context, c *vold.Client) {
	lctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	ms, err := c.Mounts(lctx, "")
	if err != nil {
		log.Printf("[host-agent] volumes: release the previous agent's holds: %v", err)
		return
	}
	n := 0
	for _, m := range ms {
		if m.ReadOnly || m.Closed {
			continue
		}
		if err := c.ReleaseHolds(lctx, m.MountID, m.Generation); err == nil {
			n++
		}
	}
	log.Printf("[host-agent] volumes: released the previous agent's commit holds on %d mounts", n)
}

func volSetClient(c *vold.Client) {
	volClientMu.Lock()
	volClientV = c
	volClientMu.Unlock()
	if c != nil {
		volWaitsReset()
	}
	volCapable.Store(c != nil && volCapabilityOK())
}

// volEnsureDaemon adopts a running daemon of this build, replaces one of
// another build, or starts one.
func volEnsureDaemon(ctx context.Context) error {
	if pid := volHandoffPid(); pid > 0 && volAwaitHandoff(pid) {
		return volHandingOff(pid)
	}
	// A dead daemon that cannot finish exiting refuses every new one its
	// lock: watched off this path (vol_zombie.go).
	volZombieKick()
	c := vold.NewClient(volSocketPath())
	envFP := voldEnvFingerprint(os.Environ())
	want := voldBuildID(agentVersion, envFP)
	vctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	st, err := c.Status(vctx)
	cancel()
	if err != nil {
		// A daemon started by a build from before the socket moved answers
		// only on the legacy path: hand it off from there (adopting it would
		// leave the new path unserved).
		lc := vold.NewClient(volLegacySocketPath())
		vctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		lver, lpid, lerr := lc.Version(vctx)
		cancel()
		if lerr == nil {
			log.Printf("[host-agent] volumes: daemon pid=%d (%s) answers only on %s; handing off", lpid, lver, volLegacySocketPath())
			hctx, cancel := context.WithTimeout(ctx, 30*time.Second)
			_ = lc.Handoff(hctx)
			cancel()
			if volAwaitHandoff(lpid) {
				return volHandingOff(lpid)
			}
		} else if pids := voldPids(); len(pids) > 0 {
			// A daemon runs but did not answer: one more, longer chance
			// before it counts as wedged.
			before, beforeOK := volDaemonWork(pids)
			vctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			st, err = c.Status(vctx)
			cancel()
			if err != nil {
				// Never kill a daemon that is still working: it may be
				// mid-commit on a loaded disk (keepUnanswered bounds it).
				after, afterOK := volDaemonWork(pids)
				if keep, why := volLive.keepUnanswered(time.Now(), before, beforeOK, after, afterOK, volDaemonInKernel(pids)); keep {
					return fmt.Errorf("daemon pids %v not answering (%v), but %s; not restarting it yet", pids, err, why)
				}
			}
		}
	}
	if err == nil {
		volLive.heard()
	}
	ver, pid := st.Version, st.Pid
	if err == nil && st.HandingOff {
		// Asked to hand off already (by the agent before this one, or the
		// faulted-mount path): it is settling its commits in flight. Adopted,
		// it would exit under this agent; joined by a new daemon, the two
		// would serve the same mounts. It is waited out like any handoff,
		// and past vold.HandoffWait killed as wedged (below).
		if volAwaitHandoff(pid) {
			return volHandingOff(pid)
		}
		err = errVoldHandedOff
	}
	if err == nil && ver == want && !voldBinaryReplaced(pid) && st.Recovering {
		// Alive, still bringing back its mounts: adopted once it is done.
		volDaemonRecovering.Store(true)
		return errVoldRecovering
	}
	if err == nil && ver == want && !voldBinaryReplaced(pid) {
		volDaemonRecovering.Store(false)
		log.Printf("[host-agent] volumes: adopted running daemon pid=%d", pid)
		volDaemonPid.Store(int64(pid))
		if volHoldsReleased.CompareAndSwap(false, true) {
			volReleaseOrphanHolds(ctx, c) // before any command of this process can hold
		}
		volSetClient(c)
		return volPushConfig(ctx)
	}
	if err == nil {
		log.Printf("[host-agent] volumes: daemon pid=%d runs %s, this agent wants %s (another build, or host.env changed); handing off", pid, ver, want)
		hctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		_ = c.Handoff(hctx)
		cancel()
		// It finishes the commits it has in flight before it exits.
		// Nothing starts beside it meanwhile, and it is killed
		// (volKillStrayDaemons) only once past vold.HandoffWait.
		if volAwaitHandoff(pid) {
			return volHandingOff(pid)
		}
	}
	if len(voldPids()) > 0 {
		// Until another daemon answers, volume calls get the retryable
		// errVolUnavailable and the host is not offered for volumes.
		volSetClient(nil)
	}
	if err := volKillStrayDaemons(); err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, voldSubcommand)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.Env = append(os.Environ(), voldEnvKey+"="+envFP)
	// Its own session: nothing aimed at the agent's process group reaches it.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start daemon: %w", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	deadline := time.Now().Add(60 * time.Second)
	recovering := false
	for time.Now().Before(deadline) {
		vctx, cancel := context.WithTimeout(ctx, time.Second)
		st, err := c.Status(vctx)
		cancel()
		recovering = err == nil && st.Version == want && st.Recovering
		if err == nil && st.Version == want && !st.Recovering {
			volDaemonRecovering.Store(false)
			log.Printf("[host-agent] volumes: daemon pid=%d up", cmd.Process.Pid)
			volDaemonPid.Store(int64(cmd.Process.Pid))
			volSetClient(c)
			return volPushConfig(ctx)
		}
		select {
		case werr := <-exited:
			return fmt.Errorf("daemon exited: %v", werr)
		case <-time.After(50 * time.Millisecond):
		}
	}
	if recovering {
		// It answers, and is still waiting for a device to come back (up to
		// vold's deviceRecoverWait): the supervisor adopts it once done.
		log.Printf("[host-agent] volumes: daemon pid=%d up, still recovering its mounts", cmd.Process.Pid)
		volDaemonRecovering.Store(true)
		return errVoldRecovering
	}
	return errors.New("daemon did not answer within 60s")
}

// volRestartDaemon replaces a daemon judged wedged, which may still answer
// /v1/version (so volEnsureDaemon alone would adopt it): it is killed, which
// the kernel's user recovery quiesces its devices for, and a new one
// re-attaches them, as after a crash.
func volRestartDaemon(ctx context.Context) error {
	volSetClient(nil)
	volDaemonPid.Store(0)
	if err := volKillStrayDaemons(); err != nil {
		return err
	}
	volLive.answered() // a new daemon: nothing is known against it
	return volEnsureDaemon(ctx)
}

// errVoldHandedOff: the daemon found was handing off, and was waited out.
var errVoldHandedOff = errors.New("the volume daemon was handing off")

// errVoldHandingOff: a daemon asked to hand off is still settling its
// commits. It wraps errVoldRecovering: the startup reconcile waits for the
// client the same way, and the supervisor logs it at most every 30 s.
var errVoldHandingOff = fmt.Errorf("the volume daemon is handing off: %w", errVoldRecovering)

// volHandoff is the daemon this agent waits on to exit after a handoff. The
// wait is never a block: host-agent startup (heartbeat, vsock proxy,
// command polling) does not wait for it, and volume calls get the retryable
// errVolUnavailable meanwhile. The supervisor asks again each tick.
var volHandoff struct {
	mu    sync.Mutex
	pid   int
	until time.Time
}

func volHandoffPid() int {
	volHandoff.mu.Lock()
	defer volHandoff.mu.Unlock()
	return volHandoff.pid
}

// volAwaitHandoff starts (or goes on with) the wait for daemon pid to exit
// after its handoff. True: it is still within vold.HandoffWait, and nothing
// may start beside it. False: it has exited, or is past the wait and is to
// be killed as wedged.
func volAwaitHandoff(pid int) bool {
	volHandoff.mu.Lock()
	defer volHandoff.mu.Unlock()
	if volHandoff.pid != pid {
		volHandoff.pid, volHandoff.until = pid, time.Now().Add(vold.HandoffWait())
		log.Printf("[host-agent] volumes: daemon pid=%d is handing off; waiting up to %s for it to exit", pid, vold.HandoffWait())
	}
	if pid <= 0 || syscall.Kill(pid, 0) != nil {
		volHandoff.pid = 0
		return false
	}
	return time.Now().Before(volHandoff.until)
}

// volAwaitingDaemon reports a window in which a daemon is on its way: one
// handing off is being waited out, or the next one is still recovering the
// mounts. The agent serves meanwhile (heartbeat, proxy, commands without
// volumes); volume work waits for the daemon (volClientWait).
func volAwaitingDaemon() bool { return volDaemonRecovering.Load() || volHandoffPid() > 0 }

// The caps of a command's wait for the daemon (volClientWait), well inside
// the control plane's deadlines for the commands (hostCommandPolicy.ts),
// with room left for the work itself: a start's is 180 s + 4 s/GB (reaped,
// it becomes failed-start), a stop's 45 s + 30 s/GiB + 120 s, a volume
// call's 120 s (a mount opened later is an orphan). (Variables for tests.)
var (
	volWaitStart = 60 * time.Second
	volWaitStop  = 60 * time.Second
	volWaitMount = 45 * time.Second
)

// volWaits holds each sandbox's wait budget: the end of the wait its
// command's first step began. Every later step of the command (a stop's
// listing, freeze, final commit, hold and close) waits only for what is
// left of it, so the steps together wait no longer than the first alone. A
// budget is the command's while its steps follow one another
// (volWaitReuse past its end); a new window (the client back) starts none.
var volWaits struct {
	mu sync.Mutex
	m  map[string]time.Time
}

const volWaitReuse = 15 * time.Second

// volWaitUntil is when a wait for key's command ends: the budget its first
// wait opened (now + limit), or a fresh one. An empty key shares nothing.
func volWaitUntil(key string, limit time.Duration) time.Time {
	now := time.Now()
	if key == "" {
		return now.Add(limit)
	}
	volWaits.mu.Lock()
	defer volWaits.mu.Unlock()
	if u, ok := volWaits.m[key]; ok && now.Before(u.Add(volWaitReuse)) {
		return u
	}
	if volWaits.m == nil {
		volWaits.m = map[string]time.Time{}
	}
	u := now.Add(limit)
	volWaits.m[key] = u
	return u
}

// volWaitsReset drops every budget: a daemon serves again.
func volWaitsReset() {
	volWaits.mu.Lock()
	volWaits.m = nil
	volWaits.mu.Unlock()
}

// volClientWait is volClient for volume work of a sandbox's command (key:
// the sandbox): through a handoff or a recovery it waits for the daemon,
// within the command's budget (volWaitUntil, limit at most) and ctx,
// instead of failing a start that only needed to be late, or skipping a
// stop's freeze and flush. Outside such a window it never waits. Nil: still
// no daemon, and the caller fails as for an unavailable one (a start
// retryably, a stop reporting its mounts unflushed).
func volClientWait(ctx context.Context, key string, limit time.Duration) *vold.Client {
	c := volClient()
	if c != nil || !volAwaitingDaemon() {
		return c
	}
	ctx, cancel := context.WithDeadline(ctx, volWaitUntil(key, limit))
	defer cancel()
	t := time.NewTicker(50 * time.Millisecond)
	defer t.Stop()
	for {
		if c := volClient(); c != nil || !volAwaitingDaemon() {
			return c
		}
		select {
		case <-ctx.Done():
			return volClient()
		case <-t.C:
		}
	}
}

// volHandingOff is volEnsureDaemon's answer while it waits a handoff out.
func volHandingOff(pid int) error {
	if volClient() != nil {
		volSetClient(nil)
	}
	volDaemonRecovering.Store(true)
	return fmt.Errorf("daemon pid=%d: %w", pid, errVoldHandingOff)
}

// errVoldRecovering: the daemon answers but is still recovering the mounts
// of the one before it. Until it is done it serves no mount call, and the
// agent installs no client: a mount still recovering must not read as gone.
var errVoldRecovering = errors.New("the volume daemon is still recovering its mounts")

// volDaemonRecovering: the last volEnsureDaemon found the daemon recovering.
var volDaemonRecovering atomic.Bool

// voldBinaryReplaced reports whether a daemon runs a binary that has since
// been replaced on disk (a deploy that kept the version string, as dev builds
// do).
func voldBinaryReplaced(pid int) bool {
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		return false
	}
	if strings.HasSuffix(exe, " (deleted)") {
		return true
	}
	self, err := os.Executable()
	return err == nil && exe != self
}

// voldPids lists the running daemon processes (any build), zombies aside.
func voldPids() []int {
	selfComms := map[string]bool{}
	if c, ok := procCommAt("/proc", "self"); ok && c != "" {
		selfComms[c] = true
	}
	if exe, err := os.Executable(); err == nil {
		selfComms[truncComm(filepath.Base(exe))] = true
	}
	ents, _ := os.ReadDir("/proc")
	var out []int
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		// The daemon is this binary re-executed by path (volEnsureDaemon execs
		// os.Executable()), so its comm is that path's basename, which is also
		// ours unless the agent was started through a differently named link.
		// Anything else is skipped without reading its cmdline.
		if comm, ok := procCommAt("/proc", e.Name()); ok && len(selfComms) > 0 && !selfComms[comm] {
			continue
		}
		cmdline, err := procCmdline(strconv.Itoa(pid)) // bounded: a wedged task must not hang the scan (procread.go)
		if errors.Is(err, errProcExiting) {
			// Mid-exit, so its cmdline is not read. comm already says it is this
			// binary, and the agent's only other copy of itself is this
			// process: it is a daemon that has not let go of its devices yet.
			// Keep waiting for it (volKillStrayDaemons) until it is a zombie.
			if state, _, ok := procStatusOf(strconv.Itoa(pid)); ok && state != 'Z' && state != 'X' && state != 'x' {
				out = append(out, pid)
			}
			continue
		}
		if err != nil {
			continue
		}
		args := strings.Split(string(cmdline), "\x00")
		if len(args) < 2 || args[1] != voldSubcommand {
			continue
		}
		if st, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
			if i := strings.LastIndexByte(string(st), ')'); i > 0 && i+2 < len(st) && st[i+2] == 'Z' {
				continue
			}
		}
		out = append(out, pid)
	}
	return out
}

// volKillStrayDaemons kills every daemon still running before a new one
// starts, and waits for each to exit. Only a daemon that did not answer (or
// did not hand off) is left at this point. Started beside it, the new daemon
// would find the devices still served and re-create them under running VMs.
// Killed, the old one's devices are quiesced by the kernel (user recovery)
// and the new daemon re-attaches them, as after a crash.
func volKillStrayDaemons() error {
	pids := voldPids()
	for _, pid := range pids {
		log.Printf("[host-agent] volumes: daemon pid=%d is not answering; killing it before starting another", pid)
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
	deadline := time.Now().Add(30 * time.Second)
	for len(pids) > 0 {
		left := voldPids()
		if len(left) == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("daemon pids %v did not exit after SIGKILL", left)
		}
		time.Sleep(20 * time.Millisecond)
	}
	return nil
}

// volPushConfig sends the credential and the latest L2 topology.
func volPushConfig(ctx context.Context) error {
	c := volClient()
	if c == nil {
		return errVolUnavailable
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if volS3Pressure.Load() > 0 {
		go volPushS3Share() // a restarted daemon starts with its whole share
	}
	return c.Configure(cctx, voldConfig{HostID: hostID, Bearer: bearerToken(), CPURL: cpURL, Region: region, L2: volLastL2Wire.Load()})
}

// volNoteL2Topology forwards a heartbeat's L2 topology to the daemon when it
// changed.
func volNoteL2Topology(wire regionalCacheHeartbeatConfig) {
	prev := volLastL2Wire.Load()
	if prev != nil {
		a, _ := json.Marshal(prev)
		b, _ := json.Marshal(wire)
		if string(a) == string(b) {
			return
		}
	}
	volLastL2Wire.Store(&wire)
	go func() {
		if err := volPushConfig(context.Background()); err != nil && !errors.Is(err, errVolUnavailable) {
			log.Printf("[host-agent] volumes: push L2 topology: %v", err)
		}
	}()
}

// ---- capability ----

var (
	volCHOnce sync.Once
	volCHOK   bool
)

func volHostSupported() bool {
	if ublk.Available() {
		return true
	}
	_ = exec.Command("modprobe", "ublk_drv").Run()
	return ublk.Available()
}

// volCapabilityOK is the volV=1 predicate: ublk loads, pt-volfs runs, S3 is
// configured, and CH takes serial= and readonly= on a disk.
func volCapabilityOK() bool {
	if !ublk.Available() || s3Client == nil {
		return false
	}
	if out, err := exec.Command(volHelperPath, "--version").CombinedOutput(); err != nil || len(out) == 0 {
		return false
	}
	volCHOnce.Do(func() {
		out, _ := exec.Command(chBinary, "--help").CombinedOutput()
		s := string(out)
		volCHOK = strings.Contains(s, "serial=") && strings.Contains(s, "readonly=")
		if !volCHOK {
			log.Printf("[host-agent] volumes: %s does not advertise serial=/readonly= disks", chBinary)
		}
	})
	return volCHOK
}

func volRefreshCapability() {
	volCapable.Store(volClient() != nil && volCapabilityOK())
}

// volBeatFields adds the volume capability to a heartbeat body. Every beat
// needs them, the minimal ones too (secret republish, snapshot orphan sweep):
// the CP reads an absent volV as 0 and an absent fingerprint as none, and a
// beat without them took the host out of volume placement and gateway duty
// until the next full beat.
func volBeatFields(body map[string]any) {
	body["volV"] = volAdvertisedV()
	// Not a volume field, but it rides with volV on purpose: the control plane
	// drops templatePageCacheV from a beat that carries volV without it
	// (api/hosts.ts), so every beat that sends volV must send it too.
	body["templatePageCacheV"] = templatePageCacheV
	// sandbox.stop keepForkMemory is honoured (stop_discard_memory.go). Here, not in the main loop
	// only: every beat that carries volV must carry it, or the control plane reads a short beat
	// (the orphan sweep's, the secrets beat at start) as an agent that predates it and drops it.
	// The giga check reads it to tell an old host from a fork stop that degraded.
	body["forkKeepMemoryV"] = forkKeepMemoryWireVersion
	// sandbox.delete keeps durable snapshots (snapshot_durable.go). The same rule: on every beat
	// that carries volV, so the CP marks a snapshot durable only on a host that will keep it.
	body["durableSnapshotsV"] = durableSnapshotsWireVersion
	if volCapable.Load() {
		body["volPrewarmV"] = volPrewarmV
		body["volChunkV"] = vold.VolChunkV
		body["volConvertV"] = volConvertV
		body["volRedactV"] = volRedactV
		body["volRecipeSpansV"] = vold.VolRecipeSpansV
	} else {
		body["volRecipeSpansV"] = 0
		body["volPrewarmV"] = 0
		body["volChunkV"] = 0
		body["volConvertV"] = 0
		body["volRedactV"] = 0
	}
	if fp := volConfigFingerprint(); fp != "" {
		body["volConfigFingerprint"] = fp
	} else {
		body["volConfigFingerprint"] = nil
	}
	body["volL1Bytes"] = volL1Bytes.Load()
	body["volL1MaxBytes"] = volL1MaxBytes.Load()
	body["volOverlayBytes"] = volOverlay.Load()
	// Never a JSON null: a nil list (nothing unflushed) is an empty array.
	if u := volUnflushedWire.Load(); u != nil && *u != nil {
		body["volUnflushed"] = *u
	} else {
		body["volUnflushed"] = []volUnflushedMount{}
	}
	// Absent until the daemon's first stats: the control plane keeps what
	// it had rather than reading every mount as saved.
	if v := volSaveWire.Load(); v != nil {
		body["volSave"] = *v
		// The list holds every writable mount: one the control plane does
		// not find in it has nothing unsaved here. Only while it is fresh:
		// one left over from before the daemon stopped answering is a
		// figure, not the list of what the daemon holds.
		body["volSaveAll"] = volSaveListFresh()
	}
	sharedfsBeatFields(body)
}

// volDiskReserveBytes is data-disk space the volume daemon holds or may take
// that the filesystem's free count does not yet show as used: the rest of the
// L1 block cache up to its limit. Heartbeats subtract it from the free space
// they report, so placement never counts on disk the cache is entitled to.
// The overlays of read/write mounts are already on disk (and reported as
// volOverlayBytes); the cache headroom is not.
func volDiskReserveBytes() int64 {
	return max(volL1MaxBytes.Load()-volL1Bytes.Load(), 0)
}

// volS3Pressure counts the deadline-bound snapshot and archive uploads in
// flight. While any runs, the volume daemon keeps to a quarter of its S3
// request budget: it shares the bucket's request rate with them, and they
// have a deadline where a volume commit only has latency.
var volS3Pressure atomic.Int64

const volS3PressureShare = 0.25

// volUploadPressure marks a deadline-bound upload; call the returned func
// when it ends.
func volUploadPressure() func() {
	if volS3Pressure.Add(1) == 1 {
		go volPushS3Share()
	}
	return func() {
		if volS3Pressure.Add(-1) == 0 {
			go volPushS3Share()
		}
	}
}

var volS3ShareMu sync.Mutex

func volPushS3Share() {
	volS3ShareMu.Lock()
	defer volS3ShareMu.Unlock()
	c := volClient()
	if c == nil {
		return
	}
	share := 1.0
	if volS3Pressure.Load() > 0 {
		share = volS3PressureShare
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.SetS3Share(ctx, share); err != nil {
		log.Printf("[host-agent] volumes: set the daemon's S3 share to %.2f: %v", share, err)
	}
}

// volAdvertisedV is the heartbeat's volV: vold.VolCapability once the host
// can run volumes. The control plane places mounts on volV >= 1 and turns
// the inline commit metadata on (policy.inlineMeta) for volV >= 2.
func volAdvertisedV() int {
	if !volCapable.Load() {
		return 0
	}
	return vold.VolCapability
}

// volConfigFingerprint is sha256(endpoint|region|bucket|P/vol/), or "" when S3
// is not configured.
func volConfigFingerprint() string {
	cfg := s3.FromEnv()
	if !cfg.Enabled() {
		return ""
	}
	p := strings.Trim(cfg.Prefix, "/")
	if p != "" {
		p += "/"
	}
	// Normalized so hosts that spell the same endpoint differently agree.
	ep := strings.ToLower(strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(cfg.Endpoint, "https://"), "http://"), "/"))
	sum := sha256.Sum256([]byte(ep + "|" + cfg.Region + "|" + cfg.Bucket + "|" + p + "vol/"))
	return hex.EncodeToString(sum[:])
}
