package volgw

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// SubImageReq is the volume.gateway.subimage payload.
type SubImageReq struct {
	VolumeID string           `json:"volumeId"`
	OrgID    string           `json:"orgId"`
	Commit   volimg.CommitRef `json:"commit"`
	SubPath  string           `json:"subPath"`
	MaxBytes int64            `json:"maxBytes"`
	// From, when set, is an earlier derived image of the same folder: when
	// nothing at or below SubPath differs between its commit and Commit,
	// its two root objects are this image too.
	From *SubImageFrom `json:"from,omitempty"`
}

// SubImageFrom names an earlier derived image of a folder and the commit it
// was derived from.
type SubImageFrom struct {
	Commit volimg.CommitRef `json:"commit"`
	Sub    SubImageResult   `json:"sub"`
}

// SubImageResult is its result.
type SubImageResult struct {
	ImageSha     string `json:"imageSha"`
	IndexSha     string `json:"indexSha"`
	SizeBytes    int64  `json:"sizeBytes"`
	ContentBytes int64  `json:"contentBytes"`
}

// SubImage derives an image that holds only the subtree at SubPath of a
// commit, re-rooted, so a sub_path mount cannot see (or reach) anything else.
// A missing SubPath gives an empty root. The result is cached in S3 under
// sub/<commit>/<sha256(subPath)>/ and every entry keeps its vid, so commits
// from the mount merge back with the same last-writer rules.
func (g *Gateway) SubImage(ctx context.Context, r SubImageReq) (*SubImageResult, error) {
	sub, err := volimg.CleanPath(r.SubPath)
	if err != nil || sub == "" {
		return nil, badRequest("subPath must name a directory below the root")
	}
	maxBytes := r.MaxBytes
	if maxBytes <= 0 {
		maxBytes = g.cfg.SubdirMaxBytes
	}
	st := g.cfg.Store
	dir := volimg.SubDir(r.OrgID, r.VolumeID, r.Commit.CommitID, sub)
	if res, err := g.cachedSub(ctx, dir, r.OrgID); err == nil {
		return res, nil
	}
	// Locked on this one image, not on the volume. The volume lock is the one
	// Merge holds for a whole batch, and a build only reads the commit (which
	// is immutable) and writes its own sub/<commit>/<subPath> key and
	// content-addressed blocks, so it has nothing to order against a merge.
	// Under that lock, 40 children's derivations of a new head queued ahead
	// of the next merge, and every child's write waited for all of them.
	unlock, err := g.subs.lock(ctx, r.VolumeID, dir)
	if err != nil {
		return nil, batchFailed(err)
	}
	defer unlock()
	// Looked again under the lock: a second request for the same image waits
	// here while the first builds it. Building it again would rewrite the
	// cached image.json and index.bin with different bytes (fresh
	// timestamps), under the sha the control plane already recorded from
	// the first build.
	if res, err := g.cachedSub(ctx, dir, r.OrgID); err == nil {
		return res, nil
	}
	if r.From != nil {
		res, err := g.reuseSub(ctx, r, sub, maxBytes, dir)
		if err == nil {
			return res, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var ae *Error
		if errors.As(err, &ae) && ae.Code == "sub_path_too_large" {
			return nil, err // a build of the same folder refuses it the same way
		}
		g.cfg.Logf("[perf] volgw subimage %s %s reuse-miss from=%s reason=%v", r.VolumeID, r.Commit.CommitID, r.From.Commit.CommitID, err)
	}
	var steps stepTimer
	steps.mark("")
	started := time.Now()
	srcIdx, err := volimg.LoadIndex(ctx, st, r.OrgID, r.VolumeID, r.Commit)
	if err != nil {
		return nil, err
	}
	var entries []volimg.Entry
	var content int64
	rootEnt, rootOK, err := srcIdx.Lookup(ctx, sub)
	if err != nil {
		return nil, err
	}
	if rootOK && rootEnt.Type != volimg.TypeDir {
		return nil, notADir(sub)
	}
	if rootOK {
		var tooBig bool
		err = srcIdx.Walk(ctx, sub, func(e *volimg.Entry) bool {
			if e.Type == volimg.TypeFile {
				content += int64(e.Size)
				if content > maxBytes {
					tooBig = true
					return false
				}
			}
			entries = append(entries, *e)
			return true
		})
		if err != nil {
			return nil, err
		}
		if tooBig {
			return nil, apiErr(422, "sub_path_too_large", "the subdirectory is larger than a sub_path mount allows",
				map[string]any{"max_bytes": maxBytes, "bytes": content})
		}
	}
	steps.mark("walk")
	srcMap, err := volimg.LoadImage(ctx, st, r.OrgID, r.VolumeID, r.Commit)
	if err != nil {
		return nil, err
	}
	steps.mark("srcImage")
	emptyMap, emptyIdx, err := g.emptyFor(ctx, srcMap.Desc.SizeBytes)
	if err != nil {
		return nil, err
	}
	steps.mark("empty")
	s, err := g.openOn(ctx, r.OrgID, r.VolumeID, volimg.CommitRef{CommitID: r.Commit.CommitID, SubPath: sub}, emptyMap, emptyIdx, r.Commit.CommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	s.steps.b = append(steps.b, s.steps.b...)
	s.started = started
	// The empty image carries mkfs's lost+found at its root. The derived
	// root is the subdirectory, which has none unless it made one: left
	// there, the mount would show a stray directory and its first commit
	// would merge <subPath>/lost+found into the volume.
	hasLostFound := false
	for i := range entries {
		if entries[i].Path == volimg.Join(sub, "lost+found") {
			hasLostFound = true
		}
	}
	if !hasLostFound {
		if err := s.remove("lost+found", true); err != nil && !isPathNotFound(err) {
			return nil, fmt.Errorf("volgw: subimage: drop lost+found: %w", err)
		}
	}
	// Every byte of the folder that no source block shares is copied up, and
	// the folder cap (10 GiB) is well past the scratch budget (2 GiB): a
	// folder under the cap failed its build once it copied more than the
	// budget, and failed the same way on every retry. Past the budget the
	// copied-up blocks are stored early instead, as a merge's are.
	s.img.SpillToStore()
	src := volimg.NewLayered(ctx, st, r.OrgID, srcMap, 1)
	guard, err := volimg.ImageGuard(ctx, st, r.OrgID, srcMap)
	if err != nil {
		return nil, err
	}
	blockSHA := func(i int64) (volimg.SHA, bool) {
		sha, _ := srcMap.BlockSHA(i)
		return sha, true
	}
	// Every source block the puts read, in the order they read them, read
	// ahead in a bounded window as a merge's apply does: a folder of small
	// files, each in its own source block, was otherwise read one store
	// round trip per file.
	if !g.subNoReadAhead {
		defer src.WarmStream(entryReads(entries, srcMap), applyReadPar, applyReadWindow)()
	}
	for i := range entries {
		e := &entries[i]
		rel := trimSub(e.Path, sub)
		if rel == "" {
			a := volimg.AttrsOf(e)
			if _, err := s.fs.SetAttr("", a, true, e.Xattrs); err != nil {
				return nil, err
			}
			s.touch("", e.Vid)
			continue
		}
		cp := *e
		cp.Path = rel
		if err := s.putFromSide(rel, &cp, src, blockSHA, guard); err != nil {
			if volimg.Refused(err) {
				// A file the commit keeps inside its inode, or encrypted:
				// left out of the folder's image, not read as zeros, and
				// not a reason to fail the mount (volume health names it).
				g.cfg.Logf("[volgw] %s subimage %s: %s left out: %v", r.VolumeID, r.Commit.CommitID, rel, err)
				continue
			}
			if errors.Is(err, volimg.ErrScratchFull) {
				// Same inputs, same outcome: a refusal, never a retry.
				return nil, apiErr(422, "sub_path_too_large", "the subdirectory is larger than a sub_path mount can build",
					map[string]any{"max_bytes": maxBytes, "bytes": content})
			}
			return nil, fmt.Errorf("volgw: subimage %s: %w", rel, err)
		}
		s.touch(rel, e.Vid)
	}
	co, err := s.finish(dir, true)
	if err != nil {
		return nil, err
	}
	return &SubImageResult{ImageSha: co.Commit.ImageSha, IndexSha: co.Commit.IndexSha, SizeBytes: co.Commit.SizeBytes, ContentBytes: content}, nil
}

// subBuildsPerVolume bounds one volume's concurrent sub_path builds: each
// runs its own pt-volfs over a scratch copy, and a head move asks for one per
// child mount at once.
const subBuildsPerVolume = 4

// subLocks hands out a mutex per derived image (its cache dir) and a slot of
// its volume's build budget. Entries are dropped when the last holder or
// waiter leaves, so a long-lived gateway does not keep one per commit.
type subLocks struct {
	mu    sync.Mutex
	imgs  map[string]*subLock
	slots map[string]*subSlots
}

type subLock struct {
	mu   sync.Mutex
	refs int
}

type subSlots struct {
	ch   chan struct{}
	refs int
}

// lock waits for the image's mutex, then for a build slot of its volume. A
// context that ends while waiting returns its error and holds nothing.
func (l *subLocks) lock(ctx context.Context, volumeID, dir string) (func(), error) {
	l.mu.Lock()
	if l.imgs == nil {
		l.imgs, l.slots = map[string]*subLock{}, map[string]*subSlots{}
	}
	im := l.imgs[dir]
	if im == nil {
		im = &subLock{}
		l.imgs[dir] = im
	}
	im.refs++
	sl := l.slots[volumeID]
	if sl == nil {
		sl = &subSlots{ch: make(chan struct{}, subBuildsPerVolume)}
		l.slots[volumeID] = sl
	}
	sl.refs++
	l.mu.Unlock()
	release := func(slot bool) {
		if slot {
			<-sl.ch
		}
		l.mu.Lock()
		if im.refs--; im.refs == 0 {
			delete(l.imgs, dir)
		}
		if sl.refs--; sl.refs == 0 {
			delete(l.slots, volumeID)
		}
		l.mu.Unlock()
	}
	im.mu.Lock()
	select {
	case sl.ch <- struct{}{}:
	case <-ctx.Done():
		im.mu.Unlock()
		release(false)
		return nil, ctx.Err()
	}
	return func() {
		im.mu.Unlock()
		release(true)
	}, nil
}

func trimSub(p, sub string) string {
	if p == sub {
		return ""
	}
	return p[len(sub)+1:]
}

// reuseSub makes r's image out of r.From's when the folder is the same in
// both commits: the derived image holds only the folder, its image.json and
// index.bin name no commit (segments and pages are content addressed) and
// its entries keep their source vids, so the earlier image is, byte for
// byte, a valid derivation of the new commit. When the folder changed, the
// earlier image takes just the difference (deltaSub). Any other error means
// "build it".
//
// The earlier image's blocks stay rooted meanwhile: the control plane only
// names one it used within the day and marks it used again as it enqueues,
// and a missing or replaced root object fails its sha check here.
func (g *Gateway) reuseSub(ctx context.Context, r SubImageReq, sub string, maxBytes int64, dir string) (*SubImageResult, error) {
	t0 := time.Now()
	f := r.From
	switch {
	case f.Commit.CommitID == "" || f.Commit.CommitID == r.Commit.CommitID:
		return nil, errors.New("same commit")
	case f.Commit.SizeBytes <= 0 || f.Commit.SizeBytes != r.Commit.SizeBytes:
		return nil, errors.New("size class changed")
	case f.Sub.ContentBytes <= 0 || f.Sub.ContentBytes > maxBytes:
		// Unknown (0) or over today's cap, which only a build enforces.
		return nil, fmt.Errorf("content bytes %d", f.Sub.ContentBytes)
	case f.Sub.ImageSha == "" || f.Sub.IndexSha == "":
		return nil, errors.New("no earlier image")
	case f.Commit.IndexSha == "" || r.Commit.IndexSha == "":
		return nil, errors.New("an index is not landed")
	}
	st := g.cfg.Store
	pIdx, err := volimg.LoadIndex(ctx, st, r.OrgID, r.VolumeID, f.Commit)
	if err != nil {
		return nil, fmt.Errorf("earlier index: %w", err)
	}
	hIdx, err := volimg.LoadIndex(ctx, st, r.OrgID, r.VolumeID, r.Commit)
	if err != nil {
		return nil, fmt.Errorf("index: %w", err)
	}
	// A folder missing from either side is left to a build: its derived
	// root is stamped with the commit, and that build is cheap anyway.
	for _, x := range []*volimg.Index{pIdx, hIdx} {
		e, ok, err := x.Lookup(ctx, sub)
		if err != nil {
			return nil, err
		}
		if !ok || e.Type != volimg.TypeDir {
			return nil, errors.New("folder missing or not a directory")
		}
	}
	changes, pages, err := volimg.SubtreeDiff(ctx, pIdx, hIdx, sub)
	if err != nil {
		return nil, err
	}
	if len(changes) > 0 {
		return g.deltaSub(ctx, r, sub, maxBytes, dir, changes, hIdx, t0)
	}
	compare := time.Since(t0)
	from := volimg.SubDir(r.OrgID, r.VolumeID, f.Commit.CommitID, sub)
	idxRaw, err := st.GetFile(ctx, from+"/index.bin")
	if err != nil {
		return nil, fmt.Errorf("earlier index.bin: %w", err)
	}
	if volimg.Sum(idxRaw).String() != f.Sub.IndexSha {
		return nil, errors.New("earlier index.bin sha mismatch")
	}
	imgRaw, err := st.GetFile(ctx, from+"/image.json")
	if err != nil {
		return nil, fmt.Errorf("earlier image.json: %w", err)
	}
	if volimg.Sum(imgRaw).String() != f.Sub.ImageSha {
		return nil, errors.New("earlier image.json sha mismatch")
	}
	d, err := volimg.ParseImageDesc(imgRaw)
	if err != nil {
		return nil, err
	}
	if d.SizeBytes != f.Sub.SizeBytes || d.SizeBytes != r.Commit.SizeBytes {
		return nil, fmt.Errorf("earlier image is %d bytes", d.SizeBytes)
	}
	// index.bin first: cachedSub wants both, so a crash between the two
	// leaves a miss, never half an image, and a retry writes the same bytes.
	if err := st.PutFile(ctx, dir+"/index.bin", idxRaw); err != nil {
		return nil, err
	}
	if err := st.PutFile(ctx, dir+"/image.json", imgRaw); err != nil {
		return nil, err
	}
	g.cfg.Logf("[perf] volgw subimage %s %s reuse from=%s compare=%dms pages=%d total=%dms",
		r.VolumeID, r.Commit.CommitID, f.Commit.CommitID, compare.Milliseconds(), pages, time.Since(t0).Milliseconds())
	return &SubImageResult{ImageSha: f.Sub.ImageSha, IndexSha: f.Sub.IndexSha, SizeBytes: d.SizeBytes, ContentBytes: f.Sub.ContentBytes}, nil
}

// deltaMaxShare: a delta derivation is used while the folder's changed
// paths are at most this share of its entries; past it a build, which reads
// each entry once and writes it into an empty image, costs no more.
const deltaMaxShare = 2

// deltaSub derives r's image from r.From's, as an incremental snapshot send
// does: open the earlier derived image, apply only the paths that differ
// under the folder between the two commits (changes, from SubtreeDiff), and
// publish. Every path it writes is written exactly as a build writes it
// (the entry's attributes, xattrs, vid and bytes from the new commit), and
// every path it does not write is the same entry in both commits, so the
// result serves the same tree as a build of r.Commit. Only the layout
// differs (inode numbers, block placement, a directory's allocated size).
//
// A derivation per head move used to walk and copy the whole folder:
// 0.2 s for a small one, 70-230 s for a large one, and a head that moves
// every few seconds kept every sync of the folder waiting for an image
// that was out of date before it was done. The difference of one head move
// is a few files, whatever the folder's size.
func (g *Gateway) deltaSub(ctx context.Context, r SubImageReq, sub string, maxBytes int64, dir string, changes []volimg.Change, srcIdx *volimg.Index, t0 time.Time) (*SubImageResult, error) {
	f := r.From
	fromRef := volimg.CommitRef{CommitID: f.Commit.CommitID, ImageSha: f.Sub.ImageSha, IndexSha: f.Sub.IndexSha, SizeBytes: f.Sub.SizeBytes, SubPath: sub}
	st := g.cfg.Store
	fIdx, err := volimg.LoadIndex(ctx, st, r.OrgID, r.VolumeID, fromRef)
	if err != nil {
		return nil, fmt.Errorf("earlier derived index: %w", err)
	}
	if n := uint64(len(changes)); n*deltaMaxShare > fIdx.Root.EntryCount {
		return nil, fmt.Errorf("folder changed (paths=%d of %d)", n, fIdx.Root.EntryCount)
	}
	content := f.Sub.ContentBytes
	for _, c := range changes {
		if c.B != nil && c.B.Type == volimg.TypeFile {
			content -= int64(c.B.Size)
		}
		if c.M != nil && c.M.Type == volimg.TypeFile {
			content += int64(c.M.Size)
		}
	}
	if content > maxBytes {
		return nil, apiErr(422, "sub_path_too_large", "the subdirectory is larger than a sub_path mount allows",
			map[string]any{"max_bytes": maxBytes, "bytes": content})
	}
	compare := time.Since(t0)
	fMap, err := volimg.LoadImage(ctx, st, r.OrgID, r.VolumeID, fromRef)
	if err != nil {
		return nil, fmt.Errorf("earlier derived image: %w", err)
	}
	if fMap.Desc.SizeBytes != r.Commit.SizeBytes {
		return nil, fmt.Errorf("earlier image is %d bytes", fMap.Desc.SizeBytes)
	}
	srcMap, err := volimg.LoadImage(ctx, st, r.OrgID, r.VolumeID, r.Commit)
	if err != nil {
		return nil, err
	}
	s, err := g.openOn(ctx, r.OrgID, r.VolumeID, volimg.CommitRef{CommitID: r.Commit.CommitID, SubPath: sub}, fMap, fIdx, r.Commit.CommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	s.started = t0
	s.img.SpillToStore()
	var dels, puts []volimg.Change
	for _, c := range changes {
		if c.M == nil {
			dels = append(dels, c)
		} else {
			puts = append(puts, c)
		}
	}
	// Deletes deepest first, then writes in path order (a folder before
	// what it holds), as a build walks them.
	slices.SortStableFunc(dels, func(a, b volimg.Change) int { return volimg.Depth(b.Path) - volimg.Depth(a.Path) })
	for _, c := range dels {
		rel := trimSub(c.Path, sub)
		if rel == "" {
			return nil, errors.New("the folder itself is gone") // never: both commits hold it
		}
		if err := s.fs.Remove(rel, true); err != nil && !errors.Is(err, syscall.ENOENT) {
			return nil, fmt.Errorf("volgw: subimage delta: remove %s: %w", rel, err)
		}
		if c.B.Type == volimg.TypeDir {
			s.removed[rel] = true
		}
		s.touch(rel, [16]byte{}) // gone: finish indexes it as deleted
	}
	src := volimg.NewLayered(ctx, st, r.OrgID, srcMap, 1)
	leftOut := 0
	guard, err := volimg.ImageGuard(ctx, st, r.OrgID, srcMap)
	if err != nil {
		return nil, err
	}
	blockSHA := func(i int64) (volimg.SHA, bool) {
		sha, _ := srcMap.BlockSHA(i)
		return sha, true
	}
	if !g.subNoReadAhead {
		ents := make([]volimg.Entry, len(puts))
		for i, c := range puts {
			ents[i] = *c.M
		}
		defer src.WarmStream(entryReads(ents, srcMap), applyReadPar, applyReadWindow)()
	}
	for _, c := range puts {
		e := c.M
		rel := trimSub(e.Path, sub)
		cp := *e
		cp.Path = rel
		if e.Type == volimg.TypeDir {
			// A folder that stays one keeps its inode and what it holds; a
			// build makes it with these attributes, so they are set whole
			// (PutEntry would leave a changed ctime alone).
			if cur, err := s.fs.Stat(rel); err == nil && cur.Type == volimg.TypeDir {
				if _, err := s.fs.SetAttr(rel, volimg.AttrsOf(e), true, e.Xattrs); err != nil {
					return nil, fmt.Errorf("volgw: subimage delta %s: %w", rel, err)
				}
				s.touch(rel, e.Vid)
				continue
			}
		}
		if rel == "" {
			return nil, notADir(sub) // never: the folder is a directory in both
		}
		if c.B != nil && c.B.Type == volimg.TypeDir && e.Type != volimg.TypeDir {
			s.removed[rel] = true
		}
		if err := s.putFromSide(rel, &cp, src, blockSHA, guard); err != nil {
			if volimg.Refused(err) {
				// Left as the earlier image has it (see the full build).
				g.cfg.Logf("[volgw] %s subimage %s delta: %s left out: %v", r.VolumeID, r.Commit.CommitID, rel, err)
				leftOut++
				continue
			}
			if errors.Is(err, volimg.ErrScratchFull) {
				return nil, apiErr(422, "sub_path_too_large", "the subdirectory is larger than a sub_path mount can build",
					map[string]any{"max_bytes": maxBytes, "bytes": content})
			}
			return nil, fmt.Errorf("volgw: subimage delta %s: %w", rel, err)
		}
		s.touch(rel, e.Vid)
	}
	if leftOut == 0 && g.sampleDeltaCheck(r.Commit.CommitID) { // a left-out file differs by design
		// A delta trusts the earlier image to be its commit's folder, and
		// whatever an earlier image got wrong every later delta inherits. A
		// sample of them is compared with the commit itself before it is
		// published; one that differs is never at the commit's key (a
		// later request would find it cached there, should the whole build
		// that replaces it fail) and is built whole instead.
		s.verify = func(idx *volimg.Index) error {
			if err := checkDerived(ctx, idx, srcIdx, sub); err != nil {
				g.cfg.Logf("[volgw] %s subimage %s delta from=%s diverged from its commit: %v", r.VolumeID, r.Commit.CommitID, f.Commit.CommitID, err)
				return fmt.Errorf("delta diverged: %w", err)
			}
			return nil
		}
	}
	co, err := s.finish(dir, true)
	if err != nil {
		return nil, err
	}
	g.cfg.Logf("[perf] volgw subimage %s %s delta from=%s paths=%d dels=%d compare=%dms total=%dms",
		r.VolumeID, r.Commit.CommitID, f.Commit.CommitID, len(changes), len(dels), compare.Milliseconds(), time.Since(t0).Milliseconds())
	return &SubImageResult{ImageSha: co.Commit.ImageSha, IndexSha: co.Commit.IndexSha, SizeBytes: co.Commit.SizeBytes, ContentBytes: content}, nil
}

// subDeltaCheckEvery: one delta derivation in this many (chosen by its
// commit id) is compared with its commit's folder before it is used.
const subDeltaCheckEvery = 8

func (g *Gateway) sampleDeltaCheck(commitID string) bool {
	every := subDeltaCheckEvery
	if g.subDeltaCheckEvery != 0 {
		every = g.subDeltaCheckEvery
	}
	h := fnv.New32a()
	h.Write([]byte(commitID))
	return every > 0 && h.Sum32()%uint32(every) == 0
}

// checkDerived compares a derived image's index with the folder sub of its
// commit's index (src), entry by entry: the same paths, each with the same
// vid, type, permissions, owner, mtime, link target, xattrs and, for a file,
// size. Inode numbers, block placement, link counts and a directory's size
// are the image's own.
func checkDerived(ctx context.Context, idx, src *volimg.Index, sub string) error {
	var mine []volimg.Entry
	if err := idx.Walk(ctx, "", func(e *volimg.Entry) bool { mine = append(mine, *e); return true }); err != nil {
		return err
	}
	i := 0
	var bad error
	err := src.Walk(ctx, sub, func(e *volimg.Entry) bool {
		rel := trimSub(e.Path, sub)
		if i >= len(mine) || mine[i].Path != rel {
			bad = fmt.Errorf("path %q missing from the derived image", rel)
			if i < len(mine) && mine[i].Path < rel {
				bad = fmt.Errorf("path %q is not in the commit", mine[i].Path)
			}
			return false
		}
		m := &mine[i]
		i++
		if m.Vid != e.Vid || m.Type != e.Type || m.Mode != e.Mode || m.UID != e.UID || m.GID != e.GID || m.MtimeNs != e.MtimeNs ||
			m.Target != e.Target || !bytes.Equal(m.Xattrs, e.Xattrs) || (e.Type == volimg.TypeFile && m.Size != e.Size) {
			bad = fmt.Errorf("path %q differs from the commit", rel)
			return false
		}
		return true
	})
	if err != nil {
		return err
	}
	if bad == nil && i < len(mine) {
		bad = fmt.Errorf("path %q is not in the commit", mine[i].Path)
	}
	return bad
}

func (g *Gateway) cachedSub(ctx context.Context, dir, org string) (*SubImageResult, error) {
	img, err := g.cfg.Store.GetFile(ctx, dir+"/image.json")
	if err != nil {
		return nil, err
	}
	idx, err := g.cfg.Store.GetFile(ctx, dir+"/index.bin")
	if err != nil {
		return nil, err
	}
	d, err := volimg.ParseImageDesc(img)
	if err != nil {
		return nil, err
	}
	return &SubImageResult{ImageSha: volimg.Sum(img).String(), IndexSha: volimg.Sum(idx).String(), SizeBytes: d.SizeBytes}, nil
}

// emptyFor loads the canonical empty image whose size matches sizeBytes.
func (g *Gateway) emptyFor(ctx context.Context, sizeBytes int64) (*volimg.ImageMap, *volimg.Index, error) {
	if sizeBytes%(1<<30) != 0 {
		return nil, nil, fmt.Errorf("volgw: image size %d is not a whole GiB", sizeBytes)
	}
	dir := volimg.EmptyDir(int(sizeBytes >> 30))
	m, err := volimg.LoadImageAt(ctx, g.cfg.Store, volimg.PlatformOrg, dir, "")
	if err != nil {
		return nil, nil, apiErr(503, "unavailable", "the empty image for this size class is not built yet", nil)
	}
	x, err := volimg.LoadIndexAt(ctx, g.cfg.Store, volimg.PlatformOrg, dir, "")
	if err != nil {
		return nil, nil, apiErr(503, "unavailable", "the empty image for this size class is not built yet", nil)
	}
	return m, x, nil
}

// MkEmptyResult is the volume.gateway.mkempty result.
type MkEmptyResult struct {
	ImageSha  string `json:"imageSha"`
	IndexSha  string `json:"indexSha"`
	SizeBytes int64  `json:"sizeBytes"`
}

// MkEmpty builds the canonical empty ext4 image of a size class into
// _platform/empty/<GiB>/ (idempotent: an existing one is returned as-is).
// mke2fs runs on a local sparse file the host made itself, so no guest data
// is involved; the file index is then read back through pt-volfs.
func (g *Gateway) MkEmpty(ctx context.Context, sizeGiB int) (*MkEmptyResult, error) {
	// Up to ext4's own limit with 4 KiB blocks (2^48 blocks, 1 EiB): mke2fs
	// keeps the inode count under 2^32 (by raising the bytes per inode), and
	// past 40 TiB pt-volfs mkfs keeps the groups at 2^18 or fewer (bigalloc),
	// which the host's ext4 geometry reader (vold ext4meta.go) takes.
	if sizeGiB <= 0 || sizeGiB > 1<<30 {
		return nil, badRequest("bad size class")
	}
	st := g.cfg.Store
	dir := volimg.EmptyDir(sizeGiB)
	if res, err := g.cachedSub(ctx, dir, volimg.PlatformOrg); err == nil {
		return &MkEmptyResult{ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes}, nil
	}
	size := int64(sizeGiB) << 30
	scratch := g.cfg.ScratchDir
	if scratch == "" {
		scratch = os.TempDir()
	}
	if err := os.MkdirAll(scratch, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(scratch, "mkempty-"+strconv.Itoa(sizeGiB)+"-"+strconv.FormatInt(time.Now().UnixNano(), 36)+".img")
	defer os.Remove(path)
	cmd := exec.CommandContext(ctx, g.cfg.Helper, "mkfs", "--size", strconv.FormatInt(size, 10), "--out", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("volgw: mkfs: %v: %s", err, out)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	// Upload every non-zero 1 MiB block; SEEK_DATA skips the holes.
	changes := map[int64]string{}
	buf := make([]byte, volimg.BlockSize)
	var off int64
	for off < size {
		data, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
		if err != nil {
			break // ENXIO: no data past off
		}
		blk := data / volimg.BlockSize
		bo := blk * volimg.BlockSize
		if _, err := f.ReadAt(buf, bo); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		sha, _, err := st.Put(ctx, volimg.PlatformOrg, buf)
		if err != nil {
			return nil, err
		}
		if sha != "" {
			changes[blk] = sha
		}
		off = bo + volimg.BlockSize
	}
	fsv, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: g.cfg.Helper}, f)
	if err != nil {
		return nil, err
	}
	uuid := fsv.Info.UUIDString()
	ops, err := volimg.FullIndex(ctx, fsv, [16]byte{})
	fsv.Kill()
	if err != nil {
		return nil, err
	}
	m, segs := volimg.NewEmptyMap(size, volimg.FSInfo{Type: "ext4", BlockSize: volimg.FSBlockSize, UUID: uuid}).With(changes)
	if _, err := volimg.SaveImage(ctx, st, volimg.PlatformOrg, dir, m, segs); err != nil {
		return nil, err
	}
	idx, err := volimg.WriteIndex(ctx, st, volimg.PlatformOrg, nil, ops)
	if err != nil {
		return nil, err
	}
	if err := volimg.SaveIndex(ctx, st, dir, idx); err != nil {
		return nil, err
	}
	imgRaw, imgSha := m.Encode()
	_ = imgRaw
	return &MkEmptyResult{ImageSha: imgSha, IndexSha: idx.Sha, SizeBytes: size}, nil
}

func isPathNotFound(err error) bool {
	var ae *Error
	return errors.As(err, &ae) && ae.Code == "path_not_found"
}
