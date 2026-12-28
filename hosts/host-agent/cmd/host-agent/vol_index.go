package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"sort"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The volume daemon stores, indexes and journal-replays through the shared
// image primitives in internal/volimg, the same code the gateway uses, so
// both writers apply one set of uploader rules and one index format.

// volObjects adapts a volimg store to the daemon's ObjectStore.
type volObjects struct{ st volimg.BlockStore }

func (o volObjects) PutMap(ctx context.Context, org string, raw []byte) (string, error) {
	sha, _, err := o.st.PutMeta(ctx, volimg.KindMaps, org, raw)
	return sha, err
}

func (o volObjects) GetMap(ctx context.Context, org, sha string) ([]byte, error) {
	return o.st.GetMeta(ctx, volimg.KindMaps, org, sha)
}

func (o volObjects) PutCommitFile(ctx context.Context, org, volumeID, commitID, name string, body []byte) error {
	return volObjectErr(o.st.PutFile(ctx, volimg.CommitDir(org, volumeID, commitID)+"/"+name, body))
}

func (o volObjects) PutIdx(ctx context.Context, org string, raw []byte) error {
	_, _, err := o.st.PutMeta(ctx, volimg.KindIdx, org, raw)
	return volObjectErr(err)
}

// volObjectError carries the S3 status of a failed PUT to vold, which sends
// an index object again on a transient one.
type volObjectError struct {
	err    error
	status int
}

func (e *volObjectError) Error() string     { return e.err.Error() }
func (e *volObjectError) Unwrap() error     { return e.err }
func (e *volObjectError) ObjectStatus() int { return e.status }

func volObjectErr(err error) error {
	if st := volimg.HTTPStatus(err); st != 0 {
		return &volObjectError{err: err, status: st}
	}
	return err
}

// GetRefFile reads image.json or index.bin of an image. One the control
// plane still holds inline (not yet flushed to S3) comes from it.
func (o volObjects) GetRefFile(ctx context.Context, org, volumeID string, ref vold.CommitRef, name string) ([]byte, error) {
	key := volimg.RefDir(org, volumeID, volimgRef(ref)) + "/" + name
	switch {
	case ref.SubPath != "":
		return o.st.GetFile(ctx, key)
	case name == "image.json":
		return volimg.GetFileSha(ctx, o.st, key, vold.MetaImage, org, ref.ImageSha)
	case name == "index.bin":
		return volimg.GetFileSha(ctx, o.st, key, vold.MetaIndex, org, ref.IndexSha)
	}
	return o.st.GetFile(ctx, key)
}

func volimgRef(r vold.CommitRef) volimg.CommitRef {
	return volimg.CommitRef{CommitID: r.CommitID, ImageSha: r.ImageSha, IndexSha: r.IndexSha, SizeBytes: r.SizeBytes, SubPath: r.SubPath}
}

// volImageIO lets pt-volfs read a frozen image; the index build never writes.
type volImageIO struct {
	ctx context.Context
	img vold.ImageView
}

func (v volImageIO) ReadAt(p []byte, off int64) (int, error) {
	if err := v.img.ReadAt(v.ctx, p, off); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (v volImageIO) WriteAt(p []byte, off int64) (int, error) { return 0, syscall.EROFS }

// Size bounds every frame pt-volfs sends to the image.
func (v volImageIO) Size() int64 { return v.img.Size() }

// volScratchIO lets pt-volfs replay a journal into a scratch overlay.
type volScratchIO struct {
	ctx context.Context
	sc  *vold.Scratch
	// failed, when set, keeps the first error the image gave the helper: a
	// replay that met one failed on the host's side, not on the journal.
	failed *atomic.Pointer[error]
	// io, when set, counts the image reads answered and their cost, and
	// the writes the helper sent.
	io *volReplayIO
}

// volReplayIO is the image reads a helper took, their bytes and the host's
// time answering them, and its writes.
type volReplayIO struct {
	n, bytes, ns, writes atomic.Int64
}

func (v volScratchIO) Size() int64 { return v.sc.Size() }

// imageErr is the first error the image gave the helper, or nil.
func (v volScratchIO) imageErr() error {
	if p := v.failed.Load(); p != nil {
		return *p
	}
	return nil
}

func (v volScratchIO) note(err error) error {
	if v.failed != nil {
		v.failed.CompareAndSwap(nil, &err)
	}
	return err
}

func (v volScratchIO) ReadAt(p []byte, off int64) (int, error) {
	t := time.Now()
	err := v.sc.ReadAt(v.ctx, p, off)
	if v.io != nil {
		v.io.n.Add(1)
		v.io.bytes.Add(int64(len(p)))
		v.io.ns.Add(int64(time.Since(t)))
	}
	if err != nil {
		return 0, v.note(err)
	}
	return len(p), nil
}

func (v volScratchIO) WriteAt(p []byte, off int64) (int, error) {
	if v.io != nil {
		v.io.writes.Add(1)
	}
	if err := v.sc.WriteAt(v.ctx, p, off); err != nil {
		return 0, v.note(err)
	}
	return len(p), nil
}

// volLogIndexStages logs how long a commit's index spent on the diff (the
// delta, or a full index without a base) and on writing the pages, and what
// the delta did: a commit that runs out its deadline shows which stage spent
// it.
func volLogIndexStages(r vold.IndexReq, base *volimg.Index, diff, build time.Duration, st volimg.DeltaStats, err error) {
	if !volIndexStagesWorthLogging(base != nil, diff, build, st, err) {
		return
	}
	stage := "delta"
	if base == nil {
		stage = "full"
	}
	full := ""
	if st.FullRescan {
		// The full diff's split: image reads through pt-volfs, the rest
		// mostly base index pages.
		full = fmt.Sprintf(" full_diff=%s image_reads=%s", st.FullDiff.Round(time.Millisecond), st.FullImageReads.Round(time.Millisecond))
	}
	if st.DataUnmapped {
		full += " data_unmapped=true"
	}
	if st.DataBlocks > 0 {
		// Data written in place under an inode that did not change: the
		// base was read for the files that own it.
		full += fmt.Sprintf(" data_blocks=%d data_walk=%t data_owners=%d data_unowned=%d data_time=%s", st.DataBlocks, st.DataWalk, st.DataOwners, st.DataUnowned, st.DataTime.Round(time.Millisecond))
	}
	log.Printf("[vold] index %s/%s: %s %s (candidates=%d full_rescan=%t%s rescanned_dirs=%d dirent_blocks=%d changed=%d deleted=%d) build %s err=%v",
		r.VolumeID, r.CommitID, stage, diff.Round(time.Millisecond), st.CandidateInodes, st.FullRescan, volRescanWhy(st)+full, st.RescannedDirs, st.DirentBlocks,
		st.ChangedPaths, st.DeletedPaths, build.Round(time.Millisecond), err)
}

// volIndexStagesWorthLogging: the stage line is for an index that spent
// time or did something other than a plain delta. A routine delta (32 ms on
// prod, one per commit) is already the commit line's index= field.
func volIndexStagesWorthLogging(hasBase bool, diff, build time.Duration, st volimg.DeltaStats, err error) bool {
	return err != nil || !hasBase || st.FullRescan || st.DataUnmapped || st.DataBlocks > 0 || diff+build >= 500*time.Millisecond
}

// volRescanWhy is the full_rescan reason for the stage line.
func volRescanWhy(st volimg.DeltaStats) string {
	if st.Why == "" {
		return ""
	}
	return " why=" + st.Why
}

// volIndexer builds a commit's file index: pt-volfs reads the changed inodes
// of the frozen image in userspace, and the index writer rewrites only the
// pages they touch.
type volIndexer struct{ st volimg.BlockStore }

func (x volIndexer) Build(ctx context.Context, r vold.IndexReq) (vold.IndexResult, error) {
	// What the walk keeps and the pages it writes count in the host's pool
	// of index memory until the build returns: the commits of every mount
	// and the late index share it. Under a commit's hold (vold
	// Config.Hold) what the result keeps past the build stays charged to
	// the commit (volKeptBytes).
	outer := ctx
	ctx, release := volimg.WithWalkHold(ctx)
	defer release()
	return x.build(ctx, outer, r)
}

func (x volIndexer) build(ctx, outer context.Context, r vold.IndexReq) (res vold.IndexResult, err error) {
	defer func() {
		if err == nil {
			// Kept before the walk is given back: the changed files go
			// from the walk's charge to their chunk plan's (KeepPlan)
			// with nothing that can refuse them in between.
			volimg.KeepHeld(outer, volKeptBytes(res))
			volimg.KeepPlan(outer, len(res.Files))
		}
	}()
	// With no base index the delta has nothing to be relative to: it would
	// list only the changed inodes and drop every unchanged path. Such a
	// commit indexes the whole filesystem instead.
	var base *volimg.Index
	if r.Base.IndexSha != "" {
		b, err := volimg.LoadIndex(ctx, x.st, r.Org, r.VolumeID, volimgRef(r.Base))
		if err != nil {
			return vold.IndexResult{}, fmt.Errorf("base index: %w", err)
		}
		base = b
	}
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: r.Helper}, volImageIO{ctx: ctx, img: r.Image})
	if err != nil {
		return vold.IndexResult{}, err
	}
	defer fs.Close()
	bs := uint64(fs.Info.BlockSize)
	if bs == 0 {
		return vold.IndexResult{}, errors.New("pt-volfs reported no block size")
	}
	if base == nil && !r.DriveLog {
		sfs, err := fs.StatFS()
		if err != nil {
			return vold.IndexResult{}, err
		}
		if sfs.Files() >= volStreamFullFiles {
			return x.buildStreamed(ctx, r, fs, sfs)
		}
	}
	var ops []volimg.EntryOp
	var stats volimg.DeltaStats
	var blocks []uint64
	t0 := time.Now()
	if base == nil {
		if ops, err = volimg.FullIndex(ctx, fs, volimg.VidOf(r.CommitID)); err != nil {
			return vold.IndexResult{}, fmt.Errorf("full index: %w", err)
		}
		stats.ChangedPaths = len(ops)
	} else {
		seen := map[uint64]bool{}
		for _, e := range r.Dirty {
			for b := uint64(e.Off) / bs; b*bs < uint64(e.Off+e.Len); b++ {
				if !seen[b] {
					seen[b] = true
					blocks = append(blocks, b)
				}
			}
		}
		sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
		if ops, stats, err = volimg.BuildDelta(ctx, fs, base, blocks, r.CommitID); err != nil {
			volLogIndexStages(r, base, time.Since(t0), 0, stats, err)
			return vold.IndexResult{}, fmt.Errorf("delta: %w", err)
		}
	}
	tDiff := time.Since(t0)
	ops = volDropTransient(ops)
	adopted := volAdoptOps(ops, r.Adopt, volOwnSinceBase(ctx, base, blocks, bs))
	sfs, err := fs.StatFS()
	if err != nil {
		return vold.IndexResult{}, err
	}
	t1 := time.Now()
	idx, ups, err := volimg.BuildIndex(ctx, x.st, r.Org, base, ops)
	volLogIndexStages(r, base, tDiff, time.Since(t1), stats, err)
	if err != nil {
		return vold.IndexResult{}, fmt.Errorf("build index: %w", err)
	}
	removed, settled, err := volRemovedCopies(r.Adopt, adopted, func(p string) (bool, error) {
		_, err := fs.Stat(p)
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTDIR) {
			return false, nil
		}
		return err == nil, err
	})
	if err != nil {
		return vold.IndexResult{}, fmt.Errorf("removed copies: %w", err)
	}
	adopted = append(adopted, settled...)
	_, lfErr := fs.Stat(volimg.LostFound)
	res = vold.IndexResult{Adopted: adopted, Removed: removed, Root: idx.Raw, LogicalBytes: sfs.UsedBytes(), FileCount: volimg.EntryFileCount(idx, lfErr == nil),
		ChangedPaths: stats.ChangedPaths, DeletedPaths: stats.DeletedPaths}
	if base != nil {
		res.ForeignOnly, res.FoldersOnly = volForeignOnly(ctx, base, ops, r.CommitID, r.Adopt, r.Drive)
		res.ForeignRemoved = volForeignRemoved(ops, r.Adopt)
	}
	res.Unchanged = base != nil && len(ops) == 0 && len(removed) == 0
	if r.Files {
		res.Files = volChangedFiles(ops)
	}
	if r.DriveLog {
		res.LogChanges = volLogChanges(ctx, base, volIgnoreOps(ops, volIgnoreOfImage(ctx, fs, r.Image)), r.CommitID, volGone(r.Adopt))
		volLogInline(ctx, r.Image, ops, res.LogChanges)
	}
	if r.NoUpload {
		// The commit sends the pages inline or uploads them in its own wave.
		for _, u := range ups {
			res.Pages = append(res.Pages, u.Raw)
		}
		return res, nil
	}
	// The pages and the root go up in one wave: nothing reads index.bin
	// before the head CAS makes the commit visible.
	ups = append(ups, volimg.Upload{File: volimg.CommitDir(r.Org, r.VolumeID, r.CommitID) + "/index.bin", Raw: idx.Raw})
	if _, err := volimg.UploadAll(ctx, x.st, r.Org, ups, 64); err != nil {
		return vold.IndexResult{}, fmt.Errorf("write index: %w", err)
	}
	res.RootStored = true
	return res, nil
}

// volStreamFullFiles: a full index of a filesystem of at least this many
// files is built as it is walked (buildStreamed). Below it, the whole walk is
// held (1.4 KB a path) and the pages come back for the commit to send inline.
// A var for the tests.
var volStreamFullFiles int64 = 100_000

// buildStreamed is build's full index (no base) of a large filesystem, built
// as the image is walked (volimg.StreamFullIndex into a SortedIndexWriter):
// it never holds the paths, only the inode rows, compactly. A full walk held
// every path, 13.6 GB at 10M files and past any host's walk budget long
// before 100M. The index is BuildIndex's over an empty base, byte for byte,
// for the same entries: transient paths are dropped, and adoption records
// apply, as build does it. Its pages are stored as they are cut (content
// addressed: nothing names them before the commit's index.bin), so
// IndexResult.Pages is empty even with NoUpload.
func (x volIndexer) buildStreamed(ctx context.Context, r vold.IndexReq, fs *volimg.Volfs, sfs volimg.StatFS) (vold.IndexResult, error) {
	t0 := time.Now()
	adopt := newVolAdopter(r.Adopt, nil)
	files := volStreamFiles{ctx: ctx, seen: map[uint64]bool{}}
	n := 0
	w := volimg.NewSortedIndexWriter(ctx, x.st, r.Org)
	err := volimg.StreamFullIndex(ctx, fs, volimg.VidOf(r.CommitID), func(e *volimg.Entry) error {
		n++ // as build counts them: every path walked
		if volimg.IsTransient(e.Path) {
			return nil
		}
		adopt.op(volimg.EntryOp{Entry: e})
		if r.Files {
			if err := files.add(e); err != nil {
				return err
			}
		}
		return w.Add(e)
	})
	var idx *volimg.Index
	if err == nil {
		idx, err = w.Finish(x.st)
	}
	volLogIndexStages(r, nil, time.Since(t0), 0, volimg.DeltaStats{ChangedPaths: n}, err)
	if err != nil {
		return vold.IndexResult{}, fmt.Errorf("full index: %w", err)
	}
	adopted := adopt.settled
	removed, settled, err := volRemovedCopies(r.Adopt, adopted, func(p string) (bool, error) {
		_, err := fs.Stat(p)
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTDIR) {
			return false, nil
		}
		return err == nil, err
	})
	if err != nil {
		return vold.IndexResult{}, fmt.Errorf("removed copies: %w", err)
	}
	adopted = append(adopted, settled...)
	_, lfErr := fs.Stat(volimg.LostFound)
	res := vold.IndexResult{Adopted: adopted, Removed: removed, Root: idx.Raw, LogicalBytes: sfs.UsedBytes(), FileCount: volimg.EntryFileCount(idx, lfErr == nil),
		ChangedPaths: n, Files: files.files}
	if r.NoUpload {
		return res, nil
	}
	if _, err := volimg.UploadAll(ctx, x.st, r.Org, []volimg.Upload{{File: volimg.CommitDir(r.Org, r.VolumeID, r.CommitID) + "/index.bin", Raw: idx.Raw}}, 1); err != nil {
		return vold.IndexResult{}, fmt.Errorf("write index: %w", err)
	}
	res.RootStored = true
	return res, nil
}

// volStreamFiles keeps the regular files a streamed full index hands its
// commit to chunk, each inode once: the planner takes each inode once anyway,
// and a copy of the extent list per link let 65k links of a 25k-extent file
// hold 39 GB in vold. What it keeps is charged to the walk's hold as it is
// kept (volKeptBytes' count; the commit's hold takes it over after the build).
type volStreamFiles struct {
	ctx   context.Context
	seen  map[uint64]bool // inodes kept that another path may name again (volimg.ManyLinksOrExtents)
	files []vold.FileExtents
}

func (s *volStreamFiles) add(e *volimg.Entry) error {
	if e.Type != volimg.TypeFile || len(e.Extents) == 0 {
		return nil
	}
	if volimg.ManyLinksOrExtents(e) {
		if s.seen[e.Ino] {
			return nil
		}
		s.seen[e.Ino] = true
	}
	if err := volimg.ChargeHeld(s.ctx, 48+24*int64(len(e.Extents))); err != nil {
		return err
	}
	fe := vold.FileExtents{Ino: e.Ino, Extents: make([]vold.FileExtent, len(e.Extents))}
	for i, x := range e.Extents {
		fe.Extents[i] = vold.FileExtent{FileOff: int64(x.FileOff), ImageOff: int64(x.ImageOff), Len: int64(x.Len)}
	}
	s.files = append(s.files, fe)
	return nil
}

// volKeptBytes is about what an index result holds past its build: the
// pages it hands back unstored, the changed files' extents a format 2 commit
// chunks from, and the drive log's changes.
func volKeptBytes(r vold.IndexResult) int64 {
	n := int64(len(r.Root))
	for _, p := range r.Pages {
		n += int64(len(p))
	}
	for _, f := range r.Files {
		n += 48 + 24*int64(len(f.Extents))
	}
	n += 256 * int64(len(r.LogChanges))
	return n
}

// volJournal replays the ext4 journal of an epoch taken without a guest
// freeze, into a scratch overlay the commit publishes with it. The journal is
// guest-written: the replay is bounded in what it may rewrite (the scratch),
// in CPU and in wall time.
type volJournal struct{}

const (
	volReplayCPU  = 120 // seconds
	volReplayWall = 5 * time.Minute
)

func (j volJournal) Replay(ctx context.Context, sc *vold.Scratch, helper string) error {
	_, err := j.replay(ctx, sc, helper, false, nil)
	return err
}

// ReplayFrom replays from the mark from (nil: the whole log) and says where
// the replay ended. A replay from a mark the helper refuses (a logged block
// inside the journal: its order over the whole log matters) replays the
// whole log instead, over an empty scratch.
func (j volJournal) ReplayFrom(ctx context.Context, sc *vold.Scratch, helper string, from *volimg.JournalMark) (*volimg.ReplayOutcome, error) {
	out, err := j.replay(ctx, sc, helper, true, from)
	var ve *volimg.VolfsError
	if from != nil && errors.As(err, &ve) && ve.Errno == syscall.EAGAIN {
		log.Printf("[vold] journal replay from its mark refused (%v); replaying the whole log", err)
		sc.Reset()
		return j.replay(ctx, sc, helper, true, nil)
	}
	return out, err
}

func (volJournal) replay(ctx context.Context, sc *vold.Scratch, helper string, marks bool, from *volimg.JournalMark) (*volimg.ReplayOutcome, error) {
	ctx, cancel := context.WithTimeout(ctx, volReplayWall)
	defer cancel()
	img := volScratchIO{ctx: ctx, sc: sc, failed: new(atomic.Pointer[error]), io: new(volReplayIO)}
	defer func() {
		sc.AddReplayStats(vold.ReplayStats{Reads: img.io.n.Load(), ReadBytes: img.io.bytes.Load(),
			ReadTime: time.Duration(img.io.ns.Load()), Writes: img.io.writes.Load()})
	}()
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, ReplayJournal: true, CPUSeconds: volReplayCPU,
		ReplayMarks: marks, ReplayFrom: from}, img)
	if err != nil {
		var ve *volimg.VolfsError
		if from != nil && errors.As(err, &ve) && ve.Errno == syscall.EAGAIN && img.imageErr() == nil {
			return nil, err
		}
		return nil, vold.ReplayVerdict(ctx, err, img.imageErr())
	}
	out := fs.ReplayOut
	if err := fs.Close(); err != nil {
		return nil, vold.ReplayVerdict(ctx, err, img.imageErr())
	}
	// The image failed the helper under a replay that still answered (a
	// read it took as the image's, a write past the scratch): the replay is
	// not the image's. Retried, or final for a scratch too small.
	if ierr := img.imageErr(); ierr != nil {
		return nil, vold.ReplayVerdict(ctx, fmt.Errorf("journal replay: the image failed under it: %w", ierr), ierr)
	}
	return out, nil
}

// volDropTransient keeps the temp file of an atomic replace (a drive sync's
// staged copy, or the guest agent's own) out of the index. A commit can find
// one on the device: a stop freezes the guest mid-write, and the hold a sync
// takes lapses. Indexed, a fast commit made it head's for everyone. The
// merge and the sync already skip these names; a delete stays, so one an
// older commit indexed goes away.
func volDropTransient(ops []volimg.EntryOp) []volimg.EntryOp {
	out := ops[:0]
	for _, op := range ops {
		if !op.Del && op.Entry != nil && volimg.IsTransient(op.Entry.Path) {
			continue
		}
		out = append(out, op)
	}
	return out
}

// volAdoptOps gives a file (or symlink) a drive-mode sync copied in from head that head
// version's vid, while it is still exactly as the sync left it (same size,
// same mtime to the millisecond, and the same inode when the sync knew it).
// It returns every adopted path the ops
// decided, adopted or not. An entry own reports true for is the mount's own
// whatever its record says (see volOwnSinceBase); own may be nil.
func volAdoptOps(ops []volimg.EntryOp, adopt []vold.AdoptEntry, own func(*volimg.Entry) bool) []string {
	a := newVolAdopter(adopt, own)
	for _, op := range ops {
		a.op(op)
	}
	return a.settled
}

// volAdopter is volAdoptOps one op at a time (a streamed full index).
type volAdopter struct {
	byPath  map[string][]vold.AdoptEntry
	own     func(*volimg.Entry) bool
	settled []string
}

func newVolAdopter(adopt []vold.AdoptEntry, own func(*volimg.Entry) bool) *volAdopter {
	// A path can have two records: the copy in place and one a later sync
	// staged over it (vold's adoptNext). Whichever the guest holds adopts.
	a := &volAdopter{byPath: make(map[string][]vold.AdoptEntry, len(adopt)), own: own}
	for _, x := range adopt {
		a.byPath[x.Path] = append(a.byPath[x.Path], x)
	}
	return a
}

func (a *volAdopter) op(op volimg.EntryOp) {
	if len(a.byPath) == 0 {
		return
	}
	path := volRecordPath(op.Path)
	if op.Entry != nil {
		path = op.Entry.Path
	}
	as, ok := a.byPath[path]
	if !ok {
		return
	}
	a.settled = append(a.settled, path)
	e := op.Entry
	if op.Del || e == nil || a.own != nil && a.own(e) {
		return
	}
	for _, x := range as {
		if !volAdoptMatches(e, x) {
			continue
		}
		if vid, err := volimg.ParseULID(x.Vid); err == nil {
			e.Vid = vid
			break
		}
	}
}

// volOwnSinceBase reports an entry the commit's base already holds that a
// record must not take as a copy: a file written since (volWrittenSinceBase),
// or a folder the base holds as the same object (inode and generation). A
// sync that only gave such a folder head's mode and owner, or wrote files
// into it, made no copy of it: its record (volSyncedFolder) tells the drive
// log's rmdir guard which version the guest holds, and the commit keeps the
// folder as its own, its times moved. Taken as head's, a commit of synced-in
// files carried no version of its own, and its merge refused it
// (volgw checkOwnVersions). A guest's own change to the folder (its mode, an
// owner) stays the mount's too. nil without a base.
func volOwnSinceBase(ctx context.Context, base *volimg.Index, dirty []uint64, bs uint64) func(*volimg.Entry) bool {
	if base == nil {
		return nil
	}
	written := volWrittenSinceBase(ctx, base, dirty, bs)
	return func(e *volimg.Entry) bool {
		if e.Type != volimg.TypeDir {
			return written != nil && written(e)
		}
		b, ok, err := base.Lookup(ctx, e.Path)
		// A failed read leaves the record to decide, as before.
		return err == nil && ok && b.Type == volimg.TypeDir && b.Ino == e.Ino && b.Igen == e.Igen
	}
}

// volWrittenSinceBase reports a file the commit's base already holds, the
// same inode at the same path, whose data blocks the commit wrote (dirty,
// sorted fs blocks of bs bytes: the changes since base). A sync replaces a
// file with a new inode, so the copy an adoption record names was in place
// before the base was taken, and what was written into it since is the
// guest's own write: a write in place whose inode did not change (a guest
// killed after fdatasync, a lazytime mount) keeps the size, mtime, inode and
// ctime the record matches. nil without a base or dirty blocks.
func volWrittenSinceBase(ctx context.Context, base *volimg.Index, dirty []uint64, bs uint64) func(*volimg.Entry) bool {
	if base == nil || len(dirty) == 0 || bs == 0 {
		return nil
	}
	return func(e *volimg.Entry) bool {
		if e.Type != volimg.TypeFile {
			return false
		}
		wrote := false
		for _, x := range e.Extents {
			lo, hi := x.ImageOff/bs, (x.ImageOff+x.Len+bs-1)/bs
			if i := sort.Search(len(dirty), func(i int) bool { return dirty[i] >= lo }); x.Len > 0 && i < len(dirty) && dirty[i] < hi {
				wrote = true
				break
			}
		}
		if !wrote {
			return false
		}
		b, ok, err := base.Lookup(ctx, e.Path)
		// A failed read leaves the record to decide, as before.
		return err == nil && ok && b.Type == volimg.TypeFile && b.Ino == e.Ino && b.Igen == e.Igen
	}
}

// volRemovedCopies finds the placed copies (vold.AdoptEntry.PlacedAt) the
// commit's delta did not decide (decided: the adopted paths it did). Such a
// path is unchanged since the commit's base, which never indexed the copy
// unless an earlier commit settled it. Absent from the image, the guest
// removed the copy (or moved it away) before any commit saw it: removed
// names it for the merge. Present, the base holds it as it is: settled.
// Both lists are settled for vold.
func volRemovedCopies(adopt []vold.AdoptEntry, decided []string, exists func(string) (bool, error)) (removed []vold.RemovedCopy, settled []string, err error) {
	seen := make(map[string]bool, len(decided))
	for _, p := range decided {
		seen[p] = true
	}
	for _, a := range adopt {
		if a.PlacedAt == 0 || a.Gone || a.Dir || a.Pending || seen[a.Path] || !volimg.ValidIndexPath(a.Path) || a.Path == "" {
			continue
		}
		if _, err := volimg.ParseULID(a.Vid); err != nil {
			continue
		}
		ok, err := exists(a.Path)
		if err != nil {
			return nil, nil, err
		}
		if !ok {
			if len(removed) >= volRemovedMax {
				continue // the next commit carries it
			}
			removed = append(removed, vold.RemovedCopy{Path: a.Path, Vid: a.Vid})
		}
		settled = append(settled, a.Path)
	}
	return removed, settled, nil
}

// volRemovedMax bounds the removed copies one commit carries (they ride in
// its stats to the merge job); the rest stay recorded for the next commit.
const volRemovedMax = 2000

// volAdoptMatches reports whether e is exactly the copy record a names.
func volAdoptMatches(e *volimg.Entry, a vold.AdoptEntry) bool {
	switch {
	case a.Gone:
		return false
	case a.Pending:
		return !(a.Dir && e.Type != volimg.TypeDir || !a.Dir && (e.Type != volimg.TypeSymlink || int64(e.Size) != a.Size))
	case a.Dir:
		// A directory's times move with its children: the inode decides.
		return e.Type == volimg.TypeDir && a.Ino != 0 && e.Ino == a.Ino
	}
	return (e.Type == volimg.TypeFile || e.Type == volimg.TypeSymlink) && int64(e.Size) == a.Size && e.MtimeNs/1_000_000 == a.MtimeMs &&
		(a.Ino == 0 || e.Ino == a.Ino) && (a.CtimeNs == 0 || e.CtimeNs == a.CtimeNs)
}

// volForeignOnly reports whether a commit's delta (after volAdoptOps) holds
// nothing of the mount's own: every file, link or directory carries another
// commit's vid (a copy a sync or the change log brought in, still as it was
// left; a folder a sync or the log made, adopted by its inode), a removal is
// one recorded as head's (Gone) or the old row of a path an adopted copy
// replaced, and a directory of the mount's own changed only in its times,
// size or link count (its children moved). It needs at least one such copy
// or removal; no changes is never foreign-only.
//
// A drive mount's delta of its own folders' times alone qualifies too
// (foldersOnly): a sync or a change-log batch stages its copies beside their
// paths before it records and renames them, so a commit taken in between
// holds only the folders those temp files moved (the temp files are never
// indexed). Merged, such a commit changes nothing at head (a drive merge
// skips a folder whose times alone moved), yet as a queued job it held up
// the mount's next foreign-only commit behind it. It holds no copy, though:
// a guest's temp file made and removed between two commits looks the same,
// so the control plane still takes it onto head when its base is head
// (a lone writer stays on the fast path). A git-mode merge can bring such a
// folder back where head removed it, so it is not foreign-only there.
func volForeignOnly(ctx context.Context, base *volimg.Index, ops []volimg.EntryOp, commitID string, adopt []vold.AdoptEntry, drive bool) (foreignOnly, foldersOnly bool) {
	own, gone := volimg.VidOf(commitID), volGone(adopt)
	foreignPut := map[string]bool{}
	for _, op := range ops {
		if !op.Del && op.Entry != nil && op.Entry.Vid != own && op.Entry.Type != volimg.TypeDir {
			foreignPut[op.Entry.Path] = true
		}
	}
	foreign := 0
	for _, op := range ops {
		if op.Del {
			if !gone[op.Path] && !foreignPut[op.Path] {
				return false, false
			}
			foreign++
			continue
		}
		e := op.Entry
		if e == nil {
			return false, false
		}
		if e.Vid != own {
			foreign++ // a copy, or a folder a sync or the log made
			continue
		}
		if e.Type != volimg.TypeDir {
			return false, false
		}
		b, ok, err := base.Lookup(ctx, e.Path)
		if err != nil || !ok || b.Type != volimg.TypeDir || b.Mode != e.Mode || b.UID != e.UID || b.GID != e.GID ||
			b.Ino != e.Ino || b.Igen != e.Igen || !bytes.Equal(b.Xattrs, e.Xattrs) {
			return false, false
		}
	}
	if foreign > 0 {
		return true, false
	}
	if drive && len(ops) > 0 {
		return true, true
	}
	return false, false
}

// volGone are the paths whose removal is recorded as head's.
func volGone(adopt []vold.AdoptEntry) map[string]bool {
	gone := map[string]bool{}
	for _, a := range adopt {
		if a.Gone {
			gone[a.Path] = true
		}
	}
	return gone
}

// volRecordPath is p as a record has it. The records come as JSON, which holds
// U+FFFD for a byte that is not UTF-8: one with it can be any such file's.
func volRecordPath(p string) string { return string([]rune(p)) }

// volForeignRemovedBytes bounds the names of volForeignRemoved: they ride in
// the commit's stats to its merge job. A var for the tests.
var volForeignRemovedBytes = 64 << 10

// volForeignRemoved names the removals in a commit's delta that are recorded as
// head's (see volimg.ForeignRemoved). With more than volForeignRemovedBytes of
// names, or one that can be another file's (volRecordPath), it is "/", every
// removal of the commit: a file that the mount itself deleted then comes back
// with the next sync, while a removal of head's that is not named can take a
// restored file from the volume.
func volForeignRemoved(ops []volimg.EntryOp, adopt []vold.AdoptEntry) []string {
	gone := volGone(adopt)
	if len(gone) == 0 {
		return nil
	}
	var paths []string
	mixed := map[string]bool{} // folders the mount removed something in itself
	for _, op := range ops {
		if !op.Del {
			continue
		}
		if gone[volRecordPath(op.Path)] {
			if strings.ContainsRune(op.Path, utf8.RuneError) {
				return []string{"/"}
			}
			paths = append(paths, op.Path)
			continue
		}
		for d := op.Path; d != "" && !mixed[d]; d = volimg.ParentOf(d) {
			mixed[d] = true
		}
	}
	slices.Sort(paths)
	var out []string
	whole := map[string]bool{}
	size := 0
next:
	for _, p := range paths {
		for d := volimg.ParentOf(p); d != ""; d = volimg.ParentOf(d) {
			if whole[d] {
				continue next
			}
		}
		if !mixed[p] {
			whole[p] = true
			p += "/"
		}
		if size += len(p) + 4; size > volForeignRemovedBytes {
			return []string{"/"}
		}
		out = append(out, p)
	}
	return out
}

// volChangedFiles lists the regular files an index delta writes, with their
// extents, once per inode (hard links share their data).
func volChangedFiles(ops []volimg.EntryOp) []vold.FileExtents {
	seen := map[uint64]bool{}
	var out []vold.FileExtents
	for _, op := range ops {
		e := op.Entry
		if op.Del || e == nil || e.Type != volimg.TypeFile || len(e.Extents) == 0 || seen[e.Ino] {
			continue
		}
		seen[e.Ino] = true
		fe := vold.FileExtents{Ino: e.Ino, Extents: make([]vold.FileExtent, len(e.Extents))}
		for i, x := range e.Extents {
			fe.Extents[i] = vold.FileExtent{FileOff: int64(x.FileOff), ImageOff: int64(x.ImageOff), Len: int64(x.Len)}
		}
		out = append(out, fe)
	}
	return out
}

// volWalkBudget sizes the index walk budget of this process (volimg) from
// host.env and the host's memory, and returns it. Walks also stop at half
// the memory the host can spare when they start (ErrWalkBusy, retried).
func volWalkBudget() int64 {
	n := volWalkBytes(parseEnvInt("PT_VOL_WALK_MAX_MIB", 0), parseEnvInt("PT_VOL_WALK_MAX_PATH_MIB", 0), memTotalBytes())
	volimg.SetMaxWalkBytes(n)
	volimg.SetWalkSpare(memAvailableBytes)
	return n
}

// volWalkPathFactor maps PT_VOL_WALK_MAX_PATH_MIB, the cap in path bytes
// the budget replaced, onto the budget: a kept path costs about 16 times its
// bytes at 64-byte paths, less for longer ones.
const volWalkPathFactor = 16

// volWalkBytes is the walk budget: PT_VOL_WALK_MAX_MIB as set, else an
// eighth of the host's memory (volimg.WalkMemoryBytes). An old
// PT_VOL_WALK_MAX_PATH_MIB, set to save a large tree, only ever raises it.
func volWalkBytes(walkMiB, pathMiB int, memTotal int64) int64 {
	if walkMiB > 0 {
		return int64(walkMiB) << 20
	}
	n := volimg.WalkMemoryBytes(memTotal)
	if pathMiB > 0 {
		n = max(n, volWalkPathFactor*int64(pathMiB)<<20)
	}
	return n
}
