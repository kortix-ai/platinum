//go:build linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestWarmExtentSendfileContinuesShortTransfersAndInterrupts(t *testing.T) {
	const start = int64(8192)
	var offsets []int64
	calls := 0
	got := warmExtentSendfile(10, 11, start, 10, func(dst, src int, off *int64, n int) (int, error) {
		if dst != 10 || src != 11 {
			t.Fatal("descriptor identity changed")
		}
		offsets = append(offsets, *off)
		calls++
		switch calls {
		case 1:
			return 0, unix.EINTR
		case 2:
			*off += 3
			return 3, nil
		case 3:
			*off += 2
			return 2, unix.EINTR
		default:
			if n != 5 {
				t.Fatalf("remaining=%d want5", n)
			}
			*off += 5
			return 5, nil
		}
	})
	if got != 10 || calls != 4 {
		t.Fatalf("read=%d calls=%d", got, calls)
	}
	want := []int64{start, start, start + 3, start + 5}
	for i := range want {
		if offsets[i] != want[i] {
			t.Fatalf("offsets=%v", offsets)
		}
	}
}

func TestWarmExtentSendfileReturnsOnlyCompletedPrefixForFallback(t *testing.T) {
	for _, tc := range []struct {
		name string
		n    int
		err  error
	}{
		{"unsupported", 0, unix.EINVAL}, {"no_progress", 0, nil}, {"partial_error", 2, unix.EIO},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			got := warmExtentSendfile(10, 11, 100, 9, func(_, _ int, off *int64, n int) (int, error) {
				calls++
				if calls == 1 {
					return 3, nil
				}
				if *off != 103 || n != 6 {
					t.Fatalf("fallback boundary offset=%d n=%d", *off, n)
				}
				return tc.n, tc.err
			})
			if got != int64(3+tc.n) || calls != 2 {
				t.Fatalf("read=%d calls=%d", got, calls)
			}
		})
	}
}

func TestWarmExtentSendfileBoundsEveryTransfer(t *testing.T) {
	var total int64
	const size = int64(9<<20) + 7
	got := warmExtentSendfile(10, 11, 17, size, func(_, _ int, off *int64, n int) (int, error) {
		if n <= 0 || n > 4<<20 || *off != 17+total || int64(n) > size-total {
			t.Fatalf("off=%d n=%d total=%d", *off, n, total)
		}
		total += int64(n)
		return n, nil
	})
	if got != size {
		t.Fatalf("read=%d", got)
	}
}

// Do not accept a successful syscall as proof of warming: the destination
// discards bytes, but the source DATA pages must actually be in page cache.
func TestWarmExtentSendfileActuallyPopulatesSourcePages(t *testing.T) {
	path := filepath.Join(t.TempDir(), "memory")
	writeAt(t, path, 0, 8<<20)
	dropCache(t, path)
	if r := residentRange(t, path, 0, 8<<20); r > 0.01 {
		t.Skipf("filesystem did not evict source pages (%.0f%% resident); cannot prove cold-page population", 100*r)
	}
	src, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	sink, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer sink.Close()
	if _, err := src.Seek(123, 0); err != nil {
		t.Fatal(err)
	}
	tries := 0
	// The warm is checked strictly on every try; its pages still being cached
	// when the check looks is requireResident's call on a busy runner (Nightly
	// 2026-11-19: 60% resident right after this 8 MiB warm, on the CI runner).
	requireResident(t, func() (int64, string) {
		if tries++; tries > 1 {
			dropCache(t, path) // cold again
		}
		got := warmExtentSendfile(int(sink.Fd()), int(src.Fd()), 0, 8<<20, unix.Sendfile)
		if got != 8<<20 {
			t.Fatalf("sendfile completed %d bytes", got)
		}
		if off, err := src.Seek(0, 1); err != nil || off != 123 {
			t.Fatalf("source offset changed: %d %v", off, err)
		}
		if r := residentRange(t, path, 0, 8<<20); r < 0.99 {
			return int64((1 - r) * float64(8<<20)), fmt.Sprintf("source data only %.0f%% resident", 100*r)
		}
		return 0, ""
	})
}
