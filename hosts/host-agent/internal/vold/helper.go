package vold

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sort"
	"sync"
	"syscall"
	"time"
)

// errOutside is a read or write past the image. The block device never sends
// one; pt-volfs parsing a guest-written filesystem can.
var errOutside = fmt.Errorf("vold: range outside the image: %w", syscall.EIO)

// inImage reports whether [off, off+n) lies inside an image of size bytes.
func inImage(off, n, size int64) bool { return off >= 0 && n >= 0 && off <= size && n <= size-off }

// MaxReplayBytes bounds what one journal replay may rewrite. A replay writes
// at most one fs block per journal block, and ext4 journals top out around a
// GiB; the guest chooses its journal, so the cap is what keeps a hostile one
// from filling the host.
const MaxReplayBytes = 2 << 30

// ErrReplayTooLarge fails a replay that rewrites more than MaxReplayBytes.
var ErrReplayTooLarge = &CodedError{Code: "commit_failed", Msg: "the journal replay rewrites more than the host allows"}

// JournalUnreplayableCode classifies a commit whose crash-consistent image
// cannot be made clean: its journal replay failed for good.
const JournalUnreplayableCode = "journal_unreplayable"

// ErrJournalUnreplayable is what a JournalReplayer wraps a failure in that
// is the helper's own statement that the image cannot be replayed, or a
// replay larger than MaxReplayBytes (ReplayVerdict). Anything else is
// retried as before.
var ErrJournalUnreplayable = coded(JournalUnreplayableCode, "the journal of a crash-consistent save cannot be replayed")

// unreplayable reports a commit that failed on such a replay.
func unreplayable(err error) bool { return errors.Is(err, ErrJournalUnreplayable) }

// Scratch collects a helper's writes (journal replay) at 4 KiB granularity
// over an image. The units live in a sparse file next to the epoch, not on
// the heap: a guest picks its journal size, and a replay of a large one must
// not cost the host its memory. Only an index of which units exist is kept
// in memory.
type Scratch struct {
	mu    sync.Mutex
	img   ImageView
	f     *os.File
	path  string
	units map[int64]struct{}
	max   int64
	stats ReplayStats
}

// ReplayStats is what the journal replay into a scratch cost, for the
// commit's log line: where a slow crash-consistent save spent its replay.
type ReplayStats struct {
	// Reads, ReadBytes and ReadTime: the image reads the host answered for
	// the helper, and its time answering them. Writes: the image writes the
	// helper sent (each block home once, plus the journal's superblocks).
	Reads, ReadBytes int64
	ReadTime         time.Duration
	Writes           int64
}

// AddReplayStats adds what one helper run of the replay into s cost (a
// replay from a mark the helper refuses runs it twice).
func (s *Scratch) AddReplayStats(st ReplayStats) {
	s.mu.Lock()
	s.stats.Reads += st.Reads
	s.stats.ReadBytes += st.ReadBytes
	s.stats.ReadTime += st.ReadTime
	s.stats.Writes += st.Writes
	s.mu.Unlock()
}

// ReplayStats is what AddReplayStats recorded.
func (s *Scratch) ReplayStats() ReplayStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stats
}

// NewScratch returns an empty scratch overlay over img, backed by a sparse
// file at path that holds at most maxBytes of rewritten units.
func NewScratch(img ImageView, path string, maxBytes int64) (*Scratch, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	if err := f.Truncate(img.Size()); err != nil {
		f.Close()
		_ = os.Remove(path)
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = MaxReplayBytes
	}
	return &Scratch{img: img, f: f, path: path, units: map[int64]struct{}{}, max: maxBytes / UnitSize}, nil
}

// Size is the image size.
func (s *Scratch) Size() int64 { return s.img.Size() }

// Len is the number of rewritten units.
func (s *Scratch) Len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.units)
}

// Has reports whether unit u was rewritten.
func (s *Scratch) Has(u int64) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.units[u]
	return ok
}

// Units lists the rewritten units in order.
func (s *Scratch) Units() []int64 {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	out := make([]int64, 0, len(s.units))
	for u := range s.units {
		out = append(out, u)
	}
	s.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// readUnit reads len(p) bytes at offset in of rewritten unit u.
func (s *Scratch) readUnit(u, in int64, p []byte) error {
	_, err := s.f.ReadAt(p, u*UnitSize+in)
	return err
}

// ReadAt reads through the scratch overlay. Each read answered is progress
// of the commit under ctx (progressed): a journal replay reads the image
// from the host's disk and asks the store nothing, so without it the
// commit's stall deadline could not tell a long replay that is walking its
// log from one that is stuck, and cut both (prod 2026-12-11, node-5: four
// crash-consistent saves cut at "no progress in replay for 10m0s", each
// retry starting the replay over and cut the same way).
func (s *Scratch) ReadAt(ctx context.Context, p []byte, off int64) error {
	if !inImage(off, int64(len(p)), s.img.Size()) {
		return errOutside
	}
	if err := s.img.ReadAt(ctx, p, off); err != nil {
		return err
	}
	defer progressed(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.units) == 0 {
		return nil
	}
	for u := off / UnitSize; u*UnitSize < off+int64(len(p)); u++ {
		if _, ok := s.units[u]; !ok {
			continue
		}
		us := u * UnitSize
		lo, hi := max(us, off), min(us+UnitSize, off+int64(len(p)))
		if _, err := s.f.ReadAt(p[lo-off:hi-off], lo); err != nil {
			return err
		}
	}
	return nil
}

// WriteAt writes into the scratch overlay, completing partial units from the
// image below. A write that lands is progress, as a read is (ReadAt).
func (s *Scratch) WriteAt(ctx context.Context, p []byte, off int64) error {
	if !inImage(off, int64(len(p)), s.img.Size()) {
		return errOutside
	}
	unit := make([]byte, UnitSize)
	for len(p) > 0 {
		u := off / UnitSize
		in := off % UnitSize
		n := min(int64(len(p)), UnitSize-in)
		s.mu.Lock()
		_, ok := s.units[u]
		full := int64(len(s.units)) >= s.max
		s.mu.Unlock()
		if !ok && full {
			return ErrReplayTooLarge
		}
		if !ok && n != UnitSize {
			if err := s.img.ReadAt(ctx, unit, u*UnitSize); err != nil {
				return err
			}
			copy(unit[in:], p[:n])
			if _, err := s.f.WriteAt(unit, u*UnitSize); err != nil {
				return err
			}
		} else if _, err := s.f.WriteAt(p[:n], off); err != nil {
			return err
		}
		s.mu.Lock()
		s.units[u] = struct{}{}
		s.mu.Unlock()
		p, off = p[n:], off+n
	}
	progressed(ctx)
	return nil
}

// drop forgets unit u: reads see the image below again. A replay unit that
// holds what the image already has changes nothing, and is dropped so the
// commit neither composes nor shields it.
func (s *Scratch) drop(u int64) {
	s.mu.Lock()
	delete(s.units, u)
	s.mu.Unlock()
}

// Reset forgets every unit: the scratch is empty again over its image.
func (s *Scratch) Reset() {
	s.mu.Lock()
	s.units = map[int64]struct{}{}
	s.mu.Unlock()
}

// Close releases the file; Remove deletes it too.
func (s *Scratch) Close() {
	if s != nil && s.f != nil {
		s.f.Close()
	}
}

// Remove closes and deletes the scratch file.
func (s *Scratch) Remove() {
	if s == nil {
		return
	}
	s.Close()
	_ = os.Remove(s.path)
}

func (s *Scratch) String() string { return fmt.Sprintf("scratch(%d units)", s.Len()) }
