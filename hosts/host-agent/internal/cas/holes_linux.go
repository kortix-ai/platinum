//go:build linux

package cas

import (
	"errors"
	"math"
	"os"

	"golang.org/x/sys/unix"
)

// newHoleCursor asks the filesystem with lseek(SEEK_DATA). ENXIO means no data
// at or after off before EOF. lseek moves the fd's offset, which nothing else
// uses: the producer reads with ReadAt (pread).
func newHoleCursor(f *os.File) *holeCursor {
	fd := int(f.Fd())
	return &holeCursor{dataAt: -1, seekData: func(off int64) (int64, error) {
		d, err := unix.Seek(fd, off, unix.SEEK_DATA)
		if errors.Is(err, unix.ENXIO) {
			return math.MaxInt64, nil
		}
		return d, err
	}}
}
