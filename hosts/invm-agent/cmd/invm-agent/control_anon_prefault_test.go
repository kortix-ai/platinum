package main

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

func TestAnonymousControlRanges(t *testing.T) {
	maps := `00400000-00800000 r-xp 00000000 fd:00 2 /agent
00800000-00c00000 rw-p 00000000 fd:00 2 /agent
01000000-01400000 rw-p 00000000 00:00 0
02000000-02400000 rw-p 00000000 00:00 0 [anon: Go: heap index]
03000000-03400000 ---p 00000000 00:00 0
04000000-04400000 rw-s 00000000 00:00 0
05000000-05020000 rw-p 00000000 00:00 0 [stack]
06000001-06400000 rw-p 00000000 00:00 0
07000000-06000000 rw-p 00000000 00:00 0
bogus rw-p 0 00:00 0
`
	got := anonymousControlRanges(strings.NewReader(maps), 4096)
	want := []controlAnonRange{{0x1000000, 2 << 20}, {0x1200000, 2 << 20}, {0x2000000, 2 << 20}, {0x2200000, 2 << 20}}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got %+v want %+v", got, want)
	}
	if len(anonymousControlRanges(strings.NewReader(maps), 0)) != 0 {
		t.Fatal("invalid page size accepted")
	}
}

func TestAnonymousControlBudget(t *testing.T) {
	var b strings.Builder
	for i := 0; i < 20; i++ {
		fmt.Fprintf(&b, "%x-%x rw-p 0 00:00 0\n", 0x10000000+i*(32<<20), 0x10000000+(i+1)*(32<<20))
	}
	var total uintptr
	for _, r := range anonymousControlRanges(strings.NewReader(b.String()), 4096) {
		total += r.length
	}
	if total != 128<<20 {
		t.Fatalf("population budget = %d", total)
	}
}

func TestAnonymousControlPopulationJoinsAndCoversOnce(t *testing.T) {
	ranges := []controlAnonRange{{1, 1}, {2, 1}, {3, 1}, {4, 1}}
	entered := make(chan struct{}, 4)
	release := make(chan struct{})
	done := make(chan struct{})
	var mu sync.Mutex
	counts := map[uintptr]int{}
	go func() {
		populateControlRanges(ranges, 2, func(r controlAnonRange) {
			entered <- struct{}{}
			<-release
			mu.Lock()
			counts[r.start]++
			mu.Unlock()
		})
		close(done)
	}()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	for i := 0; i < 2; i++ {
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("workers not parallel")
		}
	}
	select {
	case <-done:
		t.Fatal("returned before completion")
	default:
	}
	close(release)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("did not join")
	}
	for _, r := range ranges {
		if counts[r.start] != 1 {
			t.Fatalf("range coverage=%v", counts)
		}
	}
}

func TestAnonymousPopulationPreservesContentsAndPermissions(t *testing.T) {
	b, err := unix.Mmap(-1, 0, 4<<20, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_ANON|unix.MAP_PRIVATE)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Munmap(b)
	for i := 0; i < len(b); i += 4096 {
		b[i] = byte(i / 4096)
	}
	start := uintptr(unsafe.Pointer(&b[0]))
	var adviceErr unix.Errno
	populateControlRanges([]controlAnonRange{{start, uintptr(len(b))}}, 2, func(r controlAnonRange) {
		_, _, adviceErr = unix.Syscall(unix.SYS_MADVISE, r.start, r.length, unix.MADV_POPULATE_WRITE)
	})
	if adviceErr == unix.EINVAL || adviceErr == unix.ENOSYS {
		t.Skip("kernel lacks optional MADV_POPULATE_WRITE")
	}
	if adviceErr != 0 {
		t.Fatal(adviceErr)
	}
	for i := 0; i < len(b); i++ {
		want := byte(0)
		if i%4096 == 0 {
			want = byte(i / 4096)
		}
		if b[i] != want {
			t.Fatalf("content changed at %d", i)
		}
	}
	// Read-only mappings are never selected; the syscall also cannot turn one
	// writable. No unsafe userspace access is ever used by the implementation.
	if err := unix.Mprotect(b, unix.PROT_READ); err != nil {
		t.Fatal(err)
	}
	_, _, errno := unix.Syscall(unix.SYS_MADVISE, start, uintptr(len(b)), unix.MADV_POPULATE_WRITE)
	if errno == 0 {
		t.Fatal("population unexpectedly accepted read-only memory")
	}
}
