package nodefs

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A appends without a pause. Programs of B open the file and read
// it to the end: they see all that A had been told is written before the
// open. Each append and each open sends B a notification, and one that comes
// while the guest kernel's question for the size is out makes it drop the
// answer: the read ended at the size from before (nodefsrelay's
// sizes_linux.go). One reader meets that some thirty times a second.
func TestFileThatGrowsIsReadToItsEnd(t *testing.T) {
	for _, readers := range []int{1, 3} {
		t.Run(fmt.Sprint(readers), func(t *testing.T) { readWhileItGrows(t, readers) })
	}
}

func readWhileItGrows(t *testing.T, readers int) {
	_, a, b := pair(t, Options{})
	w, err := openFd(a.path("log"), unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(w)
	const most = 4 << 20
	var acked, opens, short atomic.Int64
	var first atomic.Value
	end := time.Now().Add(3 * time.Second)
	var wg sync.WaitGroup
	wg.Go(func() {
		for line := []byte(fmt.Sprintf("%0199d\n", 7)); time.Now().Before(end) && acked.Load() < most; {
			if err := writeAllFd(w, line); err != nil {
				t.Errorf("append: %v", err)
				return
			}
			acked.Add(int64(len(line)))
		}
	})
	for range readers {
		wg.Go(func() {
			tail := make([]byte, 1<<16)
			for time.Now().Before(end) {
				before := acked.Load()
				fd, err := openFd(b.path("log"), unix.O_RDONLY, 0)
				if err != nil {
					t.Errorf("open: %v", err)
					return
				}
				at := max(before-4096, 0) // the end is what matters
				n := 0
				for n < len(tail) {
					k, err := unix.Pread(fd, tail[n:], at+int64(n))
					if err != nil {
						t.Errorf("read: %v", err)
					}
					if k <= 0 {
						break
					}
					n += k
				}
				unix.Close(fd)
				opens.Add(1)
				if at+int64(n) < before {
					short.Add(1)
					first.CompareAndSwap(nil, fmt.Sprintf("%d bytes were written, read to %d", before, at+int64(n)))
				}
			}
		})
	}
	wg.Wait()
	t.Logf("%d bytes appended, %d opens", acked.Load(), opens.Load())
	if n := short.Load(); n != 0 {
		t.Errorf("%d of %d opens read too little, the first: %v", n, opens.Load(), first.Load())
	}
}
