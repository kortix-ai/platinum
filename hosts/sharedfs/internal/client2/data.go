package client2

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"io"
	mrand "math/rand"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/pagecache"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const cs = int64(wire2.ChunkSize)

// fileData is the local data cache of one inode: a sparse file
// <cache>/data/<ino> with a chunk presence bitmap for the cached ("base")
// version, plus local dirty chunks not yet published. The cache file inode is
// never replaced (remote versions mark changed chunks absent in place).
type fileData struct {
	c   *Client
	ino uint64

	mu         sync.Mutex
	f          cacheFile
	onDisk     bool              // the cache file exists at path (f may be closed: closeIdle)
	pre        map[int]*preChunk // chunks hashed+uploaded in the background (wbehind.go)
	have       bool
	ver        uint64
	size       int64 // logical local size
	nbase      int   // chunks of the base version (0 = inline/empty)
	baseInline bool
	shas       []string // base chunk shas (valid if shasKnown)
	shasKnown  bool
	others     bool     // !shasKnown: another mount has a part in the version, so a chunk kept from before may be old
	oldShas    []string // previous version's shas, to keep unchanged chunks present
	// leaves: the list-block leaf names of shas (clist; nil = not computed)
	// and of oldShas, so a new version costs only its changed leaves and a
	// publish sends only its changed chunks (patchStale: the last patch
	// found another writer's version: rebase onto staleIn and resend)
	leaves     []clist.Hash
	oldLeaves  []clist.Hash
	patchStale bool
	fullNext   bool // the next publish sends the whole list (rebase)
	mixed      bool // rebased since the last publish: kernel pages may be of the old version
	present    []bool
	dirty      map[int]bool
	// holes: dirty chunks this mount never wrote, only zero-filled because
	// a write landed past its EOF. Another mount's chunks there win a rebase.
	holes map[int]bool
	// spans: the byte ranges (in the chunk) this mount wrote of a dirty
	// chunk it did not write whole. A rebase onto another writer's
	// version of that chunk keeps its other bytes (rebase).
	spans map[int][]span
	// unfilled: dirty chunks whose cache holds only the ranges this mount
	// wrote (spans, and those of flights), not the rest of the chunk
	// (merge.go)
	unfilled map[int]bool
	// wseq counts writes and truncates; wlast: those of each dirty chunk that
	// no publish carries, so one out with fd.mu released can tell the chunks
	// written again meanwhile (merge.go)
	wseq  uint64
	wlast map[int]wmark
	// merge publishes out (fd.mu released), each with the ranges it
	// carries, taken out of spans (merge.go)
	flights   []*mflight
	mergeCond *sync.Cond
	bgRun     int // background merge publishers running (merge.go)
	// known: chunks the cache holds as these names (whole chunks a merge
	// publish sent), kept present when the list is next read (ensureShas)
	known map[int]string
	// grown: the size an unpublished truncate that only extended the file
	// set (no sizeDirty: it is not a rewrite). A rebase keeps at least it.
	grown     int64
	sizeDirty bool
	cut       int64 // with sizeDirty: the least size a truncate set since the last publish
	mtime     int64
	lastEnd   int64
	inflight  map[int]*chunkFetch // base chunk fetches out (readahead.go)
	streams   [raStreams]raStream
	raTick    uint64
	spec      map[int]uint8 // chunks landed by speculation, not read yet (kind)
	writers   int
	opens     int
	// pages: the kernel's cached pages of a small file open for writing,
	// as it read them (pagebase.go)
	pages map[int64][]byte
	// locked: which of the unpublished bytes were written under a lock, and
	// metad's answer that some of them must not be published (lockbytes.go)
	locked  []*lockedBytes
	refused *refusal
	// by: who has the file open and has changed it since it was all saved, or has
	// closed it since, in vain. late: something is unsaved, and the closes of all who
	// have a part in it have failed. undone: whose part in it was given up since, and
	// who was not told of that yet. told: what the last close said, and about what.
	// (lateclose.go)
	by     map[any]part
	late   bool
	undone map[any]bool
	told   struct {
		errno syscall.Errno
		at    time.Time
		wseq  uint64
		tail  int // appended bytes
		size  int64
	}
	gone bool // unlinked (last link) locally: publishes are no-ops
	// sharedNew: created here in shared mode (not an O_EXCL lock file:
	// createEntry) and not published since: metad holds the name with no
	// content, so its first publish commits before it returns (publish),
	// even when a lease granted meanwhile acknowledges it
	sharedNew bool
	// unheld: a publish of it went into a lease queue, which takes a held
	// create out of hold (lease.enqueue): a later close with nothing to
	// publish has no create to release (unholdCreate) and takes no lock
	unheld bool
	// created: made by a create on this mount (node.Create), so it starts
	// empty and its cache starts in memory (fh), as with "memfile"
	created bool
	// smallRead: the cache holds a small version adopted from metad (at
	// most InlineMax bytes), so it starts in memory too (fh) and may go at
	// a close (closeIdle)
	smallRead bool
	// streamed: written front to back by LibWriteFrom (the file API), and
	// not read here again: its cache file keeps no page cache (dropCached)
	streamed bool
	lost     bool // acknowledged ops on it were lost (loss.go): EIO until closed
	path     string
	// O_APPEND-only dirty data: published conditionally (BaseVer) and rebased
	// onto the newer version on ESTALE, so concurrent appenders never lose lines.
	// Other dirty data has its place in the file. The two are pending together
	// only where neither depends on the other, and the appended bytes are in tail
	// then, not in the cache file (together.go; turning: what does not go together
	// with a write to come is being published, all writers wait).
	appendOnly bool
	appendBuf  []byte
	tail       []byte
	turning    bool
	dropped    bool // removed from c.files with its cache file: never use, look it up again
	// an append publish whose response never came (timeout): it may have
	// committed. It is resent with the SAME request id before anything else,
	// so metad's idempotency record decides; unkLen = appendBuf bytes it held.
	// unkFinal: from then on it is not done any more.
	unk      *wire2.Req
	unkLen   int
	unkFinal time.Time
	// a save whose answer never came, of changes that have their place in the
	// file: asked for again in the same way (unsure.go)
	doubt *sentSave
	// O_APPEND rounds (metad assigns offsets, OAppend): one append request
	// per file in flight from this client; it runs with fd.mu released so
	// writers keep appending, and a close that arrives meanwhile joins the
	// next round (pubStarted/pubDone count rounds). appending: a request is
	// out; plain writes and truncates wait for it (their offsets would be
	// relative to bytes whose final place metad has not answered yet).
	pubCond    *sync.Cond
	pubRunning bool
	appending  bool
	pubStarted uint64
	pubDone    uint64
	pubErr     syscall.Errno
	pubStamp   string       // newest committed round's stamp and inode
	pubIn      *wire2.Inode // (closers wait for the stream to apply it)
	// staleIn: the current inode metad sent with an ESTALE answer (rebase
	// without a getattr)
	staleIn *wire2.Inode

	// blocks() of the last clean version (fd.mu)
	blocksVer, blocksVal uint64
	blocksSize           int64
	blocksN              int

	tmu    sync.Mutex
	target *wire2.Inode // newer version seen (events/getattr), adopted lazily
	last   *wire2.Inode // last attrs seen (fd.mu): served after the last unlink while open
}

func (c *Client) fileIf(ino uint64) *fileData {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.files[ino]
}

func (c *Client) file(ino uint64) (*fileData, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if fd := c.files[ino]; fd != nil {
		return fd, nil
	}
	// the cache file itself is created lazily (empty files never get one);
	// the name is unique so a replacement (after a loss) never shares it
	fd := &fileData{c: c, ino: ino, dirty: map[int]bool{}}
	fd.path = filepath.Join(c.dataDir, strconv.FormatUint(ino, 10)+"-"+strconv.FormatUint(fileSeq.Add(1), 10))
	c.files[ino] = fd
	return fd, nil
}

// dropFile removes the data cache of an inode nobody has open.
func (c *Client) dropFile(ino uint64) {
	// lock order is fd.mu, then c.mu (a publish under a lease holds fd.mu and
	// takes c.mu in leasedPublish): never wait for fd.mu while holding c.mu
	c.mu.Lock()
	fd := c.files[ino]
	c.mu.Unlock()
	if fd == nil {
		return
	}
	fd.mu.Lock()
	// the inode is gone: its unpublished data is moot once nobody has it open
	fd.gone = true
	if fd.opens == 0 && !fd.dropped {
		c.mu.Lock()
		if c.files[ino] == fd {
			delete(c.files, ino)
		}
		c.mu.Unlock()
		fd.dropped = true // a caller that got fd before this must take a fresh one (its cache file is gone)
		fd.dropCache()
	}
	fd.mu.Unlock()
}

// forget drops the data cache of an inode nobody has open and that holds
// nothing unpublished or in flight (the next use fetches it again). The
// file API calls it after a write is published: its writer stays open
// while requests keep coming, so without it the cache kept every byte
// written meanwhile (an 8 GB copy filled the store's disk).
func (c *Client) forget(ino uint64) {
	c.mu.Lock()
	fd := c.files[ino]
	c.mu.Unlock()
	if fd == nil {
		return
	}
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if fd.dropped || fd.opens > 0 || fd.writers > 0 || fd.isDirty() || len(fd.appendBuf) > 0 || fd.unk != nil ||
		fd.pubRunning || fd.appending || fd.lost || len(fd.pre) > 0 || len(fd.inflight) > 0 ||
		len(fd.flights) > 0 || fd.bgRun > 0 {
		return
	}
	c.mu.Lock()
	if c.files[ino] == fd {
		delete(c.files, ino)
	}
	c.mu.Unlock()
	fd.dropped = true // a caller that got fd before this must take a fresh one
	fd.dropCache()
}

// openPause (tests and the checker's demo builds only, 0 otherwise): a sleep
// between an open's prep and its fd lock, where a racing dropFile lands.
var openPause atomic.Int64

// SetApplyDelayForTest makes c's event applier sleep d before each event
// (a client whose stream lags its peers; checker harnesses only).
func (c *Client) SetApplyDelayForTest(d time.Duration) { c.testApplyDelay.Store(int64(d)) }

// SetOpenPauseForTest sets openPause.
func SetOpenPauseForTest(d time.Duration) { openPause.Store(int64(d)) }

// liveFD finishes taking ino's data cache for an open: prep (getattr /
// observe) runs on fd, then fd.mu is taken; if dropFile removed fd meanwhile
// (its cache file is gone and would read back empty), it starts over with a
// fresh one. It returns fd LOCKED and not dropped, so the caller counts
// itself open (opens++) in the same critical section dropFile checks.
func (c *Client) liveFD(ino uint64, fd *fileData, prep func(*fileData) syscall.Errno) (*fileData, syscall.Errno) {
	for try := 0; ; try++ {
		if errno := prep(fd); errno != 0 {
			return nil, errno
		}
		if p := openPause.Load(); p > 0 { // tests: widen the window an event can drop fd in
			time.Sleep(time.Duration(p))
		}
		fd.mu.Lock()
		if !fd.dropped {
			return fd, 0
		}
		fd.mu.Unlock()
		if try >= 10 {
			c.logf("open ino=%d: its data cache was dropped %d times (replaced or unlinked meanwhile)", ino, try+1)
			return nil, syscall.ENOENT
		}
		fd, _ = c.file(ino)
	}
}

func (fd *fileData) isDirty() bool { return fd.placed() || len(fd.tail) > 0 }

// addOpen and dropOpen count an open of the file (fd.mu held), and keep
// the mount's set of open files (lockScope).
func (fd *fileData) addOpen() {
	fd.opens++
	if fd.opens == 1 {
		fd.c.mu.Lock()
		fd.c.openFiles[fd] = struct{}{}
		fd.c.mu.Unlock()
	}
}

func (fd *fileData) dropOpen() {
	fd.opens--
	if fd.opens == 0 {
		fd.c.mu.Lock()
		delete(fd.c.openFiles, fd)
		fd.c.mu.Unlock()
	}
}

var fileSeq atomic.Uint64

// closeIdle closes the cache file of an inode nobody has open and that
// holds no unpublished data (it is reopened on the next use), so a mount
// that touches millions of files does not run out of descriptors.
func (fd *fileData) closeIdle() {
	fd.mu.Lock()
	if df, ok := fd.f.(*os.File); ok && fd.opens == 0 && !fd.isDirty() {
		df.Close() // an in-memory cache file holds no descriptor: it stays
		fd.f = nil
	}
	fd.dropSmallRead()
	fd.mu.Unlock()
}

// dropSmallRead forgets the in-memory copy of a small version read from
// metad once nobody has the file open and the process's memory-file budget
// is half used: a walk over many small files would otherwise pin it with
// files read once, and every later one would go to disk. The next open's
// check brings the bytes again (they ride along with the record). fd.mu
// held.
func (fd *fileData) dropSmallRead() {
	m, ok := fd.f.(*memFile)
	if !ok || !fd.smallRead || fd.created || memFileBytes.Load() < memFileBudget/2 {
		return
	}
	if fd.opens > 0 || fd.writers > 0 || fd.isDirty() || len(fd.appendBuf) > 0 || fd.unk != nil ||
		fd.pubRunning || fd.appending || fd.lost || len(fd.pre) > 0 || len(fd.inflight) > 0 {
		return
	}
	m.Close()
	fd.f, fd.smallRead = nil, false
	fd.have, fd.ver, fd.size, fd.nbase, fd.baseInline = false, 0, 0, 0, false
	fd.shas, fd.shasKnown, fd.oldShas = nil, false, nil
	fd.leaves, fd.oldLeaves = nil, nil
	fd.present, fd.spec = nil, nil
}

func (fd *fileData) isLost() bool {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	return fd.lost
}

// markLost: acknowledged ops on this inode will never be applied (loss.go).
// Its open handles fail with EIO; the cache file goes with the last close.
func (fd *fileData) markLost() {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	fd.markLostLocked()
}

func (fd *fileData) markLostLocked() {
	fd.lost = true
	fd.nothingUnsaved()
	fd.noDoubt()
	if fd.opens == 0 {
		fd.dropCache()
	}
}

// observe records a (possibly newer) inode version; cheap, never blocks on IO.
func (fd *fileData) observe(in *wire2.Inode) {
	if in == nil || in.Type != "f" {
		return
	}
	fd.tmu.Lock()
	if fd.target == nil || in.Ver >= fd.target.Ver {
		cp := *in
		fd.target = &cp
	}
	fd.tmu.Unlock()
}

// localAttr overlays local (unpublished) size/mtime, and this mount's own
// newer version over an older record: a lookup or getattr (a listing's
// READDIRPLUS on this mount) can read the record before a close's publish
// commits and then wait here on fd.mu until the publish is done; the file
// is clean by then, and the pre-publish record (size 0 for a new file) would
// reach the kernel, which drops its pages and answers reads with EOF.
func (fd *fileData) localAttr(in *wire2.Inode) {
	fd.mu.Lock()
	switch {
	case fd.have && fd.isDirty():
		in.Size = fd.length()
		if fd.mtime > 0 {
			in.Mtime = fd.mtime
			if fd.mtime > in.Ctime { // a write changes the ctime too
				in.Ctime = fd.mtime
			}
		}
	case fd.have && fd.last != nil && fd.last.Ver == fd.ver && in.Ver < fd.ver:
		l := fd.last
		in.Ver, in.Size, in.NChunks = l.Ver, l.Size, l.NChunks
		in.Mtime, in.Ctime = l.Mtime, l.Ctime
	}
	fd.mu.Unlock()
}

// foldMtime: a utimes of the modification time alone on a file this mount
// is writing (an open write handle, data not published yet) is kept here
// and committed by that publish (close, fsync), not by a setattr of its
// own: tar's write + futimens + close costs one commit, not two. It is
// also the only way the time sticks: the publish carries the file's
// mtime, which was the last write's clock, so a setattr committed before
// it was overwritten at close. Other mounts see the time when they see
// the data, at the close, as they see a write's mtime. Not taken (false,
// a setattr as before) while a publish is out with fd.mu released (its
// commit resets mtime), for O_APPEND data, and for a time <= 0 (a
// publish's 0 means "now"; localAttr shows only times > 0). fd.mu taken.
func (fd *fileData) foldMtime(mt int64) bool {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if mt <= 0 || fd.writers == 0 || !fd.have || !fd.isDirty() || fd.gone || fd.lost || fd.dropped ||
		fd.appendOnly || fd.unk != nil || fd.doubt != nil || fd.appending || fd.pubRunning || len(fd.flights) > 0 || fd.bgRun > 0 {
		return false
	}
	fd.mtime = mt
	return true
}

// reopenIdle opens the cache file closeIdle closed, before anything reads
// it. If the file is gone from the local disk (removed to free a full disk,
// a cleanup of the cache directory), what this mount knew of its bytes is
// forgotten and the version is adopted and fetched again: reopening the path
// would create an empty file the presence map still calls filled, and reads
// would answer zeros or EOF. closeIdle only closes a clean file, so nothing
// unpublished is lost. fd.mu held.
func (fd *fileData) reopenIdle() {
	if fd.f != nil || !fd.onDisk || fd.isDirty() {
		return
	}
	f, err := os.OpenFile(fd.path, os.O_RDWR, 0)
	if err == nil {
		fd.f = f
		return
	}
	if !errors.Is(err, os.ErrNotExist) {
		return // fh() reports it on use
	}
	fd.c.logf("cache file ino=%d: gone from the local disk; fetching again", fd.ino)
	fd.onDisk, fd.have, fd.ver = false, false, 0
	fd.size, fd.nbase, fd.baseInline = 0, 0, false
	fd.shas, fd.shasKnown, fd.oldShas = nil, false, nil
	fd.leaves, fd.oldLeaves = nil, nil
	fd.present, fd.pre, fd.spec = nil, nil, nil
}

// ensureCurrent adopts a newer observed version unless we hold dirty data
// (our publish will be the newer one: last publish wins). fd.mu held.
//
// Without a version here, appended bytes that are pending are laid behind the
// newest one. That may have those of an append whose answer is not here: one
// that is out is waited for (read), one without an answer is asked for again.
// If their close has failed they are late, and not laid on any other version either.
func (fd *fileData) ensureCurrent() error {
	if !fd.have && fd.appending {
		return syscall.EAGAIN
	}
	if !fd.have && fd.unk != nil {
		if errno := fd.resolveUnknown(); errno != 0 {
			return errno
		}
	}
	fd.reopenIdle()
	fd.tmu.Lock()
	t := fd.target
	fd.target = nil
	fd.tmu.Unlock()
	if t == nil && !fd.have {
		r, errno := fd.c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
		if errno != 0 {
			return errno
		}
		t = r.Inode
	}
	if t == nil || (fd.have && t.Ver <= fd.ver) {
		if fd.have && !fd.shasKnown && !fd.placed() {
			return fd.ensureShas()
		}
		return nil
	}
	if ask, out := fd.asks(); fd.late && fd.isDirty() && !ask && !out {
		fd.giveUp("another mount has saved it since")
	}
	if fd.have && fd.placed() {
		fd.c.vlogf("ino %d: remote ver %d while dirty on ver %d (local publish will win)", fd.ino, t.Ver, fd.ver)
		fd.observe(t) // unless ours was done before it, and we hear of that late
		return nil
	}
	if !fd.have && fd.appendOnly && len(fd.appendBuf) > 0 { // pending from a failed round (keepPending)
		return fd.rebaseAppendTo(t)
	}
	if err := fd.adopt(t); err != nil {
		return err
	}
	return fd.ensureShas()
}

// nothingUnsaved: the file is what the version is, or what was written is given
// up. All that says what is unsaved goes together: a part of it that stays, like
// an upload made ahead or a length asked for, gets into a later save. fd.mu held.
func (fd *fileData) nothingUnsaved() {
	fd.tail = nil
	fd.nothingPlaced()
}

// nothingPlaced is the same, but for the appended bytes that are not in the cache
// file (together.go).
func (fd *fileData) nothingPlaced() {
	fd.dirty, fd.holes, fd.spans = map[int]bool{}, nil, nil
	fd.unfilled, fd.wlast, fd.pre = nil, nil, nil
	fd.sizeDirty, fd.cut, fd.grown, fd.fullNext = false, 0, 0, false
	fd.appendOnly, fd.appendBuf = false, nil
	if fd.locked = nil; len(fd.tail) == 0 {
		fd.mtime = 0
	}
}

// adopt makes the file version in, with nothing unsaved in it. fd.mu held.
func (fd *fileData) adopt(in *wire2.Inode) error {
	fd.nothingPlaced()
	fd.known = nil
	if fd.f == nil && !fd.onDisk && in.Size > 0 && in.Size <= wire2.InlineMax {
		fd.smallRead = true // its bytes never touch the local disk (memfile.go)
	}
	if in.NChunks == 0 && in.Size == 0 && fd.f == nil {
		// empty: no cache file needed
		fd.size = 0
		fd.shas, fd.shasKnown, fd.oldShas, fd.nbase, fd.baseInline = nil, true, nil, 0, true
		fd.leaves, fd.oldLeaves = nil, nil
		fd.present = nil
	} else if in.NChunks == 0 {
		data := in.Inline
		if in.Size > 0 && int64(len(data)) != in.Size {
			r, errno := fd.c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
			if errno != 0 {
				return errno
			}
			in = r.Inode
			data = in.Inline
			if in.NChunks > 0 {
				return fd.adopt(in)
			}
		}
		if _, err := fd.fhFor(int64(len(data))).WriteAt(data, 0); err != nil {
			return err
		}
		if err := fd.fhFor(int64(len(data))).Truncate(int64(len(data))); err != nil {
			return err
		}
		fd.size = int64(len(data))
		fd.shas, fd.shasKnown, fd.oldShas, fd.nbase, fd.baseInline = nil, true, nil, 0, true
		fd.leaves, fd.oldLeaves = nil, nil
		n := nchunks(fd.size, cs)
		fd.present = make([]bool, n)
		for i := range fd.present {
			fd.present[i] = true
		}
	} else {
		if fd.have && fd.shasKnown && !fd.baseInline {
			fd.oldShas, fd.oldLeaves = fd.shas, fd.leaves
		} else {
			fd.oldShas, fd.oldLeaves = nil, nil
			fd.present = nil
		}
		fd.leaves = nil
		if err := fd.fhFor(in.Size).Truncate(in.Size); err != nil {
			return err
		}
		fd.size = in.Size
		fd.nbase = in.NChunks
		fd.shas, fd.shasKnown, fd.baseInline, fd.others = nil, false, false, true
		fd.growPresent()
		if in.NChunks == 1 && in.C1 != "" {
			// small one-chunk version: the inode names its chunk, and a
			// lookup/getattr/readdirplus reply may carry its bytes
			fd.shas, fd.shasKnown = []string{in.C1}, true
			if len(fd.oldShas) == 0 || fd.oldShas[0] != in.C1 {
				fd.present[0] = false
			}
			fd.oldShas, fd.oldLeaves = nil, nil
			if int64(len(in.Inline)) == in.Size && !fd.present[0] {
				if _, err := fd.fhFor(in.Size).WriteAt(in.Inline, 0); err == nil {
					fd.present[0] = true
				}
			}
		}
	}
	fd.ver = in.Ver
	fd.have = true
	fd.lastEnd = -1
	cp := *in
	fd.last = &cp
	return nil
}

func (fd *fileData) growPresent() {
	n := nchunks(fd.size, cs)
	if fd.nbase > n {
		n = fd.nbase
	}
	for len(fd.present) < n {
		fd.present = append(fd.present, false)
	}
}

func (fd *fileData) ensureShas() error {
	if fd.shasKnown {
		return nil
	}
	if fd.nbase == 0 {
		fd.shasKnown = true
		return nil
	}
	shas, leaves, err := fd.fetchList(&wire2.Inode{Ver: fd.ver, NChunks: fd.nbase}, fd.oldShas, fd.oldLeaves)
	if err != nil {
		return err
	}
	fd.shas, fd.leaves = shas, leaves
	fd.shasKnown = true
	fd.growPresent()
	for i := range fd.present {
		if !fd.dirty[i] && !fd.holds(i, fd.shas, fd.oldShas) {
			fd.present[i] = false
		}
	}
	fd.oldShas, fd.oldLeaves, fd.known = nil, nil, nil
	return nil
}

// holds: piece i in the cache, if it is there at all, is the one of the list shas.
// A piece that a save sent has the name it was sent as (known), whatever the list of
// the version before, old, says of it: another mount may have put that one back.
func (fd *fileData) holds(i int, shas, old []string) bool {
	if i >= len(shas) {
		return false
	}
	if sha, ok := fd.known[i]; ok {
		return shas[i] == sha
	}
	return i < len(old) && shas[i] == old[i]
}

// fetchList reads the chunk list of version in. Holding an older version's
// list and leaf names (old, oldLeaves), it asks for the new leaf names first
// and fetches only the leaves that changed.
func (fd *fileData) fetchList(in *wire2.Inode, old []string, oldLeaves []clist.Hash) ([]string, []clist.Hash, error) {
	n := in.NChunks
	shas := make([]string, n)
	get := func(from, to int) error {
		for from < to {
			r, errno := fd.c.call(wire2.Req{Op: wire2.OGetChunks, Ino: fd.ino, Ver: in.Ver, From: from, Limit: min(to-from, 4096)})
			if errno != 0 {
				return errno
			}
			if len(r.Chunks) == 0 {
				return fmt.Errorf("getchunks ino=%d ver=%d: short list %d/%d", fd.ino, in.Ver, from, n)
			}
			from += copy(shas[from:to], r.Chunks)
		}
		return nil
	}
	if n > clist.Fanout && oldLeaves != nil && len(old) > 0 {
		r, errno := fd.c.call(wire2.Req{Op: wire2.OGetChunks, Ino: fd.ino, Ver: in.Ver, Leaves: true})
		if errno != 0 {
			return nil, nil, errno
		}
		if nl := (n + clist.Fanout - 1) / clist.Fanout; len(r.Chunks) == nl {
			leaves := make([]clist.Hash, nl)
			for li, s := range r.Chunks {
				h, err := clist.Parse(s)
				if err != nil {
					return nil, nil, err
				}
				leaves[li] = h
				a, b := li*clist.Fanout, min((li+1)*clist.Fanout, n)
				if li < len(oldLeaves) && oldLeaves[li] == h && b <= len(old) {
					copy(shas[a:b], old[a:b]) // same leaf name: same entries
					fd.c.stats.leavesReused.Add(1)
					continue
				}
				if err := get(a, b); err != nil {
					return nil, nil, err
				}
				fd.c.stats.leavesFetched.Add(1)
			}
			return shas, leaves, nil
		}
	}
	if err := get(0, n); err != nil {
		return nil, nil, err
	}
	var leaves []clist.Hash
	if n > clist.Fanout { // so the next version costs only its changed leaves
		if hs, err := parseShas(shas); err == nil {
			leaves = clist.LeafNames(hs)
		}
	}
	return shas, leaves, nil
}

// baseLeaves: the leaf names of the base list (computed once per list).
func (fd *fileData) baseLeaves() []clist.Hash {
	if fd.leaves == nil && len(fd.shas) > 0 {
		if hs, err := parseShas(fd.shas); err == nil {
			fd.leaves = clist.LeafNames(hs)
		}
	}
	return fd.leaves
}

func parseShas(l []string) ([]clist.Hash, error) {
	hs := make([]clist.Hash, len(l))
	for i, s := range l {
		h, err := clist.Parse(s)
		if err != nil {
			return nil, err
		}
		hs[i] = h
	}
	return hs, nil
}

// fetch fills absent chunks of the base version (8-wide). fd.mu held.
func (fd *fileData) fetch(idx []int) error {
	if len(idx) == 0 {
		return nil
	}
	defer track("c:fetch").done()
	listed := !fd.shasKnown
	if err := fd.ensureShas(); err != nil {
		return err
	}
	f := fd.fhFor(fd.size)
	var wg sync.WaitGroup
	var emu sync.Mutex
	var first error
	sem := make(chan struct{}, 8)
	for _, i := range idx {
		if i >= len(fd.shas) || listed && i < len(fd.present) && fd.present[i] {
			continue // beyond the base version: hole (zeros), or the list says that it is the version's
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(i int) {
			defer func() { <-sem; wg.Done() }()
			b, err := fd.c.getChunkShared(fd.shas[i])
			if err == nil {
				off := int64(i) * cs
				if lim := fd.size - off; int64(len(b)) > lim {
					if lim < 0 {
						lim = 0
					}
					b = b[:lim]
				}
				_, err = f.WriteAt(b, off)
			}
			if err != nil {
				emu.Lock()
				if first == nil {
					first = err
				}
				emu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if first != nil {
		return first
	}
	for _, i := range idx {
		if i < len(fd.present) {
			fd.present[i] = true
		}
	}
	fd.c.stats.chunkFetch.Add(int64(len(idx)))
	return nil
}

// absent: piece i of the version is not in the cache, or may be one of an older
// version (others). One past the end of the file is not absent, it is zeros: a
// truncate may have cut it off, and a write that makes the file longer again
// must not bring its bytes back.
func (fd *fileData) absent(i int) bool {
	return i < len(fd.present) && !fd.dirty[i] && !fd.baseInline && int64(i)*cs < fd.size &&
		(!fd.present[i] || fd.others && !fd.shasKnown)
}

// read serves READ [off, off+len(dest)). fd.mu is released while it waits
// for its absent chunks (readahead.go); read-ahead never delays it.
func (fd *fileData) read(dest []byte, off int64) (int, error) {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	var end int64
	for try := 0; ; try++ {
		for !fd.have && fd.appending {
			fd.waitAppend()
		}
		if err := fd.ensureCurrent(); err != nil {
			return 0, err
		}
		if fd.have && !fd.isDirty() && off+int64(len(dest)) > fd.size {
			// A read past our size. This mount may have answered a newer
			// version's attributes already (the stream applied it to the
			// inode cache, and its observe here is a moment behind; a
			// lookup brought it): the kernel then reads up to that size,
			// and a short answer here would be filled with zeros as far
			// as the size it was told. Read as of that version.
			if in := fd.c.cachedInode(fd.ino); in != nil && in.Type == "f" && in.Ver > fd.ver {
				fd.observe(in)
				if err := fd.ensureCurrent(); err != nil {
					return 0, err
				}
			}
		}
		if off >= fd.size {
			return fd.readTail(dest, off, 0), nil
		}
		end = off + int64(len(dest))
		if end > fd.size {
			end = fd.size
		}
		i0, i1 := int(off/cs), int((end-1)/cs)
		if fd.have && !fd.shasKnown && !fd.baseInline {
			// a merge publish moved the version on: read as of it
			if err := fd.ensureShas(); err != nil {
				return 0, err
			}
		}
		var need, unfilled []int
		for i := i0; i <= i1; i++ {
			if fd.absent(i) {
				need = append(need, i)
			} else if fd.unfilled[i] {
				unfilled = append(unfilled, i)
			}
		}
		if err := fd.fill(unfilled); err != nil {
			return 0, err
		}
		if len(need) > 0 {
			if err := fd.ensureShas(); err != nil {
				return 0, err
			}
		}
		if try == 0 {
			if fd.c.rec != nil {
				fd.recordRead(i0, i1)
			}
			if !fd.baseInline && fd.shasKnown {
				fd.readahead(off, end)
			}
		}
		if len(need) == 0 {
			break
		}
		if try >= readRestarts {
			// the chunks keep changing under us: fetch them holding the lock
			if err := fd.fetch(need); err != nil {
				return 0, err
			}
			break
		}
		var wait []*chunkFetch
		for _, i := range need {
			if i >= len(fd.shas) {
				fd.present[i] = true // beyond the base version: hole (zeros)
				continue
			}
			wait = append(wait, fd.startFetch(i, kindDemand))
		}
		if len(wait) == 0 {
			break
		}
		fd.c.fs.waits.Add(1)
		fd.mu.Unlock()
		tr := track("c:fetch_wait")
		var first error
		for _, f := range wait {
			<-f.done
			if f.err != nil && first == nil {
				first = f.err
			}
		}
		tr.done()
		fd.mu.Lock()
		if first != nil {
			return 0, first
		}
	}
	for i := int(off / cs); i <= int((end-1)/cs); i++ {
		fd.noteUsed(i)
	}
	tr := track("c:cache_read")
	n, err := fd.fh().ReadAt(dest[:end-off], off)
	tr.done()
	if err == io.EOF {
		err = nil
	}
	fd.lastEnd = end
	if err == nil && int64(n) == fd.size-off {
		n = fd.readTail(dest, off, n)
	}
	return n, err
}

func (fd *fileData) write(data []byte, off int64) (int, error) {
	return fd.writeBy(nil, data, off)
}

// writeBy: a write through who, an open file (nil: not through one).
func (fd *fileData) writeBy(who any, data []byte, off int64) (int, error) {
	w := fd.c.writeLock(who)
	fd.mu.Lock()
	defer fd.mu.Unlock()
	for again := true; again; again = !fd.beside(false, false, off, int64(len(data))) {
		if errno := fd.ready(intent{who: who, lock: w, off: off, n: int64(len(data))}); errno != 0 {
			return 0, errno
		}
		if !fd.placed() || !fd.have {
			if err := fd.ensureCurrent(); err != nil {
				return 0, err
			}
		}
	}
	n, err := fd.writeLockedL(data, off, true, fd.lazyOK())
	if err == nil {
		fd.appendOnly, fd.appendBuf = false, nil
		fd.noteLocked(w, off, off+int64(n))
		fd.notePageWrite(off, data[:n])
		fd.kickMerge()
	}
	return n, err
}

// intent is what a program is about to do to a file.
type intent struct {
	who     any        // through which open file (fileData.by)
	appends bool       // an O_APPEND write, else one with a place of its own
	alone   bool       // that is a truncate
	empties bool       // to nothing
	lock    *writeLock // under which
	off, n  int64      // [off, off+n), of an append only n
}

// ready waits until the file may be changed. What is late is saved or given up first
// (lateclose.go). What is pending is published first if the two do not go together,
// one with a place and one without (beside), or with regard to locks (mixes). While
// that publish runs no writer adds to the file, else it might never end.
//
// Each wait lets other programs at the file, so everything is looked at again
// after it. When ready returns, fd.mu was held since the last look.
func (fd *fileData) ready(in intent) syscall.Errno {
	if fd.pubCond == nil {
		fd.pubCond = sync.NewCond(&fd.mu)
	}
	turn := false
	defer func() {
		if turn {
			fd.turning = false
			fd.pubCond.Broadcast()
		}
	}()
	for {
		var errno syscall.Errno
		switch {
		case fd.late && fd.by[in.who] == told && !in.empties: // it writes on
			fd.late, fd.by[in.who] = false, changed
		case fd.late:
			errno = fd.settleLate(in.empties)
		case fd.turning && !turn, fd.appending && !in.appends:
			fd.pubCond.Wait()
		case fd.unk != nil && !in.appends, fd.doubt != nil && (in.alone || !in.appends && fd.mixes(in.lock, false)):
			errno = fd.resolveUnknown()
		case fd.tailOut():
			errno = fd.mergeWait()
		case fd.isDirty() && (!fd.beside(in.appends, in.alone, in.off, in.n) || !in.appends && fd.mixes(in.lock, in.alone)):
			fd.turning, turn = true, true
			errno = fd.publishOne()
		case len(fd.flights) > 0 && (in.appends || in.alone):
			errno = fd.mergeWait()
		case fd.isDirty() && fd.appendOnly && !in.appends:
			errno = fd.lift()
		default:
			fd.changes(in.who)
			return 0
		}
		if errno != 0 {
			return errno
		}
	}
}

// appendWrite: an O_APPEND write lands at our EOF (the kernel's offset may
// be based on a stale i_size) and is remembered for rebasing.
func (fd *fileData) appendWrite(data []byte) (int, error) { return fd.appendBy(nil, data) }

func (fd *fileData) appendBy(who any, data []byte) (int, error) {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if errno := fd.ready(intent{who: who, appends: true, n: int64(len(data))}); errno != 0 {
		return 0, errno
	}
	if fd.placed() && !fd.appendOnly {
		return fd.addTail(data)
	}
	if len(fd.tail) > 0 {
		fd.layTail()
	}
	if !fd.isDirty() {
		// metad places the bytes (OAppend) and the round adopts its
		// version: no need to fetch a newer version first (each remote
		// append would otherwise cost this client a chunk fetch); the
		// local view until the round is our last version + our bytes,
		// as for any file with unpublished writes
		if !(fd.have && fd.c.serverAppend(fd.ino)) {
			if err := fd.ensureCurrent(); err != nil {
				return 0, err
			}
		}
		fd.appendOnly, fd.appendBuf = true, nil
	}
	// bytes metad will place are not laid over a fetched copy of the last
	// chunk (another mount's append changed it since our last round, so
	// every append would fetch up to a chunk): the chunk stays unfilled
	// (merge.go) until a read here needs it
	lazy := fd.appendOnly && fd.lazyOK() && fd.c.serverAppend(fd.ino) && !fd.c.noChunkAppend.Load() &&
		len(fd.appendBuf)+len(data) <= appendChunkMax
	n, err := fd.writeLockedL(data, fd.size, true, lazy)
	if fd.appendOnly && n > 0 {
		fd.appendBuf = append(fd.appendBuf, data[:n]...)
	}
	return n, err
}

func (fd *fileData) writeLocked(data []byte, off int64) (int, error) {
	return fd.writeLockedQ(data, off, true)
}

// writeLockedQ: counted = false re-applies bytes this mount already
// counted against the quota (an append rebased onto a newer version).
func (fd *fileData) writeLockedQ(data []byte, off int64, counted bool) (int, error) {
	return fd.writeLockedL(data, off, counted, false)
}

// writeLockedL: lazy = a partial write into an uncached chunk does not fetch
// the rest of it first; the chunk is unfilled (merge.go).
func (fd *fileData) writeLockedL(data []byte, off int64, counted, lazy bool) (int, error) {
	end := off + int64(len(data))
	if counted && end > maxFileSize && end > fd.size {
		return 0, syscall.EFBIG
	}
	if counted && end > fd.size {
		if err := fd.c.consume(end - fd.size); err != nil {
			return 0, err
		}
	}
	i0, i1 := int(off/cs), int((end-1)/cs)
	w0 := i0 // first chunk this write dirties (zero-filled ones past EOF too)
	if off > fd.size {
		w0 = min(i0, int(fd.size/cs))
	}
	for i := w0; i <= i1; i++ {
		if !fd.dirty[i] {
			delete(fd.unfilled, i) // left from before its last publish
		}
	}
	var need, later []int
	// partially overwritten chunks keep the rest of their old bytes: a
	// chunk is partial if the write leaves any of its bytes before off or
	// between end and EOF (a write at a chunk's start that ends inside it
	// is partial too). Lazy: they are not fetched now (unfilled).
	partial := func(i int) bool {
		return off > int64(i)*cs || end < min(int64(i+1)*cs, fd.size)
	}
	add := func(i int) {
		if lazy {
			later = append(later, i)
		} else {
			need = append(need, i)
		}
	}
	if fd.absent(i0) && partial(i0) {
		add(i0)
	}
	if i1 != i0 && fd.absent(i1) && partial(i1) {
		add(i1)
	}
	if off > fd.size && fd.size%cs != 0 {
		if e := int(fd.size / cs); fd.absent(e) && e != i0 {
			need = append(need, e)
		}
	}
	if err := fd.fetch(need); err != nil {
		return 0, err
	}
	tw := track("c:cache_write")
	n, err := fd.fhFor(end).WriteAt(data, off)
	tw.done()
	if err != nil {
		return n, err
	}
	if off > fd.size {
		for i := int(fd.size / cs); i < i0; i++ {
			if !fd.dirty[i] && int64(i)*cs >= fd.size {
				if fd.holes == nil {
					fd.holes = map[int]bool{}
				}
				fd.holes[i] = true
			}
			fd.dirty[i] = true
		}
	}
	for i := i0; i <= i1; i++ {
		fd.dirty[i] = true
		delete(fd.holes, i)
		fd.addSpan(i, max(off, int64(i)*cs)-int64(i)*cs, min(end, int64(i+1)*cs)-int64(i)*cs)
	}
	if end > fd.size {
		fd.size = end
	}
	for _, i := range later {
		fd.unfill(i)
	}
	for i := i0; i <= i1; i++ {
		if fd.unfilled[i] && fd.spanFull(i) {
			delete(fd.unfilled, i)
		}
	}
	fd.noteWrite(w0, i1)
	fd.growPresent()
	fd.mtime = time.Now().UnixNano()
	fd.wbAfterWrite(i0, i1, end)
	return n, nil
}

// maxFileSize is the largest size a write or truncate of this mount makes
// a file (EFBIG past it, as a local file system answers past its own).
// Growing a file marks every chunk between the old and the new end, one
// map entry each, before anything is written: without a ceiling a single
// ftruncate(2) to exabytes (free on a volume whose quota is not set yet,
// or while metad cannot be asked) took this process's memory, and every
// guest of the host shares it. The volume's quota is the bound that
// matters day to day; this one only keeps one call from being unbounded.
const maxFileSize = 1 << 40

func (fd *fileData) truncate(n int64) error { return fd.truncateBy(nil, n) }

// truncateBy: a truncate through who, as writeBy.
func (fd *fileData) truncateBy(who any, n int64) error {
	if n < 0 {
		return syscall.EINVAL // a size past 2^63 (SETATTR carries a uint64)
	}
	if n > maxFileSize {
		fd.mu.Lock()
		grows := n > fd.length()
		fd.mu.Unlock()
		if grows {
			return syscall.EFBIG
		}
	}
	w := fd.c.writeLock(who)
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if errno := fd.ready(intent{who: who, alone: true, empties: n == 0, lock: w}); errno != 0 {
		return errno
	}
	if !fd.isDirty() || !fd.have {
		if err := fd.ensureCurrent(); err != nil {
			return err
		}
	}
	if n == fd.size {
		return nil
	}
	if err := fd.truncateLocked(n); err != nil {
		return err
	}
	fd.appendOnly, fd.appendBuf = false, nil
	fd.noteLockedSize(w, n)
	return nil
}

// truncateLocked sets the local size to n. fd.mu held.
func (fd *fileData) truncateLocked(n int64) error {
	if n == fd.size {
		return nil
	}
	if n > fd.size {
		if err := fd.c.consume(n - fd.size); err != nil {
			return err
		}
	}
	if n < fd.size && n%cs != 0 {
		// a cut chunk keeps its bytes before n: those of the base too
		if err := fd.fill([]int{int(n / cs)}); err != nil {
			return err
		}
	}
	if n < fd.size {
		fd.noteWrite(int(n/cs), int((fd.size-1)/cs))
	} else {
		fd.noteWrite(int(fd.size/cs), int((n-1)/cs))
	}
	var need []int
	if n < fd.size && n%cs != 0 && fd.absent(int(n/cs)) {
		need = append(need, int(n/cs))
	}
	if n > fd.size && fd.size%cs != 0 && fd.absent(int(fd.size/cs)) {
		need = append(need, int(fd.size/cs))
	}
	if err := fd.fetch(need); err != nil {
		return err
	}
	if err := fd.fhFor(n).Truncate(n); err != nil {
		return err
	}
	fd.notePageTruncate(n)
	if n > fd.size && !fd.sizeDirty {
		// only extends: zeros past our EOF, like a write past it. The
		// chunks it zero-fills are holes (another mount's chunks there win
		// a rebase) and n is a floor on the size, not a rewrite.
		for i := int(fd.size / cs); int64(i)*cs < n; i++ {
			if !fd.dirty[i] {
				if fd.holes == nil {
					fd.holes = map[int]bool{}
				}
				fd.holes[i] = true
			}
			fd.dirty[i] = true
		}
		fd.size, fd.grown = n, n
		fd.growPresent()
		fd.mtime = time.Now().UnixNano()
		return nil
	}
	if n < fd.size {
		for i := range fd.dirty {
			if int64(i)*cs >= n {
				delete(fd.dirty, i)
				delete(fd.holes, i)
				delete(fd.spans, i)
				delete(fd.unfilled, i)
			}
		}
		if n%cs != 0 {
			fd.dirty[int(n/cs)] = true
		}
	} else {
		for i := int(fd.size / cs); int64(i)*cs < n; i++ {
			fd.dirty[i] = true
		}
	}
	for i := range fd.pre {
		if int64(i+1)*cs > n {
			delete(fd.pre, i)
		}
	}
	if fd.size = n; !fd.sizeDirty || n < fd.cut {
		fd.cut = n
	}
	fd.sizeDirty, fd.grown = true, 0
	fd.growPresent()
	fd.mtime = time.Now().UnixNano()
	return nil
}

func shaHexB(b []byte) string {
	defer track("c:sha").done()
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// waitAppend: wait until no append request of this file is out. fd.mu held.
func (fd *fileData) waitAppend() {
	for fd.appending {
		fd.pubCond.Wait()
	}
}

// waitOut waits until nothing of the file is out, no merge publish and no append
// request: what is pending then is in none of them. fd.mu held.
func (fd *fileData) waitOut() syscall.Errno {
	for len(fd.flights) > 0 || fd.appending {
		if errno := fd.waitMerge(); errno != 0 {
			return errno
		}
		fd.waitAppend()
	}
	return 0
}

// publish uploads dirty chunks and commits a new version (last publish wins).
//
// The first content of a file created in shared mode (sharedNew) is
// committed before publish returns, also when a lease granted while the
// file was open queues it: the name is already visible to every mount with
// no content, and an acknowledged close must not leave it so (a reader
// that opens it after the close would read it empty until the batch
// commits). Files created under the lease need no wait: their create
// commits together with this publish (atomic create, lease.go).
func (fd *fileData) publish() syscall.Errno { return fd.publishFor(nil, nil) }

// publishFor: publish for who (nil: not for an open file). said hears what it says,
// with fd.mu held since.
func (fd *fileData) publishFor(who any, said func(syscall.Errno)) syscall.Errno {
	fd.mu.Lock()
	ver := fd.ver
	errno := fd.publishOne()
	if errno == syscall.ESTALE && who != nil && !fd.unsaved() {
		errno = 0 // what was late is given up, which is not for everybody to hear
	}
	if fd.undone[who] {
		delete(fd.undone, who)
		if errno == 0 {
			errno = syscall.ESTALE
		}
	}
	first := errno == 0 && fd.sharedNew && fd.ver != ver
	if first {
		fd.sharedNew = false
	}
	if said != nil {
		said(errno)
	}
	fd.mu.Unlock()
	if first {
		return fd.c.flushFor(fd.ino) // no lease: the publish was shared, committed already
	}
	return errno
}

func (fd *fileData) publishOne() syscall.Errno {
	if len(fd.tail) > 0 && !fd.placed() {
		fd.layTail()
	}
	if fd.appendOnly || fd.pubRunning {
		if fd.c.serverAppend(fd.ino) {
			return fd.appendRounds()
		}
		fd.waitAppend()
	}
	return fd.publishLocked()
}

// serverAppend: O_APPEND data of ino goes to metad as OAppend (shared
// mode); under a lease it rides the lease's batches as a publish instead.
func (c *Client) serverAppend(ino uint64) bool {
	return !c.cfg.AppendPublish && !c.noAppendOp.Load() && c.leaseFor(c.parentOf(ino)) == nil
}

// appendRounds: close/fsync of a file with O_APPEND data. Returns 0 once a
// round that started after the caller's writes has committed (close-to-
// durable as before). A round already in flight may have taken its snapshot
// before them, so the caller joins the one after it; whoever finds no round
// running leads it. fd.mu held.
func (fd *fileData) appendRounds() syscall.Errno {
	if fd.pubCond == nil {
		fd.pubCond = sync.NewCond(&fd.mu)
	}
	target := fd.pubStarted + 1
	for fd.pubDone < target {
		if fd.pubRunning {
			fd.pubCond.Wait()
			continue
		}
		fd.pubRunning = true
		fd.pubStarted++
		r := fd.pubStarted
		errno := fd.appendRoundUntil(fd.c.deadline())
		fd.pubRunning = false
		fd.pubDone, fd.pubErr = r, errno
		fd.pubCond.Broadcast()
		if r >= target {
			return fd.settleRound(errno)
		}
	}
	return fd.settleRound(fd.pubErr)
}

// appendRoundUntil runs the file's append round until it gets an answer
// that is not a transient failure, or the deadline passes. A round that
// failed transiently (the server unreachable or restarting, a chunk upload
// refused, a shed, an outcome unknown) keeps its bytes pending and a later
// round sends them, so to its callers the outcome is unknown, never EIO:
// inside the deadline the round simply runs again (an append whose outcome
// was unknown goes out again under its own request id first, in
// resolveUnknown), and past it the answer is ETIMEDOUT. fd.mu held
// (released between tries).
func (fd *fileData) appendRoundUntil(deadline time.Time) syscall.Errno {
	for try := 0; ; try++ {
		errno := fd.appendRound()
		if errno == 0 || !transientAppend(errno) || !fd.appendPending() {
			return errno
		}
		wait := time.Duration(min(50*(try+1), 500)) * time.Millisecond
		if time.Until(deadline) < wait {
			fd.c.logf("append ino=%d: %v until the deadline, bytes still pending: outcome unknown", fd.ino, errno)
			return syscall.ETIMEDOUT
		}
		fd.mu.Unlock()
		time.Sleep(wait)
		fd.mu.Lock()
	}
}

// transientAppend: a failed append round that a later round may still
// commit (its bytes stay pending).
func transientAppend(e syscall.Errno) bool {
	switch e {
	case syscall.EIO, syscall.ETIMEDOUT, syscall.EBUSY, syscall.EAGAIN, syscall.ESTALE:
		return true
	}
	return false
}

// appendPending: append bytes not yet known committed (a later round sends
// them, or resends the unknown one). fd.mu held.
func (fd *fileData) appendPending() bool {
	return !fd.lost && !fd.gone && (fd.unk != nil || fd.isDirty())
}

// settleRound: a caller's round committed; as every publish, it returns
// once this client's stream has applied the commit (caches then reflect it
// in order), but it waits without fd.mu, so the file's next round is not
// held up by stream lag. fd.mu held.
func (fd *fileData) settleRound(errno syscall.Errno) syscall.Errno {
	st, in := fd.pubStamp, fd.pubIn
	if errno != 0 || st == "" {
		return errno
	}
	fd.mu.Unlock()
	if !fd.c.settle(st) {
		fd.c.putInode(in)
	}
	fd.mu.Lock()
	return 0
}

// appendChunkMax: the most O_APPEND bytes one round hands metad to place
// (metad's own limit for a file with chunks); more are published by this
// client, rebased on the current version.
const appendChunkMax = 64 << 10

// appendRound sends everything appended so far as one OAppend. fd.mu held
// (released while the request is out).
func (fd *fileData) appendRound() syscall.Errno {
	c := fd.c
	if errno := fd.resolveUnknown(); errno != 0 {
		return errno
	}
	if !fd.isDirty() || fd.lost || fd.gone {
		return fd.publishOnce() // nothing to send, or the old bookkeeping (lost/gone)
	}
	if fd.late || !fd.appendOnly || len(fd.appendBuf) == 0 || len(fd.appendBuf) > appendChunkMax ||
		(fd.have && fd.size > wire2.InlineMax && c.noChunkAppend.Load()) {
		// late by now, or not appendable at metad (too much at once, or a
		// metad that appends only to inline files): publish it
		return fd.publishLocked()
	}
	t0 := time.Now()
	buf := append([]byte(nil), fd.appendBuf...)
	alen := len(buf)
	mt := fd.mtime
	req := wire2.Req{Op: wire2.OAppend, Ino: fd.ino, Size: int64(alen), Mtime: mt, Data: buf}
	req.ID, req.First = c.k.nextID.Add(1), new(wire2.Sent)
	fd.appending = true
	fd.mu.Unlock()
	var r *wire2.Resp
	var errno syscall.Errno
	done, e := c.shared(c.parentOf(fd.ino), fd.ino)
	at := time.Now()
	if e == 0 {
		r, errno = c.call(req)
		done()
	}
	fd.mu.Lock()
	fd.appending = false
	fd.pubCond.Broadcast()
	c.stats.appendRounds.Add(1)
	switch {
	case e != 0:
		return e
	case forgot(r):
		return fd.forgotten(&req, fmt.Sprintf("%d appended bytes", alen), r)
	case unsure(r, errno, false), errno == syscall.EBUSY:
		// No answer, or one that leaves open what an earlier copy of it
		// did: it may have committed. An append has no base version, so a
		// fresh id could apply it twice. Resent with the same id before
		// anything else (resolveUnknown); metad's record decides.
		cp := req
		fd.unk, fd.unkLen, fd.unkFinal = &cp, alen, c.final(at)
		c.logf("append ino=%d: outcome unknown (%v, %s); will resend request %d", fd.ino, errno, detail(r), req.ID)
		return errno
	case errno == syscall.EFBIG:
		// metad cannot append to it (it would pass the inline limit, or
		// it has chunks): nothing was done; publish the bytes ourselves
		c.stats.appendFallback.Add(1)
		if r != nil && (strings.Contains(r.Detail, "past the inline limit") || strings.Contains(r.Detail, "not appendable at metad")) {
			c.noChunkAppend.Store(true) // a metad from before chunked appends
		}
		if err := fd.rebaseAppend(r); err != nil {
			c.logf("append ino=%d: rebase: %v", fd.ino, err)
			return syscall.EIO
		}
		return fd.publishLocked()
	case errno == syscall.EINVAL && r != nil && strings.Contains(r.Detail, "unknown op"):
		// a metad from before OAppend: publish as it expects, from now on
		c.noAppendOp.Store(true)
		c.logf("metad does not know %s: O_APPEND data is published by conditional publish", wire2.OAppend)
		return fd.publishLocked()
	case errno != 0:
		return errno // not applied: the bytes stay pending
	}
	fd.appended(r, alen)
	c.stats.publishes.Add(1)
	c.stats.publishLat.add(time.Since(t0))
	return 0
}

// appended: an OAppend that covered the first alen pending bytes committed
// (r: its answer). The file is now metad's version (others' appends may sit
// before and after ours); bytes appended since stay pending at its end.
// fd.mu held.
func (fd *fileData) appended(r *wire2.Resp, alen int) {
	c := fd.c
	rest := append([]byte(nil), fd.appendBuf[min(alen, len(fd.appendBuf)):]...)
	// our ranges were placed by metad, maybe elsewhere: none is ours now
	if err := fd.adopt(r.Inode); err != nil {
		// committed: the round's callers get 0. The local copy is not
		// metad's version; bytes appended since stay pending, and the next
		// round sends just them (OAppend: metad places them; a fallback
		// publish rebases on the current version first)
		c.logf("append ino=%d: committed; adopting the new version: %v", fd.ino, err)
		fd.have = false
		fd.keepPending(rest)
		return
	}
	if err := fd.ensureShas(); err != nil {
		fd.have = false
	}
	fd.layPending(rest, fd.lazyOK() && len(rest) <= appendChunkMax)
	if r.Stamp > fd.pubStamp {
		fd.pubStamp, fd.pubIn = r.Stamp, r.Inode // settled by the closers (settleRound)
	}
	if kn := c.knode(fd.ino); kn != nil {
		kn.pageVer.Store(r.Inode.Ver)
	}
}

// layPending lays rest, the bytes appended since a round that committed, at
// the end of the version just adopted. If it cannot, the round is committed
// all the same, and rest stays pending. fd.mu held.
func (fd *fileData) layPending(rest []byte, lazy bool) {
	if len(rest) == 0 {
		return
	}
	if _, err := fd.writeLockedL(rest, fd.size, false, lazy); err != nil {
		fd.c.logf("append ino=%d: committed; %d bytes appended since stay pending: %v", fd.ino, len(rest), err)
		fd.have = false
		fd.keepPending(rest)
		return
	}
	fd.appendOnly, fd.appendBuf = true, rest
}

// keepPending: rest is all that is pending, and the local copy is not the
// version it goes behind (the caller clears fd.have): that one could not be
// adopted, or rest not laid on it. The next round sends rest by OAppend, and
// whoever needs the file before (ensureCurrent) lays it on the current
// version first. fd.mu held.
func (fd *fileData) keepPending(rest []byte) {
	fd.nothingUnsaved()
	if len(rest) > 0 {
		fd.appendOnly, fd.appendBuf = true, rest
		fd.sizeDirty, fd.cut = true, 0
		fd.mtime = time.Now().UnixNano()
	}
}

// publishLocked: publish with fd.mu held.
func (fd *fileData) publishLocked() syscall.Errno {
	if errno := fd.waitOut(); errno != 0 {
		return errno
	}
	if errno := fd.resolveUnknown(); errno != 0 {
		return errno
	}
	if fd.late {
		return fd.publishLate()
	}
	if len(fd.tail) > 0 {
		return fd.publishTail()
	}
	return fd.publishPlaced()
}

// publishPlaced publishes what is unsaved in the cache file: conditional publish +
// rebase for O_APPEND data, last publish wins otherwise. Nothing is out. fd.mu held.
func (fd *fileData) publishPlaced() syscall.Errno {
	if fd.placed() && fd.mergeOK() {
		errno := fd.publishMerge()
		if errno == syscall.ENOLCK && fd.refused != nil {
			if errno = fd.dropLocked(); errno == 0 {
				return fd.publishLocked()
			}
		}
		return errno
	}
	if fd.appendOnly && !fd.have { // the cache holds no version to publish them on (keepPending)
		if err := fd.ensureCurrent(); err != nil {
			fd.c.logf("publish ino=%d: rebase: %v", fd.ino, err)
			return syscall.EIO
		}
	}
	for try := 0; ; try++ {
		// the classic publish hashes whole chunks: complete the unfilled ones
		if err := fd.fillAll(); err != nil {
			fd.c.logf("publish ino=%d: fill: %v", fd.ino, err)
			// the version they lie on may be gone by now, its chunks with it:
			// a newer one does as well
			if !fd.appendOnly && !fd.replaces() && try < 100 {
				r, errno := fd.c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
				if errno == 0 && r.Inode.Ver > fd.ver && fd.rebase(r.Inode) == nil {
					continue
				}
			}
			return syscall.EIO
		}
		errno := fd.publishOnce()
		if errno == syscall.ENOLCK && fd.refused != nil {
			if errno := fd.dropLocked(); errno != 0 {
				return errno
			}
			continue
		}
		if errno == syscall.ESTALE && fd.patchStale && try < 100 {
			fd.patchStale = false
			in := fd.staleIn
			fd.staleIn = nil
			if err := fd.rebase(in); err != nil {
				fd.c.logf("publish ino=%d: rebase: %v", fd.ino, err)
				return syscall.EIO
			}
			continue
		}
		fd.patchStale = false
		if errno != syscall.ESTALE || !fd.appendOnly || try >= 1000 {
			if errno == syscall.ESTALE {
				fd.c.logf("publish ino=%d: append rebase gave up after %d tries", fd.ino, try)
			}
			return errno
		}
		in := fd.staleIn
		fd.staleIn = nil
		if try >= 3 { // contended: back off with jitter so the appenders interleave
			d := time.Duration(mrand.Int63n(int64(time.Millisecond) * int64(min(try, 20))))
			fd.mu.Unlock()
			time.Sleep(d)
			fd.mu.Lock()
			if !fd.appendOnly || fd.appending || fd.unk != nil || in != nil && in.Ver <= fd.ver {
				return fd.publishLocked() // another program's save here went on meanwhile
			}
		}
		if err := fd.rebaseAppendTo(in); err != nil {
			fd.c.logf("publish ino=%d: rebase: %v", fd.ino, err)
			return syscall.EIO
		}
	}
}

// patchReq turns req (full list shas) into a patch on the base list: the
// chunks that differ from it, against its root. Returns the new list's leaf
// names (from the base's, recomputing only changed leaves).
func (fd *fileData) patchReq(req *wire2.Req, shas []string) []clist.Hash {
	bl := fd.baseLeaves()
	if bl == nil {
		return nil
	}
	n, F := len(shas), clist.Fanout
	var patch []wire2.PatchEnt
	changed := map[int]bool{}
	for i := 0; i < n; i++ {
		if i >= len(fd.shas) || shas[i] != fd.shas[i] {
			patch = append(patch, wire2.PatchEnt{I: i, S: shas[i]})
			changed[i/F] = true
		}
	}
	nl := (n + F - 1) / F
	leaves := make([]clist.Hash, nl)
	for li := range leaves {
		if !changed[li] && li < len(bl) && li < len(fd.shas)/F && li < n/F {
			leaves[li] = bl[li]
			continue
		}
		hs, err := parseShas(shas[li*F : min((li+1)*F, n)])
		if err != nil {
			return nil
		}
		leaves[li] = clist.LeafOf(hs, 0)
	}
	req.BaseRoot = clist.RootOfLeaves(bl).String()
	req.Patch, req.Chunks = patch, nil
	return leaves
}

// rebase: another writer published (in, nil: ask) since the version our
// unpublished bytes lie on. They are laid on its version, for the next try to
// publish. fd.mu held.
//
// What can fail for a reason outside comes first and changes nothing: asking
// for the version and its list. Then the file moves over in one step. No byte
// of the other writer is copied for that: a chunk we wrote only in part
// becomes unfilled (merge.go), and a read or the next try (fillAll) lays our
// ranges over the version's chunk. If that chunk cannot be fetched then, the
// file is on the new version all the same and ours are still pending.
func (fd *fileData) rebase(in *wire2.Inode) error {
	if fd.replaces() { // nothing of the other version stays
		fd.fullNext = true
		return nil
	}
	if in == nil || in.NChunks == 0 && int64(len(in.Inline)) != in.Size {
		r, errno := fd.c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
		if errno != 0 {
			return errno
		}
		in = r.Inode
	}
	old, oldLeaves := fd.oldShas, fd.oldLeaves
	if fd.shasKnown {
		old, oldLeaves = fd.shas, fd.leaves
	}
	var shas []string
	var leaves []clist.Hash
	if in.NChunks == 1 && in.C1 != "" {
		shas = []string{in.C1}
	} else if in.NChunks > 0 {
		var err error
		if shas, leaves, err = fd.fetchList(in, old, oldLeaves); err != nil {
			return err
		}
	}

	// from here on only the local disk can fail
	size := fd.size
	if fd.sizeDirty { // what we cut off is ours: zeros, or what we wrote there since
		for i := int(fd.cut / cs); int64(i)*cs < size; i++ {
			fd.dirty[i] = true
			delete(fd.holes, i)
			fd.addSpan(i, max(fd.cut-int64(i)*cs, 0), cs)
		}
	} else {
		size = fd.sizeOn(in.Size)
	}
	if err := fd.fhFor(size).Truncate(size); err != nil {
		return fd.rebaseLost(err)
	}
	theirs := nchunks(in.Size, cs) // the chunks to take as they are
	if size > in.Size && in.Size%cs != 0 {
		theirs-- // their last one goes on with zeros
	}
	if fd.holes == nil {
		fd.holes = map[int]bool{}
	}
	fd.size = size
	fd.growPresent()
	for i := range fd.present {
		switch {
		case int64(i)*cs < size && fd.dirty[i] && !fd.holes[i]:
			if !fd.spanFull(i) && !(fd.shasKnown && fd.holds(i, shas, old)) {
				fd.unfill(i)
			}
			continue
		case i < theirs || int64(i)*cs >= size:
			fd.present[i] = fd.present[i] && fd.holds(i, shas, old)
			delete(fd.dirty, i)
			delete(fd.holes, i)
			delete(fd.unfilled, i)
		default:
			fd.dirty[i], fd.holes[i] = true, true
			fd.unfill(i)
		}
		delete(fd.spans, i)
		delete(fd.pre, i)
	}
	fd.nbase, fd.ver, fd.baseInline = in.NChunks, in.Ver, in.NChunks == 0
	fd.shas, fd.leaves, fd.shasKnown = shas, leaves, true
	fd.oldShas, fd.oldLeaves, fd.known = nil, nil, nil
	if !fd.placed() { // its version has all that we asked for, zeros and a length
		fd.nothingPlaced()
	}
	cp := *in
	fd.last = &cp
	// pages the kernel read here since the other writer published are of the
	// old version: they go, and no open keeps them (publishOnce)
	fd.mixed = true
	fd.c.notif.content(fd.ino)
	if fd.baseInline && size > 0 { // its bytes came with it
		if err := fd.lay(0, in.Inline); err != nil {
			return fd.rebaseLost(err)
		}
	}
	return nil
}

// sizeOn is the file's size here with what is unsaved, on a version that is n
// long: that, but not below our writes or the size our extending truncate set.
// fd.mu held.
func (fd *fileData) sizeOn(n int64) int64 {
	n = max(n, fd.grown)
	for _, fl := range fd.flights {
		n = max(n, fl.req.Size)
	}
	for i := range fd.dirty {
		if ss := fd.spans[i]; !fd.holes[i] && len(ss) > 0 {
			n = max(n, min(int64(i)*cs+ss[len(ss)-1].b, fd.size))
		}
	}
	return n
}

// rebaseLost: the cache file failed in the middle of a rebase: which bytes it
// holds is not known any more. They are never published, and the file's open
// handles fail. fd.mu held.
func (fd *fileData) rebaseLost(err error) error {
	fd.c.logf("publish ino=%d: the cache file failed, unpublished bytes are lost: %v", fd.ino, err)
	fd.lost = true
	return err
}

// replaces: the next publish replaces the file whatever version it finds: it
// was cut to nothing (O_TRUNC), or cloned (cfr.go). fd.mu held.
func (fd *fileData) replaces() bool { return fd.fullNext || fd.sizeDirty && fd.cut == 0 }

// span is a byte range [a, b) inside one chunk.
type span struct{ a, b int64 }

// addSpan records that this mount wrote [a, b) of chunk i.
func (fd *fileData) addSpan(i int, a, b int64) {
	if a >= b {
		return
	}
	if fd.spans == nil {
		fd.spans = map[int][]span{}
	}
	ss := append(fd.spans[i], span{a, b})
	sort.Slice(ss, func(x, y int) bool { return ss[x].a < ss[y].a })
	out := ss[:1]
	for _, s := range ss[1:] {
		if l := &out[len(out)-1]; s.a <= l.b {
			l.b = max(l.b, s.b)
		} else {
			out = append(out, s)
		}
	}
	fd.spans[i] = out
}

// rebaseAppend: someone published since our base; re-apply our appended
// bytes at the end of the latest version. fd.mu held.
func (fd *fileData) rebaseAppend(r *wire2.Resp) error {
	var in *wire2.Inode
	if r != nil {
		in = r.Inode
	}
	return fd.rebaseAppendTo(in)
}

// rebaseAppendTo: rebaseAppend onto in (the current inode an ESTALE or
// EFBIG answer carried), or onto a fresh getattr when in is nil. After an
// error the bytes are still pending (keepPending). fd.mu held.
func (fd *fileData) rebaseAppendTo(in *wire2.Inode) error {
	buf := fd.appendBuf
	if in == nil {
		r, errno := fd.c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
		if errno != 0 {
			return errno
		}
		in = r.Inode
	}
	err := fd.adopt(in)
	if err == nil {
		err = fd.ensureShas()
	}
	if err == nil {
		_, err = fd.writeLockedQ(buf, fd.size, false)
	}
	if err != nil {
		fd.have = false
		fd.keepPending(buf)
		return err
	}
	fd.appendOnly, fd.appendBuf = true, buf
	return nil
}

// dropGone: metad answered that the inode is gone (another mount unlinked
// it or renamed a file over it after this open; this mount's stream has not
// said so yet). As on a local file system, what was written to a file with
// no name left goes with its last close: not an error of the close. The
// same as the unlink event would have made it (gone). fd.mu held.
func (fd *fileData) dropGone(r *wire2.Resp) syscall.Errno {
	fd.c.vlogf("publish ino=%d: gone at metad: %s (unpublished data dropped)", fd.ino, detail(r))
	fd.gone = true
	fd.layTail() // who has it open reads them still
	fd.nothingUnsaved()
	fd.noDoubt()
	fd.c.unholdCreate(fd.ino)
	return 0
}

func (fd *fileData) publishOnce() syscall.Errno {
	if fd.lost {
		return syscall.EIO
	}
	if !fd.isDirty() {
		if !fd.unheld {
			fd.c.unholdCreate(fd.ino) // closed with nothing to publish
		}
		return 0
	}
	if fd.gone {
		fd.layTail() // who has it open reads them still
		fd.nothingUnsaved()
		if !fd.unheld {
			fd.c.unholdCreate(fd.ino)
		}
		return 0
	}
	if fd.c.pubFault() {
		return syscall.EIO // as a publish that failed before it sent anything: data stays dirty
	}
	defer track("c:publish").done()
	c := fd.c
	t0 := time.Now()
	n := nchunks(fd.size, cs)
	mt := fd.mtime
	if mt == 0 {
		mt = time.Now().UnixNano()
	}
	req := wire2.Req{Op: wire2.OPublish, Ino: fd.ino, Size: fd.size, Mtime: mt}
	if fd.appendOnly {
		req.BaseVer = fd.ver
	}
	var shas []string
	var newLeaves []clist.Hash
	var upload chan error
	var needs []string // the chunk upload PUTs (for the batch's Needs)
	var mergeFull bool
	if fd.size <= wire2.InlineMax {
		var need []int
		for i := 0; i < n; i++ {
			if fd.absent(i) {
				need = append(need, i)
			}
		}
		if err := fd.fetch(need); err != nil {
			c.logf("publish ino=%d: %v", fd.ino, err)
			return syscall.EIO
		}
		buf := make([]byte, fd.size)
		if _, err := fd.fh().ReadAt(buf, 0); err != nil && err != io.EOF {
			return syscall.EIO
		}
		req.Data = buf
		// as for a whole list below: only on the version it was built on,
		// and on ESTALE our bytes go again onto the other writer's version
		// (rebase)
		mergeFull = !fd.appendOnly && (fd.late || !fd.replaces()) && fd.have && fd.ver > 0
	} else {
		if err := fd.ensureShas(); err != nil {
			c.logf("publish ino=%d: %v", fd.ino, err)
			return syscall.EIO
		}
		shas = make([]string, n)
		var fresh []int
		var freshBytes int64
		// under a lease whose batches may name chunks in flight
		// (ChunkWait), a write-behind PUT still under way is named in the
		// batch (wbOpen) instead of waited for here
		var wbOpen []*preChunk
		wbNamed := c.k.chunkWait.Load() && c.leaseFor(c.parentOf(fd.ino)) != nil
		for i := 0; i < n; i++ {
			if !fd.dirty[i] && !fd.baseInline && i < len(fd.shas) {
				shas[i] = fd.shas[i]
				continue
			}
			if wbNamed && int64(i+1)*cs <= fd.size {
				if p := fd.wbOpen(i); p != nil {
					shas[i] = p.sha
					wbOpen = append(wbOpen, p)
					continue
				}
			}
			if sha, ok := fd.wbTake(i); ok && int64(i+1)*cs <= fd.size {
				shas[i] = sha // already stored by the write-behind
				continue
			}
			if fd.absent(i) {
				if err := fd.fetch([]int{i}); err != nil {
					return syscall.EIO
				}
			}
			fresh = append(fresh, i)
			freshBytes += min(cs, fd.size-int64(i)*cs)
		}
		// Under a lease the upload runs in the background from an in-memory
		// snapshot (≤64 MiB of fresh chunks); the batch carrying this publish
		// waits for it before it is sent. Otherwise upload synchronously.
		var snap map[string][]byte
		if freshBytes <= 64<<20 && c.leaseFor(c.parentOf(fd.ino)) != nil {
			snap = map[string][]byte{}
		}
		if err := fd.hashChunks(shas, fresh, snap); err != nil {
			return syscall.EIO
		}
		if len(fresh) > 0 && snap != nil {
			upload = c.uploadAsync(snap, fd.deltas(shas, fresh))
			if len(snap) == 1 {
				// one chunk, PUT without a missing check (uploadSnap): the
				// batch may name it while its PUT is in flight
				for s := range snap {
					needs = []string{s}
				}
			}
		}
		if len(wbOpen) > 0 {
			if snap == nil { // no batch to name them in: stored first, as before
				for _, p := range wbOpen {
					if err := c.wbFinish(p); err != nil {
						return syscall.EIO
					}
				}
			} else {
				// the batch waits for them with the upload; it names them
				// only if it names every chunk the upload PUTs (one, or none)
				named := len(fresh) == 0 || len(needs) > 0
				up, out := upload, make(chan error, 1)
				upload = out
				go func() {
					var err error
					if up != nil {
						err = <-up
					}
					for _, p := range wbOpen {
						if e := c.wbFinish(p); e != nil && err == nil {
							err = e
						}
					}
					out <- err
				}()
				if named {
					for _, p := range wbOpen {
						needs = append(needs, p.sha)
					}
					c.stats.wbNamed.Add(int64(len(wbOpen)))
				} else {
					needs = nil
				}
			}
		}
		if len(fresh) > 0 && snap == nil {
			if err := fd.upload(shas, fresh); err != nil {
				c.logf("publish ino=%d upload: %v", fd.ino, err)
				if errors.Is(err, errNoSpace) {
					return syscall.ENOSPC
				}
				if errors.Is(err, context.DeadlineExceeded) {
					return syscall.ETIMEDOUT // the store stayed away past its bound: data stays dirty
				}
				return syscall.EIO
			}
		}
		req.Chunks = shas
		// a patch needs shas to be the list of the version metad has
		// (a clone seeds shas onto an empty version: not a base)
		if !fd.appendOnly && !fd.fullNext && !fd.baseInline && n >= 2 && len(fd.shas) > 0 && len(fd.shas) == fd.nbase &&
			fd.last != nil && fd.last.Ver == fd.ver && fd.last.NChunks == fd.nbase {
			newLeaves = fd.patchReq(&req, shas)
		}
		// A whole list that is not a patch (a new file, or a base too
		// short to patch) from writes that did not truncate (pwrite into
		// a file several mounts fill): only on the version it was built
		// on. On ESTALE publishLocked rebases our chunks onto the other
		// writer's version (rebase) and sends a patch, so neither
		// writer's chunks are lost. A truncating rewrite (O_TRUNC, a
		// setattr size) still replaces the file: last publish wins.
		mergeFull = req.BaseRoot == "" && !fd.appendOnly && (fd.late || !fd.replaces()) && fd.have && fd.ver > 0
	}
	var r *wire2.Resp
	var errno syscall.Errno
	var in *wire2.Inode
	var handled bool
	var lerr syscall.Errno
	base := fd.ver
	if fd.replaces() && req.BaseRoot == "" && !fd.late { // a patch lies on its base also then
		base = 0
	}
	in, handled, lerr = c.leasedPublish(req, base, upload, needs, fd.journalOK) // not handled when multi-linked
	if handled && lerr == syscall.ENOENT {
		// the inode is not in this mount's cache: an event of another
		// mount's unlink or rename over it was applied while this close
		// waited (its dropFile marks fd gone after us), or the cache let it
		// go. Gone at metad too: as below, its data goes with the file.
		// Still there: publish it in shared mode (after the lease's queue).
		r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
		if errno == syscall.ENOENT && r != nil {
			return fd.dropGone(r)
		}
		if errno == 0 {
			handled = false
		}
	}
	switch {
	case handled && lerr == syscall.ESTALE:
		// the lease was taken after another writer's version, which our
		// bytes do not lie on yet
		fd.staleIn, fd.patchStale = in, !fd.appendOnly
		c.stats.patchStale.Add(1)
		return lerr
	case handled && lerr != 0:
		return lerr // not applied (e.g. ETIMEDOUT on a fenced lease): data stays dirty
	case handled:
		r = &wire2.Resp{Inode: in}
		fd.unheld = true
	default:
		if upload != nil { // the lease went away meanwhile: shared mode needs the chunks first
			select {
			case err := <-upload:
				if err != nil {
					c.logf("publish ino=%d: background upload failed: %v", fd.ino, err)
					return syscall.EIO
				}
			case <-time.After(c.cfg.ReqTimeout):
				return syscall.ETIMEDOUT
			}
		}
		done, e := c.shared(c.parentOf(fd.ino), fd.ino)
		if e != 0 {
			return e
		}
		req.ID, req.First = c.k.nextID.Add(1), new(wire2.Sent)
		if mergeFull || fd.late { // a patch, too: its list is as good on a version that says the same again
			req.BaseVer = fd.ver
		}
		if !fd.appendOnly {
			fd.nameLock(&req)
		}
		at := time.Now()
		r, errno = c.call(req)
		done()
		switch {
		case errno == syscall.ENOLCK && r != nil:
			fd.refused = &refusal{r.Inode, req.HeldGen, r.Detail}
			return errno
		case forgot(r) && fd.appendOnly:
			return fd.forgotten(&req, fmt.Sprintf("%d appended bytes", len(fd.appendBuf)), r)
		case forgot(r):
			return fd.forgotten(&req, "a save", r)
		case fd.appendOnly && unsure(r, errno, false):
			cp := req
			fd.unk, fd.unkLen, fd.unkFinal = &cp, len(fd.appendBuf), c.final(at)
			c.logf("publish ino=%d: outcome unknown (%v, %s); will resend request %d", fd.ino, errno, detail(r), req.ID)
			return errno
		case unsure(r, errno, false):
			fd.inDoubt(&sentSave{req: req, shas: shas, leaves: newLeaves, t0: t0})
			return errno
		}
	}
	if errno == syscall.ESTALE && (req.BaseRoot != "" || (mergeFull && req.BaseVer != 0)) {
		// another writer's version since our base: nothing was done;
		// publishLocked rebases our changed chunks onto it and resends
		fd.staleIn, fd.patchStale = nil, true
		if r != nil && r.Inode != nil && r.Inode.Ino == fd.ino {
			fd.staleIn = r.Inode
		}
		c.stats.patchStale.Add(1)
		c.vlogf("publish ino=%d: patch base moved: %s", fd.ino, detail(r))
		return errno
	}
	if errno == syscall.ESTALE && fd.appendOnly {
		if r != nil && r.Inode != nil && r.Inode.Ino == fd.ino {
			fd.staleIn = r.Inode
		}
		c.vlogf("publish ino=%d stale: %s (size %d)", fd.ino, detail(r), fd.size)
		return errno
	}
	if errno == syscall.ENOENT && r != nil {
		return fd.dropGone(r)
	}
	if errno != 0 {
		c.logf("publish ino=%d size=%d: errno %d %s", fd.ino, fd.size, errno, detail(r))
		return errno
	}
	fd.saved(&sentSave{req: req, shas: shas, leaves: newLeaves, t0: t0}, r)
	return 0
}

func detail(r *wire2.Resp) string {
	if r == nil {
		return ""
	}
	return r.Detail
}

// hashChunks names chunks idx of the cache file into shas, on up to
// hashWidth cores (a 1 GiB fsync spent ~0.5 s hashing on one), and copies
// each into snap when snap is not nil. fd.mu held: nothing writes the file.
func (fd *fileData) hashChunks(shas []string, idx []int, snap map[string][]byte) error {
	f := fd.fh()
	var next atomic.Int64
	var mu sync.Mutex
	var first error
	var wg sync.WaitGroup
	for w := 0; w < min(hashWidth, len(idx)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			bp := cfrBufs.Get().(*[]byte) // 1 MiB scratch (it only feeds sha + copies)
			defer cfrBufs.Put(bp)
			for {
				k := int(next.Add(1) - 1)
				if k >= len(idx) {
					return
				}
				i := idx[k]
				buf := (*bp)[:min(cs, fd.size-int64(i)*cs)]
				if _, err := f.ReadAt(buf, int64(i)*cs); err != nil && err != io.EOF {
					mu.Lock()
					first = cmp.Or(first, err)
					mu.Unlock()
					return
				}
				fd.dropCached(f, int64(i)*cs, int64(len(buf)))
				shas[i] = shaHexB(buf)
				if snap != nil {
					cp := append([]byte(nil), buf...)
					mu.Lock()
					snap[shas[i]] = cp
					mu.Unlock()
				}
			}
		}()
	}
	wg.Wait()
	return first
}

// hashWidth: cores one publish hashes on.
var hashWidth = min(runtime.GOMAXPROCS(0), 8)

// deltaMax: a chunk is sent as a delta (wire2/delta.go) when this mount
// wrote at most this share of it (in 1/8ths) since its base version.
const deltaMax = 4

// chunkDelta: a fresh chunk as ranges over its base version's chunk.
type chunkDelta struct {
	base  string
	spans [][2]int64
}

// deltas: the fresh chunks (idx, named in shas) that go as a delta: the
// base version has a stored chunk at that index and this mount wrote
// little of it. Only a hint: metad refuses a delta whose result does not
// hash to the chunk's name, and the whole chunk goes then. fd.mu held.
func (fd *fileData) deltas(shas []string, idx []int) map[string]chunkDelta {
	if fd.baseInline || !fd.shasKnown || fd.c.noDelta.Load() {
		return nil
	}
	var out map[string]chunkDelta
	for _, i := range idx {
		if i >= len(fd.shas) || i >= fd.nbase || fd.shas[i] == "" || fd.shas[i] == shas[i] {
			continue
		}
		ss := fd.spans[i]
		if len(ss) == 0 {
			continue
		}
		l := min(cs, fd.size-int64(i)*cs)
		var n int64
		sp := make([][2]int64, 0, len(ss))
		for _, s := range ss {
			a, b := s.a, min(s.b, l)
			if a >= b {
				continue
			}
			n += b - a
			sp = append(sp, [2]int64{a, b})
		}
		if n*8 > l*deltaMax {
			continue
		}
		if out == nil {
			out = map[string]chunkDelta{}
		}
		out[shas[i]] = chunkDelta{base: fd.shas[i], spans: sp}
	}
	return out
}

// putMax bounds one chunk PUT inside a progress-bounded upload.
func putMax(c *Client) time.Duration { return 4 * c.cfg.ReqTimeout }

// upload PUTs the chunks metad lacks (putWidth wide), re-reading them from the file.
//
// Each missing-check (4096 names) attempt has its own ReqTimeout, and a
// store that takes none (a metad restarting) is waited for up to putMax
// (store.retry), as a PUT is; the PUTs share a
// progress deadline (progressCtx), never one for the whole upload: a PUT
// may queue behind the mount's other uploads for longer than ReqTimeout
// while chunks keep landing, and a publish of many GiB takes as long as its
// bytes take. One PUT alone is still bounded (putMax), so a connection
// that went dark does not hold the publish while others keep landing.
func (fd *fileData) upload(shas []string, idx []int) error {
	list := make([]string, 0, len(idx))
	for _, i := range idx {
		list = append(list, shas[i])
	}
	need := map[string]bool{}
	for a := 0; a < len(list); a += 4096 {
		ctx, cancel := context.WithTimeout(context.Background(), putMax(fd.c))
		miss, err := fd.c.st.missing(ctx, list[a:min(a+4096, len(list))])
		cancel()
		if err != nil {
			return err
		}
		for _, m := range miss {
			need[m] = true
		}
	}
	f := fd.fh()
	ctx, stop := fd.c.progressCtx()
	defer stop()
	var wg sync.WaitGroup
	var emu sync.Mutex
	var first error
	for _, i := range idx {
		if !need[shas[i]] {
			continue
		}
		need[shas[i]] = false
		// one slot of the client's putWidth before the chunk is read: every
		// publish of this client together holds at most putWidth chunks
		fd.c.st.puts <- struct{}{}
		wg.Add(1)
		go func(i int) {
			defer func() { <-fd.c.st.puts; wg.Done() }()
			ln := cs
			if rem := fd.size - int64(i)*cs; rem < ln {
				ln = rem
			}
			b := make([]byte, ln)
			_, err := f.ReadAt(b, int64(i)*cs)
			if err == io.EOF {
				err = nil
			}
			fd.dropCached(f, int64(i)*cs, ln)
			if err == nil {
				pctx, cancel := context.WithTimeout(ctx, putMax(fd.c))
				err = fd.c.st.putChunk(pctx, shas[i], b)
				cancel()
			}
			if err != nil {
				emu.Lock()
				if first == nil || errors.Is(err, errNoSpace) { // out of space wins: the caller says ENOSPC
					first = err
				}
				emu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	return first
}

// dropCached releases the page cache of [off, off+n) of a streamed file's
// cache file once read (pagecache): its bytes stay on disk for a retry.
func (fd *fileData) dropCached(f cacheFile, off, n int64) {
	if df, ok := f.(*os.File); ok && fd.streamed {
		pagecache.Drop(df, off, n)
	}
}

// forgot: metad cannot say any more whether it applied the request (wire2.EFORGOT).
func forgot(r *wire2.Resp) bool { return r != nil && r.Errno == wire2.EFORGOT }

// forgotten: metad cannot say any more whether it did req (what: in words). An
// append sent under a new id could be there twice, and a save could go over what
// another mount saved since. So it is reported, and the open files of this inode
// fail with EIO until they are closed, like those of a lost lease (loss.go).
// fd.mu held.
func (fd *fileData) forgotten(req *wire2.Req, what string, r *wire2.Resp) syscall.Errno {
	c := fd.c
	c.reportLoss(0, 0, []lostEntry{{0, wire2.Req{Op: req.Op, Ino: fd.ino, Size: req.Size, WallNs: req.Mtime}}},
		fmt.Sprintf("%s, in the file or not: %s", what, r.Detail))
	fd.unk = nil
	fd.markLostLocked()
	c.mu.Lock()
	if c.files[fd.ino] == fd {
		delete(c.files, fd.ino) // the next open reads what is there
	}
	delete(c.inodes, fd.ino)
	c.mu.Unlock()
	c.notif.content(fd.ino)
	return syscall.EIO
}

// resolveUnknown resends the unknown-outcome append publish with its own
// request id. Committed (then or now): those bytes are in the file, keep only
// what was appended since. ESTALE: it never committed (a committed request
// would have returned its stored result). Nothing else is done to the file
// before: a write or a truncate made meanwhile would count as a part of the
// append, and go when that turns out to be committed. Once the file is closed it is
// only asked for, and not done now. fd.mu held.
func (fd *fileData) resolveUnknown() syscall.Errno {
	if fd.doubt != nil {
		return fd.resolveSave()
	}
	if fd.unk == nil {
		return 0
	}
	c := fd.c
	done, e := c.shared(c.parentOf(fd.ino), fd.ino)
	if e != 0 {
		return e
	}
	q, ask, at := *fd.unk, fd.onlyAsks(), time.Now()
	if ask { // its close has failed: as for a save (unsure.go)
		q = onlyIfDone(q)
	}
	r, errno := c.call(q)
	done()
	if !ask {
		fd.unkFinal = c.final(at)
	}
	if forgot(r) {
		return fd.forgotten(fd.unk, fmt.Sprintf("%d appended bytes", fd.unkLen), r)
	}
	switch errno {
	case 0: // committed, then or now
		fd.unk = nil
		fd.appended(r, fd.unkLen)
		c.settle(r.Stamp)
		return 0
	case syscall.ESTALE, syscall.EFBIG:
		// never committed (a committed request returns its stored
		// result): the bytes are still pending and go out again
		if ask && r != nil && r.Resent && !r.Void && at.Before(fd.unkFinal) {
			return syscall.ETIMEDOUT // but it may still be
		}
		fd.unk = nil
		return 0
	case syscall.ENOENT:
		if r != nil {
			fd.unk = nil
			return fd.dropGone(r)
		}
	}
	return errno
}
