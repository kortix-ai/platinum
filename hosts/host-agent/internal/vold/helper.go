//go:build linux

package vold

import (
	"context"
	"sync"
)

// Scratch collects a helper's writes (journal replay) at 4 KiB granularity over an image.
type Scratch struct {
	mu    sync.Mutex
	img   ImageView
	units map[int64][]byte
}

// NewScratch returns an empty scratch overlay over img.
func NewScratch(img ImageView) *Scratch { return &Scratch{img: img, units: map[int64][]byte{}} }

// Units returns the rewritten units, unit index to 4 KiB of data.
func (s *Scratch) Units() map[int64][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[int64][]byte, len(s.units))
	for k, v := range s.units {
		out[k] = v
	}
	return out
}

// ReadAt reads through the scratch overlay.
func (s *Scratch) ReadAt(ctx context.Context, p []byte, off int64) error {
	if err := s.img.ReadAt(ctx, p, off); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.units) == 0 {
		return nil
	}
	for u := off / UnitSize; u*UnitSize < off+int64(len(p)); u++ {
		d, ok := s.units[u]
		if !ok {
			continue
		}
		us := u * UnitSize
		lo, hi := max(us, off), min(us+UnitSize, off+int64(len(p)))
		copy(p[lo-off:hi-off], d[lo-us:hi-us])
	}
	return nil
}

// WriteAt writes into the scratch overlay, completing partial units from the
// image below.
func (s *Scratch) WriteAt(ctx context.Context, p []byte, off int64) error {
	for len(p) > 0 {
		u := off / UnitSize
		in := off % UnitSize
		n := min(int64(len(p)), UnitSize-in)
		s.mu.Lock()
		d, ok := s.units[u]
		s.mu.Unlock()
		if !ok {
			d = make([]byte, UnitSize)
			if n != UnitSize {
				if err := s.img.ReadAt(ctx, d, u*UnitSize); err != nil {
					return err
				}
			}
		}
		copy(d[in:], p[:n])
		s.mu.Lock()
		s.units[u] = d
		s.mu.Unlock()
		p, off = p[n:], off+n
	}
	return nil
}
