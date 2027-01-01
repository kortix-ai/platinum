//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/bits"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Flush durability (Policy.Durability).
//
// A guest flush (fsync, a journal commit, a FUA write) under "commit" is
// acknowledged at once: the data is durable when the next commit is, so a
// host loss loses what was written since the last commit even if the guest
// fsynced it. The other levels make the flush wait:
//
//   - node: every epoch overlay (and bitmap) holding a block dirtied since
//     the last flush is fdatasynced, and state.json too when its epochs
//     changed. That makes the overlay survive a power loss or kernel crash,
//     but nothing uses it yet: Recover still discards an open mount's state
//     from an earlier boot (the volume is its last commit), and a vold or
//     host-agent crash keeps the page cache without any fsync. Until Recover
//     adopts a flushed overlay, node costs the fsyncs and buys nothing over
//     commit.
//   - peer: node, and every block dirtied since the last flush is put on the
//     regional L2 the way a fast ack puts a commit's blocks (pinned for
//     fastAckPinFor), then a flush manifest {generation, epoch, block->sha}
//     that chains to the previous one. Without an L2 (or when it fails) the
//     blocks and the manifest go to S3, which is stronger and slower. The
//     manifest's sha is kept in flushmf/ beside the mount. The image the last
//     flush acknowledged is the mount's newest commit plus the manifests made
//     after its epoch (RebuildFromFlushes).
//
// The chain lives as long as its generation. A Mount that takes a generation
// over on this host (a daemon restart, a host-agent roll, a reopen) continues
// it from the head file and the chain's newest link (resumeFlushChain), and
// every manifest names its predecessor's epoch (PrevEpoch), so a replay stops
// at the newest commit and never reads what it holds. What a replay still
// needs and the L2 alone holds is copied to the store before its pin runs
// out (flushkeep.go).
//
// The dirty-since-flush set is a bitset of 1 MiB blocks, marked after a
// write's bytes land in the overlay. A Mount's first durable flush also takes
// every block of its uncommitted epochs (the set lives in memory, so after a
// daemon restart, or a policy that changed at a reopen, the first flush
// covers what earlier flushes did).
//
// The flush a commit's own freeze sends still does not schedule the next
// commit (the commit-freeze write-back exemption), but under node and peer
// it is made durable like any other: the block layer may have merged a
// guest's fsync into it.

// hostDurability is the level of a mount whose policy names none
// (PT_VOL_FLUSH_DURABILITY; commit when unset).
var hostDurability = func() string {
	if d, ok := validDurability(os.Getenv("PT_VOL_FLUSH_DURABILITY")); ok {
		return d
	}
	return DurabilityCommit
}()

// flushTimeout bounds one durable flush. Past it the flush fails with EIO,
// the honest answer when the data cannot be put where the level promises.
var flushTimeout = envDuration("PT_VOL_FLUSH_TIMEOUT_MS", 30*time.Second)

// flushManifestPartBlocks bounds the entries of one manifest object, so it
// stays under the L2's 2 MiB object limit.
var flushManifestPartBlocks = 8192

func validDurability(s string) (string, bool) {
	switch s := strings.ToLower(strings.TrimSpace(s)); s {
	case DurabilityCommit, DurabilityNode, DurabilityPeer:
		return s, true
	}
	return "", false
}

// durability is the mount's flush level. A read-only mount, and a view whose
// writes are never committed, are always commit.
func (m *Mount) durability() string {
	if m.st.ReadOnly || m.st.LocalWrites {
		return DurabilityCommit
	}
	return policyDurability(m.st.Policy)
}

// policyDurability is the level a policy gives a writable mount.
func policyDurability(p Policy) string {
	if d, ok := validDurability(p.Durability); ok {
		return d
	}
	return hostDurability
}

// flushState is a mount's dirty-since-flush set and its flush chain.
type flushState struct {
	// dirty: one bit per 1 MiB block, updated atomically, in pages of
	// flushPageWords words made on the first mark into one, so the set costs
	// what was written: whole, it was 128 KiB per TiB of volume size, 1.2 GiB
	// at 10,000 TiB, and every take scanned all of it.
	dirty    []atomic.Pointer[[flushPageWords]uint64]
	nBlocks  int64
	overflow atomic.Bool
	started  atomic.Uint64 // durable flushes begun

	mu     sync.Mutex // one durable flush at a time; the rest below
	done   uint64     // the newest flush that succeeded (by started number)
	seeded bool       // a flush took every uncommitted block
	seq    uint64     // manifests made
	prev   string     // the sha of the newest manifest
	prevEp int        // its epoch
	synced string     // the epochs state.json was last fsynced with
	// resumed: the chain was picked up from the head file and the store
	// (once per Mount: at its open after a restart or reopen, else at its
	// first peer flush). A failed resume is tried again no sooner than
	// resumeAt, so a store outage does not make every fsync wait it out.
	resumed     bool
	resumeErr   error
	resumeAt    time.Time
	resumeAfter time.Duration

	// The manifests whose objects only the L2 holds (flushkeep.go).
	keepMu    sync.Mutex
	keep      []*flushRecord
	keepArmed bool
	keepAt    time.Time
	keepTimer *time.Timer
}

// flushPageWords: the words of one page of the dirty set (4 KiB, 32 GiB of
// image).
const flushPageWords = 512

func newFlushState(nBlocks int64) *flushState {
	words := (nBlocks + 63) / 64
	return &flushState{dirty: make([]atomic.Pointer[[flushPageWords]uint64], (words+flushPageWords-1)/flushPageWords), nBlocks: nBlocks}
}

// mark adds blocks [b0, b1] to the set. Called after the write's bytes are in
// the overlay, before the write completes.
func (f *flushState) mark(b0, b1 int64) {
	for b := b0; b <= b1; b++ {
		if b < 0 || b >= f.nBlocks {
			f.overflow.Store(true)
			continue
		}
		w := b / 64
		pg := &f.dirty[w/flushPageWords]
		p := pg.Load()
		if p == nil {
			pg.CompareAndSwap(nil, new([flushPageWords]uint64))
			p = pg.Load()
		}
		word := &p[w%flushPageWords]
		bit := uint64(1) << (b % 64)
		if atomic.LoadUint64(word)&bit == 0 {
			orWord(word, bit)
		}
	}
}

// take empties the set and returns its blocks, and whether it overflowed.
func (f *flushState) take() ([]int64, bool) {
	var out []int64
	for pi := range f.dirty {
		p := f.dirty[pi].Load()
		if p == nil {
			continue
		}
		for k := range p {
			if atomic.LoadUint64(&p[k]) == 0 {
				continue
			}
			v := atomic.SwapUint64(&p[k], 0)
			w := int64(pi)*flushPageWords + int64(k)
			for v != 0 {
				i := int64(bits.TrailingZeros64(v))
				out = append(out, w*64+i)
				v &^= 1 << i
			}
		}
	}
	return out, f.overflow.Swap(false)
}

// putBack returns blocks a failed flush took.
func (f *flushState) putBack(blks []int64, overflow bool) {
	for _, b := range blks {
		f.mark(b, b)
	}
	if overflow {
		f.overflow.Store(true)
	}
}

// markFlushDirty records a write to blocks [b0, b1] for the next durable
// flush. Nothing happens until a mount has made one (commit never does).
func (m *Mount) markFlushDirty(b0, b1 int64) {
	if f := m.fdur.Load(); f != nil {
		f.mark(b0, b1)
	}
}

func (m *Mount) flushState() *flushState {
	if f := m.fdur.Load(); f != nil {
		return f
	}
	f := newFlushState(m.ls.Load().base.NBlocks())
	if m.fdur.CompareAndSwap(nil, f) {
		return f
	}
	return m.fdur.Load()
}

// FlushManifest is one peer flush: the content, as of the flush, of every
// block written since the previous one (a "" sha is a hole). Epoch is the
// mount's active epoch when the flush took its blocks: the commit of any
// epoch below it holds nothing the manifest needs, and the manifest holds
// nothing newer than such a commit is missing. Epochs maps the uncommitted
// epochs at the flush to the commit ids they will be committed as, so a
// reader can tell which epoch a commit was. Blocks beyond
// flushManifestPartBlocks are in Parts (manifest objects of their own).
type FlushManifest struct {
	V            int              `json:"v"`
	VolumeID     string           `json:"volumeId"`
	MountID      string           `json:"mountId"`
	Generation   int              `json:"generation"`
	Seq          uint64           `json:"seq"`
	Epoch        int              `json:"epoch"`
	Epochs       map[int]string   `json:"epochs,omitempty"`
	BaseCommitID string           `json:"baseCommitId,omitempty"`
	Prev         string           `json:"prev,omitempty"`
	Blocks       map[int64]string `json:"blocks"`
	Parts        []string         `json:"parts,omitempty"`
	// PrevEpoch is Prev's epoch: a replay over a commit of that epoch or a
	// newer one stops here without reading Prev (0: not recorded).
	PrevEpoch int `json:"prevEpoch,omitempty"`
	// At is when the flush was made (unix seconds), so a Mount that resumes
	// the chain knows how long its L2 pins have left.
	At int64 `json:"at,omitempty"`
}

// flushHead is flushmf/<mount>.g<generation>.json: the newest manifest.
type flushHead struct {
	Org   string `json:"org"`
	Head  string `json:"head"`
	Seq   uint64 `json:"seq"`
	Epoch int    `json:"epoch"`
}

func (d *Daemon) flushHeadPath(mountID string, gen int) string {
	return filepath.Join(d.cfg.DataDir, "flushmf", fmt.Sprintf("%s.g%d.json", mountID, gen))
}

// durableFlush makes every write that completed before it durable at the
// mount's level. Flushes that arrive while one runs share the next one.
func (m *Mount) durableFlush(ctx context.Context, level string) error {
	// A fenced generation's writes can never land and a faulted mount's may
	// be another mapping's: acknowledging either fsync would be a lie.
	if err := m.unwritable(); err != nil {
		return err
	}
	if level == DurabilityPeer {
		// Also when nothing is dirty: a recovered mount may owe the chain
		// writes the previous daemon never flushed.
		if _, ok := m.d.cfg.Store.(volimg.FlushChainStore); !ok {
			return ErrNoFlushChain
		}
	}
	f := m.flushState()
	target := f.started.Load() + 1
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.done >= target {
		return nil // a flush that began after this one arrived succeeded
	}
	n := f.started.Add(1)
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(ctx, flushTimeout)
	defer cancel()
	if level == DurabilityPeer {
		if err := m.resumeOnce(ctx, f); err != nil {
			return err
		}
	}
	blks, over := f.take()
	seeding := !f.seeded || over
	err := m.flushOnce(ctx, f, level, blks, seeding)
	if err != nil {
		f.putBack(blks, over)
		if seeding {
			f.seeded = false
		}
		return err
	}
	f.seeded = true
	f.done = n
	if d := time.Since(t0); d > time.Second {
		log.Printf("[vold] %s %s flush of %d blocks took %s", m.key(), level, len(blks), d)
	}
	return nil
}

func (m *Mount) flushOnce(ctx context.Context, f *flushState, level string, blks []int64, seeding bool) error {
	// The set was taken before the layer set is pinned: every write it holds
	// is in this set's epochs, and its active epoch is the manifest's.
	ls := m.acquire()
	defer m.release(ls)
	if ls.active == nil {
		return nil
	}
	eps := append([]*epoch{ls.active}, ls.frozen...)
	if seeding {
		blks = seedBlocks(blks, eps, ls.base.NBlocks())
	}
	if len(blks) == 0 {
		return nil
	}
	if err := m.syncEpochs(f, eps, blks); err != nil {
		return fmt.Errorf("sync overlay: %w", err)
	}
	if level != DurabilityPeer {
		return nil
	}
	shas, onL2, err := m.putFlushBlocks(ctx, ls, blks)
	if err != nil {
		return err
	}
	return m.putFlushManifest(ctx, f, ls, eps, blks, shas, onL2)
}

// resumeBackoffMax bounds the wait between failed resumes.
const resumeBackoffMax = 30 * time.Second

// resumeOnce resumes the chain unless that is done, or failed too recently
// (then it answers the last error at once). f.mu is held. On success it
// starts recalling what the chain needs kept (flushkeep.go).
func (m *Mount) resumeOnce(ctx context.Context, f *flushState) error {
	if f.resumed {
		return nil
	}
	if f.resumeErr != nil && time.Now().Before(f.resumeAt) {
		return f.resumeErr
	}
	if err := m.resumeFlushChain(ctx, f); err != nil {
		f.resumeAfter = min(max(2*f.resumeAfter, time.Second), resumeBackoffMax)
		f.resumeErr, f.resumeAt = err, time.Now().Add(f.resumeAfter)
		log.Printf("[vold] %s resume the flush chain (again in %s): %v", m.key(), f.resumeAfter, err)
		return err
	}
	f.resumed, f.resumeErr, f.resumeAfter = true, nil, 0
	if f.prev != "" {
		log.Printf("[vold] %s resumed its flush chain at seq %d", m.key(), f.seq)
		go m.recallFlushRecords(f, f.prev)
	}
	return nil
}

// resumeFlushChainSoon resumes the chain of a peer Mount that took a
// generation over (a recovery, a reopen) right away, not at the guest's
// first fsync: until it has, nothing keeps the previous process's L2-only
// flushes past their pins, and the guest may never fsync again.
func (m *Mount) resumeFlushChainSoon() {
	if m.durability() != DurabilityPeer {
		return
	}
	if _, ok := m.d.cfg.Store.(volimg.FlushChainStore); !ok {
		if _, err := os.Stat(m.d.flushHeadPath(m.st.MountID, m.st.Generation)); err != nil {
			return
		}
	}
	f := m.flushState()
	go func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.resumed || m.gone.Load() {
			return
		}
		ctx, cancel := context.WithTimeout(m.d.ctx, flushTimeout)
		defer cancel()
		_ = m.resumeOnce(ctx, f)
	}()
}

// resumeFlushChain continues the generation's chain where an earlier Mount
// of it left off: the head file this host wrote, then each link after it
// (links are dense: a flush link per seq, a seal at most once on top), so a
// long chain costs a GET or two, not a listing. The head's own link must be
// there and name the head: a chain pruned after a replay sealed it keeps only
// the seal, and a head file one flush behind would otherwise probe into the
// pruned gap and miss the seal above it. Without a head file, or when its
// link does not check out, the chain is listed. A new generation finds
// nothing and starts at seq 1. A chain sealed by a replay elsewhere fails
// the flush, as its link would.
func (m *Mount) resumeFlushChain(ctx context.Context, f *flushState) error {
	p := m.d.flushHeadPath(m.st.MountID, m.st.Generation)
	if b, err := os.ReadFile(p); err == nil {
		var h flushHead
		if err := json.Unmarshal(b, &h); err != nil {
			return fmt.Errorf("flush head %s: %w", p, err)
		}
		if h.Head != "" && h.Seq > f.seq {
			f.seq, f.prev, f.prevEp = h.Seq, h.Head, h.Epoch
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("flush head: %w", err)
	}
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return nil
	}
	org, vol, mnt, gen := m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation
	read := func(seq int64) (*FlushLink, error) {
		raw, err := cs.GetFlushLink(ctx, org, vol, mnt, gen, seq)
		if errors.Is(err, volimg.ErrNotFound) {
			return nil, nil
		}
		if err != nil {
			return nil, fmt.Errorf("resume flush chain: link %d: %w", seq, err)
		}
		var l FlushLink
		if err := json.Unmarshal(raw, &l); err != nil {
			return nil, fmt.Errorf("resume flush chain: link %d: %w", seq, err)
		}
		if l.Kind != linkFlush {
			m.d.alert("vold.flush_sealed", errFlushSealed, map[string]string{"mountId": mnt, "volumeId": vol})
			return nil, errFlushSealed
		}
		return &l, nil
	}
	verified := false
	if f.seq > 0 {
		l, err := read(int64(f.seq))
		if err != nil {
			return err
		}
		verified = l != nil && l.Head == f.prev
	}
	if !verified {
		seqs, err := cs.ListFlushLinks(ctx, org, vol, mnt, gen)
		if err != nil {
			return fmt.Errorf("resume flush chain: %w", err)
		}
		if n := len(seqs); n > 0 {
			top := seqs[n-1]
			l, err := read(top) // a seal on top fails here
			if err != nil {
				return err
			}
			if l != nil && top >= int64(f.seq) {
				f.seq, f.prev, f.prevEp = uint64(top), l.Head, l.Epoch
			}
		}
	}
	for f.seq > 0 {
		l, err := read(int64(f.seq) + 1)
		if err != nil {
			return err
		}
		if l == nil {
			break
		}
		f.seq, f.prev, f.prevEp = f.seq+1, l.Head, l.Epoch
	}
	return nil
}

// seedBlocks adds every block of the uncommitted epochs to blks.
func seedBlocks(blks []int64, eps []*epoch, nBlocks int64) []int64 {
	seen := map[int64]bool{}
	for _, b := range blks {
		seen[b] = true
	}
	add := func(b int64) {
		if b >= 0 && b < nBlocks && !seen[b] {
			seen[b] = true
			blks = append(blks, b)
		}
	}
	for _, e := range eps {
		for _, b := range e.bm.dirtyBlocks() {
			add(b)
		}
		for _, u := range e.rp().Units() {
			add(u / unitsPerBlock)
		}
	}
	sort.Slice(blks, func(i, j int) bool { return blks[i] < blks[j] })
	return blks
}

// syncEpochs fdatasyncs the overlay and bitmap of each epoch that holds one
// of blks, and state.json when the epochs changed since it was last synced.
func (m *Mount) syncEpochs(f *flushState, eps []*epoch, blks []int64) error {
	var ids []string
	for _, e := range eps {
		ids = append(ids, strconv.Itoa(e.id))
		touched := false
		for _, b := range blks {
			if e.bm.blockTouched(b) {
				touched = true
				break
			}
		}
		if !touched && e.rp() == nil {
			continue
		}
		if err := unix.Fdatasync(int(e.ovl.Fd())); err != nil {
			return err
		}
		if err := e.bm.sync(); err != nil {
			return err
		}
		if e.rp() != nil {
			if err := e.rp().f.Sync(); err != nil {
				return err
			}
		}
	}
	key := strings.Join(ids, ",")
	if key == f.synced {
		return nil
	}
	if err := fsyncPath(filepath.Join(m.dir, "state.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := fsyncPath(m.dir); err != nil {
		return err
	}
	f.synced = key
	return nil
}

func fsyncPath(p string) error {
	fh, err := os.Open(p)
	if err != nil {
		return err
	}
	defer fh.Close()
	return fh.Sync()
}

// putFlushBlocks reads each block as the guest now sees it and puts it off
// the host. A hole, or a block the base already holds, needs no copy. onL2
// holds the shas only the L2 took.
func (m *Mount) putFlushBlocks(ctx context.Context, ls *layerSet, blks []int64) (shas []Sha, onL2 []string, err error) {
	shas = make([]Sha, len(blks))
	l2Only := make([]bool, len(blks))
	err = m.parallel(ctx, len(blks), func(i int, buf []byte) error {
		blk := blks[i]
		if err := ls.readAt(ctx, commitReader{m}, buf, blk*BlockSize, false); err != nil {
			return fmt.Errorf("read block %d: %w", blk, err)
		}
		if isZero(buf) {
			return nil
		}
		sha := sum(buf)
		shas[i] = sha
		if blk < ls.base.NBlocks() && ls.base.At(blk) == sha {
			return nil
		}
		l2, err := m.putFlushObject(ctx, sha.String(), buf)
		l2Only[i] = l2
		return err
	})
	for i, l2 := range l2Only {
		if l2 {
			onL2 = append(onL2, shas[i].String())
		}
	}
	return shas, onL2, err
}

// putFlushObject puts one object on the L2, pinned like a fast-acked block,
// else in S3, retrying until ctx ends. onL2 says the L2 took it (and the
// store did not).
func (m *Mount) putFlushObject(ctx context.Context, sha string, raw []byte) (onL2 bool, err error) {
	m.keepWhole()
	d, org := m.d, m.org()
	useL2 := m.st.Policy.L2 && d.l2.c != nil
	var last error
	for attempt := 0; ; attempt++ {
		if useL2 {
			lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
			_, err := d.l2.putPinned(lctx, org, sha, raw, time.Now().Add(fastAckPinFor))
			cancel()
			if err == nil {
				return true, nil
			}
			last = err
		}
		if d.cfg.Store != nil {
			var err error
			if fs, ok := d.cfg.Store.(freshPutter); ok {
				_, _, err = fs.PutFresh(ctx, org, raw)
			} else {
				_, _, err = d.cfg.Store.Put(ctx, org, raw)
			}
			if err == nil {
				return false, nil
			}
			last = err
		} else if !useL2 {
			return false, ErrStoreDisabled
		}
		select {
		case <-ctx.Done():
			return false, fmt.Errorf("put %s: %w (last: %v)", sha, ctx.Err(), last)
		case <-time.After(min(time.Duration(attempt+1)*50*time.Millisecond, time.Second)):
		}
	}
}

// putFlushManifest puts the flush's manifest (and its parts) off the host,
// then records it as the head.
func (m *Mount) putFlushManifest(ctx context.Context, f *flushState, ls *layerSet, eps []*epoch, blks []int64, shas []Sha, onL2 []string) error {
	all := make(map[int64]string, len(blks))
	for i, b := range blks {
		if shas[i].IsZero() {
			all[b] = ""
		} else {
			all[b] = shas[i].String()
		}
	}
	mf := FlushManifest{V: 1, VolumeID: m.st.VolumeID, MountID: m.st.MountID, Generation: m.st.Generation, At: time.Now().Unix(),
		Seq: f.seq + 1, Epoch: ls.active.id, BaseCommitID: m.BaseRef().CommitID, Prev: f.prev, Blocks: all}
	if f.prev != "" {
		mf.PrevEpoch = f.prevEp
	}
	for _, e := range eps[1:] {
		if e.commitID != "" {
			if mf.Epochs == nil {
				mf.Epochs = map[int]string{}
			}
			mf.Epochs[e.id] = e.commitID
		}
	}
	if len(blks) > flushManifestPartBlocks {
		mf.Blocks = map[int64]string{}
		for i := 0; i < len(blks); i += flushManifestPartBlocks {
			part := FlushManifest{V: 1, Blocks: map[int64]string{}}
			for _, b := range blks[i:min(i+flushManifestPartBlocks, len(blks))] {
				part.Blocks[b] = all[b]
			}
			sha, l2, err := m.putManifestObject(ctx, &part)
			if err != nil {
				return err
			}
			mf.Parts = append(mf.Parts, sha)
			if l2 {
				onL2 = append(onL2, sha)
			}
		}
	}
	head, l2, err := m.putManifestObject(ctx, &mf)
	if err != nil {
		return err
	}
	if l2 {
		onL2 = append(onL2, head)
	}
	// The off-host head and the fence (flushchain.go): a chain sealed by a
	// replay elsewhere fails this flush, so it is never acknowledged.
	if err := m.putFlushLink(ctx, mf.Seq, head, mf.Epoch); err != nil {
		if errors.Is(err, errFlushSealed) {
			m.d.alert("vold.flush_sealed", err, map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
		}
		return err
	}
	// The manifest is off the host and its link is published: it is the
	// chain's head from here on, whether or not the local head file below
	// is written. Advancing only after that write would leave a failed write
	// retrying this seq with a new manifest, which its own link refuses as
	// a seal, and would leave the L2-only objects it names unkept.
	f.seq, f.prev, f.prevEp = mf.Seq, head, mf.Epoch
	m.keepFlushRecord(f, &flushRecord{at: time.Now(), epoch: mf.Epoch, shas: onL2})
	b, err := json.Marshal(flushHead{Org: m.org(), Head: head, Seq: mf.Seq, Epoch: mf.Epoch})
	if err != nil {
		return err
	}
	p := m.d.flushHeadPath(m.st.MountID, m.st.Generation)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	return writeFileSynced(p, b)
}

// dropFlushHead removes the mount's flush head when it is retired: its
// generation is settled (or can never land), so nothing will rebuild from
// the chain, and the file would otherwise stay in flushmf/ for good. Only a
// mount that wrote a head removes it: a kept view retired beside a new mount
// of the same generation must not delete that mount's head.
func (m *Mount) dropFlushHead() {
	f := m.fdur.Load()
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.prev == "" {
		return
	}
	if err := os.Remove(m.d.flushHeadPath(m.st.MountID, m.st.Generation)); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("[vold] %s drop flush head: %v", m.key(), err)
	}
}

func (m *Mount) putManifestObject(ctx context.Context, mf *FlushManifest) (string, bool, error) {
	raw, err := json.Marshal(mf)
	if err != nil {
		return "", false, err
	}
	sha := sum(raw).String()
	l2, err := m.putFlushObject(ctx, sha, raw)
	return sha, l2, err
}

// LoadFlushManifests walks a generation's manifest chain back from head,
// reading each object with get, and returns the manifests oldest first with
// their parts folded in.
func LoadFlushManifests(head string, get func(sha string) ([]byte, error)) ([]*FlushManifest, error) {
	return loadFlushManifests(head, 0, get)
}

// loadFlushManifests is LoadFlushManifests that stops at the first manifest
// whose predecessor is of epoch after or older (after > 0): a commit of that
// epoch holds everything those manifests do, so they are never read.
func loadFlushManifests(head string, after int, get func(sha string) ([]byte, error)) ([]*FlushManifest, error) {
	read := func(sha string) (*FlushManifest, error) {
		raw, err := get(sha)
		if err != nil {
			return nil, fmt.Errorf("manifest %s: %w", sha, err)
		}
		if got := sum(raw).String(); got != sha {
			return nil, fmt.Errorf("manifest %s hashes to %s", sha, got)
		}
		var mf FlushManifest
		if err := json.Unmarshal(raw, &mf); err != nil {
			return nil, fmt.Errorf("manifest %s: %w", sha, err)
		}
		if mf.V != 1 {
			return nil, fmt.Errorf("manifest %s: version %d", sha, mf.V)
		}
		return &mf, nil
	}
	var out []*FlushManifest
	for sha := head; sha != ""; {
		mf, err := read(sha)
		if err != nil {
			return nil, err
		}
		if mf.Blocks == nil {
			mf.Blocks = map[int64]string{}
		}
		for _, p := range mf.Parts {
			part, err := read(p)
			if err != nil {
				return nil, err
			}
			for b, s := range part.Blocks {
				mf.Blocks[b] = s
			}
		}
		mf.Parts = nil
		out = append(out, mf)
		if len(out) > 1 && out[len(out)-2].Seq != mf.Seq+1 {
			return nil, fmt.Errorf("manifest %s: seq %d after %d", sha, mf.Seq, out[len(out)-2].Seq)
		}
		if after > 0 && mf.PrevEpoch > 0 && mf.PrevEpoch <= after {
			break
		}
		sha = mf.Prev
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

// RebuildFromFlushes is the image a peer mount's last flush acknowledged.
// base is the image of the generation's newest commit, made from epoch
// baseEpoch (0: no epoch of the generation was committed, base is the image
// it was opened on); mfs are the generation's manifests oldest first. The
// manifests of epochs up to baseEpoch are already in base.
func RebuildFromFlushes(base *ImageMap, baseEpoch int, mfs []*FlushManifest) (*ImageMap, error) {
	next := base.Clone()
	// The segments the manifests change are loaded first (lazymap.go).
	var blks []int64
	for _, mf := range mfs {
		if mf.Epoch > baseEpoch {
			for blk := range mf.Blocks {
				blks = append(blks, blk)
			}
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), segLoadTimeout)
	defer cancel()
	if err := next.ReadyBlocks(ctx, blks); err != nil {
		return nil, err
	}
	for _, mf := range mfs {
		if mf.Epoch <= baseEpoch {
			continue
		}
		for blk, s := range mf.Blocks {
			if blk < 0 || blk >= next.NBlocks() {
				return nil, fmt.Errorf("manifest %d: block %d outside the image", mf.Seq, blk)
			}
			var sha Sha
			if s != "" {
				p, err := ParseSha(s)
				if err != nil {
					return nil, fmt.Errorf("manifest %d: block %d: %w", mf.Seq, blk, err)
				}
				sha = p
			}
			next.Set(blk, sha)
			if seg := blk / SegmentBlocks; seg < int64(len(next.segShas)) {
				next.segShas[seg] = nil
			}
		}
	}
	return next, nil
}

// handleDurableFlush serves a FLUSH under node or peer: durable first, then,
// unless it is a commit freeze's own write-back, it schedules a commit as a
// commit-level flush does.
func (m *Mount) handleDurableFlush(ctx context.Context, level string) int32 {
	if err := m.durableFlush(ctx, level); err != nil {
		m.ioErr("flush", 0, 0, err)
		return -int32(unix.EIO)
	}
	if m.freezing.Load() {
		return 0
	}
	m.signalGuestFlush()
	return 0
}
