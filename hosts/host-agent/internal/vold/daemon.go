//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Config configures the daemon.
type Config struct {
	DataDir string // /var/platinum/data/vol (overlays, state)
	// GuestDiskBps is the guest disk's rate limit (bytes/s, 0: unknown): a
	// quarter of it is backpressure's usable floor when that is more than
	// 64 MiB/s (backpressure.go bpUsable).
	GuestDiskBps int64
	// GuestDiskBpsFor, when set, is one sandbox's guest disk rate in place of
	// GuestDiskBps (an org with its own disk limits): 0 is unknown.
	GuestDiskBpsFor func(sandboxID string) int64
	L1Dir           string // /var/platinum/data/vol-blocks
	L1MaxBytes      int64
	// L1MaxFn, when set, derives the L1 limit instead of L1MaxBytes: it is
	// asked every 30 s, once the start scan has run, with the cache's current
	// size (first: this is the first answer). Until then the cache is unbounded.
	L1MaxFn func(l1Bytes int64, first bool) int64
	// L1EvictPassBytes, when set, caps the bytes one size-triggered eviction frees.
	L1EvictPassBytes int64
	Store            BlockStore
	Objects          ObjectStore
	CP               CPClient
	Guest            Guest // used by background commits
	L2               L2    // optional; used per mount when policy.l2 is set
	Index            IndexBuilder
	// Chunks writes a format 2 mount's commits (Policy.Format). Without it
	// such a mount commits whole blocks, which its volume reads as well.
	Chunks      ChunkWriter
	Journal     JournalReplayer
	Backend     string // "ublk"
	Parallelism int
	Helper      string
	Queues      int
	Depth       int
	MaxIO       int
	// Alert reports a condition an operator must see (a mount unflushed for
	// 15 minutes). Optional.
	Alert func(err error, tags map[string]string)
	// Warn reports a condition that is the system working as designed but
	// worth a line per episode (a guest writing faster than its saves
	// drain, braked by the RPO's backpressure): not an operator's page.
	// Optional; nil sends it to Alert.
	Warn func(err error, tags map[string]string)
	// Lane tags a context so the store queues its requests fairly per lane
	// (volimg.WithLane). Optional.
	Lane func(ctx context.Context, lane string) context.Context
	// Format tags a context with the volume format its block reads are for
	// (volimg.WithFormat), so a format 2 volume's look for recipes first.
	// Optional.
	Format func(ctx context.Context, format int) context.Context
	// Seed tags a chunked root disk's reads (volimg.WithSeed): a block with
	// no recipe in the org is looked up as the template seed's whole block
	// next. Optional.
	Seed func(ctx context.Context) context.Context
	// Progress has fn called for each storage request under ctx that gets
	// its answer (volimg.WithProgress): a commit's deadline follows it.
	// Optional.
	Progress func(ctx context.Context, fn func()) context.Context
	// CacheAdmit is asked before a block enters the block cache (L1); a
	// refusal serves the block without keeping it. Optional.
	CacheAdmit func() bool
	// RootLost fails the VM of a sandbox whose root disk is a volume whose
	// device did not come back after a daemon restart: with "/" failing its
	// I/O the sandbox is gone in all but name, and failed it reads as a
	// crash its next start recovers from. Any other volume only fails its
	// own I/O (failDevice). Optional.
	RootLost func(sandboxID string)
	// UblkReap is what the orphan reaper does with a ublk device no mount
	// serves (devreap.go; PT_VOLD_UBLK_REAP). Empty is ReapOn.
	UblkReap ReapMode
	// Hold gives a commit try one hold of the host's commit memory
	// (volimg.WithCommitHold): its index build and chunk write charge it,
	// and release gives it back and returns the most it held. It fails
	// busy (retried) when the host's other commits hold the memory the try
	// needs. Optional.
	Hold func(ctx context.Context, r HoldReq) (context.Context, func() int64, error)
	// JournalMemory charges a try's journal allocations before they happen;
	// negative n releases memory no longer owned. A refused charge must not
	// leave a debit. Optional, like Hold (tests may use an unpooled daemon).
	JournalMemory func(ctx context.Context, n int64) error
}

// HoldReq is what a commit try asks of the host's commit memory.
type HoldReq struct {
	// Since is the commit's first try: past the pool, the youngest
	// commit gives way.
	Since time.Time
	// Need is the most the commit's earlier tries held.
	Need int64
	// Blocks are the dirty blocks a format 2 commit will chunk.
	Blocks int
}

// startMountDevice brings up a mount's block device (Mount.startDevice); a
// test serves mounts without ublk.
var startMountDevice = func(m *Mount, recover bool) error { return m.startDevice(recover) }

// The kernel calls startDevice makes on a recovery; a test fakes them.
var (
	ublkGetInfo      = ublk.GetInfo
	ublkRecover      = ublk.Recover
	ublkCreate       = ublk.Create
	ublkDeleteWithin = ublk.DeleteWithin
)

// deviceRecoverWait bounds the wait for a device's previous server to let it
// go after a daemon restart. A daemon killed while its threads sit in
// uninterruptible I/O on a saturated disk takes far longer than the 10 s
// recovery used to allow.
var deviceRecoverWait = 5 * time.Minute

// deviceInfoRetry spaces the retries of a device's state read (or of its
// recovery) that failed for a reason other than the device's own state.
var deviceInfoRetry = time.Second

// errDeviceNotRecovered: an open mount's device did not come back. Its VM
// still holds it, so it is not replaced: the device is stopped, so the
// guest's I/O on it fails instead of hanging (failDevice), and the mount is
// reported lost (the volume is its last commit). The VM keeps running, but
// for a root disk's (Config.RootLost).
var errDeviceNotRecovered = errors.New("vold: the guest's device could not be recovered")

// unrecoveredMarker, in a mount's directory, marks a mount whose device did
// not come back: no later Recover revives it, and its directory goes once the
// control plane has heard and the device is gone (retireUnrecovered).
const unrecoveredMarker = "unrecovered"

// unrecoveredPoll spaces the checks of retireUnrecovered.
var unrecoveredPoll = 10 * time.Second

// format tags ctx with the volume format reads under it are for.
func (d *Daemon) format(ctx context.Context, format int) context.Context {
	if d.cfg.Format == nil || format <= 0 {
		return ctx
	}
	return d.cfg.Format(ctx, format)
}

// readCtx tags ctx for the mount's own reads of its image: its format, and
// for a chunked root disk the seed hint (Config.Seed).
func (m *Mount) readCtx(ctx context.Context) context.Context {
	f := m.policy().Format
	ctx = m.d.format(ctx, f)
	if m.st.MountPath == "/" && f >= FormatChunked && m.d.cfg.Seed != nil {
		ctx = m.d.cfg.Seed(ctx)
	}
	return ctx
}

// hold gives ctx a hold of the host's commit memory (Config.Hold).
func (d *Daemon) hold(ctx context.Context, r HoldReq) (context.Context, func() int64, error) {
	if d.cfg.Hold == nil {
		return ctx, func() int64 { return 0 }, nil
	}
	return d.cfg.Hold(ctx, r)
}

// lane tags ctx with a store lane.
func (d *Daemon) lane(ctx context.Context, lane string) context.Context {
	if d.cfg.Lane == nil {
		return ctx
	}
	return d.cfg.Lane(ctx, lane)
}

// Daemon owns every mount on the host.
type Daemon struct {
	cfg    Config
	l1     *L1
	bootID string
	// segc: the decoded map segments, shared by the maps that loaded them
	// (lazymap.go).
	segc segCache
	// mapGCSegs: the segments each cached image names, as the last map
	// cache pass parsed them (mapgc.go). Only that pass touches it.
	mapGCSegs map[string][]string

	mu     sync.Mutex
	mounts map[string]*Mount // mountId/gN
	// opening: the generations an Open is in progress for (lockOpen).
	opening map[string]chan struct{}

	// retiring: the retireUnrecovered goroutines.
	retiring sync.WaitGroup
	// behindRuns: the runBehind goroutines in flight (startBehind), so a caller done with the data directory
	// can wait out one still writing (a map segment it fetched into maps/, its markers).
	behindRuns sync.WaitGroup
	// asideReports: the set-aside directories being reported (unread.go).
	asideReports sync.Map
	// unreplay: the final journal replay verdicts of this host's volumes
	// (unreplayable.go).
	unreplay unreplayState

	driveLogQs sync.Map // mountId -> *driveLogQueue (drivelog.go)

	raSem   chan struct{}
	l2      *l2Tier
	s3Queue chan fastAckPut

	// metaSem bounds the metadata prefetches in flight (metaprefetch.go;
	// nil: none), and metaPrefetched counts the blocks they brought in.
	metaSem        chan struct{}
	metaPrefetched atomic.Int64

	// Fast-acked commits whose blocks still wait for S3, and the flushed
	// blocks not yet reported (fastack.go).
	faMu sync.Mutex
	fa   map[string]*faCommit // by marker key
	// faBacklog: fast-acked PUTs waiting for room in s3Queue, fed to it by
	// one goroutine (feedFastAck), under faMu; faWake wakes it.
	faBacklog []fastAckPut
	faWake    chan struct{}
	faFeedOn  atomic.Bool
	// faUnsaved: the host's fast-acked format 1 bytes still waiting for S3,
	// counted in the format 2 bounds (behindBounds): both are pinned on the
	// same data disk.
	faUnsaved atomic.Int64
	// markerKeys are the marker keys in use in this process (markerKey):
	// each try of a commit that records a marker gets its own.
	markerMu   sync.Mutex
	markerKeys map[string]bool
	// faPinsOn: keepFastAckPinned runs (startFastAckPins).
	faPinsOn  atomic.Bool
	flushedMu sync.Mutex
	flushed   []flushedBlock
	// behindS: format 2 commits acknowledged before their chunk write, and
	// their unsaved bytes (chunkbehind.go).
	behindS behindState
	// stagedBytes: format 2 blocks the write-behind staged for an ack and
	// no commit took yet (stagebehind.go).
	stagedBytes atomic.Int64
	// linger: staged L2 pins let go whose unpin failed, until they run out
	// (stagebehind.go): counted against the bounds meanwhile.
	lingerMu sync.Mutex
	linger   map[string]time.Time
	lingerQ  lingerQueue
	// diskAt, diskFreeB: the data disk's free space, read at diskAt;
	// statDisk (tests) reads it instead of statDataDisk.
	diskAt, diskFreeB atomic.Int64
	statDisk          func(dir string) (total, avail int64, err error)

	// metaQ feeds the inline-metadata flushers (metaflush.go).
	metaQ chan string
	// metaStale: commit ids whose inline metadata an earlier process left
	// (requeueMetaFlush), looked up before they are flushed.
	metaStale sync.Map

	// shares serves node shares into guests (shares.go).
	shares *Shares

	// noFreeze: the last failed freeze of each mount in a run of them
	// (Mount.noFreeze), which tells a stalled host from one wedged guest.
	noFreezeMu sync.Mutex
	noFreeze   map[*Mount]time.Time
	// commitUploads counts commits in their upload wave; the write-behind
	// stays out of their way meanwhile.
	commitUploads atomic.Int64
	// devNearLimit is set while the host's ublk devices are near the cap
	// (checkDeviceHeadroom), so the page fires once per crossing.
	devNearLimit atomic.Bool
	wb           *writeBehind

	// idx: commits accepted without their file index, indexed behind
	// (asyncindex.go).
	idx     *indexQueue
	idxOnce sync.Once
	// idxManual (tests): no index workers; the test runs the queue.
	idxManual bool

	// handoff: the daemon is handing its mounts to the next one (Handoff).
	// No commit or late index starts any more, and the server answers only
	// version, config and handoff.
	handoff atomic.Bool
	// handoffOnce single-flights Handoff.
	handoffOnce sync.Once
	// The commit tries and late-index reports in flight (handoff.go).
	triesMu      sync.Mutex
	tries        map[*commitTry]struct{}
	triesCut     bool // past the drain: no try starts, none not yet submitting runs
	idxReporting int

	// The ublk devices this daemon serves, by id, and the creates or
	// recoveries in flight (devreap.go). Under mu.
	devs        map[int]*Mount
	devStarting int
	reapOnce    sync.Once

	// routineBehind sums the behind jobs logBehind does not print one by one.
	routineBehind behindRoll

	ctx    context.Context
	cancel context.CancelFunc
}

// Shares is the daemon's node share server (shares.go).
func (d *Daemon) Shares() *Shares { return d.shares }

// New builds the daemon. Call Recover before serving new mounts.
func New(cfg Config) (*Daemon, error) {
	if cfg.Backend == "" {
		cfg.Backend = "ublk"
	}
	if cfg.Backend != "ublk" {
		return nil, fmt.Errorf("vold: backend %q is not built", cfg.Backend)
	}
	if cfg.Parallelism <= 0 {
		cfg.Parallelism = 64
	}
	if cfg.Queues <= 0 {
		cfg.Queues = 4
	}
	if cfg.Depth <= 0 {
		cfg.Depth = 64
	}
	if cfg.MaxIO <= 0 {
		cfg.MaxIO = 512 << 10
	}
	boot := BootID()
	if boot == "" {
		// Every mount of this boot would count as one from before a reset.
		return nil, fmt.Errorf("vold: %s cannot be read", bootIDFile)
	}
	for _, d := range []string{cfg.DataDir, filepath.Join(cfg.DataDir, "mounts"), filepath.Join(cfg.DataDir, "maps"), filepath.Join(cfg.DataDir, "images"),
		filepath.Join(cfg.DataDir, "s3pending"), filepath.Join(cfg.DataDir, "metapending")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}
	// Blocks a fast-ack commit acknowledged before their S3 PUT are pinned
	// in L1 before the cache's first eviction can run.
	maxBytes := cfg.L1MaxBytes
	if cfg.L1MaxFn != nil {
		maxBytes = 0
	}
	l1, err := newL1(cfg.L1Dir, maxBytes, pendingPins(cfg.DataDir))
	if err != nil {
		return nil, err
	}
	l1.passMax.Store(cfg.L1EvictPassBytes)
	l1.admit = cfg.CacheAdmit
	d := &Daemon{cfg: cfg, l1: l1, bootID: boot, mounts: map[string]*Mount{},
		raSem: make(chan struct{}, 128), metaSem: make(chan struct{}, metaSlots(cfg.Parallelism)), s3Queue: make(chan fastAckPut, 4096), fa: map[string]*faCommit{},
		metaQ: make(chan string, 1024), shares: NewShares(nodefs.Config{})}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	d.l2 = newL2Tier(d.ctx, cfg.L2)
	for i := 0; i < 16; i++ {
		go d.fastAckLoop()
	}
	go d.requeueFastAck()
	go d.flushedLoop()
	for i := 0; i < 4; i++ {
		go d.metaFlushLoop()
	}
	go d.requeueMetaFlush()
	d.wb = newWriteBehind(d)
	go d.mapGCLoop()
	if cfg.L1MaxFn != nil {
		go l1.deriveMaxLoop(d.ctx, cfg.L1MaxFn)
	}
	return d, nil
}

// bootIDFile is a variable for tests.
var bootIDFile = "/proc/sys/kernel/random/boot_id"

// BootID is the kernel boot id; state from an earlier boot is discarded.
// "" when it cannot be read.
func BootID() string {
	b, _ := readFileAgain(bootIDFile)
	return strings.TrimSpace(string(b))
}

// L1 exposes the block cache (disk-pressure reclaim, heartbeat size).
func (d *Daemon) L1() *L1 { return d.l1 }

// SetS3Share caps the store's requests in flight at a fraction of its
// budget (at least one). The daemon and the host-agent's snapshot uploads
// share one bucket request budget, and the snapshot uploads have deadlines.
func (d *Daemon) SetS3Share(fraction float64) {
	st, ok := d.cfg.Store.(interface {
		SetShare(n int)
		Parallelism() int
	})
	if !ok {
		return
	}
	if fraction <= 0 || fraction > 1 {
		fraction = 1
	}
	st.SetShare(max(1, int(float64(st.Parallelism())*fraction)))
}

// Get returns the newest open generation of a mount.
func (d *Daemon) Get(mountID string) (*Mount, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var best *Mount
	for _, m := range d.mounts {
		if m.st.MountID == mountID && (best == nil || m.st.Generation > best.st.Generation) {
			best = m
		}
	}
	return best, best != nil
}

// GetGen returns one generation of a mount.
func (d *Daemon) GetGen(mountID string, gen int) (*Mount, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	m, ok := d.mounts[mountKey(mountID, gen)]
	return m, ok
}

// ForSandbox lists a sandbox's mounts, device-backed ones only.
func (d *Daemon) ForSandbox(sandboxID string) []*Mount {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []*Mount
	for _, m := range d.mounts {
		if m.st.SandboxID == sandboxID && !m.closed.Load() {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].st.MountPath < out[j].st.MountPath })
	return out
}

// All lists every mount the daemon holds, including closed unflushed ones.
func (d *Daemon) All() []*Mount {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]*Mount, 0, len(d.mounts))
	for _, m := range d.mounts {
		out = append(out, m)
	}
	return out
}

// mountDirIdent is mountDir backwards: the mount id and generation a
// .../mounts/<id>/g<gen> directory belongs to.
func mountDirIdent(dir string) (string, int, bool) {
	id := filepath.Base(filepath.Dir(dir))
	var gen int
	if _, err := fmt.Sscanf(filepath.Base(dir), "g%d", &gen); err != nil || gen <= 0 || validID(id) != nil {
		return "", 0, false
	}
	return id, gen, true
}

func (d *Daemon) mountDir(id string, gen int) string {
	return filepath.Join(d.cfg.DataDir, "mounts", id, fmt.Sprintf("g%d", gen))
}

// Open creates (or reattaches to) a mount's device. The device is lazy: it
// is ready as soon as the image map is loaded, at any volume size.
//
// Opens of one generation run one at a time. A host that gave up on an Open
// (its reopen waits out the closed generation's commit in flight, which can
// outlast the host's deadline) retries it, and the retry used to load a
// second Mount over the same directory while the first Open went on to load
// a third: two commit loops over one set of overlays, a guest booted on
// either, a leaked device.
func (d *Daemon) Open(ctx context.Context, spec MountSpec) (*Mount, error) {
	if spec.MountID == "" || spec.Generation <= 0 || spec.JailDir == "" {
		return nil, fmt.Errorf("vold open: mountId, generation and jailDir are required")
	}
	if err := validID(spec.MountID); err != nil {
		return nil, err
	}
	key := mountKey(spec.MountID, spec.Generation)
	t := newOpenTiming()
	release, err := d.lockOpen(ctx, key)
	if err != nil {
		return nil, err
	}
	t.mark("gate")
	m, next, err := d.openGated(withOpenTiming(ctx, t), spec, key, release)
	if next == nil {
		t.log(key, err)
	}
	if next != nil {
		// Another generation: its own gate (this one is released).
		return d.Open(ctx, *next)
	}
	return m, err
}

// lockOpen takes the open gate of one generation, waiting under ctx for an
// Open of it in progress. The returned func releases it.
func (d *Daemon) lockOpen(ctx context.Context, key string) (func(), error) {
	for {
		d.mu.Lock()
		if d.opening == nil {
			d.opening = map[string]chan struct{}{}
		}
		busy := d.opening[key]
		if busy == nil {
			ch := make(chan struct{})
			d.opening[key] = ch
			d.mu.Unlock()
			return sync.OnceFunc(func() {
				d.mu.Lock()
				delete(d.opening, key)
				d.mu.Unlock()
				close(ch)
			}), nil
		}
		d.mu.Unlock()
		select {
		case <-busy:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// reopenParkFor is how long a reopen whose caller gave up leaves the closed
// generation parked for the caller's retry before the Mount gets its commit
// loop back (parkReopen).
var reopenParkFor = 2 * time.Minute

// openGated is Open under the generation's gate; release frees the gate,
// which it does before it returns unless a wait it started goes on (see
// quiesce). next is a fallback generation for the caller to open instead.
func (d *Daemon) openGated(ctx context.Context, spec MountSpec, key string, release func()) (_ *Mount, next *MountSpec, _ error) {
	keep := false
	defer func() {
		if !keep {
			release()
		}
	}()
	if !spec.ReadOnly && (spec.Replay != nil || policyDurability(spec.Policy) == DurabilityPeer) {
		if _, ok := d.cfg.Store.(volimg.FlushChainStore); !ok {
			return nil, nil, ErrNoFlushChain
		}
	}
	d.mu.Lock()
	old := d.mounts[key]
	if old != nil && !old.closed.Load() {
		d.mu.Unlock()
		if err := old.ensureNode(); err != nil {
			return nil, nil, err
		}
		// A generation a stop kept open (a memory resume reattaches it)
		// whose volume was converted meanwhile: it commits format 2 from
		// its next commit boundary, as a mount opened on the converted
		// volume would. Off the start's path (a boundary can be a commit
		// away); on a refusal it stays format 1, which the volume reads.
		if spec.Policy.Format == FormatChunked && old.snapshotState().Policy.Format < FormatChunked {
			go func() {
				if _, ferr := old.SetFormat(d.ctx, FormatChunked); ferr != nil {
					log.Printf("[vold] %s: stays format 1 on reattach: %v", key, ferr)
				}
			}()
		}
		return old, nil, nil
	}
	if old != nil {
		if spec.Restore && !old.restorable() {
			d.mu.Unlock()
			return nil, nil, ErrNotRestorable
		}
		// A closed-but-unflushed generation is reopened with its overlays.
		// The closed Mount stays registered until its replacement is
		// published, fenced off meanwhile (reopened): it reports nothing,
		// starts no commit, is never retired, and every RPC for it is
		// answered "retry".
		old.reopened.Store(true)
		old.reopenSeq++
	}
	d.mu.Unlock()
	if old != nil {
		if err := d.quiesce(ctx, old, key, release); err != nil {
			keep = true // the gate goes with the wait
			return nil, nil, err
		}
		// Its adoption records go to the new Mount as the try just waited
		// out left them: one that landed settled some (a copy stashed
		// before it would bring them back).
		adoptStash.Delete(old.adoptStashKey())
		old.stashAdopt()
		// The base.bin write queued behind its last commit lands before the
		// load reads it, and from here the directory is the new Mount's:
		// nothing of the old one writes to it.
		old.baseWG.Wait()
		old.superseded.Store(true)
		old.releaseStaged(0, true)
	}
	dir := d.mountDir(spec.MountID, spec.Generation)
	var m *Mount
	var err error
	_, serr := statAgain(filepath.Join(dir, "state.json"))
	if serr != nil && !errors.Is(serr, fs.ErrNotExist) {
		// Whether the generation is there is not known: nothing is made in
		// its place.
		log.Printf("[vold] %s: open: %v", key, serr)
		if old != nil {
			d.reinstate(old)
		}
		return nil, nil, errStateUnread
	}
	if serr != nil && old != nil {
		d.mu.Lock()
		if d.mounts[key] == old {
			delete(d.mounts, key)
		}
		d.mu.Unlock()
	}
	if serr != nil && d.keptAside(dir) && !spec.Reopen {
		return nil, nil, fmt.Errorf("%w: its state could not be read, and what its guest wrote is set aside", ErrGenerationGone)
	}
	if serr != nil && spec.Reopen {
		if spec.Fallback == nil || spec.Fallback.Reopen || spec.Fallback.MountID != spec.MountID || spec.Fallback.Generation <= spec.Generation {
			return nil, nil, ErrGenerationGone
		}
		log.Printf("[vold] %s: the unflushed generation is gone; opening generation %d at %s", key, spec.Fallback.Generation, spec.Fallback.Commit.CommitID)
		n := spec
		n.VolMount = *spec.Fallback
		return nil, &n, nil
	}
	// undo puts the generation back as it was after a failed reopen: the old
	// Mount keeps retrying its commit. Without one (nothing was registered),
	// the directory is recovered as a restart would.
	undo := func() {
		if old != nil {
			d.reinstate(old)
		} else if rm, rerr := d.recoverOne(dir); rerr != nil || rm == nil {
			log.Printf("[vold] %s: reload after a failed reopen: %v", key, rerr)
		}
	}
	if serr == nil {
		m, err = d.load(dir)
		if err != nil && old != nil {
			d.reinstate(old)
			return nil, nil, err
		}
		if err == nil && spec.Restore && !m.restorable() {
			m.closeFiles()
			undo()
			return nil, nil, ErrNotRestorable
		}
		if err == nil {
			// A new VM: one not restored from a memory image booted cold.
			m.coldReopen = !spec.Restore
			m.stMu.Lock()
			rerr := m.reopenLocked(spec)
			m.stMu.Unlock()
			if rerr != nil {
				m.closeFiles()
				undo()
				return nil, nil, fmt.Errorf("vold: reopen %s: %w", key, rerr)
			}
		}
	} else {
		m, err = d.create(ctx, dir, spec)
	}
	if err != nil {
		return nil, nil, err
	}
	ot := openTimingFrom(ctx)
	if serr == nil {
		ot.mark("load")
	} else {
		ot.mark("create")
	}
	if err := startMountDevice(m, false); err != nil {
		m.abandon(false) // a device it created before failing goes too
		if old != nil {
			d.reinstate(old)
		}
		return nil, nil, err
	}
	ot.mark("device")
	m.publishView() // before it is served: /v1/stats never waits for its state lock
	d.mu.Lock()
	if cur := d.mounts[key]; cur != nil && cur != old {
		d.mu.Unlock()
		m.abandon(true)
		if old != nil {
			d.parkReopen(old, key)
		}
		return nil, nil, fmt.Errorf("vold: open %s: another Mount holds the generation", key)
	}
	if old != nil && ctx.Err() != nil {
		// The caller gave up on the reopen (and retries): a Mount published
		// now would be one nobody attaches, beside the one the retry opens.
		// A fresh Open is published as it always was; its retry reattaches.
		d.mu.Unlock()
		m.abandon(false)
		d.parkReopen(old, key)
		return nil, nil, ctx.Err()
	}
	d.mounts[key] = m
	var stale []*Mount
	for _, o := range d.mounts {
		// A read-only view kept for a memory resume that a newer generation
		// replaced: nothing can resume it any more.
		if o.st.MountID == spec.MountID && o.st.Generation < spec.Generation && o.st.LocalWrites && o.closed.Load() {
			stale = append(stale, o)
		}
	}
	d.mu.Unlock()
	if old != nil {
		// A commit queued on the old Mount as its loop stopped: answered,
		// not left waiting for its ctx.
		for drained := false; !drained; {
			select {
			case w := <-old.commitCh:
				w.done <- commitOutcome{err: ErrClosed}
			default:
				drained = true
			}
		}
	}
	if serr == nil {
		m.resumeFlushChainSoon() // a reopen of a generation that may have flushed
	}
	m.startLoop()
	if serr != nil && traceable(spec) {
		m.startBootTrace()
	}
	// Only a new mount's start is warmed: a reopened or recovered mount's
	// reads are already warm, in its L1 and the recipe cache.
	if serr != nil && spec.Policy.Format == FormatChunked && !spec.Root {
		go d.warmRecipes(m.org(), m.key(), m.ls.Load().base, m.stopCh)
	}
	if serr != nil && spec.Policy.Prewarm && !spec.Root && !spec.Reopen {
		go d.prewarmOpened(spec.VolMount)
	}
	for _, o := range stale {
		log.Printf("[vold] %s: dropping the kept view of %s", key, o.key())
		o.stopLoop()
		d.retire(o)
	}
	return m, nil, nil
}

// quiesce stops a closed Mount's commit loop for a reopen and waits, under
// ctx, until neither the loop nor a commit outside it (a stop's flush, a
// merge follower's resubmit) nor its Close runs on it; none starts after
// (reopened). A Close still stopping the device would remove the node the
// reopen creates at the same path, and write its state over the new
// Mount's. When
// ctx ends first the wait goes on behind, with the open gate, and the
// generation is parked for the caller's retry (parkReopen).
func (d *Daemon) quiesce(ctx context.Context, m *Mount, key string, release func()) error {
	m.closeStop()
	done := m.loopDone
	idle := make(chan struct{})
	go func() {
		if done != nil {
			<-done
		}
		m.commitMu.Lock()
		m.commitMu.Unlock() //nolint:staticcheck // waits out the commit in flight
		m.closeMu.Lock()
		m.closeMu.Unlock() //nolint:staticcheck // and a Close in progress
		close(idle)
	}()
	select {
	case <-idle:
		return nil
	case <-ctx.Done():
	}
	log.Printf("[vold] %s: the reopen's caller gave up waiting for the commit in flight (%v); the generation is kept for its retry", key, context.Cause(ctx))
	go func() {
		<-idle
		d.parkReopen(m, key)
		release()
	}()
	return ctx.Err()
}

// parkReopen leaves a closed Mount whose reopen failed for want of time as
// it is, loop stopped, for the caller's retry: that retry loads it at once,
// at whatever its last commit landed. Restarted at once, the loop would take
// up the commit again and the retry would wait it out once more, or retire
// a generation that settled, and the retry would open the next one at the
// head its caller read before (without the writes that just landed). If no
// Open takes it within reopenParkFor, the Mount gets its loop back.
func (d *Daemon) parkReopen(m *Mount, key string) {
	m.superseded.Store(false)
	if err := m.makeDurable(); err != nil { // a load may have rewritten its state
		log.Printf("[vold] %s make the parked generation durable: %v", key, err)
	}
	d.mu.Lock()
	seq := m.reopenSeq
	d.mu.Unlock()
	time.AfterFunc(reopenParkFor, func() {
		release, err := d.lockOpen(d.ctx, key)
		if err != nil {
			return
		}
		defer release()
		d.mu.Lock()
		mine := d.mounts[key] == m && m.reopenSeq == seq && m.reopened.Load()
		d.mu.Unlock()
		if mine {
			log.Printf("[vold] %s: no retry reopened the parked generation; it resumes its commit", key)
			d.reinstate(m)
		}
	})
}

// reinstate gives a closed Mount whose reopen did not happen its commit loop
// back. Its state is written closed and durable again: a reload may have
// rewritten it (reopenLocked clears Closed and Synced), and no guest ran on
// the overlays since the close made them durable. Its reports resume with
// one now: those it held back while reopened include a landing's.
// Callers hold the generation's open gate.
func (d *Daemon) reinstate(m *Mount) {
	m.superseded.Store(false)
	if err := m.makeDurable(); err != nil {
		log.Printf("[vold] %s make the reinstated generation durable: %v", m.key(), err)
	}
	// It kept its adoption records; the copy stashed for the reopen goes.
	adoptStash.Delete(m.adoptStashKey())
	m.runLoop()
	d.mu.Lock()
	m.reopened.Store(false)
	d.mu.Unlock()
	go m.reportClosed()
}

// abandon tears down a Mount built by an Open that does not publish it: its
// device (when started) and its overlays' files. Its directory stays, with
// no device id: the kernel hands a freed id to the next device it creates,
// another mount's, and a later load of the directory would delete that
// device (or recover it onto these overlays). shared: another Mount holds
// the generation, and its node and state are left alone.
func (m *Mount) abandon(shared bool) {
	if m.dev != nil {
		if err := m.d.stopMountDevice(m, m.dev); err != nil {
			log.Printf("[vold] %s stop the unpublished device: %v", m.key(), err)
		}
		m.dev = nil
	}
	if !shared {
		if m.device.NodePath != "" {
			_ = os.Remove(m.device.NodePath)
		}
		m.stMu.Lock()
		if m.st.DevID >= 0 {
			m.st.DevID = -1
			if err := m.saveStateLocked(); err != nil {
				log.Printf("[vold] %s clear the unpublished device id: %v", m.key(), err)
			}
		}
		m.stMu.Unlock()
	}
	m.closeFiles()
}

func validID(id string) error {
	if id == "" || len(id) > 64 || strings.ContainsAny(id, "/\\. \x00") {
		return fmt.Errorf("vold: bad id %q", id)
	}
	return nil
}

// mountParentMu orders the making of a generation's directory,
// mounts/<id>/g<N>, against the removal of an empty mounts/<id> (an earlier
// generation's retire, the unrecovered-mount reaper, Recover's sweep). Without
// it a removal can land between MkdirAll making (or finding) the parent and
// making g<N>, and the mkdir fails ENOENT: CI 2026-11-04,
// TestFreshOpenOutlivingItsCallerIsPublished, "mkdir .../mounts/vm_rt/g3: no
// such file or directory".
//
// A retry loop does not close that window (#2706 retried 50 times and still
// lost, CI 41918407815): Linux marks a directory being removed dead before it
// unhashes its name, so for that stretch stat still finds the parent while
// mkdir inside it fails ENOENT, and the retries can all land inside one
// removal. Holding an fd to the parent does not help either: rmdir takes an
// empty directory whatever has it open, and mkdirat in it then fails the same.
// Taking the parent's removal and the child's creation under one lock does:
// each runs whole, so the mkdir sees either a live parent or none (and makes
// it). Both are a few syscalls; one lock for the daemon is enough.
var mountParentMu sync.Mutex

// mkdirGeneration makes a generation's directory, mounts/<id>/g<N>, and its
// parent if needed. See mountParentMu.
func mkdirGeneration(dir string) error {
	mountParentMu.Lock()
	defer mountParentMu.Unlock()
	return os.MkdirAll(dir, 0o700)
}

// removeMountParentIfEmpty removes mounts/<id> when no generation is left in
// it (rmdir takes only an empty directory). See mountParentMu.
func removeMountParentIfEmpty(parent string) {
	mountParentMu.Lock()
	defer mountParentMu.Unlock()
	if err := unix.Rmdir(parent); err != nil && !errors.Is(err, unix.ENOTEMPTY) && !errors.Is(err, unix.EEXIST) && !errors.Is(err, unix.ENOENT) {
		log.Printf("[vold] remove empty mount dir %s: %v", parent, err)
	}
}

// create builds fresh state for a mount from its commit.
func (d *Daemon) create(ctx context.Context, dir string, spec MountSpec) (*Mount, error) {
	img, desc, err := d.loadBaseImage(ctx, spec.OrgID, spec.VolumeID, spec.Commit)
	if err != nil {
		return nil, err
	}
	openTimingFrom(ctx).mark("image")
	if spec.Replay != nil {
		// What a replay that did not finish left: this one starts over.
		if err := removeGeneration(dir); err != nil {
			return nil, err
		}
	}
	if err := mkdirGeneration(dir); err != nil {
		return nil, err
	}
	if spec.Replay != nil {
		if err := writeFile(filepath.Join(dir, replayingMarker), nil); err != nil {
			return nil, err
		}
	}
	m := d.newMount(dir)
	m.replaying.Store(spec.Replay != nil)
	m.st = mountState{
		MountID: spec.MountID, VolumeID: spec.VolumeID, OrgID: spec.OrgID, SandboxID: spec.SandboxID,
		JailDir: spec.JailDir, MountPath: spec.MountPath, Generation: spec.Generation, ReadOnly: spec.ReadOnly,
		SubPath: spec.SubPath, S3Prefix: spec.S3Prefix, Policy: spec.Policy, MountedCommit: spec.Commit,
		BaseCommitID: spec.Commit.CommitID, BaseRef: spec.Commit, NextEpoch: 1, DevID: -1, BootID: d.bootID,
		LocalWrites: spec.ReadOnly && spec.View, Drive: !spec.ReadOnly && spec.Drive && !spec.Root,
	}
	m.rpoOn.Store(spec.Policy.recordsFirstWrite())
	policyApplied(spec.Policy)
	if m.st.BaseCommitID == "" {
		m.st.BaseCommitID = spec.BaseCommitID
	}
	// A root disk is built with room for its filesystem to grow online
	// (VolMount.DeviceBytes). Here, before any epoch exists, so every
	// overlay and bitmap is sized from the grown base.
	if spec.Root && m.st.writable() && spec.DeviceBytes > img.SizeBytes {
		from := img.SizeBytes
		if err := img.Ready(ctx, img.NBlocks()-1, img.NBlocks()); err != nil {
			return nil, err
		}
		img.growTo(spec.DeviceBytes)
		m.st.DeviceBytes = img.SizeBytes
		log.Printf("[vold] %s: root disk device %d -> %d MiB (the filesystem grows into it online)", spec.MountID, from>>20, img.SizeBytes>>20)
	}
	ls := &layerSet{base: img}
	if m.st.writable() {
		e, err := openEpoch(dir, 1, img.SizeBytes)
		if err != nil {
			if hostDiskFull(err) {
				// Coded, so the open's caller says why rather than a bare
				// failure. Nothing was allocated, so a retry costs nothing.
				return nil, &CodedError{Code: HostDiskFullCode, Msg: err.Error(), Retryable: true}
			}
			return nil, err
		}
		e.unsure.Store(spec.Replay != nil)
		ls.active = e
		m.st.Epochs = []epochRec{{E: 1, State: epActive}}
		m.st.NextEpoch = 2
	}
	_ = desc
	m.ls.Store(ls)
	if err := writeBase(dir, img, spec.Commit.ImageSha, false); err != nil && !errors.Is(err, errBasePartial) {
		m.closeFiles()
		return nil, err
	}
	if spec.Replay != nil {
		if _, err := m.replayLostGeneration(ctx, spec.Replay); err != nil {
			m.closeFiles()
			_ = removeGeneration(dir)
			return nil, err
		}
		m.replaying.Store(false)
	}
	if err := m.saveState(); err != nil {
		m.closeFiles()
		return nil, err
	}
	_ = os.Remove(filepath.Join(dir, replayingMarker))
	m.fillBase()
	return m, nil
}

func (d *Daemon) newMount(dir string) *Mount {
	m := &Mount{d: d, dir: dir, flushCh: make(chan struct{}, 1), commitCh: make(chan *commitWaiter, 16)}
	return m
}

// load rebuilds a mount from its state directory.
func (d *Daemon) load(dir string) (*Mount, error) {
	st, err := stateIn(dir)
	if err != nil {
		return nil, err
	}
	_ = os.Remove(filepath.Join(dir, replayingMarker)) // the state is saved: the replay had finished
	m := d.newMount(dir)
	m.st = st
	m.loadedAt.Store(monoclock.Now())
	m.cold.Store(coldRecovered) // a recovered mount is not a cold start
	m.rpoOn.Store(m.st.Policy.recordsFirstWrite())
	base, err := d.loadBase(dir, m.st)
	if err != nil {
		return nil, err
	}
	ls := &layerSet{base: base}
	recs := make([]epochRec, 0, len(m.st.Epochs))
	var frozen []*epoch
	for _, r := range m.st.Epochs {
		e, err := openEpoch(dir, r.E, base.SizeBytes)
		if err != nil {
			return nil, fmt.Errorf("%s epoch %d: %w", dir, r.E, err)
		}
		e.commitID = r.CommitID
		e.unsure.Store(true)
		e.crash = r.Crash || r.LiveCrash
		e.live.Store(r.LiveCrash)
		fw, future := recordStamp(r.FirstWrite)
		if future {
			log.Printf("[vold] %s epoch %d: its first write is on record %s in the future (the clock stepped back); counting it from now",
				dir, r.E, time.Until(time.Unix(0, r.FirstWrite)).Round(time.Second))
		}
		e.firstWrite.Store(fw)
		switch r.State {
		case epActive:
			e.ageUnknown.Store(r.FirstWrite == 0)
			if ls.active != nil { // two actives: the older one is frozen
				ls.active.commitID = NewID("vc")
				frozen = append(frozen, ls.active)
				for i := range recs {
					if recs[i].E == ls.active.id {
						recs[i].State, recs[i].CommitID = epFrozen, ls.active.commitID
					}
				}
			}
			ls.active = e
		default:
			r.State = epFrozen
			if e.commitID == "" {
				e.commitID = NewID("vc")
				r.CommitID = e.commitID
			} else {
				// An earlier process may have tried it (uploading is not
				// kept on disk): its try may have landed.
				e.tried.Store(true)
			}
			frozen = append(frozen, e)
		}
		recs = append(recs, r)
	}
	// frozen newest first
	sort.Slice(frozen, func(i, j int) bool { return frozen[i].id > frozen[j].id })
	ls.frozen = frozen
	if m.st.writable() && ls.active == nil {
		e, err := openEpoch(dir, m.st.NextEpoch, base.SizeBytes)
		if err != nil {
			return nil, err
		}
		ls.active = e
		recs = append(recs, epochRec{E: m.st.NextEpoch, State: epActive})
		m.st.NextEpoch++
	}
	m.st.Epochs = recs
	cleanJournals(dir, m.org(), m.st.VolumeID, recs)
	m.ls.Store(ls)
	m.fillBase()
	return m, m.saveState()
}

// base.bin is written behind a commit (Mount.persistBase), so it can be
// older than state.json: base.tag names the image base.bin holds. When it
// names another image than the state's base, base.bin missed a commit that
// landed, and the base is rebuilt from that image. A base.bin without a tag
// predates the tag and is always current.

func writeBase(dir string, img *ImageMap, imageSha string, synced bool) error {
	write := writeFileDurable
	if synced {
		write = writeFileSynced
	}
	if !img.Complete() {
		// A map still loading its segments is not written: the tag names no
		// image, so a restart reopens the base from image.json (loadBase).
		if err := write(filepath.Join(dir, "base.tag"), []byte("partial")); err != nil {
			return err
		}
		return errBasePartial
	}
	if err := writeBaseFile(filepath.Join(dir, "base.bin"), img, synced); err != nil {
		return err
	}
	if imageSha == "" {
		_ = os.Remove(filepath.Join(dir, "base.tag"))
		return nil
	}
	return write(filepath.Join(dir, "base.tag"), []byte(imageSha))
}

// loadBase reads a mount's base map, rebuilding it from its image when
// base.bin fell behind the state.
func (d *Daemon) loadBase(dir string, st mountState) (*ImageMap, error) {
	var desc *ImageDesc
	if raw, err := os.ReadFile(filepath.Join(d.cfg.DataDir, "images", st.BaseRef.ImageSha)); err == nil && sum(raw).String() == st.BaseRef.ImageSha {
		desc, _ = ParseImageDesc(raw)
	}
	tag, terr := readFileAgain(filepath.Join(dir, "base.tag"))
	if terr != nil && !errors.Is(terr, fs.ErrNotExist) {
		return nil, terr // base.bin may be behind the last commit
	}
	if terr == nil && string(tag) != st.BaseRef.ImageSha && st.BaseRef.ImageSha != "" {
		ctx, cancel := context.WithTimeout(d.ctx, 2*time.Minute)
		defer cancel()
		img, _, err := d.loadBaseImage(ctx, st.OrgID, st.VolumeID, st.BaseRef)
		if err == nil && st.DeviceBytes > img.SizeBytes {
			err = img.Ready(ctx, img.NBlocks()-1, img.NBlocks())
		}
		if err != nil {
			return nil, fmt.Errorf("%s: base.bin holds %.12s, the state's base is %.12s, and its image cannot be read: %w", dir, tag, st.BaseRef.ImageSha, err)
		}
		img.growTo(st.DeviceBytes)
		if string(tag) != "partial" {
			log.Printf("[vold] %s: base.bin was behind the last commit; rebuilt from image %.12s", dir, st.BaseRef.ImageSha)
		}
		if err := writeBase(dir, img, st.BaseRef.ImageSha, false); err != nil && !errors.Is(err, errBasePartial) {
			return nil, err
		}
		return img, nil
	}
	m, err := readBaseFile(filepath.Join(dir, "base.bin"), desc)
	if err != nil {
		return nil, err
	}
	m.growTo(st.DeviceBytes)
	return m, nil
}

// loadImageLazy reads image.json, through the local cache, and returns its
// map with no segment loaded yet: each is fetched when a block in it is
// first asked for (lazymap.go).
func (d *Daemon) loadImageLazy(ctx context.Context, org, volumeID string, ref CommitRef) (*ImageMap, *ImageDesc, error) {
	if ref.ImageSha == "" || ref.SizeBytes <= 0 {
		return nil, nil, fmt.Errorf("vold: commit %q has no image", ref.CommitID)
	}
	if err := validSha(ref.ImageSha); err != nil {
		return nil, nil, err
	}
	cachePath := filepath.Join(d.cfg.DataDir, "images", ref.ImageSha)
	raw, err := os.ReadFile(cachePath)
	if err == nil {
		touchCached(cachePath, time.Now()) // a use: kept imageKeepAge from now (mapgc.go)
	}
	if err != nil || sum(raw).String() != ref.ImageSha {
		if d.cfg.Objects == nil {
			return nil, nil, ErrStoreDisabled
		}
		raw, err = d.cfg.Objects.GetRefFile(ctx, org, volumeID, ref, "image.json")
		if (err != nil || sum(raw).String() != ref.ImageSha) && ctx.Err() == nil && ref.SubPath == "" {
			// A commit acknowledged moments ago whose metadata is not in S3
			// yet, or a kept commit a redaction gave a new image.json that S3
			// does not have yet (it has the old one under the same key): the
			// control plane still holds it.
			if b, ferr := d.metaFallback(ctx, MetaImage, org, volumeID, ref.ImageSha); ferr == nil {
				raw, err = b, nil
			} else {
				// The flush landed between the two reads: S3 has it now.
				raw, err = d.cfg.Objects.GetRefFile(ctx, org, volumeID, ref, "image.json")
			}
		}
		if err != nil {
			return nil, nil, fmt.Errorf("image.json of %s: %w", ref.CommitID, err)
		}
		if got := sum(raw).String(); got != ref.ImageSha {
			return nil, nil, fmt.Errorf("image.json of %s hashes to %s, want %s", ref.CommitID, got, ref.ImageSha)
		}
		_ = writeFileDurable(cachePath, raw)
	}
	desc, err := ParseImageDesc(raw)
	if err != nil {
		return nil, nil, err
	}
	if desc.SizeBytes != ref.SizeBytes {
		return nil, nil, fmt.Errorf("image %s is %d bytes, commit says %d", ref.ImageSha, desc.SizeBytes, ref.SizeBytes)
	}
	nseg := int((desc.SizeBytes/BlockSize + SegmentBlocks - 1) / SegmentBlocks)
	for i, sg := range desc.Segments {
		if sg == nil {
			continue
		}
		if i >= nseg {
			return nil, nil, fmt.Errorf("segment %s overruns the image", *sg)
		}
		if err := validSha(*sg); err != nil {
			return nil, nil, err
		}
	}
	return newLazyMap(desc, org, &d.segc, func(ctx context.Context, sha string) ([]byte, error) {
		return d.getSegment(ctx, org, volumeID, sha)
	}), desc, nil
}

// eagerSegments: a mount's base of at most this many map segments (128 GiB
// of image) is loaded whole at open. That is one wave of GETs, the same round
// trip a lazy first read pays for its own segment, so only a larger image
// opens without its map.
const eagerSegments = 32

// loadBaseImage is a mount's base: lazy past eagerSegments (lazymap.go).
func (d *Daemon) loadBaseImage(ctx context.Context, org, volumeID string, ref CommitRef) (*ImageMap, *ImageDesc, error) {
	m, desc, err := d.loadImageLazy(ctx, org, volumeID, ref)
	if err != nil {
		return nil, nil, err
	}
	if m.Pending() <= eagerSegments {
		if err := m.LoadAll(ctx, eagerSegments); err != nil {
			return nil, nil, err
		}
	}
	return m, desc, nil
}

// loadImage reads image.json and every one of its map segments, through the
// local caches: the map of a job that walks it whole (a prewarm, an index
// build). A mount's base loads its segments as they are read (lazymap.go).
func (d *Daemon) loadImage(ctx context.Context, org, volumeID string, ref CommitRef) (*ImageMap, *ImageDesc, error) {
	m, desc, err := d.loadImageLazy(ctx, org, volumeID, ref)
	if err != nil {
		return nil, nil, err
	}
	// One wave for a 100 GiB image (25 segments of 4 GiB); 16 lanes took two,
	// a second S3 round trip on a cold open. Each GET still takes a host-wide
	// slot of the store, so concurrent opens do not widen the total.
	if err := m.LoadAll(ctx, 32); err != nil {
		return nil, nil, err
	}
	return m, desc, nil
}

func validSha(s string) error {
	if len(s) != 64 || strings.Trim(s, "0123456789abcdef") != "" {
		return fmt.Errorf("vold: bad sha %q", s)
	}
	return nil
}

func (d *Daemon) getSegment(ctx context.Context, org, volumeID, sha string) ([]byte, error) {
	if err := validSha(sha); err != nil {
		return nil, err
	}
	p := filepath.Join(d.cfg.DataDir, "maps", sha)
	if b, err := os.ReadFile(p); err == nil && sum(b).String() == sha {
		return b, nil
	}
	if d.cfg.Objects == nil {
		return nil, ErrStoreDisabled
	}
	b, err := d.cfg.Objects.GetMap(ctx, org, sha)
	if err != nil && ctx.Err() == nil {
		if fb, ferr := d.metaFallback(ctx, MetaMaps, org, volumeID, sha); ferr == nil {
			b, err = fb, nil
		} else {
			// The flush landed between the two reads: S3 has it now.
			b, err = d.cfg.Objects.GetMap(ctx, org, sha)
		}
	}
	if err != nil {
		return nil, err
	}
	if got := sum(b).String(); got != sha {
		return nil, fmt.Errorf("map segment %s hashes to %s", sha, got)
	}
	_ = writeFileDurable(p, b)
	return b, nil
}

// ---- block fetch ----

// readBlock reads p at off within block sha: L1, then L2 (demand reads when
// the mount's policy allows it), then S3.
func (d *Daemon) readBlock(ctx context.Context, org string, sha Sha, p []byte, off int64, useL2 bool) (bool, error) {
	h := sha.String()
	return d.l1.ReadAt(ctx, org, h, p, off, func(c context.Context) ([]byte, error) {
		return d.fetch(c, org, h, useL2)
	})
}

// prefetch warms one block from S3 in the background, bounded.
func (d *Daemon) prefetch(org string, sha Sha) {
	h := sha.String()
	if d.l1.Has(org, h) || !d.l1.admits() {
		return
	}
	select {
	case d.raSem <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-d.raSem }()
		_ = safely(func() error {
			_, err := d.l1.Ensure(d.ctx, org, h, func(c context.Context) ([]byte, error) {
				b, err := d.fetch(c, org, h, false)
				if errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
					// A fast-acked block is on the L2 before it is in S3.
					return d.l2.get(c, org, h)
				}
				return b, err
			})
			return err
		})
	}()
}

// ---- devices ----

// startDevice creates or recovers the ublk device and its block node.
func (m *Mount) startDevice(recover bool) error {
	size := m.ls.Load().base.SizeBytes
	var dev *ublk.Device
	var err error
	m.stMu.Lock()
	devID := m.st.DevID
	m.stMu.Unlock()
	// Until the device is registered, the orphan reaper acts on nothing:
	// the kernel may have handed it an id this daemon does not know yet.
	defer m.d.beginDeviceStart()()
	if devID >= 0 {
		// One bound for the whole recovery of this device: reading its
		// state and waiting for its previous server to let it go.
		deadline := time.Now().Add(deviceRecoverWait)
		info, ierr := ublkGetInfo(devID)
		for recover && ierr != nil && !errors.Is(ierr, ublk.ErrNoDevice) && time.Now().Before(deadline) {
			// The control file not answering (fd pressure, EINTR) is no
			// proof the device is gone: it may still be the VM's.
			log.Printf("[vold] %s read dev %d: %v; retrying", m.key(), devID, ierr)
			time.Sleep(deviceInfoRetry)
			info, ierr = ublkGetInfo(devID)
		}
		switch {
		case ierr == nil && info.State != ublk.StateDead && int64(info.Flags)&ublk.FUserRecovery != 0 && recover:
			// An open mount's VM holds this device. A new one would be a disk
			// the guest never sees, and the one it has would stay unserved:
			// its I/O fails from then on. So the old device is waited for
			// (its previous server can take minutes to exit), and never
			// replaced.
			t0 := time.Now()
			for {
				dev, err = ublkRecover(devID, m.handle, max(time.Until(deadline), 0))
				if err == nil || errors.Is(err, ublk.ErrNotQuiesced) || errors.Is(err, ublk.ErrDeviceDead) || !time.Now().Before(deadline) {
					break
				}
				log.Printf("[vold] %s recover dev %d: %v; retrying", m.key(), devID, err)
				time.Sleep(deviceInfoRetry)
			}
			if err != nil {
				log.Printf("[vold] %s recover dev %d: %v; leaving it to its VM", m.key(), devID, err)
				return fmt.Errorf("%w: dev %d: %v", errDeviceNotRecovered, devID, err)
			}
			if took := time.Since(t0); took > 10*time.Second {
				log.Printf("[vold] %s recovered dev %d after %s", m.key(), devID, took.Round(time.Millisecond))
			}
		case recover && ierr != nil && !errors.Is(ierr, ublk.ErrNoDevice):
			return fmt.Errorf("%w: dev %d: %v", errDeviceNotRecovered, devID, ierr)
		case ierr == nil:
			// A live device this process does not serve, or a dead one:
			// replace it, unless the kernel has since handed that id to
			// another mount of this daemon.
			if owner, _ := m.d.deviceOwned(devID); owner {
				log.Printf("[vold] %s: old dev %d now serves another mount; not deleted", m.key(), devID)
			} else {
				m.dropDevice(devID)
			}
		}
	}
	if dev == nil {
		dev, err = ublkCreate(ublk.Config{DevID: -1, Queues: m.d.cfg.Queues, Depth: m.d.cfg.Depth, MaxIO: m.d.cfg.MaxIO,
			Size: size, ReadOnly: !m.st.writable(), Recovery: true}, m.handle)
		m.d.checkDeviceHeadroom()
		if err != nil {
			return err
		}
	}
	m.d.registerDevice(dev.ID, m)
	maj, min, err := dev.MajorMinor()
	if err != nil {
		_ = m.d.stopMountDevice(m, dev)
		return err
	}
	m.dev = dev
	chID, serial, node := DeviceNames(m.st.MountID, m.st.Generation, m.st.JailDir)
	m.device = Device{NodePath: node, Serial: serial, CHID: chID, DevID: dev.ID, Major: maj, Minor: min, ReadOnly: !m.st.writable()}
	m.stMu.Lock()
	m.st.DevID = dev.ID
	m.st.BootID = m.d.bootID
	err = m.saveStateLocked()
	m.stMu.Unlock()
	if err != nil {
		return err
	}
	return m.ensureNode()
}

// checkDeviceHeadroom pages once when the host's ublk devices pass
// ublk.NearLimitPct of the driver's cap, and re-arms once they drop back:
// past the cap every new mount on the host fails.
func (d *Daemon) checkDeviceHeadroom() {
	n, limit, near := ublk.NearLimit()
	if !near {
		if limit > 0 {
			d.devNearLimit.Store(false)
		}
		return
	}
	if d.devNearLimit.Swap(true) {
		return
	}
	d.alert("vold.ublk_devices_near_limit",
		fmt.Errorf("host has %d of its %d ublk devices; past the cap every volume mount on it fails", n, limit),
		map[string]string{"devices": fmt.Sprint(n), "limit": fmt.Sprint(limit)})
}

// deviceDeleteWait bounds deleting a device the mount is replacing.
const deviceDeleteWait = 5 * time.Second

// dropDevice deletes a device the mount is about to replace with a new one.
// The kernel holds DEL_DEV until the device's last reference is gone, and a
// leftover with no node can keep one for good: recovery used to wait there
// forever, the agent killed the unanswering daemon every 60 s, and no mount
// on the host came back. The new device gets a fresh id either way.
//
// One that does not go is not forgotten: it belongs to no mount, so the
// orphan reaper (devreap.go) retries it and pages while it stays. (It used
// to be left for good: on 51.158.248.126 two such devices held their
// hypervisor's flush for days, and the hypervisor could not exit.)
func (m *Mount) dropDevice(id int) {
	if err := ublkDeleteWithin(id, deviceDeleteWait); err != nil {
		log.Printf("[vold] %s: delete old dev %d: %v; creating a new one, the orphan reaper retries it", m.key(), id, err)
	}
}

// ensureNode (re)creates the block node CH opens, at the stable path.
func (m *Mount) ensureNode() error {
	dv := m.device
	if dv.NodePath == "" {
		return nil
	}
	want := unix.Mkdev(dv.Major, dv.Minor)
	var st unix.Stat_t
	if err := unix.Stat(dv.NodePath, &st); err == nil {
		if st.Mode&unix.S_IFMT == unix.S_IFBLK && uint64(st.Rdev) == want {
			return nil
		}
		_ = os.Remove(dv.NodePath)
	}
	if err := os.MkdirAll(filepath.Dir(dv.NodePath), 0o700); err != nil {
		return err
	}
	if err := unix.Mknod(dv.NodePath, unix.S_IFBLK|0o600, int(want)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return fmt.Errorf("mknod %s: %w", dv.NodePath, err)
	}
	return nil
}

func (m *Mount) closeFiles() {
	ls := m.ls.Load()
	if ls == nil {
		return
	}
	if ls.active != nil {
		ls.active.close()
	}
	for _, e := range ls.frozen {
		e.close()
	}
}

// Recover rebuilds every mount after a restart of the daemon. Devices whose
// server died are quiesced by the kernel and re-attached with user recovery,
// so the guest sees only latency. State from an earlier boot is discarded:
// a host reset loses uncommitted data by contract.
//
// Mounts recover in parallel: a device whose previous server is still exiting
// is waited for (up to deviceRecoverWait) without holding up the others.
// Recover returns once every mount is back or given up on; until then the
// daemon answers only its liveness and configuration calls (Server.SetRecovering),
// so no caller reads a mount still recovering as absent. An error means that
// it cannot tell which mounts there are: a daemon that served all the same
// would have none, and fail the device of each as an orphan (devreap.go).
func (d *Daemon) Recover(ctx context.Context) ([]*Mount, error) {
	// Late indexes first: they read committed images, never a mount.
	d.RecoverIndexJobs()
	for _, kept := range []string{droppedRoot(d), asideRoot(d)} {
		if _, err := os.Stat(kept); err == nil {
			// Kept epochs expire and go with their volumes from the start,
			// not from the next drop (unreplayable.go).
			d.startDroppedSweep()
		}
	}
	mounts := filepath.Join(d.cfg.DataDir, "mounts")
	ids, err := readDirAgain(mounts)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("vold: list the mounts: %w", err)
	}
	var (
		mu  sync.Mutex
		out []*Mount
		wg  sync.WaitGroup
	)
	recoverGen := func(dir string) {
		defer wg.Done()
		if _, err := statAgain(filepath.Join(dir, unrecoveredMarker)); err == nil {
			// A mount an earlier daemon gave up on: never revived.
			d.retiring.Add(1)
			go d.retireUnrecovered(dir)
			return
		}
		m, err := d.recoverOne(dir)
		if err != nil {
			log.Printf("[vold] recover %s: %v", dir, err)
			return
		}
		if m != nil {
			mu.Lock()
			out = append(out, m)
			mu.Unlock()
		}
	}
	for _, id := range ids {
		if id.Type().IsRegular() {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			gens, err := readDirAgain(filepath.Join(mounts, id.Name()))
			if err != nil {
				// Its generations are neither served nor touched.
				d.alert("vold.mount_state_unreadable", fmt.Errorf("the directory of mount %s cannot be read (%w): it is not served, and nothing of it was removed", id.Name(), err),
					map[string]string{"mountId": id.Name()})
			}
			for _, g := range gens {
				dir := filepath.Join(mounts, id.Name(), g.Name())
				if strings.Contains(g.Name(), ".retired.") {
					_ = os.RemoveAll(dir)
				} else if !g.Type().IsRegular() {
					wg.Add(1)
					go recoverGen(dir)
				}
			}
		}()
	}
	wg.Wait()
	for _, id := range ids {
		removeMountParentIfEmpty(filepath.Join(mounts, id.Name()))
	}
	d.noteRecovered()
	sort.Slice(out, func(i, j int) bool { return out[i].key() < out[j].key() })
	return out, nil
}

// unrecovered gives up on a mount whose device did not come back: the mount
// is marked so that no later Recover revives it, its device is failed so the
// guest's I/O on it errors instead of hanging (the sandbox keeps running
// without the volume), and the control plane hears it lost, which keeps the
// row, with its error, for the sandbox's next start to remount at head.
func (d *Daemon) unrecovered(dir string, st mountState, cause error) {
	if err := writeFileDurable(filepath.Join(dir, unrecoveredMarker), []byte(cause.Error())); err != nil {
		log.Printf("[vold] %s/g%d: mark unrecovered: %v", st.MountID, st.Generation, err)
	}
	if st.MountPath == "/" && d.cfg.RootLost != nil && st.SandboxID != "" {
		d.cfg.RootLost(st.SandboxID)
	}
	d.retiring.Add(1)
	go d.retireUnrecovered(dir)
}

// retireUnrecovered fails an unrecovered mount's device, reports the mount
// lost, and removes its directory once the control plane has the report and
// the device is gone. The report does not wait for the device, nor the device
// for the report. A report that does not get through leaves the directory for
// the next daemon to try again.
func (d *Daemon) retireUnrecovered(dir string) {
	defer d.retiring.Done()
	st, ok := d.stateOrAside(dir)
	if !ok {
		return
	}
	cause, _ := os.ReadFile(filepath.Join(dir, unrecoveredMarker))
	reported := make(chan bool, 1)
	go func() {
		reported <- d.reportEnd(st.MountID, st.Generation, MountReport{State: "lost", Generation: st.Generation,
			Error: "the volume's device could not be recovered after a daemon restart; its I/O fails in the sandbox, which keeps running; uncommitted data is gone: " + strings.TrimSpace(string(cause))})
	}()
	done := st.DevID < 0 || d.failDevice(fmt.Sprintf("%s/g%d", st.MountID, st.Generation), st.DevID)
	if done && st.DevID >= 0 {
		// The id is no longer this mount's: once the device is gone the
		// kernel hands it to the next one it creates, and a later daemon
		// retrying this directory must never fail that one.
		st.DevID = -1
		if b, err := json.MarshalIndent(&st, "", " "); err == nil {
			if err := writeFileSynced(filepath.Join(dir, "state.json"), b); err != nil {
				log.Printf("[vold] %s/g%d: forget the failed device: %v", st.MountID, st.Generation, err)
			}
		}
	}
	if !<-reported || !done {
		return
	}
	log.Printf("[vold] %s/g%d: unrecovered mount retired", st.MountID, st.Generation)
	_ = removeGeneration(dir)
}

// failDevice ends a device the daemon gave up recovering while its VM still
// holds it, and reports true once the device is gone or its stop and delete
// are sent (false: the daemon is shutting down first). The VM is not killed
// for it.
//
// STOP_DEV on a quiesced device fails the I/O queued on it, and any that
// follows, with EIO: the guest sees a failed disk, not one that hangs. On a
// device still LIVE under a hung previous server, STOP_DEV and DEL_DEV loop
// in the kernel (DEL_DEV holding the driver's global mutex, which would stall
// every device on the host), so nothing is sent until the kernel has
// quiesced it, which it does only once that server has died. Recovery itself
// cannot be retried: START_USER_RECOVERY stays EBUSY while any fd on the old
// char device survives.
//
// Delete is STOP_DEV then DEL_DEV, and DEL_DEV of a stopped device waits,
// outside the driver's mutex, for the VM to close the disk: it is sent once,
// and the kernel removes the device when the VM lets go (an interrupted
// DEL_DEV included), so nothing is left to wait for.
func (d *Daemon) failDevice(key string, id int) bool {
	waitLogged := false
	for {
		info, err := ublkGetInfo(id)
		switch {
		case errors.Is(err, ublk.ErrNoDevice):
			return true
		case err != nil:
			log.Printf("[vold] %s: read dev %d: %v; retrying", key, id, err)
		case info.State == ublk.StateLive:
			if !waitLogged {
				waitLogged = true
				log.Printf("[vold] %s: dev %d is still held by its previous server (pid %d); failing it once the kernel quiesces it", key, id, info.SrvPid)
			}
		default:
			err := ublkDeleteWithin(id, deviceDeleteWait)
			switch {
			case err == nil:
				log.Printf("[vold] %s: dev %d stopped and deleted; its guest sees the volume failed", key, id)
				return true
			case errors.Is(err, ublk.ErrDeleteTimeout):
				log.Printf("[vold] %s: dev %d stopped, its I/O now fails; deleted once its VM lets go of the disk", key, id)
				return true
			}
			log.Printf("[vold] %s: fail dev %d: %v; retrying", key, id, err) // refused outright
		}
		select {
		case <-d.ctx.Done():
			return false
		case <-time.After(unrecoveredPoll):
		}
	}
}

func (d *Daemon) recoverOne(dir string) (*Mount, error) {
	st, ok := d.stateOrAside(dir)
	if !ok {
		return nil, nil
	}
	rebooted := st.BootID != d.bootID
	if rebooted && !(st.Closed && st.Synced) {
		// The VM died with the host; the volume is its last commit, and the
		// control plane settles the mount with the sandbox.
		log.Printf("[vold] %s/g%d: state from an earlier boot; uncommitted data is gone", st.MountID, st.Generation)
		_ = removeGeneration(dir)
		go d.reportLost(st.MountID, st.Generation)
		return nil, nil
	}
	m, err := d.load(dir)
	if err != nil {
		return nil, err
	}
	if m.st.Fenced {
		// Fenced before the restart: still not the writer.
		m.fenced.Store(true)
	}
	if rebooted {
		// A closed mount whose overlays were made durable when it closed:
		// its VM was already down, its epochs need only the object store,
		// and a reboot (a kernel update during an S3 incident) must not
		// throw away a stop's final commit.
		log.Printf("[vold] %s/g%d: kept across a host restart; its commit keeps retrying", st.MountID, st.Generation)
		m.stMu.Lock()
		m.st.BootID, m.st.DevID = d.bootID, -1
		_ = m.saveStateLocked()
		m.stMu.Unlock()
	}
	if !m.st.Closed {
		if err := startMountDevice(m, true); err != nil {
			m.closeFiles()
			if errors.Is(err, errDeviceNotRecovered) {
				d.unrecovered(dir, m.st, err)
			}
			return nil, err
		}
	} else {
		m.closed.Store(true)
	}
	m.publishView()
	d.mu.Lock()
	d.mounts[m.key()] = m
	d.mu.Unlock()
	m.resumeFlushChainSoon()
	m.startLoop()
	return m, nil
}

// Shutdown stops serving without touching devices: they quiesce, and the next
// daemon recovers them. Handoff drains the commits in flight first.
func (d *Daemon) Shutdown() {
	ms := d.All()
	for _, m := range ms {
		m.preemptCut() // a cut ahead is called off, not waited for
	}
	for _, m := range ms {
		m.freezeMu.Lock() // never leave mid-freeze
	}
	d.cancel()
}

// noteNoFreeze records m's failed freeze at at and returns how many mounts,
// m included, failed one within hostStallWindow of it.
func (d *Daemon) noteNoFreeze(m *Mount, at time.Time) int {
	d.noFreezeMu.Lock()
	defer d.noFreezeMu.Unlock()
	if d.noFreeze == nil {
		d.noFreeze = map[*Mount]time.Time{}
	}
	d.noFreeze[m] = at
	n := 0
	for k, t := range d.noFreeze {
		if at.Sub(t) > hostStallWindow {
			delete(d.noFreeze, k)
			continue
		}
		n++
	}
	return n
}

// clearNoFreeze forgets m's run of failed freezes.
func (d *Daemon) clearNoFreeze(m *Mount) {
	d.noFreezeMu.Lock()
	defer d.noFreezeMu.Unlock()
	delete(d.noFreeze, m)
}
