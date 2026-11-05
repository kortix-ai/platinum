//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// Format 2 saves behind the ack.
//
// A format 2 commit stores its changed blocks as recipes of chunks: plan the
// cuts, claim the chunks the catalog knows (and their packs), pack and PUT
// the rest, then PUT one recipe per block. That wave is the commit (98% of a
// save's time on the rig) and the guest waits for it. With fast ack on
// (Policy.FastAck, the operator flag and the regional cache, exactly as for
// format 1) the commit is acknowledged once each changed block sits durably
// on this host's L1 and on the L2 and a marker and a job file say so; the
// chunk write follows behind, from the committed image.
//
// What the ack leans on is format 1's fast ack, unchanged. The pending unit
// is the block sha: the commit names its changed blocks as pending
// (CommitReq.PendingBlocks), the control plane keeps a row per block and
// holds durable_seq back, the sweep treats a pending sha as live, readers on
// other hosts find a pending block on the L2 (a format 2 read tries the
// recipe, then the whole block), a merge waits for it, and a host that dies
// before the recipes land has its blocks copied from the L2 to S3 whole by
// another host (volume.flush_l2), which a format 2 volume holds as well.
//
// What is new is the behind write, and why it is safe:
//   - Order. The recipe PUTs come last in the chunk writer, after every pack
//     it stores or reuses has been stored or claimed (the claim is the sweep
//     fence: a HEAD, the refresh of a pack older than a day, the restore
//     from trash). Chunks a new recipe inherits from its base block's recipe
//     are the one reuse a synchronous commit leaves unclaimed (the base
//     commit is head until the CAS); behind the ack it is not head, so the
//     job claims those packs too (ChunkedReq.ClaimBase). The commit, which only names block shas, never references
//     a chunk or a pack: the recipes do, and they are written after their
//     claims, inside one writer run bounded by commitCap, so
//     PackTrustedFor + commitCap stays under the 48 h trash floor
//     (TestCommitCapKeepsTheGCMargin). A block's pending row keeps its sha
//     live until its recipe is stored, and the recipe's own packs are
//     younger than the trash window.
//   - Durability. The job file (blocks, their bases, the changed units, the
//     changed files' extents) and the marker (s3pending/c.<commit>, which
//     says "behind") are fsynced before the control plane hears of the
//     commit. A daemon restart pins the blocks again (pendingPins) and runs
//     the job again (requeueFastAck): the committed image comes back through
//     the image cache and the block store, the blocks from L1.
//   - Progress. A try that keeps failing, or runs out of its share of the L2
//     pin (fastAckPinFor), stores the blocks whole from L1 (the format 1
//     flush) instead, so a pending block always ends up in S3.
//   - Bound. The host's unsaved bytes are bounded by a share of its L1
//     (behindBounds: what the pins may hold without starving the cache), a
//     mount's by half of that. A commit takes what is left of both: the
//     blocks within it go behind the ack, the rest (and any block L1 or the
//     L2 refuses) are chunk-written before the ack, beside the index, as a
//     synchronous commit's are. Past the bound the ack slows in proportion
//     to what is over it, never all at once.
//
// Idle blocks of the active epoch are never stored whole ahead of the
// commit (format 1's write-behind does; for format 2 each would sit in S3
// beside the recipe the commit writes for it). They are staged on L1 and
// the L2 instead, and new data is chunked ahead by a seed whose recipes
// only the commit stores (stagebehind.go).

var (
	// behindMountMax and behindHostMax, when set, fix the bound on the
	// unsaved (acknowledged, not yet in S3 as recipes) bytes of a mount and
	// of the host; 0 derives it from L1 (behindBounds). Vars for tests and
	// for PT_VOL_BEHIND_MOUNT_MB / PT_VOL_BEHIND_HOST_MB.
	behindMountMax = envMB("PT_VOL_BEHIND_MOUNT_MB", 0)
	behindHostMax  = envMB("PT_VOL_BEHIND_HOST_MB", 0)
	// behindL1Share is the part of L1's size limit the host's unsaved bytes
	// may pin; behindHostFloor and behindHostCeil bound what it derives (the
	// L2 pins the same bytes, for fastAckPinFor at most). An L1 without a
	// limit gets the floor.
	behindL1Share   int64 = 2
	behindHostFloor int64 = 4 << 30
	behindHostCeil  int64 = 32 << 30
	// behindMaxBlocks: a commit changing more blocks than this takes the
	// synchronous path (the control plane takes at most 65536 pending).
	behindMaxBlocks = 16384
	// behindMaxFiles and behindMaxExtents bound what a job file keeps of the
	// index's files and of the changed units; more means the planner cuts
	// without them (no file alignment, every unit of a changed block dirty),
	// which costs dedup, never correctness.
	behindMaxFiles   = 1 << 18
	behindMaxExtents = 1 << 16
	// behindTries are the chunk write attempts before the blocks are stored
	// whole; behindTryCap is one attempt's deadline.
	behindTries  = 3
	behindTryCap = 20 * time.Minute
	// behindRetry is the wait between attempts.
	behindRetry = 2 * time.Second
	// behindRepinEvery is how often a running job extends its blocks' L2
	// pins (keepBehindPinned); 0 turns the pass off. behindExtendBatch is
	// the blocks one extend request names.
	behindRepinEvery  = 3 * time.Minute
	behindExtendBatch = 1024
)

func envMB(name string, def int64) int64 {
	if v, err := strconv.ParseInt(os.Getenv(name), 10, 64); err == nil && v > 0 {
		return v << 20
	}
	return def
}

// behindBlock is one changed block of a behind job.
type behindBlock struct {
	Blk  int64  `json:"b"`
	Sha  string `json:"s"`
	Base string `json:"p,omitempty"` // the base image's sha of the block, "" for a hole
}

// behindJob is one acknowledged commit's chunk write.
type behindJob struct {
	Org      string        `json:"org"`
	VolumeID string        `json:"volumeId"`
	MountID  string        `json:"mountId"`
	Ref      CommitRef     `json:"ref"`
	Blocks   []behindBlock `json:"blocks"`
	// Dirty are the units the commit changed; AllDirty: they were too many
	// to keep, so every unit of a changed block counts as changed.
	Dirty    []Extent `json:"dirty,omitempty"`
	AllDirty bool     `json:"allDirty,omitempty"`
	L2       bool     `json:"l2,omitempty"`
	Format   int      `json:"format"`
	// DenseRecipes is the mount policy's at the time of the commit.
	DenseRecipes bool      `json:"denseRecipes,omitempty"`
	QueuedAt     time.Time `json:"queuedAt"`
	// HasFiles: <commit>.files beside the job file holds the changed files.
	HasFiles bool `json:"hasFiles,omitempty"`

	// Files are the index's changed files (kept in a file beside this one).
	Files []FileExtents `json:"-"`
	// gate is the mount whose unsaved bytes the job counts in (nil after a
	// restart).
	gate *behindGate `json:"-"`
	// Prepared are recipes seeds made of its blocks (stagebehind.go), kept
	// in memory only: a restart plans those blocks again.
	Prepared map[Sha][]byte `json:"-"`
}

func (j *behindJob) bytes() int64 { return int64(len(j.Blocks)) * BlockSize }

// behindGate bounds one mount's unsaved bytes.
type behindGate struct {
	bytes    atomic.Int64
	reserved atomic.Int64 // admitted by commits not yet handed to a job
}

// behindState is the daemon's behind jobs.
type behindState struct {
	mu    sync.Mutex
	runs  map[string]*behindRun // by commit id
	bytes int64                 // the host's unsaved bytes (under mu)
	// reserved: bytes commits admitted behind the ack and have not handed
	// to a job yet (under mu).
	reserved int64
	// manual (tests): no job starts by itself; the test plays the restart.
	manual bool
}

// behindRun is a job running (or waiting) in this process.
type behindRun struct {
	job *behindJob
	// pins: L1 pins (and L2 pins) to release per sha once the blocks are
	// stored; a retried commit pinned them again.
	pins map[string]int
	// counted: the bytes charged to the gate and the host.
	counted int64
}

func (d *Daemon) behindDir() string { return filepath.Join(d.cfg.DataDir, "behind") }

func (d *Daemon) behindJobPath(commitID string) string {
	return filepath.Join(d.behindDir(), commitID+".json")
}

func (d *Daemon) behindFilesPath(commitID string) string {
	return filepath.Join(d.behindDir(), commitID+".files")
}

// behindEligible reports whether a format 2 commit of this mount may be
// acknowledged before its chunk write: the policy's fast ack (the operator
// flag and the L2), a host that can write chunks, and a format 2 mount
// (format 3 stores whole blocks into packs with locators).
func (m *Mount) behindEligible(st mountState, chunked, packed bool) bool {
	return chunked && !packed && st.Policy.FastAck && st.Policy.L2 && m.d.cfg.L2 != nil && m.d.cfg.Chunks != nil
}

// behindBounds are the bounds on a mount's and the host's unsaved bytes:
// fixed (behindMountMax, behindHostMax), else derived from L1's size limit,
// which follows the data disk (deriveL1Max): half of it for the host, half
// of the host's for a mount.
func (d *Daemon) behindBounds() (mount, host int64) {
	host = behindHostMax
	if host <= 0 {
		host = behindHostFloor
		if mx := d.l1.Max(); mx > 0 {
			host = min(max(mx/behindL1Share, behindHostFloor), behindHostCeil)
		}
	}
	// Never past what the data disk can still take: the pins already there
	// plus half of its free space.
	if free, ok := d.diskFree(); ok {
		host = min(host, d.behindUsed()+d.stagedBytes.Load()+free/2)
	}
	mount = behindMountMax
	if mount <= 0 {
		mount = max(host/2, min(host, 1<<30))
	}
	return mount, host
}

// diskFree is the data disk's free space less a twentieth of it (cached a
// second).
func (d *Daemon) diskFree() (int64, bool) {
	now := time.Now().UnixNano()
	if at := d.diskAt.Load(); at != 0 && now-at < int64(time.Second) {
		return d.diskFreeB.Load(), true
	}
	stat := d.statDisk
	if stat == nil {
		stat = statDataDisk
	}
	total, avail, err := stat(d.cfg.DataDir)
	if err != nil {
		return 0, false
	}
	free := max(avail-total/20, 0)
	d.diskFreeB.Store(free)
	d.diskAt.Store(now)
	return free, true
}

// statDataDisk reads a disk's size and the space left on it. A var: the
// package's tests give every daemon a disk of their own (TestMain).
var statDataDisk = func(dir string) (total, avail int64, err error) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, 0, err
	}
	return int64(st.Blocks) * st.Bsize, int64(st.Bavail) * st.Bsize, nil
}

// behindUsed is the host's unsaved bytes and those commits admitted.
func (d *Daemon) behindUsed() int64 {
	s := &d.behindS
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bytes + s.reserved
}

// behindReserve admits up to want blocks of a commit behind the ack: what
// is left under the mount's and the host's bounds (the unsaved bytes, what
// other commits admitted, what other mounts staged and what staged pins the
// L2 may still hold), and under behindMaxBlocks. The bytes are reserved
// until release, which the commit runs once its job holds them (or it gave
// up): concurrent commits cannot each take the whole bound.
func (m *Mount) behindReserve(want int) (n int, release func()) {
	mountMax, hostMax := m.d.behindBounds()
	mine := m.stagedBytes()
	linger := m.d.lingerBytes()
	s := &m.d.behindS
	s.mu.Lock()
	host := s.bytes + s.reserved + max(m.d.stagedBytes.Load()-mine, 0) + linger
	room := min(mountMax-m.behind.bytes.Load()-m.behind.reserved.Load(), hostMax-host)
	n = int(max(min(room/BlockSize, int64(behindMaxBlocks), int64(want)), 0))
	b := int64(n) * BlockSize
	s.reserved += b
	m.behind.reserved.Add(b)
	s.mu.Unlock()
	var once sync.Once
	return n, func() {
		once.Do(func() {
			s.mu.Lock()
			s.reserved -= b
			s.mu.Unlock()
			m.behind.reserved.Add(-b)
		})
	}
}

// behindPlan is a commit's changed blocks, pinned on L1 and L2.
type behindPlan struct {
	blocks []behindBlock
	fa     *fastAckSet
	done   chan struct{} // closed when the pin wave ended
	err    error
	// refused are the blocks L1 or the L2 would not take (refusedErr the
	// first reason): they are chunk-written before the ack instead.
	mu         sync.Mutex
	refused    map[string]bool
	refusedErr error
	handed     bool // the pins now belong to a job (or were released by a flush)
	// prepared: recipes seeds made of staged blocks, for the job.
	prepared map[Sha][]byte
	cancel   context.CancelFunc
	started  time.Time
}

// behindRefuseMax: once this many blocks were refused, and more refused
// than pinned, the rest of the wave is not tried (an L2 that is down costs
// each block its timeout).
const behindRefuseMax = 8

func (p *behindPlan) refuse(sha string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.refused == nil {
		p.refused = map[string]bool{}
	}
	p.refused[sha] = true
	if p.refusedErr == nil {
		p.refusedErr = err
	}
}

// giveUp reports whether the wave should stop asking L1 and the L2.
func (p *behindPlan) giveUp() bool {
	p.mu.Lock()
	n := len(p.refused)
	p.mu.Unlock()
	if n < behindRefuseMax {
		return false
	}
	shas, _, _ := p.fa.list()
	return n > len(shas)
}

// pinned are the blocks the wave pinned, after it ended.
func (p *behindPlan) pinned() []behindBlock {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.refused) == 0 {
		return p.blocks
	}
	out := make([]behindBlock, 0, len(p.blocks)-len(p.refused))
	for _, b := range p.blocks {
		if !p.refused[b.Sha] {
			out = append(out, b)
		}
	}
	return out
}

// changedBlocks are the distinct non-zero blocks the commit stores, in block
// order: the ones whose sha is not what the base already has. (A block that
// composed back to its base's sha, a hole and a zero block store nothing.)
func changedBlocks(base, next *ImageMap, dirty []int64) []behindBlock {
	seen := map[Sha]bool{}
	var out []behindBlock
	for _, blk := range dirty {
		sha := next.Blocks[blk]
		if sha.IsZero() || sha == base.Blocks[blk] || seen[sha] {
			continue
		}
		seen[sha] = true
		b := behindBlock{Blk: blk, Sha: sha.String()}
		if !base.Blocks[blk].IsZero() {
			b.Base = base.Blocks[blk].String()
		}
		out = append(out, b)
	}
	return out
}

// startBehindPins makes the commit's changed blocks durable on L1 and the
// L2, in parallel with the index build. The result is read at plan.done:
// err fails the wave (a block that cannot be composed), a block L1 or the
// L2 refuses only leaves the wave (refused). Staged blocks (their node, by
// sha) are pinned already: the wave takes their pins as they are.
func (m *Mount) startBehindPins(ctx context.Context, e *epoch, base *ImageMap, blocks []behindBlock, staged map[string]string) *behindPlan {
	ctx, cancel := context.WithCancel(ctx)
	p := &behindPlan{blocks: blocks, fa: &fastAckSet{}, done: make(chan struct{}), cancel: cancel, started: time.Now()}
	go func() {
		defer close(p.done)
		defer cancel()
		org := m.org()
		for _, b := range blocks {
			if node, ok := staged[b.Sha]; ok {
				p.fa.add(b.Sha, node)
			}
		}
		p.err = m.parallel(ctx, len(blocks), func(i int, buf []byte) error {
			b := blocks[i]
			if _, ok := staged[b.Sha]; ok {
				return nil
			}
			if p.giveUp() {
				p.refuse(b.Sha, errBehindPin)
				return nil
			}
			sha, err := ParseSha(b.Sha)
			if err != nil {
				return err
			}
			if _, err := m.d.l1.ReadAt(ctx, org, b.Sha, buf, 0, func(context.Context) ([]byte, error) { return nil, errRecompose }); err != nil {
				got, cerr := m.composeBlock(ctx, e, base, b.Blk, buf)
				if cerr != nil {
					return cerr
				}
				if got != sha {
					return fmt.Errorf("block %d changed while frozen", b.Blk)
				}
			}
			node, ok := m.d.fastAckBlock(ctx, org, b.Sha, buf)
			if !ok {
				p.refuse(b.Sha, errBehindPin)
				return nil
			}
			p.fa.add(b.Sha, node)
			return nil
		})
	}()
	return p
}

var errBehindPin = errors.New("vold: L1 or the L2 refused the block")

// release gives back every pin the wave took, after it ended.
func (p *behindPlan) release(d *Daemon, org string) {
	p.cancel()
	<-p.done
	shas, _, _ := p.fa.list()
	for _, s := range shas {
		d.l1.Unpin(org, s)
		go d.releaseL2(org, s, false, time.Now().Add(fastAckPinFor))
	}
}

// behindJobFor builds the job of a commit whose blocks are pinned. It runs
// before the epoch merges down: the changed units come from its bitmap.
func (m *Mount) behindJobFor(st mountState, e *epoch, ref CommitRef, p *behindPlan, files []FileExtents) *behindJob {
	j := &behindJob{Org: m.org(), VolumeID: st.VolumeID, MountID: st.MountID, Ref: ref, Blocks: p.pinned(),
		L2: st.Policy.L2, Format: st.Policy.Format, DenseRecipes: st.Policy.DenseRecipes, QueuedAt: time.Now(), gate: &m.behind, Prepared: p.prepared}
	if ex := e.dirtyExtents(); len(ex) <= behindMaxExtents {
		j.Dirty = ex
	} else {
		j.AllDirty = true
	}
	if len(files) <= behindMaxFiles {
		j.Files = files
		j.HasFiles = len(files) > 0
	}
	return j
}

// recordBehind makes a behind job durable: the job file, then the marker
// that names its blocks and says "behind" (so a restart pins them and runs
// the job). The marker is the commit's pending record: it goes last, and a
// marker never exists without its job file.
func (d *Daemon) recordBehind(j *behindJob, shas []string) error {
	if err := os.MkdirAll(d.behindDir(), 0o700); err != nil {
		return err
	}
	if j.HasFiles {
		raw, err := json.Marshal(j.Files)
		if err != nil {
			return err
		}
		if err := writeFileSynced(d.behindFilesPath(j.Ref.CommitID), raw); err != nil {
			return err
		}
	}
	raw, err := json.Marshal(j)
	if err != nil {
		return err
	}
	if err := writeFileSynced(d.behindJobPath(j.Ref.CommitID), raw); err != nil {
		return err
	}
	b, err := json.Marshal(fastAckMarker{Org: j.Org, Shas: shas, Behind: true})
	if err != nil {
		return err
	}
	return writeFileSynced(d.markerPath(j.Ref.CommitID), b)
}

func (d *Daemon) dropBehindFiles(commitID string) {
	_ = os.Remove(d.behindJobPath(commitID))
	_ = os.Remove(d.behindFilesPath(commitID))
}

// trackBehind starts a recorded job once the control plane has answered the
// commit (or the commit gave up), like trackFastAck: a retried commit of the
// same id adds its pins to the job already running instead of starting a
// second one.
func (d *Daemon) trackBehind(j *behindJob, shas []string) {
	s := &d.behindS
	s.mu.Lock()
	if s.runs == nil {
		s.runs = map[string]*behindRun{}
	}
	if r := s.runs[j.Ref.CommitID]; r != nil {
		for _, sha := range shas {
			r.pins[sha]++
		}
		s.mu.Unlock()
		return
	}
	r := &behindRun{job: j, pins: map[string]int{}, counted: j.bytes()}
	for _, sha := range shas {
		r.pins[sha]++
	}
	s.runs[j.Ref.CommitID] = r
	s.bytes += r.counted
	s.mu.Unlock()
	if j.gate != nil {
		j.gate.bytes.Add(r.counted)
	}
	if s.manual {
		return
	}
	go d.runBehind(r)
}

// BehindBacklog is the host's unsaved bytes and acknowledged commits not
// yet stored as recipes.
func (d *Daemon) BehindBacklog() (commits int, bytes int64) {
	s := &d.behindS
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.runs), s.bytes
}

// runBehind stores a job's blocks: the chunk write, again on a failed try,
// then whole. It ends with the blocks reported flushed, the pins released
// and the files gone; a daemon that stops first leaves them for the next.
func (d *Daemon) runBehind(r *behindRun) {
	j := r.job
	t0 := time.Now()
	var err error
	// A node that restarts while the job runs forgets the pins: they are
	// extended again every few minutes until the blocks are stored.
	stop := d.keepBehindPinned(j)
	defer stop()
	for try := 0; try < behindTries; try++ {
		if try == behindTries-1 {
			// The L2 pins were taken for fastAckPinFor at the ack; the last
			// try (and the whole-block fallback after it) gets them again.
			d.repinBehind(d.ctx, j, false)
		}
		if try > 0 {
			select {
			case <-d.ctx.Done():
				return
			case <-time.After(behindRetry * time.Duration(try)):
			}
		}
		var res ChunkedResult
		res, err = d.behindWrite(j)
		if err == nil {
			d.logBehind(j, res, t0, "")
			break
		}
		if errors.Is(err, ErrHandingOff) {
			d.forgetBehind(r) // the next daemon runs it: off this one's bounds
			return
		}
		if d.ctx.Err() != nil {
			return // stopping: the files stay for the next daemon
		}
		if volumeGone(err) {
			log.Printf("[vold] behind commit %s of %s: %v (the volume is gone; dropped)", j.Ref.CommitID, j.VolumeID, err)
			err = nil
			break
		}
		log.Printf("[vold] behind commit %s of %s: try %d: %v", j.Ref.CommitID, j.VolumeID, try+1, err)
	}
	if err != nil {
		// The chunk write cannot finish: store the blocks whole from L1 (or
		// the L2), as a format 1 fast ack does. A format 2 volume holds whole
		// blocks as well; the sweep keeps one live while a map names it, so
		// this is the exception, not the path.
		var shas []string
		for _, b := range j.Blocks {
			shas = append(shas, b.Sha)
		}
		d.repinBehind(d.ctx, j, false)
		if werr := d.behindWhole(j.Org, shas); werr != nil {
			if d.ctx.Err() != nil {
				return
			}
			d.alert("vold.behind_commit_stuck", fmt.Errorf("an acknowledged format 2 commit's blocks reached S3 neither as recipes nor whole: %w", werr),
				map[string]string{"volumeId": j.VolumeID, "commitId": j.Ref.CommitID})
			// Pinned on L1 and the L2, marker kept: a restart tries again,
			// and the control plane copies them from the L2 if this host dies.
			d.forgetBehind(r)
			return
		}
		d.logBehind(j, ChunkedResult{}, t0, fmt.Sprintf(" (stored whole after: %v)", err))
	}
	stop() // before the pins are released: a pass must not pin them again after
	d.finishBehind(r)
}

func (d *Daemon) logBehind(j *behindJob, res ChunkedResult, t0 time.Time, note string) {
	log.Printf("[vold] %s commit %s behind: blocks=%d recipes=%d (seeded %d) whole=%d packs=%d new=%d (%d B) dedup=%d waited=%d uploaded=%d B plan=%dms wait=%dms stored in %s, %s after the ack%s",
		j.MountID, j.Ref.CommitID, len(j.Blocks), res.Recipes, res.Prepared, res.RawBlocks, res.Packs, res.NewChunks, res.NewBytes, res.DedupChunks, res.WaitedChunks,
		res.UploadedBytes, res.PlanMs, res.WaitMs, time.Since(t0).Round(time.Millisecond), time.Since(j.QueuedAt).Round(time.Millisecond), note)
}

// behindWrite is one chunk write attempt of a job, from the committed image.
func (d *Daemon) behindWrite(j *behindJob) (ChunkedResult, error) {
	if d.cfg.Chunks == nil {
		return ChunkedResult{}, errors.New("vold: no chunk writer")
	}
	ctx, done := d.commitCtx(d.lane(d.ctx, "behind/"+j.VolumeID))
	defer done()
	ctx, cancel := context.WithTimeout(ctx, behindTryCap)
	defer cancel()
	img, _, err := d.loadImage(ctx, j.Org, j.VolumeID, j.Ref)
	if err != nil {
		return ChunkedResult{}, fmt.Errorf("load image: %w", err)
	}
	// The commit memory a chunk write plans in, taken in turn with the
	// host's other large writes; a refusal waits and asks again.
	var hctx context.Context
	var release func() int64
	for {
		var herr error
		hctx, release, herr = d.hold(ctx, HoldReq{Since: j.QueuedAt, Blocks: len(j.Blocks)})
		if herr == nil {
			break
		}
		if !walkBusy(herr) {
			return ChunkedResult{}, herr
		}
		select {
		case <-ctx.Done():
			return ChunkedResult{}, context.Cause(ctx)
		case <-time.After(time.Second):
		}
	}
	defer release()
	blocks := make(map[int64]Sha, len(j.Blocks))
	bases := make(map[int64]Sha, len(j.Blocks))
	for _, b := range j.Blocks {
		sha, err := ParseSha(b.Sha)
		if err != nil {
			return ChunkedResult{}, err
		}
		blocks[b.Blk] = sha
		if b.Base != "" {
			if bs, err := ParseSha(b.Base); err == nil {
				bases[b.Blk] = bs
			}
		}
	}
	dirty := behindDirty(j)
	v := view{ls: &layerSet{base: img}, br: imgReader{d: d, org: j.Org, l2: j.L2, format: j.Format}}
	var res ChunkedResult
	err = safely(func() error {
		var werr error
		res, werr = d.cfg.Chunks.WriteChunked(d.format(hctx, FormatChunked), ChunkedReq{
			Org: j.Org, VolumeID: j.VolumeID, CommitID: j.Ref.CommitID,
			Image: v, Dirty: dirty, Blocks: blocks, Base: bases, Files: j.Files, ClaimBase: true, Prepared: j.Prepared, DenseRecipes: j.DenseRecipes,
		})
		return werr
	})
	if err == nil && res.Recipes > 0 {
		changed := make([]int64, 0, len(blocks))
		for blk := range blocks {
			changed = append(changed, blk)
		}
		d.bundleCommit(j.Org, j.VolumeID, img, changed)
	}
	return res, err
}

// repinBehind pins a job's blocks on the L2 again for another fastAckPinFor:
// the node extends this host's pin of the blocks it still has, a batch to a
// request, and the rest are written to it again from L1 (else the L2), what
// keeps them on two hosts' worth of copies for a job that runs long. With
// extendOnly (the periodic pass), a node that cannot extend, or one not
// reached, is left alone (the next pass asks again): only blocks it says it
// lost are written. The holds do not change.
func (d *Daemon) repinBehind(parent context.Context, j *behindJob, extendOnly bool) {
	if d.l2.c == nil {
		return
	}
	ctx, cancel := context.WithTimeout(d.lane(parent, "fastack"), 10*time.Minute)
	defer cancel()
	until := time.Now().Add(fastAckPinFor)
	var failed atomic.Int64
	notExtended := map[string]error{}
	for lo := 0; lo < len(j.Blocks); lo += behindExtendBatch {
		group := make([]string, 0, behindExtendBatch)
		for _, b := range j.Blocks[lo:min(lo+behindExtendBatch, len(j.Blocks))] {
			group = append(group, b.Sha)
		}
		ectx, ecancel := context.WithTimeout(ctx, 30*time.Second)
		for sha, err := range d.l2.extendPins(ectx, j.Org, group, until) {
			notExtended[sha] = err
		}
		ecancel()
	}
	var todo []string
	seen := map[string]bool{}
	for _, b := range j.Blocks {
		err, no := notExtended[b.Sha]
		if !no || seen[b.Sha] {
			continue
		}
		seen[b.Sha] = true
		if extendOnly && !errors.Is(err, regionalcache.ErrMiss) {
			if !errors.Is(err, regionalcache.ErrUnsupported) {
				failed.Add(1)
			}
			continue
		}
		todo = append(todo, b.Sha)
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, max(d.cfg.Parallelism/4, 1))
	for _, sha := range todo {
		wg.Add(1)
		sem <- struct{}{}
		go func(sha string) {
			defer wg.Done()
			defer func() { <-sem }()
			buf := make([]byte, BlockSize)
			if _, err := d.l1.ReadAt(ctx, j.Org, sha, buf, 0, func(c context.Context) ([]byte, error) { return d.l2.get(c, j.Org, sha) }); err != nil {
				failed.Add(1)
				return
			}
			lctx, lcancel := context.WithTimeout(ctx, 5*time.Second)
			defer lcancel()
			if _, err := d.l2.putPinned(lctx, j.Org, sha, buf, until); err != nil {
				failed.Add(1)
			}
		}(sha)
	}
	wg.Wait()
	if n := failed.Load(); n > 0 {
		log.Printf("[vold] behind commit %s of %s: %d of %d blocks not pinned again on the L2", j.Ref.CommitID, j.VolumeID, n, len(j.Blocks))
	}
}

// keepBehindPinned re-extends a running job's L2 pins every behindRepinEvery
// (a batched request per behindExtendBatch blocks, so cheap): a node that
// restarted mid-job, and so forgot its pins, is told again soon, and a block
// it lost is written to it again. The returned stop ends the loop and waits
// for a pass in flight; it is safe to call more than once.
func (d *Daemon) keepBehindPinned(j *behindJob) (stop func()) {
	every := behindRepinEvery
	if every <= 0 || d.l2.c == nil {
		return func() {}
	}
	ctx, cancel := context.WithCancel(d.ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				d.repinBehind(ctx, j, true)
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// behindDirty is the planner's test of a changed unit: a unit of a changed
// block it does not report is the base's.
func behindDirty(j *behindJob) func(unit int64) bool {
	if j.AllDirty || len(j.Dirty) == 0 {
		return func(int64) bool { return true }
	}
	ex := append([]Extent(nil), j.Dirty...)
	sort.Slice(ex, func(a, b int) bool { return ex[a].Off < ex[b].Off })
	return func(u int64) bool {
		off := u * UnitSize
		i := sort.Search(len(ex), func(i int) bool { return ex[i].Off+ex[i].Len > off })
		return i < len(ex) && ex[i].Off <= off
	}
}

// behindWhole stores blocks whole from L1 (else the L2): the format 1 flush.
func (d *Daemon) behindWhole(org string, shas []string) error {
	ctx, cancel := context.WithTimeout(d.lane(d.ctx, "fastack"), 30*time.Minute)
	defer cancel()
	var wg sync.WaitGroup
	sem := make(chan struct{}, max(d.cfg.Parallelism/4, 1))
	errc := make(chan error, len(shas))
	for _, s := range shas {
		wg.Add(1)
		sem <- struct{}{}
		go func(s string) {
			defer wg.Done()
			defer func() { <-sem }()
			if err := d.putFromL1(ctx, org, s); err != nil {
				errc <- err
			}
		}(s)
	}
	wg.Wait()
	close(errc)
	return <-errc
}

// finishBehind records a job's blocks stored: reported flushed, pins
// released, the files and the marker gone.
func (d *Daemon) finishBehind(r *behindRun) {
	j := r.job
	for sha, n := range r.pins {
		for i := 0; i < n; i++ {
			d.l1.Unpin(j.Org, sha)
			go d.releaseL2(j.Org, sha, true, time.Time{})
		}
	}
	for _, b := range j.Blocks {
		d.noteFlushed(j.Ref.CommitID, b.Sha)
	}
	d.dropBehindFiles(j.Ref.CommitID)
	_ = os.Remove(d.markerPath(j.Ref.CommitID))
	d.forgetBehind(r)
}

// forgetBehind drops a run from the host's books.
func (d *Daemon) forgetBehind(r *behindRun) {
	s := &d.behindS
	s.mu.Lock()
	if s.runs[r.job.Ref.CommitID] == r {
		delete(s.runs, r.job.Ref.CommitID)
		s.bytes -= r.counted
	}
	s.mu.Unlock()
	if r.job.gate != nil {
		r.job.gate.bytes.Add(-r.counted)
	}
}

// recoverBehind runs the job a previous daemon left for commitID, whose
// marker named shas (L1 pinned them again at start). False: no usable job
// file; the caller stores the blocks whole.
func (d *Daemon) recoverBehind(commitID string, mk fastAckMarker, shas []string) bool {
	if d.cfg.Chunks == nil {
		return false
	}
	raw, err := os.ReadFile(d.behindJobPath(commitID))
	if err != nil {
		return false
	}
	var j behindJob
	if json.Unmarshal(raw, &j) != nil || j.Org != mk.Org || j.Ref.CommitID != commitID || len(j.Blocks) == 0 {
		return false
	}
	have := map[string]bool{}
	for _, s := range shas {
		have[s] = true
	}
	for _, b := range j.Blocks {
		if !have[b.Sha] || validSha(b.Sha) != nil || (b.Base != "" && validSha(b.Base) != nil) {
			return false
		}
	}
	if j.HasFiles {
		// A files file that is torn or gone costs file alignment, not the job.
		if fb, err := os.ReadFile(d.behindFilesPath(commitID)); err == nil {
			if json.Unmarshal(fb, &j.Files) != nil {
				j.Files = nil
			}
		}
	}
	j.QueuedAt = time.Now()
	d.trackBehind(&j, shas)
	// The node may have lost its pins meanwhile (a restart): the blocks go
	// to it again, pinned for the job.
	go d.repinBehind(d.ctx, &j, false)
	return true
}

// pruneBehindFiles removes job files no marker names (a crash between the
// two writes of recordBehind), once they are old enough that no commit of
// this process is about to write its marker.
func (d *Daemon) pruneBehindFiles() {
	ents, _ := os.ReadDir(d.behindDir())
	for _, e := range ents {
		id, _, ok := strings.Cut(e.Name(), ".")
		if !ok || validID(id) != nil {
			continue
		}
		if info, err := e.Info(); err != nil || time.Since(info.ModTime()) < time.Hour {
			continue
		}
		if _, err := os.Stat(d.markerPath(id)); errors.Is(err, os.ErrNotExist) {
			_ = os.Remove(filepath.Join(d.behindDir(), e.Name()))
		}
	}
}
