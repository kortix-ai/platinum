package metad

import (
	"errors"
	"fmt"
	"log"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

// Disk pressure. The chunk dir usually shares a disk with other things (the
// host's root, the metadata database). Filling it took Postgres down with
// it, and then every op failed. So the store keeps a reserve free: below
// it a new chunk is refused (HTTP 507: the client's write fails ENOSPC; a
// lease publish keeps retrying), a chunk read
// back from S3 is served without being cached, and the housekeeper evicts
// chunks S3 already holds until twice the reserve is free again.

// ErrDiskLow: the chunk dir's disk is below its free-space reserve.
var ErrDiskLow = errors.New("chunk store: disk almost full")

// diskReserve: the free space kept on the chunk dir's disk: 5% of it,
// at least 1 GiB (but never more than 10% of a small disk), at most 20 GiB.
func diskReserve(total uint64) uint64 {
	return min(max(total/20, min(1<<30, total/10)), 20<<30)
}

type diskState struct {
	at          atomic.Int64 // unix ns of the last statfs
	free, total atomic.Uint64
	low         atomic.Bool
	statfs      func(dir string) (free, total uint64, err error) // tests
}

func statfsDir(dir string) (free, total uint64, err error) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, 0, err
	}
	return uint64(st.Bavail) * uint64(st.Bsize), uint64(st.Blocks) * uint64(st.Bsize), nil
}

// diskLow: free space is below the reserve (statfs at most every 250 ms).
func (s *ChunkStore) diskLow() bool {
	d := &s.disk
	now := time.Now().UnixNano()
	if now-d.at.Load() > int64(250*time.Millisecond) {
		d.at.Store(now)
		f := d.statfs
		if f == nil {
			f = statfsDir
		}
		if free, total, err := f(s.dir); err == nil {
			d.free.Store(free)
			d.total.Store(total)
			low := free < diskReserve(total)
			if was := d.low.Swap(low); low && !was {
				log.Printf("metad chunks: %s has %s free of %s, below the %s reserve: refusing new chunks", s.dir, gib(free), gib(total), gib(diskReserve(total)))
			} else if !low && was {
				log.Printf("metad chunks: %s back to %s free: accepting chunks", s.dir, gib(free))
			}
		}
	}
	return d.low.Load()
}

// relieveDisk evicts chunks S3 holds until twice the reserve is free.
func (s *ChunkStore) relieveDisk() {
	if s.s3 == nil || !s.diskLow() {
		return
	}
	free, total := s.disk.free.Load(), s.disk.total.Load()
	want := 2 * diskReserve(total)
	if free >= want {
		return
	}
	s.mu.Lock()
	target := s.used - int64(want-free)
	s.mu.Unlock()
	s.evict(max(target, 0))
	s.disk.at.Store(0) // re-check at once
}

func gib(b uint64) string { return fmt.Sprintf("%.1f GiB", float64(b)/(1<<30)) }
