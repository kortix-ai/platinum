//go:build linux

package ublk

import (
	"encoding/binary"
	"fmt"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The drop is the queue thread's alone: a goroutine locked to a thread that
// dropped CAP_SYS_ADMIN leaves every other thread, and any thread the
// runtime starts afterwards, with it.
func TestQueueThreadAdminDropStaysOnItsThread(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	if ok, err := threadHasAdmin(); err != nil || !ok {
		t.Skipf("no CAP_SYS_ADMIN to drop (%v)", err)
	}
	dropped := make(chan bool)
	release := make(chan struct{})
	go func() {
		runtime.LockOSThread() // never unlocked: the thread dies with the goroutine
		if err := dropQueueThreadAdmin(); err != nil {
			t.Error(err)
		}
		ok, _ := threadHasAdmin()
		dropped <- !ok
		<-release
	}()
	if !<-dropped {
		t.Fatal("the queue thread still has CAP_SYS_ADMIN")
	}
	// Elsewhere, on many threads, including new ones started meanwhile.
	var wg sync.WaitGroup
	var without atomic.Int32
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			time.Sleep(time.Millisecond)
			if ok, _ := threadHasAdmin(); !ok {
				without.Add(1)
			}
		}()
	}
	wg.Wait()
	close(release)
	if n := without.Load(); n != 0 {
		t.Fatalf("%d other thread(s) lost CAP_SYS_ADMIN", n)
	}
}

// The host never scans a tenant's disk for partitions: a disk whose first
// sector holds a valid MBR with one partition gets no ublkbNp1, and no read
// reaches the server before anything opens the disk. Needs root and ublk_drv.
func TestHostDoesNotScanATenantDiskForPartitions(t *testing.T) {
	if os.Geteuid() != 0 || !Available() {
		t.Skip("needs root and ublk_drv")
	}
	const size = 64 << 20
	backing := make([]byte, size)
	// MBR: one Linux partition from sector 2048 to the end, and the 0x55AA
	// signature. The kernel's msdos parser would add it as ublkbNp1.
	pe := backing[446:]
	pe[4] = 0x83
	binary.LittleEndian.PutUint32(pe[8:], 2048)
	binary.LittleEndian.PutUint32(pe[12:], size/512-2048)
	backing[510], backing[511] = 0x55, 0xAA

	var mu sync.Mutex
	var reads atomic.Int64
	h := func(r *Request) int32 {
		mu.Lock()
		defer mu.Unlock()
		switch r.Op {
		case OpRead:
			reads.Add(1)
			copy(r.Buf, backing[r.Off:r.Off+int64(r.Len)])
		case OpWrite:
			copy(backing[r.Off:], r.Buf[:r.Len])
		case OpFlush:
		default:
			return -int32(syscall.EOPNOTSUPP)
		}
		return int32(r.Len)
	}
	dev, err := Create(Config{DevID: -1, Queues: 2, Depth: 16, MaxIO: 512 << 10, Size: size, Recovery: true}, h)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	defer func() { _ = dev.Stop() }()

	part := fmt.Sprintf("/sys/block/ublkb%d/ublkb%dp1", dev.ID, dev.ID)
	time.Sleep(500 * time.Millisecond) // a scan, had there been one, is long done
	if _, err := os.Stat(part); err == nil {
		t.Fatalf("%s exists: the host scanned the tenant's partition table", part)
	}
	if n := reads.Load(); n != 0 {
		t.Fatalf("the server saw %d read(s) before anything opened the disk", n)
	}

	// And the disk serves I/O as before: the tenant's MBR reads back.
	f, err := os.Open(fmt.Sprintf("/dev/ublkb%d", dev.ID))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	b := make([]byte, 512)
	if _, err := f.ReadAt(b, 0); err != nil {
		t.Fatal(err)
	}
	if b[510] != 0x55 || b[511] != 0xAA {
		t.Fatalf("sector 0 read back wrong: % x", b[508:512])
	}
}
