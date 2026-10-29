//go:build linux

package ublk

import (
	"bytes"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// A device serves real block IO through its queues, and between requests no
// queue thread sleeps in io_uring_enter's completion wait. On kernel 6.8 that
// wait counts as iowait while the ring has requests in flight, and a queue
// always has its FETCH commands in flight: every queue thread of every mounted
// volume read as a task stalled on I/O, and /proc/pressure/io sat at 72-99 %
// on hosts whose disks were idle (prod 2026-10-28: 80 queue threads,
// procs_blocked 80, NVMe util 0.1 %). Needs root and ublk_drv.
func TestQueuesServeIOAndIdleOutsideIOWait(t *testing.T) {
	if os.Geteuid() != 0 || !Available() {
		t.Skip("needs root and ublk_drv")
	}
	const size = 64 << 20
	backing := make([]byte, size)
	var mu sync.Mutex
	var served atomic.Int64
	h := func(r *Request) int32 {
		served.Add(1)
		mu.Lock()
		defer mu.Unlock()
		switch r.Op {
		case OpRead:
			copy(r.Buf, backing[r.Off:r.Off+int64(r.Len)])
		case OpWrite:
			copy(backing[r.Off:], r.Buf[:r.Len])
		case OpFlush:
		case OpDiscard, OpWriteZeroes:
			clear(backing[r.Off : r.Off+int64(r.Len)])
		default:
			return -int32(syscall.EOPNOTSUPP)
		}
		return int32(r.Len)
	}
	dev, err := Create(Config{DevID: -1, Queues: 2, Depth: 16, MaxIO: 512 << 10, Size: size}, h)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	stopped := false
	defer func() {
		if !stopped {
			_ = dev.Stop()
		}
	}()

	path := fmt.Sprintf("/dev/ublkb%d", dev.ID)
	var f *os.File
	for deadline := time.Now().Add(10 * time.Second); ; {
		f, err = os.OpenFile(path, os.O_RDWR|syscall.O_DIRECT, 0)
		if err == nil || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()

	// O_DIRECT needs aligned buffers: anonymous mappings are page aligned.
	aligned := func(n int) []byte {
		b, err := syscall.Mmap(-1, 0, n, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANONYMOUS)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { syscall.Munmap(b) })
		return b
	}

	// Eight writers, each on its own 8 MiB stripe, in random block sizes from
	// 4 KiB to 512 KiB, so both queues see concurrent, multi-tag traffic.
	const stripe = size / 8
	want := make([]byte, size)
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(w)))
			buf := aligned(512 << 10)
			for off := int64(w) * stripe; off < int64(w+1)*stripe; {
				n := int64(4096 << rng.Intn(8))
				if off+n > int64(w+1)*stripe {
					n = int64(w+1)*stripe - off
				}
				rng.Read(buf[:n])
				copy(want[off:], buf[:n])
				if _, err := f.WriteAt(buf[:n], off); err != nil {
					errs <- fmt.Errorf("write %d+%d: %w", off, n, err)
					return
				}
				off += n
			}
		}(w)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatalf("fsync: %v", err)
	}
	got := aligned(size)
	if _, err := f.ReadAt(got, 0); err != nil {
		t.Fatalf("read back: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("read back differs from what was written")
	}
	mu.Lock()
	same := bytes.Equal(backing, want)
	mu.Unlock()
	if !same {
		t.Fatal("the handler's backing store differs from what was written")
	}
	if served.Load() < 16 {
		t.Fatalf("handler served %d requests", served.Load())
	}

	// Idle: no thread of this process waits in io_cqring_wait.
	time.Sleep(200 * time.Millisecond)
	tasks, _ := filepath.Glob("/proc/self/task/*/wchan")
	var inWait []string
	for _, p := range tasks {
		b, _ := os.ReadFile(p)
		if strings.TrimSpace(string(b)) == "io_cqring_wait" {
			inWait = append(inWait, p)
		}
	}
	if len(inWait) > 0 {
		t.Fatalf("%d thread(s) idle in io_cqring_wait (counted as iowait on 6.8): %v", len(inWait), inWait)
	}

	// A stop still wakes the sleeping queues: they see their aborts and exit.
	start := time.Now()
	f.Close()
	if err := dev.Stop(); err != nil {
		t.Fatalf("stop: %v", err)
	}
	stopped = true
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("stop took %v (the queues did not wake for their aborts)", took)
	}
}
