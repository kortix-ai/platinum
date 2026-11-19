package main

import (
	"bufio"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

// Eager mlockall faults the large, initially sparse BSS and runtime indexes on
// one thread. Populate only anonymous writable memory beside that thread's
// eventual lock, using spare guest CPUs. MADV_POPULATE_WRITE never changes a
// mapping's contents or permissions. In particular it is not a userspace write
// through an address borrowed from /proc, and cannot race an unmap into a Go
// memory access. Unsupported advice and stale mappings are harmless errors:
// mlockall(MCL_CURRENT) still runs, unchanged, after every worker finishes.
// No FIPS, entropy, or other runtime setting is changed.
func prefaultAnonymousControlMemory() {
	workers := min(runtime.NumCPU(), 4)
	if workers < 2 {
		return
	}
	f, err := os.Open("/proc/self/maps")
	if err != nil {
		return
	}
	ranges := anonymousControlRanges(f, uint64(os.Getpagesize()))
	_ = f.Close()
	populateControlRanges(ranges, workers, func(r controlAnonRange) {
		_, _, _ = unix.Syscall(unix.SYS_MADVISE, r.start, r.length, unix.MADV_POPULATE_WRITE)
	})
}

type controlAnonRange struct {
	start  uintptr
	length uintptr
}

// Keep the hint bounded, including on a re-exec of a large live agent. The
// ordinary lock is authoritative; skipping any range never skips its lock.
func anonymousControlRanges(r io.Reader, page uint64) []controlAnonRange {
	const minimum = uint64(1 << 20)
	const chunk = uint64(2 << 20)
	budget := uint64(128 << 20)
	if page == 0 || chunk%page != 0 {
		return nil
	}
	var out []controlAnonRange
	s := bufio.NewScanner(r)
	for s.Scan() {
		f := strings.Fields(s.Text())
		if len(f) < 5 || f[1] != "rw-p" || f[3] != "00:00" || f[4] != "0" {
			continue // Never file-backed, shared, read-only, or PROT_NONE memory.
		}
		bounds := strings.Split(f[0], "-")
		if len(bounds) != 2 {
			continue
		}
		start, e1 := strconv.ParseUint(bounds[0], 16, 64)
		end, e2 := strconv.ParseUint(bounds[1], 16, 64)
		if e1 != nil || e2 != nil || start == 0 || end <= start || start%page != 0 || end%page != 0 || uint64(uintptr(end)) != end {
			continue
		}
		length := end - start
		if length < minimum || length > budget {
			continue
		}
		budget -= length
		for start < end {
			n := min(chunk, end-start)
			out = append(out, controlAnonRange{uintptr(start), uintptr(n)})
			start += n
		}
	}
	return out
}

func populateControlRanges(ranges []controlAnonRange, workers int, populate func(controlAnonRange)) {
	if workers < 1 || len(ranges) == 0 {
		return
	}
	jobs := make(chan controlAnonRange)
	var wg sync.WaitGroup
	for i := 0; i < min(workers, len(ranges)); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for r := range jobs {
				populate(r)
			}
		}()
	}
	for _, r := range ranges {
		jobs <- r
	}
	close(jobs)
	wg.Wait()
}
