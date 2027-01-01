//go:build linux

package vold

import "math"

// What a commit stored behind its ack really uploaded.
//
// Such a commit is recorded before its chunk write, so its stats count every
// pending block whole: an upper bound the control plane's stored-bytes budget
// then holds until the next sweep. Once the write ends its true upload is
// known, the number a commit chunk-written before its ack records to begin
// with, and the host reports it with the blocks (FlushedReport.StoredBytes).
//
// Only when that number is all the commit stored. Anything else reports
// nothing, and the whole count stays:
//   - a commit tried more than once: an earlier try may have stored chunks
//     this one only found;
//   - an epoch this process did not write alone from its start
//     (epoch.unsure);
//   - an epoch write-behind stored whole blocks of, such as one open when its
//     mount left format 1;
//   - a job that failed once, fell back to whole blocks, or was resumed after
//     a restart (the receipt is not on disk);
//   - a seed (stagebehind.go) of this epoch or a later one: its chunks were
//     uploaded outside any commit's count;
//   - a mount that ever put a guest's flush off the host (flushdur.go): those
//     blocks go to the store whole, at once or later (flushkeep.go).
type settleReceipt struct {
	m     *Mount
	epoch int
}

// stored is the bytes to report for a write that ended with res, nil when
// they are not certain. Read after the write: a seed may start beside it.
func (r *settleReceipt) stored(res ChunkedResult) *int64 {
	if r == nil || res.Prepared > 0 {
		return nil
	}
	s := &r.m.wb
	s.mu.Lock()
	whole := s.wholeThrough >= r.epoch
	s.mu.Unlock()
	if whole {
		return nil
	}
	n := res.UploadedBytes
	return &n
}

// keepWhole: no commit of this mount reports what it stored from here on.
func (m *Mount) keepWhole() {
	m.wb.mu.Lock()
	m.wb.wholeThrough = math.MaxInt
	m.wb.mu.Unlock()
}
