//go:build linux

package vold

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/gob"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"sort"
	"sync"
	"time"
)

// A commit try that built its file index and then failed (a block PUT, the
// metadata wave, the head CAS) used to leave its retry to build the same
// index again: minutes of pt-volfs reads on a large epoch, measured at 2m20s
// then 4m18s for one commit. The epoch keeps what the failed try built, and
// a retry of the same frozen epoch over the same base takes it as is.
//
// The index is a function of what keptIndexKey covers: the epoch (its commit
// id, its number and the image its frozen blocks make), the base it is a
// delta from (commit, image and index sha), the adoption records the try
// sent and the policy bits that shape the result. Anything else changing
// makes another key, and the retry builds.
//
// Small results stay in memory; larger ones go to an unlinked file in the
// mount's directory (gone with the process, or once the epoch closes); one
// past idxKeepDiskMax is not kept at all. The file is written and read one
// page, change or file at a time, so neither side holds a second copy of
// the whole index. A kept index older than idxStoredTrust is dropped and
// built again: an epoch stuck failing does not pin it for the whole loop.
var (
	idxKeepMemMax  = 32 << 20
	idxKeepDiskMax = 2 << 30
)

// idxStoredTrust is how long a page an earlier try stored counts as stored:
// a retry inside it sends only the rest. Far below gcTrashFloor, so a page
// the sweep could have taken for unreferenced is sent again.
const idxStoredTrust = time.Hour

type keptIndex struct {
	key    string
	at     time.Time
	res    *IndexResult // nil when spilled
	spill  *os.File
	pages  int
	stored *storedSet
}

// storedSet is the index objects a try of the epoch stored, by sha.
type storedSet struct {
	mu sync.Mutex
	m  map[string]time.Time
}

func (s *storedSet) note(sha string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.m == nil {
		s.m = map[string]time.Time{}
	}
	s.m[sha] = time.Now()
}

func (s *storedSet) fresh(sha string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	at, ok := s.m[sha]
	return ok && time.Since(at) < idxStoredTrust
}

// keptIndexKey names what an index build depends on, beyond the epoch's own
// bytes (which imageSha covers). The adoption records count as a set: a try
// that lists them from the mount's maps (after a restart) gets them in any
// order.
func keptIndexKey(e *epoch, imageSha string, baseCommit string, base CommitRef, adopt []AdoptEntry, driveLog, files bool) string {
	recs := make([]string, 0, len(adopt))
	for _, a := range adopt {
		r, err := json.Marshal(a)
		if err != nil {
			return ""
		}
		recs = append(recs, string(r))
	}
	sort.Strings(recs)
	b, err := json.Marshal(struct {
		Commit, Image, BaseCommit string
		Epoch                     int
		Carrier, DriveLog, Files  bool
		BaseRef                   CommitRef
		Adopt                     []string
	}{e.commitID, imageSha, baseCommit, e.id, e.carrier, driveLog, files, base, recs})
	if err != nil {
		return ""
	}
	return sum(b).String()
}

// keptStored is the stored set a try under key adds to: the kept index's
// when its key matches, a new one otherwise.
func (e *epoch) keptStored(key string) *storedSet {
	if k := e.idxKeep.Load(); k != nil && k.key == key {
		return k.stored
	}
	return &storedSet{}
}

// keptIndex is the index an earlier try built under key, if any.
func (e *epoch) keptIndex(key string) (IndexResult, *keptIndex, bool) {
	k := e.idxKeep.Load()
	if k == nil || key == "" || k.key != key {
		return IndexResult{}, nil, false
	}
	if time.Since(k.at) > idxStoredTrust {
		log.Printf("[vold] commit %s: kept index is %s old; building it again", e.commitID, time.Since(k.at).Round(time.Second))
		e.dropIndex()
		return IndexResult{}, nil, false
	}
	if k.res != nil {
		return *k.res, k, true
	}
	if _, err := k.spill.Seek(0, io.SeekStart); err != nil {
		e.dropIndex()
		return IndexResult{}, nil, false
	}
	res, err := readSpill(k.spill)
	if err != nil {
		log.Printf("[vold] commit %s: kept index unreadable (%v); building it again", e.commitID, err)
		e.dropIndex()
		return IndexResult{}, nil, false
	}
	return res, k, true
}

// keepIndex holds res for the epoch's next try under key. The stored set
// carries over.
func (e *epoch) keepIndex(dir, key string, res IndexResult, stored *storedSet) {
	if key == "" {
		return
	}
	if k := e.idxKeep.Load(); k != nil && k.key == key {
		return // the try reused it: still there
	}
	n := indexResultBytes(res)
	k := &keptIndex{key: key, at: time.Now(), pages: len(res.Pages), stored: stored}
	switch {
	case n <= int64(idxKeepMemMax):
		k.res = &res
	case n <= int64(idxKeepDiskMax):
		f, err := spillIndex(dir, res)
		if err != nil {
			log.Printf("[vold] commit %s: keeping its index (%d B) for the retry: %v; it builds again", e.commitID, n, err)
			e.dropIndex()
			return
		}
		k.spill = f
		log.Printf("[vold] commit %s: index (%d B, %d pages) kept for the retry in an unlinked file under %s", e.commitID, n, len(res.Pages), dir)
	default:
		log.Printf("[vold] commit %s: index of %d B too large to keep for the retry; it builds again", e.commitID, n)
		e.dropIndex()
		return
	}
	if old := e.idxKeep.Swap(k); old != nil && old.spill != nil {
		old.spill.Close()
	}
}

// dropIndex forgets the kept index.
func (e *epoch) dropIndex() {
	if old := e.idxKeep.Swap(nil); old != nil && old.spill != nil {
		old.spill.Close()
	}
}

// spillHeader leads a spilled index: res without its pages, changes and
// files. Each page follows as its length and bytes, then each change and
// file as a gob message of its own.
type spillHeader struct {
	Res                   IndexResult
	Pages, Changes, Files int
}

// spillIndex writes res to an unlinked file in dir.
func spillIndex(dir string, res IndexResult) (*os.File, error) {
	f, err := os.CreateTemp(dir, ".idxkeep-*")
	if err != nil {
		return nil, err
	}
	_ = os.Remove(f.Name())
	w := bufio.NewWriterSize(f, 1<<20)
	if err := writeSpill(w, res); err != nil {
		f.Close()
		return nil, err
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// writeSpill encodes res as a stream: gob holds a whole message in memory on
// both sides, so the pages go raw and each change and file is a message of
// its own, bounding what either side holds besides the index itself to the
// largest of them.
func writeSpill(w *bufio.Writer, res IndexResult) error {
	enc := gob.NewEncoder(w)
	h := spillHeader{Res: res, Pages: len(res.Pages), Changes: len(res.LogChanges), Files: len(res.Files)}
	h.Res.Pages, h.Res.LogChanges, h.Res.Files = nil, nil, nil
	if err := enc.Encode(&h); err != nil {
		return err
	}
	var n [binary.MaxVarintLen64]byte
	for _, p := range res.Pages {
		if _, err := w.Write(n[:binary.PutUvarint(n[:], uint64(len(p)))]); err != nil {
			return err
		}
		if _, err := w.Write(p); err != nil {
			return err
		}
	}
	for i := range res.LogChanges {
		if err := enc.Encode(&res.LogChanges[i]); err != nil {
			return err
		}
	}
	for i := range res.Files {
		if err := enc.Encode(&res.Files[i]); err != nil {
			return err
		}
	}
	return nil
}

// readSpill reads back what writeSpill wrote.
func readSpill(f io.Reader) (IndexResult, error) {
	// A byte reader: gob then reads no further than each message.
	r := bufio.NewReaderSize(f, 1<<20)
	dec := gob.NewDecoder(r)
	var h spillHeader
	if err := dec.Decode(&h); err != nil {
		return IndexResult{}, err
	}
	if h.Pages < 0 || h.Changes < 0 || h.Files < 0 {
		return IndexResult{}, errors.New("bad spill header")
	}
	res := h.Res
	if h.Pages > 0 {
		res.Pages = make([][]byte, h.Pages)
		for i := range res.Pages {
			n, err := binary.ReadUvarint(r)
			if err != nil {
				return IndexResult{}, err
			}
			if n > uint64(idxKeepDiskMax) {
				return IndexResult{}, fmt.Errorf("spilled page of %d B", n)
			}
			p := make([]byte, n)
			if _, err := io.ReadFull(r, p); err != nil {
				return IndexResult{}, err
			}
			res.Pages[i] = p
		}
	}
	if h.Changes > 0 {
		res.LogChanges = make([]LogChange, h.Changes)
		for i := range res.LogChanges {
			if err := dec.Decode(&res.LogChanges[i]); err != nil {
				return IndexResult{}, err
			}
		}
	}
	if h.Files > 0 {
		res.Files = make([]FileExtents, h.Files)
		for i := range res.Files {
			if err := dec.Decode(&res.Files[i]); err != nil {
				return IndexResult{}, err
			}
		}
	}
	return res, nil
}

// indexResultBytes estimates what res holds in memory.
func indexResultBytes(res IndexResult) int64 {
	n := int64(len(res.Root))
	for _, p := range res.Pages {
		n += int64(len(p)) + 24
	}
	for _, c := range res.LogChanges {
		n += int64(len(c.Data)+len(c.Path)+len(c.SrcPath)+len(c.Vid)+len(c.BaseVid)+len(c.SrcBaseVid)) + 128
	}
	for _, f := range res.Files {
		n += int64(len(f.Extents))*24 + 32
	}
	for _, a := range res.Adopted {
		n += int64(len(a)) + 16
	}
	for _, r := range res.Removed {
		n += int64(len(r.Path)+len(r.Vid)) + 32
	}
	for _, p := range res.ForeignRemoved {
		n += int64(len(p)) + 16
	}
	return n
}

// metaPutBackoff spaces the extra attempts of one index object's PUT that
// failed on a transient answer (408, 429, 5xx, no answer): one page timing
// out at the provider no longer fails the whole try and everything it did.
var metaPutBackoff = []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}

// objectStatus is the HTTP status of a failed object store request, when the
// store reports one (ObjectStatus), or 0.
func objectStatus(err error) int {
	var s interface{ ObjectStatus() int }
	if errors.As(err, &s) {
		return s.ObjectStatus()
	}
	return 0
}

// objectTransient reports a failed object PUT that may succeed sent again,
// while the try's own context is still live.
func objectTransient(ctx context.Context, err error) bool {
	if err == nil || ctx.Err() != nil {
		return false
	}
	switch st := objectStatus(err); {
	case st == 408 || st == 429 || st >= 500 && st <= 599:
		return true
	case st != 0:
		return false
	}
	var ne net.Error
	return errors.As(err, &ne) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, context.DeadlineExceeded)
}

// putIndexObject sends one index page or root, again on a transient failure.
func putIndexObject(ctx context.Context, put func(context.Context) error) error {
	var err error
	for attempt := 0; ; attempt++ {
		if err = put(ctx); err == nil || attempt >= len(metaPutBackoff) || !objectTransient(ctx, err) {
			if err != nil && attempt > 0 {
				err = fmt.Errorf("after %d attempts: %w", attempt+1, err)
			}
			return err
		}
		t := time.NewTimer(metaPutBackoff[attempt])
		select {
		case <-ctx.Done():
			t.Stop()
			return err
		case <-t.C:
		}
	}
}
