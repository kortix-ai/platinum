package cas

import "math"

// holeCursor answers, for a producer walking a file front to back, "is
// [off, off+n) entirely a hole?". A hole reads as zeros, so ChunkAndUpload can
// name such a chunk by zeroChunkSHA without reading or hashing it.
//
// Why: a stop-snapshot rootfs is almost all hole. Materialize leaves zero
// chunks as holes (see the zero-chunk skip there), so a 10 GiB pt-base rootfs
// on the load lane had 156 MiB allocated, and prod's 40 GiB ones carry a few
// GiB. The producer still read and SHA-256'd all of it: 10,240 chunks to find
// ~160 with data. Twenty stops at once on the lane spent 31 s doing that
// before any memory chunk moved, holding 5.6 of the host's 8 cores, and a
// neighbour's exec went p50 8 -> 16-27 ms, max 78 ms, for exactly that window
// (2026-10-18). Prod logs ~40 s of it per stop (chunks=40960, new=40-209).
//
// seekData is SEEK_DATA: the first offset >= off that holds data, or
// math.MaxInt64 when there is none before EOF. Nil disables the cursor (every
// chunk is read, the old behaviour), and so does the first error, e.g. a
// filesystem that cannot answer.
type holeCursor struct {
	seekData func(off int64) (int64, error)
	dataAt   int64 // no data in [last query, dataAt); -1 before the first query
}

func (h *holeCursor) covers(off, n int64) bool {
	if h == nil || h.seekData == nil || n <= 0 {
		return false
	}
	if off < h.dataAt {
		return off+n <= h.dataAt
	}
	d, err := h.seekData(off)
	if err != nil || d < off {
		h.seekData = nil
		return false
	}
	h.dataAt = d
	return d == math.MaxInt64 || off+n <= d
}
