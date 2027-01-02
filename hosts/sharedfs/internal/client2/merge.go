package client2

// Merge publishes: many mounts writing disjoint ranges of one big file
// (metad/merge.go has the server side).
//
// A shared-mode publish of a file with chunks used to be a patch on the
// version this mount last saw. With several hosts writing stripes smaller
// than a chunk into one file, every chunk had every host's bytes in it, so
// nearly every publish found another host's version first: ESTALE, then the
// other version's list, every changed chunk fetched one by one, our bytes
// laid over them, hashed and uploaded again, and the patch resent, often into
// yet another new version, all with the file's lock held (every write, read
// and getattr of the file on this host waited). A partial write into a chunk
// this mount had not cached also fetched the rest of the chunk first.
//
// Here:
//   - a partial write into an uncached chunk writes only its bytes (the
//     chunk is "unfilled": the cache holds what this mount wrote of it and
//     nothing else); a read of it fetches the base once and lays our bytes
//     over it (fill);
//   - the publish sends whole chunks we wrote entirely as before, and for
//     every other chunk only the ranges we wrote and their bytes; metad lays
//     them over the chunk current at commit, so there is no base to be stale
//     against and nothing is fetched, re-hashed or resent;
//   - the file's lock is released while the publish is out: writes continue
//     (a chunk written again meanwhile stays dirty with only its new ranges,
//     and the next publish takes it once this one is done: a chunk is in one
//     publish at a time, or an older one that is late would lay its bytes over
//     newer ones), reads continue (their fill keeps the ranges in flight too);
//   - a file written by many writers is published in the background once it
//     holds mergeKick dirty chunks, a batch of the chunks not written for
//     mergeCold, so a close finds little left and no publish is huge.
//
// Files under this mount's lease, O_APPEND data by itself (beside other changes:
// together.go), truncating rewrites and small (inline) files keep the classic
// publish (with every unfilled chunk filled first). An older metad refuses a merge
// publish with EINVAL: the mount then uses the classic publish for good.

import (
	"bytes"
	"errors"
	"io"
	"maps"
	"slices"
	"sort"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const (
	mergeMaxData   = 96 << 20 // delta bytes in one merge publish
	mergeMaxChunks = 64       // whole chunks in one merge publish (≤ 64 MiB copied)
	mergeKick      = 16       // dirty chunks that start a background publish
	mergeCold      = 100 * time.Millisecond
)

// mergeOK: the next publish of fd may be a merge publish. fd.mu held.
func (fd *fileData) mergeOK() bool {
	c := fd.c
	return !fd.appendOnly && fd.mergeable(fd.size) && c.leaseFor(c.parentOf(fd.ino)) == nil
}

// mergeable: metad can lay what is unsaved of fd, which is size long, over the
// version it has. fd.mu held.
func (fd *fileData) mergeable(size int64) bool {
	return fd.unk == nil && fd.doubt == nil && !fd.pubRunning && !fd.sizeDirty && !fd.fullNext && fd.have && fd.ver > 0 &&
		!fd.baseInline && size > wire2.InlineMax && !fd.gone && !fd.lost && !fd.c.noMerge.Load()
}

// lazyOK: a partial write into an uncached chunk may skip fetching the rest
// of it (the chunk's publish will be a delta). fd.mu held.
func (fd *fileData) lazyOK() bool {
	return !fd.baseInline && fd.have && !fd.c.noMerge.Load()
}

// spanFull: this mount wrote all of chunk i (as long as the file is now).
func (fd *fileData) spanFull(i int) bool {
	ss := fd.spans[i]
	l := min(cs, fd.size-int64(i)*cs)
	return len(ss) == 1 && ss[0].a == 0 && ss[0].b >= l
}

// unfill: only the ranges this mount wrote are right in the cache's chunk i, the
// rest is the version's (fill). An upload of it made ahead (wbehind.go) holds what
// the rest was before. fd.mu held.
func (fd *fileData) unfill(i int) {
	if fd.unfilled == nil {
		fd.unfilled = map[int]bool{}
	}
	fd.unfilled[i] = true
	delete(fd.pre, i)
}

// noteWrite records a write (or truncate) of chunks [i0, i1]. fd.mu held.
func (fd *fileData) noteWrite(i0, i1 int) {
	fd.wseq++
	if fd.wlast == nil {
		fd.wlast = map[int]wmark{}
	}
	now := time.Now().UnixNano()
	for i := i0; i <= i1; i++ {
		m := fd.wlast[i]
		if m.t = now; m.first == 0 {
			m.first = fd.wseq
		}
		fd.wlast[i] = m
	}
}

// wmark: the writes of a dirty chunk that no publish carries.
type wmark struct {
	first uint64 // the oldest (fd.wseq); 0: none, or not known
	t     int64  // the time of the last
}

// mflight: a merge publish: per chunk the ranges it carries and their oldest
// write. It is out while somebody waits for its answer. Without one it stays,
// with its bytes, and is asked for again (unsure.go).
type mflight struct {
	spans  map[int][]span
	first  map[int]uint64
	locked []*lockedBytes // the marks of what it carries (lockbytes.go)
	full   map[int]bool   // the chunks it names whole
	grown  int64          // the length it asks for, if a truncate made the file longer
	req    wire2.Req
	snap   map[string][]byte // whole chunks to upload before it goes
	t0     time.Time
	out    bool
	sent   bool          // it went out once
	tries  int           // how often no answer came
	errno  syscall.Errno // the last time
	final  time.Time     // from then on metad does none of the copies that went out
	asked  bool          // one was refused: from now on it is only asked for
}

// lateCommit: metad does a save this long after its deadline at the latest (a
// transaction's 5 s, and what its clock and ours differ).
const lateCommit = 10 * time.Second

// mergeDepth: merge publishes of one file out at once from this mount
// (metad runs them in order; the next one's bytes travel while the one
// before merges).
const mergeDepth = 2

// waitMerge waits until no merge publish of fd is out or in doubt. fd.mu held.
func (fd *fileData) waitMerge() syscall.Errno {
	for len(fd.flights) > 0 {
		if errno := fd.mergeWait(); errno != 0 {
			return errno
		}
	}
	return 0
}

// inFlight: the publish out, or in doubt, that carries chunk i; nil if none does.
func (fd *fileData) inFlight(i int) *mflight {
	for _, fl := range fd.flights {
		if _, ok := fl.spans[i]; ok {
			return fl
		}
	}
	return nil
}

// mergeWait waits until one of the merge publishes out is answered. One in doubt
// it asks for again. The error: no answer came to that, or to another program's
// try that began after this wait did. fd.mu held.
func (fd *fileData) mergeWait() syscall.Errno {
	if fd.gone || fd.lost {
		fd.noDoubt()
	}
	if fd.mergeCond == nil {
		fd.mergeCond = sync.NewCond(&fd.mu)
	}
	tries := map[*mflight]int{}
	for len(fd.flights) > 0 {
		for _, fl := range fd.flights {
			n, waited := tries[fl]
			switch {
			case !fl.out:
				return fd.noLock(fd.mergeSend(fl, false))
			case !waited:
				tries[fl] = fl.tries
			case fl.tries > n+1:
				return fl.errno
			}
		}
		fd.mergeCond.Wait()
		for fl := range tries {
			if !slices.Contains(fd.flights, fl) {
				return 0
			}
		}
	}
	return 0
}

// fill makes the unfilled chunks of idx whole in the cache: the base
// version's chunk with every range this mount wrote (in flight or not) laid
// over it. fd.mu held.
func (fd *fileData) fill(idx []int) error {
	var todo []int
	for _, i := range idx {
		if fd.unfilled[i] && fd.dirty[i] {
			todo = append(todo, i)
		} else {
			delete(fd.unfilled, i)
		}
	}
	if len(todo) == 0 {
		return nil
	}
	defer track("c:fill").done()
	if err := fd.ensureShas(); err != nil {
		return err
	}
	base := make([][]byte, len(todo))
	var wg sync.WaitGroup
	var emu sync.Mutex
	var first error
	sem := make(chan struct{}, 8)
	for k, i := range todo {
		if i >= len(fd.shas) || fd.shas[i] == "" {
			continue // beyond the base version or a hole: zeros
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(k int, sha string) {
			defer func() { <-sem; wg.Done() }()
			b, err := fd.c.getChunkShared(sha)
			emu.Lock()
			if err != nil && first == nil {
				first = err
			}
			base[k] = b
			emu.Unlock()
		}(k, fd.shas[i])
	}
	wg.Wait()
	if first != nil {
		return first
	}
	for k, i := range todo {
		if err := fd.lay(i, base[k]); err != nil {
			return err
		}
		fd.c.stats.chunkFetch.Add(1)
		fd.c.stats.fills.Add(1)
	}
	return nil
}

// lay makes chunk i in the cache base (nil: zeros) with every range this
// mount wrote (in flight or not) over it. fd.mu held.
func (fd *fileData) lay(i int, base []byte) error {
	off := int64(i) * cs
	l := min(cs, fd.size-off)
	if l <= 0 {
		delete(fd.unfilled, i)
		return nil
	}
	f := fd.fhFor(fd.size)
	old, buf := make([]byte, l), make([]byte, l)
	if _, err := f.ReadAt(old, off); err != nil && err != io.EOF {
		return err
	}
	copy(buf, base)
	ours := [][]span{fd.spans[i]}
	for _, fl := range fd.flights {
		ours = append(ours, fl.spans[i])
	}
	for _, ss := range ours {
		for _, s := range ss {
			if s.a < l {
				copy(buf[s.a:min(s.b, l)], old[s.a:])
			}
		}
	}
	if !bytes.Equal(buf, old) { // zeros past the end of the file take no room
		if _, err := f.WriteAt(buf, off); err != nil {
			return err
		}
	}
	delete(fd.unfilled, i)
	return nil
}

// fillAll fills every unfilled chunk (before a classic publish, which
// hashes whole chunks). fd.mu held.
func (fd *fileData) fillAll() error {
	if len(fd.unfilled) == 0 {
		return nil
	}
	idx := make([]int, 0, len(fd.unfilled))
	for i := range fd.unfilled {
		idx = append(idx, i)
	}
	sort.Ints(idx)
	return fd.fill(idx)
}

// publishMerge publishes every write there is now, in merge publishes of
// bounded size, its own or those of others that are out. Writes after the start
// are not this publish's to wait for, but go along in a chunk that has older
// ones. errMergeOff: metad refused merge publishes, nothing done (the caller
// publishes the classic way). fd.mu held.
func (fd *fileData) publishMerge() syscall.Errno {
	start := fd.wseq
	for {
		var idx []int
		out := false // some of them are in a publish out (ours to wait for)
		for i := range fd.dirty {
			if fl := fd.inFlight(i); fl != nil {
				out = out || fl.first[i] <= start
			} else if fd.wlast[i].first <= start {
				idx = append(idx, i)
			}
		}
		if len(idx) == 0 {
			if !out {
				return 0
			}
			if errno := fd.mergeWait(); errno != 0 {
				return errno
			}
			continue
		}
		sort.Ints(idx)
		// no other writer of this file here: nothing waits on the lock,
		// so the chunks upload straight from the cache, one version
		hold := fd.writers <= 1 && fd.bgRun == 0
		if errno := fd.mergeOnce(idx, hold); errno != 0 {
			return errno
		}
		if !fd.mergeOK() {
			if errno := fd.waitOut(); errno != 0 {
				return errno
			}
			if fd.isDirty() {
				return fd.publishLocked()
			}
			return 0
		}
	}
}

// bgMerge: a background publisher of a file many writers fill (mergeKick).
func (fd *fileData) bgMerge() {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	defer func() { fd.bgRun-- }()
	var errno syscall.Errno
	for !fd.dropped && fd.mergeOK() && len(fd.dirty) >= mergeKick {
		if errno != 0 {
			fd.c.vlogf("background publish ino=%d: %v", fd.ino, errno)
			return
		}
		if len(fd.flights) >= mergeDepth {
			errno = fd.mergeWait()
			continue
		}
		cold := time.Now().Add(-mergeCold).UnixNano()
		var idx, all []int
		for i := range fd.dirty {
			if fd.inFlight(i) != nil {
				continue
			}
			all = append(all, i)
			if m, ok := fd.wlast[i]; !ok || m.t <= cold {
				idx = append(idx, i)
			}
		}
		if len(idx) < mergeKick/2 && len(all) >= 8*mergeKick {
			idx = all // far behind: everything goes
		}
		if len(idx) < mergeKick/2 {
			// too little to send yet: wait for a publish out, or a while
			if len(fd.flights) > 0 {
				errno = fd.mergeWait()
			} else {
				fd.mu.Unlock()
				time.Sleep(mergeCold / 4)
				fd.mu.Lock()
			}
			continue
		}
		sort.Ints(idx)
		errno = fd.mergeOnce(idx, false)
	}
}

// kickMerge starts a background publish when a file several writers of
// this mount fill holds mergeKick dirty chunks (a lone writer's file is
// published at its close, as before). fd.mu held.
func (fd *fileData) kickMerge() {
	if fd.bgRun >= mergeDepth || len(fd.flights) >= mergeDepth || fd.writers < 2 || len(fd.dirty) < mergeKick || !fd.mergeOK() {
		return
	}
	fd.bgRun++
	go fd.bgMerge()
}

// mergeOnce sends one merge publish of (a prefix of) the dirty chunks idx
// (ascending). Appended bytes that wait beside them (together.go) go along, and
// every dirty chunk with them. Unless hold, fd.mu is released while it is out
// (whole chunks upload from copies, at most mergeMaxChunks of them). fd.mu held.
func (fd *fileData) mergeOnce(idx []int, hold bool) syscall.Errno {
	for len(fd.flights) >= mergeDepth || (hold || len(fd.tail) > 0) && len(fd.flights) > 0 {
		if errno := fd.mergeWait(); errno != 0 {
			return errno
		}
	}
	tail := fd.tail
	switch {
	case len(tail) > 0 && fd.tailOK(fd.size):
		idx = slices.Sorted(maps.Keys(fd.dirty))
	case !fd.mergeOK():
		return 0 // something else is pending since the wait: the caller looks again
	default:
		tail = nil
	}
	defer track("c:merge_publish").done()
	t0 := time.Now()
	var ents []wire2.PatchEnt
	var data []byte
	snap := map[string][]byte{}
	pub := map[int][]span{}
	full := map[int]bool{}
	floor := fd.grown // the size to ask for: what we wrote ends there (the file may be cut at metad)
	f := fd.fh()
	nfull := 0
	var fresh []int
	for _, i := range idx {
		if !fd.dirty[i] || fd.inFlight(i) != nil {
			continue
		}
		off := int64(i) * cs
		l := min(cs, fd.size-off)
		if l <= 0 {
			delete(fd.dirty, i) // past the end (cannot be: no truncating rewrite here)
			continue
		}
		if (len(data) >= mergeMaxData || nfull >= mergeMaxChunks) && len(tail) == 0 {
			break
		}
		if !fd.holes[i] && l == cs && fd.spanFull(i) { // a short last chunk goes as a delta: the file may be longer at metad
			sha, ok := fd.wbTake(i)
			switch {
			case ok && int64(i+1)*cs <= fd.size: // stored by the write-behind
			case hold:
				fresh = append(fresh, i) // hashed and uploaded below
				sha = ""
			default:
				b := make([]byte, l)
				if _, err := f.ReadAt(b, off); err != nil && err != io.EOF {
					return syscall.EIO
				}
				sha = shaHexB(b)
				snap[sha] = b
				nfull++
			}
			ents = append(ents, wire2.PatchEnt{I: i, S: sha})
			full[i] = true
			floor = max(floor, off+l)
		} else {
			e := wire2.PatchEnt{I: i, M: true}
			if !fd.holes[i] { // a chunk only zero-filled keeps the other writers' bytes
				for _, s := range fd.spans[i] {
					a, b := s.a, min(s.b, l)
					if a >= b {
						continue
					}
					e.R = append(e.R, a, b)
					floor = max(floor, off+b)
					p := len(data)
					data = append(data, make([]byte, b-a)...)
					if _, err := f.ReadAt(data[p:], off+a); err != nil && err != io.EOF {
						return syscall.EIO
					}
				}
			}
			ents = append(ents, e)
		}
		pub[i] = fd.spans[i]
	}
	if len(ents) == 0 {
		return 0
	}
	if i := ents[len(ents)-1].I; int64(i)*cs >= floor { // zeros before a write that the next publish carries
		floor = int64(i)*cs + min(cs, fd.size-int64(i)*cs)
	}
	for i := range pub { // writes from here on start new ranges
		delete(fd.spans, i)
		delete(fd.pre, i)
	}
	mt := fd.mtime
	if mt == 0 {
		mt = time.Now().UnixNano()
	}
	if len(fresh) > 0 {
		shas := make([]string, nchunks(fd.size, cs))
		err := fd.hashChunks(shas, fresh, nil)
		if err == nil {
			err = fd.upload(shas, fresh)
		}
		if err != nil {
			for i, ss := range pub {
				fd.spans[i] = ss
			}
			return fd.upErr(err)
		}
		for k := range ents {
			if full[ents[k].I] && ents[k].S == "" {
				ents[k].S = shas[ents[k].I]
			}
		}
	}
	fl := &mflight{spans: pub, first: map[int]uint64{}, locked: fd.takeLocked(pub), full: full, grown: fd.grown, snap: snap, t0: t0,
		req: wire2.Req{Op: wire2.OPublish, Ino: fd.ino, Size: floor, Mtime: mt, Merge: true, Patch: ents, Data: append(data, tail...), Tail: int64(len(tail))}}
	fd.grown = 0 // asked for once: with the next publish as well it would undo a cut that comes between
	if fd.wlast == nil {
		fd.wlast = map[int]wmark{}
	}
	for i := range pub {
		fl.first[i] = fd.wlast[i].first
		delete(fd.wlast, i)
	}
	fd.flights = append(fd.flights, fl)
	return fd.mergeSend(fl, hold)
}

func (fd *fileData) upErr(err error) syscall.Errno {
	fd.c.logf("publish ino=%d upload: %v", fd.ino, err)
	if errors.Is(err, errNoSpace) {
		return syscall.ENOSPC
	}
	return syscall.EIO
}

// mergeSend sends fl, or asks for it again, and takes its answer. Unless hold,
// fd.mu is released while it is out. fd.mu held.
func (fd *fileData) mergeSend(fl *mflight, hold bool) syscall.Errno {
	c := fd.c
	fl.out = true
	if fl.req.ID == 0 {
		fl.req.ID, fl.req.First = c.k.nextID.Add(1), new(wire2.Sent)
	}
	fd.nameLock(&fl.req) // as it is now: the lock may be gone since the last try
	req, ask := fl.req, fl.tries > 0 && (fd.writers == 0 || fl.asked)
	if ask {
		req = onlyIfDone(req)
	}
	if !hold {
		fd.mu.Unlock()
	}
	var r *wire2.Resp
	var errno syscall.Errno
	sent, at := false, time.Time{}
	if len(fl.snap) > 0 {
		if err := c.uploadSnap(fl.snap, nil); err != nil {
			errno = fd.upErr(err)
		}
	}
	if errno == 0 {
		done, e := c.shared(c.parentOf(fd.ino), fd.ino)
		if errno = e; e == 0 {
			at = time.Now()
			r, errno = c.call(req)
			done()
			sent = true
		}
	}
	if !hold {
		fd.mu.Lock()
	}
	fl.out, fl.snap, fl.sent = false, nil, fl.sent || sent
	if fd.mergeCond != nil {
		fd.mergeCond.Broadcast()
	}
	if sent && !ask {
		fl.final = at.Add(c.cfg.ReqTimeout + lateCommit)
	}
	if errno != 0 && fl.req.Tail > 0 && r != nil && r.Resent && errno != syscall.ENOENT && !forgot(r) && at.Before(fl.final) {
		// Refused, or not done yet: an earlier copy may still be. Under another id
		// the appended bytes would be there twice then.
		if fl.asked = true; ask {
			errno = syscall.ETIMEDOUT
		}
		r = nil
	}
	if fl.sent && unsure(r, errno, fl.tries > 0) && !fd.gone && !fd.lost {
		c.logf("publish ino=%d (merge): no answer (%v); request %d is asked for again", fd.ino, errno, fl.req.ID)
		fl.tries, fl.errno = fl.tries+1, errno
		return errno
	}
	for k, f := range fd.flights {
		if f == fl {
			fd.flights = append(fd.flights[:k:k], fd.flights[k+1:]...)
			break
		}
	}
	if forgot(r) {
		return fd.forgotten(&fl.req, "a save", r)
	}
	if errno != 0 {
		for i, ss := range fl.spans { // still ours to publish: with what came since
			fd.unlockSpans(i, fd.spans[i], fl.locked)
			for _, s := range ss {
				fd.addSpan(i, s.a, s.b)
			}
			m := fd.wlast[i]
			m.first = fl.first[i]
			fd.wlast[i] = m
		}
		fd.grown = max(fd.grown, fl.grown)
		fd.locked = append(fd.locked, withBytes(fl.locked)...)
		if errno == syscall.ENOLCK && r != nil {
			fd.refused = &refusal{r.Inode, fl.req.HeldGen, r.Detail}
			return errno
		}
		if errno == syscall.EINVAL && fl.req.Tail > 0 && !c.noTails.Load() {
			c.noTails.Store(true)
			c.logf("publish ino=%d: metad refused a publish with appended bytes (%s): these go by themselves from now on", fd.ino, detail(r))
			return fd.publishLocked()
		}
		if errno == syscall.EINVAL && !c.noMerge.Load() {
			c.noMerge.Store(true)
			c.logf("publish ino=%d: metad refused a merge publish (%s): classic publishes from now on", fd.ino, detail(r))
			return fd.publishLocked()
		}
		if errno == syscall.ENOENT && r != nil {
			return fd.dropGone(r)
		}
		if errno == syscall.ESTALE && ask { // it was never done
			return 0
		}
		c.logf("publish ino=%d size=%d (merge): errno %d %s", fd.ino, fd.size, errno, detail(r))
		return errno
	}
	return fd.merged(fl, r)
}

// merged: metad did the merge publish fl, and answered r. fd.mu held.
func (fd *fileData) merged(fl *mflight, r *wire2.Resp) syscall.Errno {
	c, pub, full := fd.c, fl.spans, fl.full
	in := r.Inode
	// chunk 0 as this mount caches it now: whole (read here, not only our
	// ranges), for the one-chunk check below (c1Keep)
	whole0 := len(fd.present) > 0 && fd.present[0] && !fd.unfilled[0]
	names := map[int]string{}
	for _, e := range fl.req.Patch {
		if !e.M {
			names[e.I] = e.S
		}
	}
	for i := range pub {
		if fd.wlast[i].first == 0 { // not written since
			delete(fd.dirty, i)
			delete(fd.holes, i)
			delete(fd.unfilled, i)
			if i < len(fd.present) {
				fd.present[i] = full[i] // a delta chunk is the merged one now: fetched again on read
			}
			if full[i] {
				if fd.known == nil {
					fd.known = map[int]string{}
				}
				fd.known[i] = names[i] // the version names exactly these bytes
			}
		} else if !full[i] {
			fd.unfill(i) // written again meanwhile: only the new ranges are ours
		}
	}
	var tail []byte
	if fl.req.Tail > 0 { // they are where metad says, and ours no more
		tail, fd.tail = fd.tail, nil
		for i := int(r.Off / cs); int64(i)*cs < r.Off+fl.req.Tail; i++ {
			if i < len(fd.present) {
				fd.present[i] = false
			}
			delete(fd.known, i)
		}
	}
	c.stats.publishes.Add(1)
	c.stats.merges.Add(1)
	c.stats.publishLat.add(time.Since(fl.t0))
	if in.Ver < fd.ver { // our later publish was answered first: the file is past this version
		in = fd.last
	}
	// the version is ours plus whatever others published: its list is
	// fetched when something needs it (ensureShas keeps the chunks whose
	// names did not change against the list our cache holds)
	if fd.shasKnown {
		fd.oldShas, fd.oldLeaves, fd.others = fd.shas, fd.leaves, false
	}
	fd.shas, fd.leaves, fd.shasKnown = nil, nil, false
	// other writers' versions came in between: the merged chunks hold
	// their bytes too, which pages the kernel cached from our view do not.
	// Those pages are dropped (async: a reader may hold their locks while
	// it waits for fd.mu) and no open keeps them meanwhile (pageVer 0).
	mixed := in.Ver != fd.ver+1 || fl.tries > 0 // others may have saved since, too
	if mixed {
		fd.others = true
		c.notif.content(fd.ino)
	}
	fd.ver, fd.have, fd.nbase = in.Ver, true, in.NChunks
	lcp := *in
	fd.last = &lcp
	if !fd.placed() {
		if in.Size != fd.size {
			if err := fd.fhFor(in.Size).Truncate(in.Size); err != nil {
				return syscall.EIO
			}
			fd.size = in.Size
		}
		if len(tail) > 0 && r.Off+int64(len(tail)) <= fd.size {
			fd.fhFor(fd.size).WriteAt(tail, r.Off) // so that the piece may be the version's (c1Keep)
		}
		fd.nothingPlaced()
		defer func() {
			if err := fd.ensureShas(); err != nil { // as a classic publish knows its list
				c.vlogf("publish ino=%d: list: %v", fd.ino, err)
			}
		}()
	} else {
		size := fd.sizeOn(in.Size)
		if size != fd.size {
			if err := fd.fhFor(size).Truncate(size); err != nil {
				return syscall.EIO
			}
			fd.size = size
		}
		// The same goes for our other dirty chunks: their cached bytes outside
		// what we wrote are the old version's, so they are unfilled now (a read
		// lays our ranges over the new version's chunk). All of a chunk as the
		// file was may be a part of it now: others made the file longer.
		if mixed {
			for i := range fd.dirty {
				if !fd.spanFull(i) {
					fd.unfill(i)
				}
			}
		}
		// others cut the file, and what is unsaved here goes on behind its new
		// end: zeros are in between, not what the cache has there of before
		if mixed && size > in.Size {
			for i := int(in.Size / cs); int64(i)*cs < size; i++ {
				if fd.dirty[i] {
					continue // unfilled, see above
				}
				if fd.holes == nil {
					fd.holes = map[int]bool{}
				}
				fd.dirty[i], fd.holes[i] = true, true
				fd.unfill(i)
			}
		}
	}
	fd.growPresent()
	fd.c1Keep(in, whole0)
	// the stream reaching our commit (close-to-open) is waited for without
	// the file's lock: a lagging stream held every reader and writer here
	fd.mu.Unlock()
	settled := c.settle(r.Stamp)
	fd.mu.Lock()
	if !settled {
		c.applyLate(r.Stamp, func() { c.putInode(in) })
	}
	if kn := c.knode(fd.ino); kn != nil {
		if mixed {
			kn.pageVer.Store(0)
		} else {
			kn.pageVer.Store(in.Ver)
		}
	}
	return 0
}

// c1KeepMax: the largest one-chunk file whose cached bytes a merge publish
// checks against the chunk metad named (a sha256 over it, fd.mu held).
const c1KeepMax = 256 << 10

// c1Keep: a merge publish of a one-chunk file answered with the version's
// chunk name (Inode.C1): that is the version's whole list, so it is known
// without asking metad (getchunks), and if the bytes cached here hash to
// it they are the version's bytes: the chunk stays present instead of
// being fetched again on the next read. A cache that does not hash to it
// (another writer's bytes merged in, or ours not all there) is fetched as
// before. fd.mu held.
func (fd *fileData) c1Keep(in *wire2.Inode, whole0 bool) {
	if in.Ver != fd.ver || in.NChunks != 1 || in.C1 == "" || fd.size > cs || fd.size <= wire2.InlineMax {
		return
	}
	fd.shas, fd.leaves, fd.shasKnown = []string{in.C1}, nil, true
	fd.oldShas, fd.oldLeaves, fd.known = nil, nil, nil
	fd.c.stats.c1Known.Add(1)
	if !whole0 || fd.dirty[0] || fd.size > c1KeepMax || len(fd.present) == 0 || fd.present[0] {
		return
	}
	b := make([]byte, fd.size)
	if _, err := fd.fh().ReadAt(b, 0); err != nil && err != io.EOF {
		return
	}
	if shaHexB(b) == in.C1 {
		fd.present[0] = true
		fd.c.stats.c1Kept.Add(1)
	}
}
