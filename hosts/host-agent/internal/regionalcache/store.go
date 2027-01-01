// Package regionalcache implements the disposable, provider-neutral storage
// used by a regional L2 CAS cache node. It intentionally knows nothing about
// S3 or VM scheduling: callers supply the encoded-chunk verifier and S3 stays
// the authoritative fallback outside this package.
package regionalcache

import (
	"container/heap"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

var (
	ErrNotFound      = errors.New("regional cache: chunk not found")
	ErrTooLarge      = errors.New("regional cache: chunk exceeds maximum encoded size")
	ErrCapacity      = errors.New("regional cache: insufficient cache capacity")
	ErrIndexCapacity = fmt.Errorf("%w: object index limit reached", ErrCapacity)
	// ErrFilesystemFloor is a refusal to take the last of the FILESYSTEM, as
	// distinct from having spent the cache's own byte budget. Naming it apart
	// is what lets an operator tell "this node is full" from "this node is
	// sitting on a filesystem something else is eating".
	//
	// It wraps ErrCapacity deliberately and must keep doing so. The server maps
	// the ErrCapacity chain to 507 and the host client classifies 507 as a
	// capacity refusal it should stop filling against; a sentinel outside that
	// chain would fall through to the 500 branch and be read as a transport
	// fault, which is a retry storm against a node that is telling the truth.
	ErrFilesystemFloor   = fmt.Errorf("%w: filesystem floor reached", ErrCapacity)
	ErrVerify            = errors.New("regional cache: chunk verification failed")
	ErrInvalidID         = errors.New("regional cache: invalid chunk sha256")
	ErrStartupCapacity   = errors.New("regional cache: configured capacity exceeds supported node limit")
	ErrStartupIndexLimit = errors.New("regional cache: startup object index limit reached")
)

const (
	// File-store v1 keeps one file and one in-memory heap entry per CAS object.
	// Keep both limits explicit so unsupported configurations fail before the
	// cache node enrolls and starts serving traffic.
	MaxSupportedCapacityBytes  = int64(32_000_000_000_000)
	FileStoreV1MaxIndexEntries = 32_000_000
	// File-store v1 has one map entry, heap item, SHA string, and pointer graph
	// per object. This intentionally conservative admission estimate keeps the
	// Go heap below the operator-supplied memory envelope; the process/cgroup
	// limits still provide the final hard stop.
	FileStoreV1EstimatedBytesPerEntry = int64(256)
	DefaultIndexMemoryBytes           = int64(1 << 30)
	MaxSupportedIndexMemoryBytes      = FileStoreV1MaxIndexEntries * FileStoreV1EstimatedBytesPerEntry
	DefaultScanProgressEvery          = 100_000
	// The share of a filesystem a cache will never take, whatever budget it was
	// given: 1/50 is 2%. See minFreeBytesLocked.
	MinFreeFilesystemDivisor = 50
	MinFreeAbsoluteBytes     = int64(8) << 30
	// The same idea in the dimension bytes cannot see: the share of a
	// filesystem's inodes a cache will never take. 1/100 is 1%, floored at
	// 100k so a small filesystem still keeps enough inodes for the OS to be
	// repairable. See minFreeInodesFor.
	MinFreeInodeDivisor   = 100
	MinFreeAbsoluteInodes = int64(100_000)
)

// How a store with no injected seams reads the filesystem it is on. Indirected
// through variables for exactly one reason: the free-space floor below made
// every test in this package depend on how full the machine running it happens
// to be, and a suite that fails on a developer's laptop for having 7.9 GiB free
// teaches people to ignore it. Production leaves both alone; the tests that are
// ABOUT disk pressure inject their own seams through StoreConfig, which wins
// over these.
var (
	defaultDiskAvailableBytes = filesystemAvailableBytes
	defaultDiskTotalBytes     = FilesystemTotalBytes
	defaultDiskInodes         = filesystemInodes
)

// VerifyFunc verifies that encoded is a valid CAS wire object whose decoded
// plaintext hashes to sha. Keeping this injected prevents the cache store from
// owning the CAS codec and makes codec migrations independently testable.
type VerifyFunc func(ctx context.Context, sha string, encoded []byte) error

type StoreConfig struct {
	Context             context.Context
	Root                string
	CapacityBytes       int64
	MaxObjectBytes      int64
	HighWatermark       float64
	LowWatermark        float64
	MaxIndexEntries     int
	MaxIndexMemoryBytes int64
	ScanProgressEvery   int
	OnStartupProgress   func(StartupProgress)
	Now                 func() time.Time
	// DiskAvailableBytes is an injectable statfs seam. Production leaves it
	// nil; tests use it to prove temporary repair reservations and eviction
	// under external filesystem pressure deterministically.
	DiskAvailableBytes func(string) (int64, error)
	// DiskTotalBytes is the same seam for the filesystem's SIZE, which is what
	// the free-space floor is a fraction of. A test that injects available
	// bytes must inject this too, or the floor is measured against the real
	// disk the test happens to be running on.
	DiskTotalBytes func(string) (int64, error)
	// DiskInodes is the same seam for the filesystem's INODE counters, which
	// bytes say nothing about: a cache of small objects can run a filesystem
	// out of inodes with terabytes of free space left, and the resulting
	// ENOSPC arrives at the write path indistinguishable from a real disk
	// fault. Same rule as the two above — a test that injects one injects all
	// three, or its answer depends on the machine running the suite.
	DiskInodes func(string) (free, total int64, err error)
}

type StartupProgress struct {
	Phase          string
	FilesSeen      int
	EntriesIndexed int
	BytesIndexed   int64
	EntriesEvicted int
	Elapsed        time.Duration
	Complete       bool
	Error          string
}

type entry struct {
	size       int64
	lastAccess time.Time
	generation uint64
	heapItem   *evictionItem
	// written is when this object was published (unix seconds); hits is how
	// many times it has been served since. An entry indexed by the startup
	// scan has an unknown read history, so scanned keeps it out of the
	// never-read counters rather than counting it as unread.
	written int64
	hits    uint32
	scanned bool
	// class is the object's chunkclass index (0: unknown). It is persisted
	// in an xattr on the object's file (classxattr.go).
	class uint8
	// Liveness, which only reorders eviction (rank.go). coldAt is when a
	// host said the last manifest using this object was replaced (unix
	// seconds, 0: never); liveEpoch is the last liveset that listed it
	// (liveset.go);
	// handedTo is set once the nodes that now own it have confirmed a copy:
	// a hash of that set of nodes (0: not handed off), so a later ring with
	// other owners is not covered by the old confirmation.
	coldAt    int64
	liveEpoch uint32
	// deadEpoch is the liveset that checked this object and did not list it.
	// An object no liveset has checked is never dead, only unknown, so an
	// object a pass happened to miss can only be kept, never thrown out.
	deadEpoch uint32
	handedTo  uint64
}

// evictionHeap keeps exactly one item per indexed object. Open uses heap.Fix,
// so selecting the next victim is O(log N) without rebuilding and sorting the
// full multi-TB index under the store mutex.
type evictionHeap []*evictionItem

type evictionItem struct {
	sha string
	// key orders the item within its rank: last access for every rank but
	// live snapshots, which go oldest-written first.
	key   time.Time
	index int
	rank  uint8
}

func (h evictionHeap) Len() int { return len(h) }
func (h evictionHeap) Less(i, j int) bool {
	if h[i].key.Equal(h[j].key) {
		return h[i].sha < h[j].sha
	}
	return h[i].key.Before(h[j].key)
}
func (h evictionHeap) Swap(i, j int) {
	h[i], h[j] = h[j], h[i]
	h[i].index = i
	h[j].index = j
}
func (h *evictionHeap) Push(value any) {
	item := value.(*evictionItem)
	item.index = len(*h)
	*h = append(*h, item)
}
func (h *evictionHeap) Pop() any {
	old := *h
	n := len(old)
	value := old[n-1]
	old[n-1] = nil
	*h = old[:n-1]
	value.index = -1
	return value
}

type putCall struct {
	done chan struct{}
	size int64
	err  error
}

type evictionRun struct {
	done          chan struct{}
	targetBytes   int64
	targetEntries int
	err           error
}

type Store struct {
	root                string
	capacityBytes       int64
	maxObjectBytes      int64
	maxIndexEntries     int
	maxIndexMemoryBytes int64
	highBytes           int64
	lowBytes            int64
	// The watermark FRACTIONS are retained alongside the byte values they
	// derive so a capacity change can recompute both without the caller
	// having to re-supply the policy the store was configured with.
	highWatermark float64
	lowWatermark  float64
	verify        VerifyFunc
	now           func() time.Time

	mu      sync.Mutex
	entries map[string]entry
	// ranks holds one eviction heap per rank (rank.go); a victim comes from
	// the lowest rank that has one.
	ranks [numRanks]evictionHeap
	live  livesetState
	// applying is the liveset being stamped. It becomes live only once its
	// whole stream has applied, so a cut-off download is retried in full.
	applying uint32
	rankStat rankCounters
	inflight map[string]*putCall
	evicting map[string]chan struct{}
	// pins holds volume blocks a fast-acked commit wrote here before their
	// S3 copy exists, by holder (the writing host; "" for a writer that
	// names none), until each holder unpins or its time passes. Eviction
	// skips a block any holder still pins. In memory only: a node restart
	// forgets them, and the writer's L1 still holds a pinned copy of every
	// one.
	pins map[string]map[string]time.Time
	// pinEntries is the number of holder entries across pins, bounded by
	// pinEntryLimit: the table of objects is bounded, and each holds up to
	// maxPinHolders entries, which alone would not bound the memory.
	pinEntries int
	// pinExpiry files every holder entry under the second its pin runs out
	// (pinSec), and pinExpiryAt orders those seconds, so a full table
	// reclaims the pins that ran out without walking the ones still held.
	pinExpiry        map[int64]map[pinRef]struct{}
	pinExpiryAt      pinSecHeap
	used             int64
	reserved         int64
	physicalReserved int64
	reservedEntries  int
	nextGen          uint64
	eviction         *evictionRun
	remove           func(string) error
	rename           func(string, string) error
	syncDir          func(string) error
	diskAvailable    func(string) (int64, error)
	diskTotal        func(string) (int64, error)
	diskInodes       func(string) (int64, int64, error)
	// indexLimitedBy names the constraint that set maxIndexEntries when it was
	// not the operator's own number: "inodes" when the filesystem could not
	// hold one file per configured entry. Empty means the configured limit
	// stands. Reported so a node quietly running at a fraction of its intended
	// index is visible instead of merely slow.
	indexLimitedBy  string
	ready           atomic.Bool
	diskHealthy     atomic.Bool
	diskRecoveryOps atomic.Int32
	evicted         atomic.Uint64
	lastDiskErrorMu sync.RWMutex
	lastDiskError   string
	lastDiskErrorAt time.Time

	// ins is the content profile behind Insight, kept incrementally under mu.
	ins insightCounters

	startupStarted        time.Time
	startupFilesSeen      int
	startupEntriesEvicted int
	scanProgressEvery     int
	onStartupProgress     func(StartupProgress)
}

type StoreStats struct {
	CapacityBytes            int64
	HighBytes                int64
	LowBytes                 int64
	UsedBytes                int64
	ReservedBytes            int64
	PhysicalReservedBytes    int64
	FilesystemAvailableBytes int64
	// FilesystemFreeInodes/FilesystemTotalInodes are 0 when the filesystem
	// could not be read, and on filesystems that do not account inodes at all
	// (btrfs and most network filesystems report zero). Zero therefore means
	// "no answer", never "none left", and every consumer treats it that way.
	FilesystemFreeInodes  int64
	FilesystemTotalInodes int64
	// MinFreeBytes is the free-space floor in force right now — how much of
	// the filesystem this cache will refuse to take whatever its budget says.
	// Reported so the control plane can subtract it from a proposed ceiling
	// instead of approving a budget the store will not spend.
	MinFreeBytes    int64
	MaxIndexEntries int
	// IndexLimitedBy is "inodes" when the filesystem, not the configuration,
	// set MaxIndexEntries. Empty otherwise.
	IndexLimitedBy      string
	MaxIndexMemoryBytes int64
	ReservedEntries     int
	Entries             int
	Evictions           uint64
	DiskHealthy         bool
	LastDiskError       string
	LastDiskErrorAt     time.Time
}

func NewStore(cfg StoreConfig, verify VerifyFunc) (*Store, error) {
	if strings.TrimSpace(cfg.Root) == "" {
		return nil, errors.New("regional cache: root is required")
	}
	if cfg.CapacityBytes <= 0 {
		return nil, errors.New("regional cache: capacity must be positive")
	}
	if cfg.CapacityBytes > MaxSupportedCapacityBytes {
		return nil, fmt.Errorf("%w: capacity_bytes=%d max=%d", ErrStartupCapacity, cfg.CapacityBytes, MaxSupportedCapacityBytes)
	}
	if cfg.MaxObjectBytes <= 0 || cfg.MaxObjectBytes > cfg.CapacityBytes {
		return nil, errors.New("regional cache: max object size must be positive and no larger than capacity")
	}
	if cfg.LowWatermark <= 0 || cfg.HighWatermark <= 0 || cfg.LowWatermark >= cfg.HighWatermark || cfg.HighWatermark > 1 {
		return nil, errors.New("regional cache: require 0 < low watermark < high watermark <= 1")
	}
	if verify == nil {
		return nil, errors.New("regional cache: verifier is required")
	}
	maxIndexMemoryBytes := cfg.MaxIndexMemoryBytes
	if maxIndexMemoryBytes == 0 {
		maxIndexMemoryBytes = DefaultIndexMemoryBytes
	}
	if maxIndexMemoryBytes < FileStoreV1EstimatedBytesPerEntry || maxIndexMemoryBytes > MaxSupportedIndexMemoryBytes {
		return nil, fmt.Errorf("regional cache: max index memory bytes must be within %d..%d", FileStoreV1EstimatedBytesPerEntry, MaxSupportedIndexMemoryBytes)
	}
	memoryBoundEntries := MaxEntriesForIndexMemory(maxIndexMemoryBytes)
	maxIndexEntries := cfg.MaxIndexEntries
	if maxIndexEntries == 0 {
		maxIndexEntries = memoryBoundEntries
	}
	if maxIndexEntries < 1 || maxIndexEntries > FileStoreV1MaxIndexEntries {
		return nil, fmt.Errorf("regional cache: max index entries must be within 1..%d", FileStoreV1MaxIndexEntries)
	}
	if maxIndexEntries > memoryBoundEntries {
		return nil, fmt.Errorf("regional cache: max index entries %d exceed memory-derived limit %d for %d bytes", maxIndexEntries, memoryBoundEntries, maxIndexMemoryBytes)
	}
	scanProgressEvery := cfg.ScanProgressEvery
	if scanProgressEvery == 0 {
		scanProgressEvery = DefaultScanProgressEvery
	}
	if scanProgressEvery < 1 {
		return nil, errors.New("regional cache: scan progress interval must be positive")
	}
	root, err := filepath.Abs(cfg.Root)
	if err != nil {
		return nil, fmt.Errorf("regional cache: resolve root: %w", err)
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, fmt.Errorf("regional cache: create root: %w", err)
	}
	diskInodes := cfg.DiskInodes
	if diskInodes == nil {
		diskInodes = defaultDiskInodes
	}
	// Clamp the object-index limit to the inodes the filesystem actually has.
	//
	// The store's entry cap is a graceful limit: reaching it evicts. The
	// filesystem's inode ceiling is not: reaching it is ENOSPC on a write, and
	// the store reads that as a disk fault and turns the node dark. So the
	// graceful limit must bind first, and that is only true if the entry cap
	// is comfortably below the inode table — which nothing guarantees, because
	// the filesystem may have been made by an operator, adopted from a prior
	// format, or shared with an OS that is spending inodes of its own.
	//
	// Rather than assert the invariant at mkfs time and hope, verify it at
	// every boot and lower the cap when it does not hold. This is what makes
	// inode ENOSPC unreachable regardless of who created the filesystem, and
	// it costs one statfs per process start.
	//
	// A filesystem that does not account inodes reports 0 and is left alone.
	indexLimitedBy := ""
	if _, totalInodes, inodeErr := diskInodes(root); inodeErr != nil {
		log.Printf("regional cache: cannot read inode counters for %s, leaving the index limit at %d: %v", root, maxIndexEntries, inodeErr)
	} else if totalInodes > 0 && totalInodes < int64(maxIndexEntries)*11/10 {
		clamped := totalInodes * 85 / 100
		if clamped < 1 {
			clamped = 1
		}
		log.Printf("regional cache: lowering max index entries %d -> %d; %s has only %d inodes and the store's entry cap must bind before the filesystem's",
			maxIndexEntries, clamped, root, totalInodes)
		maxIndexEntries = int(clamped)
		indexLimitedBy = "inodes"
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	s := &Store{
		root:                root,
		capacityBytes:       cfg.CapacityBytes,
		maxObjectBytes:      cfg.MaxObjectBytes,
		maxIndexEntries:     maxIndexEntries,
		maxIndexMemoryBytes: maxIndexMemoryBytes,
		highBytes:           int64(float64(cfg.CapacityBytes) * cfg.HighWatermark),
		lowBytes:            int64(float64(cfg.CapacityBytes) * cfg.LowWatermark),
		highWatermark:       cfg.HighWatermark,
		lowWatermark:        cfg.LowWatermark,
		verify:              verify,
		now:                 now,
		entries:             make(map[string]entry),
		inflight:            make(map[string]*putCall),
		pins:                make(map[string]map[string]time.Time),
		evicting:            make(map[string]chan struct{}),
		remove:              os.Remove,
		rename:              os.Rename,
		syncDir:             syncDir,
		diskAvailable:       cfg.DiskAvailableBytes,
		diskTotal:           cfg.DiskTotalBytes,
		diskInodes:          cfg.DiskInodes,
		indexLimitedBy:      indexLimitedBy,
		startupStarted:      time.Now(),
		scanProgressEvery:   scanProgressEvery,
		onStartupProgress:   cfg.OnStartupProgress,
	}
	if s.diskAvailable == nil {
		s.diskAvailable = defaultDiskAvailableBytes
	}
	if s.diskTotal == nil {
		s.diskTotal = defaultDiskTotalBytes
	}
	if s.diskInodes == nil {
		s.diskInodes = defaultDiskInodes
	}
	s.diskHealthy.Store(true)
	if s.highBytes < cfg.MaxObjectBytes {
		return nil, errors.New("regional cache: high watermark must fit one maximum-sized object")
	}
	loadCtx := cfg.Context
	if loadCtx == nil {
		loadCtx = context.Background()
	}
	if err := s.load(loadCtx); err != nil {
		s.reportStartup("failed", false, err)
		return nil, err
	}
	s.ready.Store(true)
	s.reportStartup("ready", true, nil)
	return s, nil
}

// SetCapacityBytes re-points the store at a new byte budget and recomputes
// both watermarks from the fractions it was configured with.
//
// Only the three numbers change. The LRU heap, the index, and every file on
// disk are left exactly as they are: reservePublicationLocked reads
// s.highBytes under this same mutex, so the next reservation simply sees the
// new headroom. A RAISE therefore costs nothing and evicts nothing — which is
// the whole point, because a cache node that had to drop its objects to learn
// it has more room would refill hundreds of gigabytes over the network for no
// reason.
//
// Lowering is accepted here only because the store is not the right place to
// hold that policy: the control plane refuses a lowering outright (it would
// force mass eviction and invalidate used_bytes accounting), and the node's
// adoption rule is a monotonic max, so nothing in the running system calls
// this with a smaller number.
func (s *Store) SetCapacityBytes(capacity int64) error {
	if capacity <= 0 {
		return errors.New("regional cache: capacity must be positive")
	}
	if capacity > MaxSupportedCapacityBytes {
		return fmt.Errorf("%w: capacity_bytes=%d max=%d", ErrStartupCapacity, capacity, MaxSupportedCapacityBytes)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	highBytes := int64(float64(capacity) * s.highWatermark)
	if highBytes < s.maxObjectBytes {
		return errors.New("regional cache: high watermark must fit one maximum-sized object")
	}
	s.capacityBytes = capacity
	s.highBytes = highBytes
	s.lowBytes = int64(float64(capacity) * s.lowWatermark)
	return nil
}

func MaxEntriesForIndexMemory(memoryBytes int64) int {
	if memoryBytes <= 0 {
		return 0
	}
	entries := memoryBytes / FileStoreV1EstimatedBytesPerEntry
	if entries > int64(FileStoreV1MaxIndexEntries) {
		return FileStoreV1MaxIndexEntries
	}
	return int(entries)
}

func filesystemAvailableBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	blocks, blockSize := uint64(st.Bavail), uint64(st.Bsize)
	if blockSize != 0 && blocks > uint64(^uint64(0)>>1)/blockSize {
		return int64(^uint64(0) >> 1), nil
	}
	return int64(blocks * blockSize), nil
}

// filesystemInodes reports the filesystem's free and total inode counts.
//
// It is a separate statfs from the two byte readers deliberately: they are
// called on different paths at different rates (the byte readers run on every
// publication, this one on the stats/heartbeat path and at startup), and
// threading one Statfs_t through all three would couple the write path's
// latency to telemetry that does not need to be that fresh.
//
// A filesystem that does not account inodes reports zero for both, and so does
// one that cannot be read; callers must treat 0 as "unknown" rather than
// "exhausted", or a btrfs-backed node would refuse every write.
//
// Note this reads f_ffree, not f_favail: Linux's statfs(2) struct has no
// f_favail field at all (that is statvfs), so free-to-root and free-to-us are
// the same number here. The cache runs unprivileged, so on a filesystem that
// does reserve inodes for root this over-counts slightly — which the floor
// below is sized to absorb.
func filesystemInodes(path string) (int64, int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	return clampInodeCount(uint64(st.Ffree)), clampInodeCount(uint64(st.Files)), nil
}

// clampInodeCount keeps a filesystem that reports a nonsense count (ZFS and
// some FUSE filesystems synthesise very large values) from wrapping negative
// once it lands in an int64 and inverting every comparison below.
func clampInodeCount(v uint64) int64 {
	const maxInt64 = uint64(^uint64(0) >> 1)
	if v > maxInt64 {
		return int64(maxInt64)
	}
	return int64(v)
}

// FilesystemTotalBytes reports the size of the filesystem backing path,
// including the bytes this cache is already using. It is the physical ceiling
// the node clamps an adopted capacity to: policy (what fraction of the disk
// the cache may claim) lives in the control plane, but "cannot be larger than
// the disk" is a mechanism the node enforces for itself.
func FilesystemTotalBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	blocks, blockSize := uint64(st.Blocks), uint64(st.Bsize)
	if blockSize != 0 && blocks > uint64(^uint64(0)>>1)/blockSize {
		return int64(^uint64(0) >> 1), nil
	}
	return int64(blocks * blockSize), nil
}

func ValidSHA256(v string) bool {
	if len(v) != sha256.Size*2 || strings.ToLower(v) != v {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil
}

func (s *Store) load(ctx context.Context) error {
	// Incomplete publications are never valid cache entries. They are safe to
	// remove because the durable copy lives outside this disposable store.
	if err := filepath.WalkDir(s.root, func(path string, d os.DirEntry, walkErr error) error {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		s.startupFilesSeen++
		if s.startupFilesSeen%s.scanProgressEvery == 0 {
			s.reportStartup("scanning", false, nil)
		}
		if strings.HasPrefix(d.Name(), ".tmp-") {
			return os.Remove(path)
		}
		if !ValidSHA256(d.Name()) || filepath.Base(filepath.Dir(path)) != d.Name()[:2] {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > s.maxObjectBytes {
			return nil
		}
		// Check before allocating the next map/heap item. Excess cache objects
		// are disposable, so discard them rather than restart-looping forever on
		// a filesystem that already exceeds this node's safe memory envelope.
		if len(s.entries) >= s.maxIndexEntries {
			if err := s.remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("%w: discard overflow object: %v", ErrStartupIndexLimit, err)
			}
			s.startupEntriesEvicted++
			s.evicted.Add(1)
			return nil
		}
		s.addEntryForLoad(d.Name(), info.Size(), info.ModTime(), readClassXattr(path))
		s.used += info.Size()
		return nil
	}); err != nil {
		return fmt.Errorf("regional cache: scan root: %w", err)
	}
	// WalkDir already visits every accepted file. Append heap items during the
	// scan and establish heap order once in O(N), rather than paying O(log N)
	// for each of millions of startup entries.
	for r := range s.ranks {
		heap.Init(&s.ranks[r])
	}
	s.reportStartup("scanned", false, nil)
	if s.used > s.highBytes {
		s.reportStartup("trimming", false, nil)
		before := len(s.entries)
		s.mu.Lock()
		err := s.evictAndWaitLocked(ctx, s.lowBytes, s.maxIndexEntries)
		s.mu.Unlock()
		s.startupEntriesEvicted += before - len(s.entries)
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) reportStartup(phase string, complete bool, err error) {
	if s.onStartupProgress == nil {
		return
	}
	errText := ""
	if err != nil {
		errText = err.Error()
	}
	s.onStartupProgress(StartupProgress{
		Phase:          phase,
		FilesSeen:      s.startupFilesSeen,
		EntriesIndexed: len(s.entries),
		BytesIndexed:   s.used,
		EntriesEvicted: s.startupEntriesEvicted,
		Elapsed:        time.Since(s.startupStarted),
		Complete:       complete,
		Error:          errText,
	})
}

func (s *Store) chunkPath(sha string) (string, error) {
	if !ValidSHA256(sha) {
		return "", ErrInvalidID
	}
	return filepath.Join(s.root, sha[:2], sha), nil
}

// Open returns the immutable encoded CAS object. A cache hit updates only the
// in-memory eviction clock; it does not turn every read into a metadata write.
func (s *Store) Open(sha string) (*os.File, int64, error) {
	path, err := s.chunkPath(sha)
	if err != nil {
		return nil, 0, err
	}
	s.mu.Lock()
	e, ok := s.entries[sha]
	s.mu.Unlock()
	if !ok {
		return nil, 0, ErrNotFound
	}
	f, err := os.Open(path)
	if err == nil {
		// Stat the opened file rather than trusting the index. A concurrent
		// verified repair may atomically replace the path after the index lookup;
		// the descriptor still names one complete old-or-new publication and its
		// own size is the only safe Content-Length for that snapshot.
		info, statErr := f.Stat()
		if statErr != nil {
			_ = f.Close()
			s.noteDiskFailure(statErr)
			return nil, 0, fmt.Errorf("regional cache: stat open chunk: %w", statErr)
		}
		if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > s.maxObjectBytes {
			_ = f.Close()
			s.reconcileInvalidSnapshot(sha, e.generation)
			return nil, 0, ErrNotFound
		}
		s.mu.Lock()
		// Touch only the generation whose opened inode was validated. A repair
		// may have published and indexed a newer generation while os.Open/stat
		// ran; in that case its own publication time remains authoritative.
		if current, exists := s.entries[sha]; exists && current.generation == e.generation {
			current.lastAccess = s.now()
			s.ins.onRead(&current, current.lastAccess)
			s.entries[sha] = current
			if rankByAccess(current.heapItem.rank) {
				current.heapItem.key = current.lastAccess
				heap.Fix(&s.ranks[current.heapItem.rank], current.heapItem.index)
			}
		}
		s.mu.Unlock()
		return f, info.Size(), nil
	}
	if errors.Is(err, os.ErrNotExist) {
		s.reconcileInvalidSnapshot(sha, e.generation)
		return nil, 0, ErrNotFound
	}
	s.noteDiskFailure(err)
	return nil, 0, fmt.Errorf("regional cache: open chunk: %w", err)
}

// reconcileInvalidSnapshot removes only the exact index generation whose
// filesystem snapshot was missing or invalid. It cannot erase a concurrently
// published repair, and it prevents externally truncated objects from staying
// artificially hot while consuming logical capacity forever.
func (s *Store) reconcileInvalidSnapshot(sha string, generation uint64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if current, exists := s.entries[sha]; exists && current.generation == generation {
		s.removeEntryLocked(sha, current)
		s.used -= current.size
		return true
	}
	return false
}

// Put verifies and atomically publishes an encoded CAS object. A valid existing
// object is left untouched. An indexed object that no longer verifies (for
// example, after latent disk corruption and a process restart) is atomically
// replaced by the verified repair body. Concurrent equivalent PUTs converge on
// one publication, and readers can observe only a complete old or new file.
func (s *Store) Put(ctx context.Context, sha string, r io.Reader) (created bool, size int64, err error) {
	return s.PutClass(ctx, sha, r, "")
}

// PutClass is Put recording what the object is for. A duplicate PUT of an
// object already held keeps the stronger of the two classes, so a template
// chunk first cached by a read-path fill is promoted when its producer writes
// it, and is never demoted by a later fill.
func (s *Store) PutClass(ctx context.Context, sha string, r io.Reader, class string) (created bool, size int64, err error) {
	classIdx := uint8(chunkclass.Index(class))
	path, err := s.chunkPath(sha)
	if err != nil {
		return false, 0, err
	}

	// One caller owns the complete fill for a hash. Followers neither reserve
	// capacity nor write another temporary file; they wait for the leader and
	// reuse its outcome. This matters when the cache has room for one object but
	// receives a burst of identical misses.
	s.mu.Lock()
	if call, ok := s.inflight[sha]; ok {
		s.mu.Unlock()
		select {
		case <-call.done:
			if call.err == nil {
				// The leader published under its own class. This caller's
				// class still counts: the stronger of the two wins.
				s.mu.Lock()
				if e, ok := s.entries[sha]; ok {
					s.notePutLocked(sha, e, classIdx)
				}
				s.mu.Unlock()
			}
			return false, call.size, call.err
		case <-ctx.Done():
			return false, 0, ctx.Err()
		}
	}
	call := &putCall{done: make(chan struct{})}
	s.inflight[sha] = call
	s.mu.Unlock()

	var reservedBytes int64
	var reservedPhysicalBytes int64
	var reservedIndexEntries int
	defer func() {
		s.mu.Lock()
		if reservedBytes != 0 {
			s.reserved -= reservedBytes
		}
		if reservedPhysicalBytes != 0 {
			s.physicalReserved -= reservedPhysicalBytes
		}
		if reservedIndexEntries != 0 {
			s.reservedEntries -= reservedIndexEntries
		}
		call.size = size
		call.err = err
		delete(s.inflight, sha)
		close(call.done)
		s.mu.Unlock()
	}()

	encoded, err := io.ReadAll(io.LimitReader(r, s.maxObjectBytes+1))
	if err != nil {
		return false, 0, fmt.Errorf("regional cache: read chunk: %w", err)
	}
	if len(encoded) == 0 {
		return false, 0, fmt.Errorf("%w: empty object", ErrVerify)
	}
	if int64(len(encoded)) > s.maxObjectBytes {
		return false, 0, ErrTooLarge
	}
	if err := s.verify(ctx, sha, encoded); err != nil {
		return false, 0, fmt.Errorf("%w: %v", ErrVerify, err)
	}
	size = int64(len(encoded))

	// If eviction already claimed this SHA, wait for its unlink decision before
	// inspecting the path. Conversely, inflight was installed above, so an
	// eviction that has not claimed it yet will skip it. This closes the race in
	// which a duplicate PUT could re-index an inode that eviction then unlinks.
	if err := s.waitForEviction(ctx, sha); err != nil {
		return false, 0, err
	}

	// The index is deliberately not proof of integrity: load() can rebuild it
	// from path and size only. Re-read and verify an existing publication before
	// treating this PUT as a duplicate. The hash is present in inflight while we
	// do this, so eviction will not unlink the candidate under inspection.
	existingSize, exists, valid, err := s.inspectExisting(ctx, sha, path)
	if err != nil {
		return false, 0, err
	}
	if exists && valid {
		s.mu.Lock()
		_, indexed := s.entries[sha]
		s.mu.Unlock()
		if !indexed {
			// A file this store did not publish: one whose directory did not
			// sync and that could not be removed either.
			if err := s.syncDir(filepath.Dir(path)); err != nil {
				s.noteDiskFailure(err)
				return false, 0, fmt.Errorf("regional cache: sync chunk directory: %w", err)
			}
		}
		if err := s.reconcileExisting(ctx, sha, existingSize, classIdx); err != nil {
			return false, 0, err
		}
		return false, existingSize, nil
	}

	s.mu.Lock()
	indexedSize := int64(0)
	incomingIndexEntries := 1
	if indexed, ok := s.entries[sha]; ok {
		indexedSize = indexed.size
		incomingIndexEntries = 0
	}
	additional := size - indexedSize
	if additional < 0 {
		additional = 0
	}
	if err := s.reservePublicationLocked(ctx, additional, incomingIndexEntries, size); err != nil {
		s.mu.Unlock()
		return false, 0, err
	}
	reservedBytes = additional
	reservedPhysicalBytes = size
	reservedIndexEntries = incomingIndexEntries
	s.mu.Unlock()

	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		s.noteDiskFailure(err)
		return false, 0, fmt.Errorf("regional cache: create shard: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".tmp-")
	if err != nil {
		s.noteDiskFailure(err)
		return false, 0, fmt.Errorf("regional cache: create temporary chunk: %w", err)
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0o600); err != nil {
		s.noteDiskFailure(err)
		tmp.Close()
		return false, 0, fmt.Errorf("regional cache: chmod temporary chunk: %w", err)
	}
	writeClassXattr(tmp, classIdx)
	if _, err := tmp.Write(encoded); err != nil {
		s.noteDiskFailure(err)
		tmp.Close()
		return false, 0, fmt.Errorf("regional cache: write temporary chunk: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		s.noteDiskFailure(err)
		tmp.Close()
		return false, 0, fmt.Errorf("regional cache: sync temporary chunk: %w", err)
	}
	if err := tmp.Close(); err != nil {
		s.noteDiskFailure(err)
		return false, 0, fmt.Errorf("regional cache: close temporary chunk: %w", err)
	}

	// rename(2) atomically replaces a corrupt publication. Existing readers
	// retain a descriptor to the complete old inode; later readers open the
	// complete verified replacement. No partial repair is ever addressable.
	if err := s.rename(tmpPath, path); err != nil {
		s.noteDiskFailure(err)
		return false, 0, fmt.Errorf("regional cache: publish chunk: %w", err)
	}
	// A pinned write is acknowledged on this answer. Until the directory is on
	// disk too, a power cut can take the name of a file whose bytes survive.
	if err := s.syncDir(dir); err != nil {
		s.noteDiskFailure(err)
		s.dropUnsynced(sha, path)
		return false, 0, fmt.Errorf("regional cache: sync chunk directory: %w", err)
	}
	s.mu.Lock()
	if old, ok := s.entries[sha]; ok {
		s.removeEntryLocked(sha, old)
		s.used -= old.size
	}
	s.reserved -= reservedBytes
	reservedBytes = 0
	s.physicalReserved -= reservedPhysicalBytes
	reservedPhysicalBytes = 0
	s.reservedEntries -= reservedIndexEntries
	reservedIndexEntries = 0
	s.addEntryLocked(sha, size, s.now(), classIdx)
	s.used += size
	created = true
	s.mu.Unlock()
	s.noteDiskSuccess()
	return created, size, nil
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// dropUnsynced takes back a publication whose directory did not sync: left
// in place, the writer's next try would find it and be told it is stored.
func (s *Store) dropUnsynced(sha, path string) {
	_ = os.Remove(path)
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.entries[sha]; ok { // the copy this one replaced
		s.removeEntryLocked(sha, old)
		s.used -= old.size
	}
}

// inspectExisting reads one stable inode snapshot. Atomic replacement or
// unlink after os.Open cannot turn the returned bytes into a partial object.
func (s *Store) inspectExisting(ctx context.Context, sha, path string) (size int64, exists, valid bool, err error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, false, false, nil
	}
	if err != nil {
		return 0, false, false, fmt.Errorf("regional cache: inspect existing chunk: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, true, false, fmt.Errorf("regional cache: stat existing chunk: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > s.maxObjectBytes {
		return info.Size(), true, false, nil
	}
	encoded, err := io.ReadAll(io.LimitReader(f, s.maxObjectBytes+1))
	if err != nil {
		return 0, true, false, fmt.Errorf("regional cache: read existing chunk: %w", err)
	}
	if int64(len(encoded)) != info.Size() || int64(len(encoded)) > s.maxObjectBytes {
		return int64(len(encoded)), true, false, nil
	}
	if err := s.verify(ctx, sha, encoded); err != nil {
		return int64(len(encoded)), true, false, nil
	}
	return int64(len(encoded)), true, true, nil
}

func (s *Store) waitForEviction(ctx context.Context, sha string) error {
	s.mu.Lock()
	done := s.evicting[sha]
	s.mu.Unlock()
	if done == nil {
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Store) reconcileExisting(ctx context.Context, sha string, size int64, class uint8) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	old, ok := s.entries[sha]
	if ok && old.size == size {
		s.notePutLocked(sha, old, class)
		return nil
	}
	if ok && chunkclass.Strength(chunkclass.Name(int(old.class))) >= chunkclass.Strength(chunkclass.Name(int(class))) {
		class = old.class
	}
	additional := size
	incomingIndexEntries := 1
	if ok {
		incomingIndexEntries = 0
		additional -= old.size
		if additional < 0 {
			additional = 0
		}
	}
	if err := s.reserveLocked(ctx, additional, incomingIndexEntries); err != nil {
		return err
	}
	s.reserved -= additional
	s.reservedEntries -= incomingIndexEntries
	if ok {
		s.removeEntryLocked(sha, old)
		s.used -= old.size
	}
	s.addEntryLocked(sha, size, s.now(), class)
	s.used += size
	if path, err := s.chunkPath(sha); err == nil {
		setClassXattr(path, class)
	}
	return nil
}

// notePutLocked applies a duplicate PUT of an indexed object: the stronger
// class wins, and a producer write (a snapshot, demote or template, not a
// read-path fill or volume block) is new evidence that a manifest uses the
// object, so an earlier cold hint or dead verdict no longer applies.
func (s *Store) notePutLocked(sha string, e entry, class uint8) {
	name := chunkclass.Name(int(class))
	if chunkclass.Strength(name) > chunkclass.Strength(chunkclass.Name(int(e.class))) {
		s.reclassLocked(sha, e, class)
		e = s.entries[sha]
	}
	if chunkclass.Strength(name) >= chunkclass.Strength(chunkclass.Demote) {
		// Producer evidence is newer than any liveset built before it: the
		// object counts as written now, so neither an earlier dead verdict nor
		// a liveset built before this write can rank it dead.
		e.coldAt = 0
		e.deadEpoch = 0
		e.written = max(e.written, s.now().Unix())
		s.rerankLocked(&e)
		s.entries[sha] = e
	}
}

// reclassLocked moves an indexed object to a stronger class, in the index and
// on disk. The xattr write is a metadata-only syscall on a path the caller
// just verified, done under the mutex because it is cheap and keeps index and
// file in step.
func (s *Store) reclassLocked(sha string, e entry, class uint8) {
	s.ins.onReclass(e, class)
	e.class = class
	s.rerankLocked(&e)
	s.entries[sha] = e
	if path, err := s.chunkPath(sha); err == nil {
		setClassXattr(path, class)
	}
}

func (s *Store) nextGenerationLocked() uint64 {
	s.nextGen++
	return s.nextGen
}

func (s *Store) addEntryLocked(sha string, size int64, lastAccess time.Time, class uint8) {
	item := &evictionItem{sha: sha}
	e := entry{
		size:       size,
		lastAccess: lastAccess,
		generation: s.nextGenerationLocked(),
		heapItem:   item,
		written:    lastAccess.Unix(),
		class:      class,
	}
	s.pushRankLocked(item, &e, true)
	s.entries[sha] = e
	s.ins.onAdd(e)
}

// addEntryForLoad is valid only before the Store is published. heap.Init is
// called once after the filesystem walk finishes.
func (s *Store) addEntryForLoad(sha string, size int64, lastAccess time.Time, class uint8) {
	item := &evictionItem{sha: sha}
	e := entry{
		size:       size,
		lastAccess: lastAccess,
		generation: s.nextGenerationLocked(),
		heapItem:   item,
		written:    lastAccess.Unix(),
		scanned:    true,
		class:      class,
	}
	s.pushRankLocked(item, &e, false)
	s.entries[sha] = e
	s.ins.onAdd(e)
}

func (s *Store) removeEntryLocked(sha string, e entry) {
	s.removeRankLocked(e.heapItem, &e)
	delete(s.entries, sha)
	s.ins.onDrop(e)
}

func (s *Store) reserveLocked(ctx context.Context, incomingBytes int64, incomingEntries int) error {
	return s.reservePublicationLocked(ctx, incomingBytes, incomingEntries, 0)
}

// reservePublicationLocked accounts for both the final indexed object and the
// temporary inode that must coexist until atomic rename. Logical watermarks
// alone miss same-size repairs and an externally shared/full filesystem.
func (s *Store) reservePublicationLocked(ctx context.Context, incomingBytes int64, incomingEntries int, temporaryBytes int64) error {
	if incomingBytes > s.highBytes {
		return ErrCapacity
	}
	if incomingEntries < 0 || incomingEntries > s.maxIndexEntries {
		return ErrIndexCapacity
	}
	projectedBytes := s.used + s.reserved + incomingBytes
	projectedEntries := len(s.entries) + s.reservedEntries + incomingEntries
	if projectedBytes > s.highBytes || projectedEntries > s.maxIndexEntries {
		targetBytes := s.highBytes
		if projectedBytes > s.highBytes {
			targetBytes = s.lowBytes
			if fitTarget := s.highBytes - s.reserved - incomingBytes; fitTarget < targetBytes {
				targetBytes = fitTarget
			}
		}
		targetEntries := s.maxIndexEntries - s.reservedEntries - incomingEntries
		if targetBytes < 0 {
			return ErrCapacity
		}
		if targetEntries < 0 {
			return ErrIndexCapacity
		}
		if err := s.evictAndWaitLocked(ctx, targetBytes, targetEntries); err != nil &&
			(s.used+s.reserved+incomingBytes > s.highBytes || len(s.entries)+s.reservedEntries+incomingEntries > s.maxIndexEntries) {
			return err
		}
	}
	if s.used+s.reserved+incomingBytes > s.highBytes {
		return ErrCapacity
	}
	if len(s.entries)+s.reservedEntries+incomingEntries > s.maxIndexEntries {
		return ErrIndexCapacity
	}
	if temporaryBytes < 0 || temporaryBytes > s.maxObjectBytes {
		return ErrCapacity
	}
	if temporaryBytes > 0 {
		available, err := s.diskAvailable(s.root)
		if err != nil {
			s.noteDiskFailure(err)
			return fmt.Errorf("%w: stat filesystem: %v", ErrCapacity, err)
		}
		floor := s.minFreeBytesLocked()
		needed := s.physicalReserved + temporaryBytes + floor
		if available < needed {
			shortfall := needed - available
			target := s.used - shortfall
			if target < 0 {
				target = 0
			}
			if err := s.evictAndWaitLocked(ctx, target, s.maxIndexEntries); err != nil {
				return err
			}
			available, err = s.diskAvailable(s.root)
			if err != nil {
				s.noteDiskFailure(err)
				return fmt.Errorf("%w: stat filesystem after eviction: %v", ErrCapacity, err)
			}
			if available < s.physicalReserved+temporaryBytes+floor {
				return fmt.Errorf("%w: filesystem available=%d reserved=%d incoming=%d min_free=%d",
					ErrFilesystemFloor, available, s.physicalReserved, temporaryBytes, floor)
			}
		}
		// The inode floor. A cache of small objects spends one inode per
		// object against a table fixed at mkfs time, so it can reach the end
		// of the filesystem with terabytes of blocks free — and the ENOSPC
		// that follows is an unnamed write failure the store reads as a disk
		// fault, which turns the node dark. Refusing here instead keeps reads
		// serving and puts a name on the refusal.
		//
		// Eviction is deliberately not attempted first: unlike bytes, the
		// store cannot know how many inodes its own entries are holding
		// versus what else lives on the filesystem, and an eviction pass that
		// does not move the number is a slow way to fail. Bytes evict, inodes
		// refuse.
		freeInodes, totalInodes, inodeErr := s.diskInodes(s.root)
		switch {
		case inodeErr != nil:
			// Telemetry this cache could not collect is not grounds to refuse
			// a write. noteDiskFailure still picks it up if the underlying
			// errno is a real one.
			s.noteDiskFailure(inodeErr)
		case totalInodes <= 0:
			// A filesystem that does not account inodes (btrfs, most network
			// filesystems) reports zero. Unknown, not exhausted.
		default:
			if inodeFloor := minFreeInodesFor(totalInodes); freeInodes < inodeFloor {
				return fmt.Errorf("%w: filesystem free_inodes=%d total_inodes=%d min_free_inodes=%d",
					ErrFilesystemFloor, freeInodes, totalInodes, inodeFloor)
			}
		}
	}
	s.reserved += incomingBytes
	s.physicalReserved += temporaryBytes
	s.reservedEntries += incomingEntries
	return nil
}

// minFreeBytesLocked is how much of the filesystem this cache will not take,
// whatever its configured budget says: the larger of 2% of the filesystem and
// 8 GiB. Every write path reaches the physical section above, so it applies in
// every storage mode — a whole disk, a dedicated filesystem, or a directory
// shared with the OS.
//
// The point is the failure that is left after every check on a dedicated claim
// has been made and one of them has still been wrong. A cache that turns out to
// be pointed at an OS filesystem evicts its own entries down to this line and
// then refuses writes, which is a degraded cache; without it the same mistake
// is a full root filesystem, which is a dead box. Cache data is disposable and
// the object store is authoritative, so refusing is always the cheaper half.
//
// A filesystem too small to hold the absolute floor gets the fraction instead,
// so a small test or development store is not simply unusable.
func (s *Store) minFreeBytesLocked() int64 {
	total, err := s.diskTotal(s.root)
	if err != nil {
		total = 0
	}
	return minFreeBytesFor(total)
}

// minFreeBytesFor is minFreeBytesLocked's arithmetic with the statfs taken out,
// so the stats path can reuse a filesystem size it has already read instead of
// measuring the disk a second time.
func minFreeBytesFor(total int64) int64 {
	if total <= 0 {
		// Nothing to take a fraction of. The absolute floor is the safe answer:
		// a filesystem this cache cannot measure is not one it should fill.
		return MinFreeAbsoluteBytes
	}
	fraction := total / MinFreeFilesystemDivisor
	floor := fraction
	if floor < MinFreeAbsoluteBytes {
		floor = MinFreeAbsoluteBytes
	}
	// …but never more than half the filesystem, or a store smaller than the
	// absolute floor could never accept a single object. Above 16 GiB — every
	// real cache node — this never fires.
	if floor > total/2 {
		floor = fraction
	}
	return floor
}

// minFreeInodesFor is minFreeBytesFor's shape in the inode dimension: 1% of the
// table, floored at 100k, and never more than half the table so that a
// deliberately inode-poor filesystem is degraded rather than unusable from its
// first write. Callers must not reach here with a total of 0 — that means the
// filesystem does not account inodes at all, which is not the same as having
// none, and the caller decides that.
func minFreeInodesFor(total int64) int64 {
	fraction := total / MinFreeInodeDivisor
	floor := fraction
	if floor < MinFreeAbsoluteInodes {
		floor = MinFreeAbsoluteInodes
	}
	if floor > total/2 {
		floor = fraction
	}
	return floor
}

// evictAndWaitLocked joins (or starts) the one on-demand background eviction
// run. It may temporarily release s.mu while waiting and always returns with it
// held. Concurrent writers share the run and can only lower its target.
func (s *Store) evictAndWaitLocked(ctx context.Context, targetBytes int64, targetEntries int) error {
	run := s.eviction
	if run == nil {
		run = &evictionRun{
			done:          make(chan struct{}),
			targetBytes:   targetBytes,
			targetEntries: targetEntries,
		}
		s.eviction = run
		go s.runEviction(run)
	} else {
		if targetBytes < run.targetBytes {
			run.targetBytes = targetBytes
		}
		if targetEntries < run.targetEntries {
			run.targetEntries = targetEntries
		}
	}
	s.mu.Unlock()
	select {
	case <-run.done:
	case <-ctx.Done():
		s.mu.Lock()
		return ctx.Err()
	}
	s.mu.Lock()
	return run.err
}

func (s *Store) runEviction(run *evictionRun) {
	s.mu.Lock()
	// One run attempts each entry at most once. Failed unlinks are moved to the
	// newest end, so an unhealthy disk cannot create an infinite retry loop.
	attempts, limit := 0, len(s.entries)
	for (s.used > run.targetBytes || len(s.entries) > run.targetEntries) && attempts < limit {
		item, e, ok := s.popVictimLocked()
		if !ok {
			break
		}
		attempts++
		done := make(chan struct{})
		s.evicting[item.sha] = done
		delete(s.entries, item.sha)
		path, _ := s.chunkPath(item.sha)

		// Disk I/O is outside the global mutex. Opens, stats, and unrelated PUTs
		// remain responsive while a slow multi-TB cache is being trimmed.
		s.mu.Unlock()
		err := s.remove(path)
		if err != nil {
			s.noteDiskFailure(err)
		} else {
			s.noteDiskSuccess()
		}
		s.mu.Lock()
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			e.lastAccess = s.now()
			e.heapItem = item
			s.entries[item.sha] = e
			s.pushRankLocked(item, &e, true)
			delete(s.evicting, item.sha)
			close(done)
			continue
		}
		s.used -= e.size
		s.evicted.Add(1)
		s.ins.onEvict(e, s.now())
		s.noteEvictionLocked(item.rank, e.size)
		delete(s.evicting, item.sha)
		close(done)
	}
	if s.used > run.targetBytes || len(s.entries) > run.targetEntries {
		run.err = ErrCapacity
	}
	if s.eviction == run {
		s.eviction = nil
	}
	close(run.done)
	s.mu.Unlock()
}

// MaxPinFor bounds how long one pin keeps an object from eviction.
const MaxPinFor = 2 * time.Hour

// maxPins bounds the pin table: past it a new pin is refused (the writer
// then waits for its S3 copy instead of acknowledging early).
const maxPins = 1 << 20

// pinShare is the share of the node's capacity pins may hold (counted as
// 1 MiB blocks), so fast-acking writers cannot pin the node full while S3
// is slow: past it a pin is refused and the writer stores in S3 first.
const pinShare = 4 // one quarter

// pinLimit is how many objects may be pinned at once.
func (s *Store) pinLimit() int {
	n := int(s.capacityBytes / pinShare / (1 << 20))
	return max(1, min(n, maxPins))
}

// ErrTooManyPins refuses a pin while the table is full.
var ErrTooManyPins = errors.New("regional cache: too many pinned objects")

// maxPinHolders bounds the holders of one pinned object.
const maxPinHolders = 64

// pinEntriesPerPin bounds the holder entries of the whole table to this
// many per pinnable object (pinEntryLimit): a handful of hosts pin one
// block, and the bound keeps a flood of holders from growing the table to
// maxPinHolders per object.
const pinEntriesPerPin = 4

// pinEntryLimit is how many holder entries the pin table may hold.
func (s *Store) pinEntryLimit() int { return s.pinLimit() * pinEntriesPerPin }

// Pin keeps sha from eviction until until (at most MaxPinFor from now), for
// the legacy holder (a writer that names none).
func (s *Store) Pin(sha string, until time.Time) error { return s.PinAs(sha, "", until) }

// PinAs keeps sha from eviction until until (at most MaxPinFor from now) for
// holder. Each holder's pin is its own: the object stays pinned while any
// holder's has not run out.
func (s *Store) PinAs(sha, holder string, until time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pinLocked(sha, holder, until)
}

// pinRef names one holder's pin of one object.
type pinRef struct{ sha, holder string }

// pinSec is the expiry index's second for until: the first whole second at
// or after it, so every pin filed under a second has run out once that
// second has come.
func pinSec(until time.Time) int64 {
	sec := until.Unix()
	if until.Nanosecond() != 0 {
		sec++
	}
	return sec
}

// pinSecHeap is a min-heap of the expiry index's seconds.
type pinSecHeap []int64

func (h pinSecHeap) Len() int           { return len(h) }
func (h pinSecHeap) Less(i, j int) bool { return h[i] < h[j] }
func (h pinSecHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *pinSecHeap) Push(x any)        { *h = append(*h, x.(int64)) }
func (h *pinSecHeap) Pop() any {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}

// indexPinLocked files ref under the second until runs out (s.mu held).
func (s *Store) indexPinLocked(ref pinRef, until time.Time) {
	sec := pinSec(until)
	if s.pinExpiry == nil {
		s.pinExpiry = map[int64]map[pinRef]struct{}{}
	}
	b, queued := s.pinExpiry[sec]
	if b == nil {
		b = map[pinRef]struct{}{}
		s.pinExpiry[sec] = b
		// A second is queued once, until reclaimed: an emptied second keeps
		// its key (nil set) so filing it again does not queue it twice.
		if !queued {
			heap.Push(&s.pinExpiryAt, sec)
		}
	}
	b[ref] = struct{}{}
}

// unindexPinLocked removes ref, filed under until, from the expiry index
// (s.mu held). An emptied second frees its set and stays queued (a nil
// set) until reclaimed.
func (s *Store) unindexPinLocked(ref pinRef, until time.Time) {
	sec := pinSec(until)
	if b := s.pinExpiry[sec]; b != nil {
		delete(b, ref)
		if len(b) == 0 {
			s.pinExpiry[sec] = nil
		}
	}
}

// removePinHolderLocked drops holder's entry of sha from hs, the object's
// holder map, and from the expiry index (s.mu held).
func (s *Store) removePinHolderLocked(sha string, hs map[string]time.Time, holder string, until time.Time) {
	delete(hs, holder)
	s.pinEntries--
	s.unindexPinLocked(pinRef{sha, holder}, until)
	if len(hs) == 0 {
		delete(s.pins, sha)
	}
}

// dropPinHolderLocked removes holder's entry of sha (s.mu held).
func (s *Store) dropPinHolderLocked(sha, holder string) {
	hs := s.pins[sha]
	if hs == nil {
		return
	}
	if until, ok := hs[holder]; ok {
		s.removePinHolderLocked(sha, hs, holder, until)
	}
}

// reclaimPinsLocked drops the pins that ran out, from the expiry index: the
// cost is the pins it drops (and the seconds it dequeues) plus one look at
// the index when none ran out, so a full table pays nothing per pin for the
// pins still held (s.mu held). A pin that ran out within the current second
// waits for the next call.
func (s *Store) reclaimPinsLocked(now time.Time) {
	nowSec := now.Unix()
	for s.pinExpiryAt.Len() > 0 && s.pinExpiryAt[0] <= nowSec {
		sec := heap.Pop(&s.pinExpiryAt).(int64)
		for ref := range s.pinExpiry[sec] {
			hs := s.pins[ref.sha]
			if until, ok := hs[ref.holder]; ok && pinSec(until) == sec {
				s.removePinHolderLocked(ref.sha, hs, ref.holder, until)
			}
		}
		delete(s.pinExpiry, sec)
	}
}

func (s *Store) pinLocked(sha, holder string, until time.Time) error {
	now := s.now()
	if until.After(now.Add(MaxPinFor)) {
		until = now.Add(MaxPinFor)
	}
	// Every pin reclaims what ran out, so the index only ever holds the
	// seconds of the next MaxPinFor; with nothing run out it is one look.
	s.reclaimPinsLocked(now)
	hs := s.pins[sha]
	if !until.After(now) {
		s.dropPinHolderLocked(sha, holder)
		return nil
	}
	if hs == nil && len(s.pins) >= s.pinLimit() {
		return ErrTooManyPins
	}
	_, held := hs[holder]
	if !held && s.pinEntries >= s.pinEntryLimit() {
		return ErrTooManyPins
	}
	if !held && hs != nil && len(hs) >= maxPinHolders {
		s.pinHeldLocked(sha, now)
		hs = s.pins[sha]
		if len(hs) >= maxPinHolders {
			return ErrTooManyPins
		}
	}
	if hs == nil {
		hs = map[string]time.Time{}
		s.pins[sha] = hs
	}
	cur, ok := hs[holder]
	if !ok {
		s.pinEntries++
	}
	if !ok || until.After(cur) {
		ref := pinRef{sha, holder}
		if ok {
			s.unindexPinLocked(ref, cur)
		}
		hs[holder] = until
		s.indexPinLocked(ref, until)
	}
	return nil
}

// pinExtendLockSpan is how many objects ExtendPins pins per hold of s.mu:
// a batch of thousands lets reads in between instead of stalling them.
const pinExtendLockSpan = 256

// ExtendPin moves holder's pin of sha to until (at most MaxPinFor from now)
// without a write, the object being here. ErrNotFound: it is not (evicted,
// or never written): the holder writes it again.
func (s *Store) ExtendPin(sha, holder string, until time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.extendPinLocked(sha, holder, until)
}

func (s *Store) extendPinLocked(sha, holder string, until time.Time) error {
	if _, ok := s.entries[sha]; !ok {
		return ErrNotFound
	}
	if _, evicting := s.evicting[sha]; evicting {
		return ErrNotFound
	}
	return s.pinLocked(sha, holder, until)
}

// ExtendPins is ExtendPin for many objects, pinExtendLockSpan per lock hold.
// missing are the ones the node does not have (the holder writes them
// again); refused the ones it has but could not pin (the table is full:
// tried again later).
func (s *Store) ExtendPins(shas []string, holder string, until time.Time) (missing, refused []string) {
	for start := 0; start < len(shas); start += pinExtendLockSpan {
		end := min(start+pinExtendLockSpan, len(shas))
		s.mu.Lock()
		for _, sha := range shas[start:end] {
			switch err := s.extendPinLocked(sha, holder, until); {
			case errors.Is(err, ErrNotFound):
				missing = append(missing, sha)
			case err != nil:
				refused = append(refused, sha)
			}
		}
		s.mu.Unlock()
	}
	return missing, refused
}

// pinHeldLocked reports whether any holder pins sha at now, and drops the
// holders whose pins ran out (s.mu held).
func (s *Store) pinHeldLocked(sha string, now time.Time) bool {
	hs, ok := s.pins[sha]
	if !ok {
		return false
	}
	for h, until := range hs {
		if !now.Before(until) {
			s.removePinHolderLocked(sha, hs, h, until)
		}
	}
	return len(hs) > 0
}

// Unpin releases the legacy holder's pin of sha.
func (s *Store) Unpin(sha string) { s.UnpinAs(sha, "") }

// UnpinAs releases holder's pin of sha; other holders' pins stay.
func (s *Store) UnpinAs(sha, holder string) {
	s.mu.Lock()
	s.dropPinHolderLocked(sha, holder)
	s.mu.Unlock()
}

// Pinned reports whether sha is pinned now, by any holder.
func (s *Store) Pinned(sha string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pinHeldLocked(sha, s.now())
}

func (s *Store) Ready() bool {
	if !s.ready.Load() || !s.diskHealthy.Load() {
		return false
	}
	info, err := os.Stat(s.root)
	return err == nil && info.IsDir()
}

// ReconcileSome repairs bounded index/filesystem drift without turning normal
// GETs into full SHA reads. It is intentionally incremental: a cache with
// millions of objects stays responsive while externally deleted/truncated
// files are removed from logical capacity over successive passes.
func (s *Store) ReconcileSome(ctx context.Context, limit int) (int, error) {
	if limit <= 0 {
		return 0, nil
	}
	type candidate struct {
		sha        string
		generation uint64
	}
	candidates := make([]candidate, 0, limit)
	s.mu.Lock()
	for sha, e := range s.entries {
		candidates = append(candidates, candidate{sha: sha, generation: e.generation})
		if len(candidates) == limit {
			break
		}
	}
	s.mu.Unlock()
	reconciled := 0
	for _, candidate := range candidates {
		select {
		case <-ctx.Done():
			return reconciled, ctx.Err()
		default:
		}
		path, _ := s.chunkPath(candidate.sha)
		info, err := os.Stat(path)
		if err == nil && info.Mode().IsRegular() && info.Size() > 0 && info.Size() <= s.maxObjectBytes {
			continue
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			s.noteDiskFailure(err)
			return reconciled, fmt.Errorf("regional cache: reconcile stat: %w", err)
		}
		if s.reconcileInvalidSnapshot(candidate.sha, candidate.generation) {
			reconciled++
		}
	}
	return reconciled, nil
}

func (s *Store) Stats() StoreStats {
	available, diskErr := s.diskAvailable(s.root)
	if diskErr != nil {
		s.noteDiskFailure(diskErr)
	}
	// Read the filesystem's size and inode counters outside the store mutex,
	// same as the available-bytes read above: Stats is on the heartbeat path
	// and must never hold the lock across a syscall the write path is waiting
	// behind. A failed read degrades to 0, which every consumer reads as
	// "unknown" — the floor's own fallback is inside minFreeBytesFor.
	total, totalErr := s.diskTotal(s.root)
	if totalErr != nil {
		total = 0
	}
	freeInodes, totalInodes, inodeErr := s.diskInodes(s.root)
	if inodeErr != nil {
		s.noteDiskFailure(inodeErr)
		freeInodes, totalInodes = 0, 0
	}
	s.mu.Lock()
	stats := StoreStats{
		CapacityBytes:            s.capacityBytes,
		HighBytes:                s.highBytes,
		LowBytes:                 s.lowBytes,
		UsedBytes:                s.used,
		ReservedBytes:            s.reserved,
		PhysicalReservedBytes:    s.physicalReserved,
		FilesystemAvailableBytes: available,
		FilesystemFreeInodes:     freeInodes,
		FilesystemTotalInodes:    totalInodes,
		MinFreeBytes:             minFreeBytesFor(total),
		MaxIndexEntries:          s.maxIndexEntries,
		IndexLimitedBy:           s.indexLimitedBy,
		MaxIndexMemoryBytes:      s.maxIndexMemoryBytes,
		ReservedEntries:          s.reservedEntries,
		Entries:                  len(s.entries),
		Evictions:                s.evicted.Load(),
		DiskHealthy:              s.diskHealthy.Load(),
	}
	s.mu.Unlock()
	s.lastDiskErrorMu.RLock()
	stats.LastDiskError = s.lastDiskError
	stats.LastDiskErrorAt = s.lastDiskErrorAt
	s.lastDiskErrorMu.RUnlock()
	return stats
}

func (s *Store) noteDiskFailure(err error) {
	if err == nil || (!errors.Is(err, syscall.ENOSPC) && !errors.Is(err, syscall.EROFS) && !errors.Is(err, syscall.EIO)) {
		return
	}
	s.diskHealthy.Store(false)
	s.diskRecoveryOps.Store(0)
	s.lastDiskErrorMu.Lock()
	s.lastDiskError = err.Error()
	s.lastDiskErrorAt = s.now()
	s.lastDiskErrorMu.Unlock()
}

func (s *Store) noteDiskSuccess() {
	if s.diskHealthy.Load() {
		return
	}
	if s.diskRecoveryOps.Add(1) >= 3 {
		s.diskHealthy.Store(true)
		s.diskRecoveryOps.Store(0)
	}
}

// ProbeDisk is the recovery path of an unhealthy disk that serves no
// traffic. Recovery used to need three successful PUTs or evictions, and a
// node the control plane depooled for its unhealthy disk gets neither, so
// one ENOSPC or EIO (even from a heartbeat's statfs) kept it depooled until
// a restart. The probe does what a publication does at small scale: statfs,
// a write into the store's root, fsync, unlink. Each success counts toward
// the same hysteresis as a PUT; a failure resets it. A healthy disk is not
// probed. It reports whether the disk is healthy after the probe.
func (s *Store) ProbeDisk() bool {
	if s.diskHealthy.Load() {
		return true
	}
	if err := s.probeDiskOnce(); err != nil {
		s.noteDiskFailure(err)
		return s.diskHealthy.Load()
	}
	s.noteDiskSuccess()
	return s.diskHealthy.Load()
}

func (s *Store) probeDiskOnce() error {
	if _, err := s.diskAvailable(s.root); err != nil {
		return err
	}
	if _, _, err := s.diskInodes(s.root); err != nil {
		return err
	}
	// ".tmp-": a probe file a crash leaves behind is swept by the startup scan.
	f, err := os.CreateTemp(s.root, ".tmp-probe-")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if _, err := f.Write(make([]byte, 4096)); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Remove(name)
}
