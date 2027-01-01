package client2

import (
	"bytes"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A write that fits in the volume's room never fails ENOSPC because
// another mount holds that room as unused budget: one mount writes 900 MiB
// of a 1 GiB volume and is left holding the rest; the file API's writer
// then puts 64 files of 1 MiB from 16 goroutines at once. They wait for the
// other mount to hand its budget back instead of being refused (a false
// "volume is full" that a retry got past).
func TestQuotaHeldBudgetIsWaitedFor(t *testing.T) {
	oldRenew, oldWait := grantRenew, quotaWait
	grantRenew, quotaWait = time.Second, 10*time.Second
	defer func() { grantRenew, quotaWait = oldRenew, oldWait }()
	kv, srvs, mk := quotaRig(t, 1)
	if err := metad.SetQuota(kv, "sfstest", "qv", 1<<30); err != nil {
		t.Fatal(err)
	}
	other := mk(0, "sandbox", false)
	root := uint64(wire2.RootIno)
	big, _ := other.LibCreate(root, "big", 0o644)
	if _, e := other.LibWriteFrom(big, bytes.NewReader(make([]byte, 900<<20))); e != 0 {
		t.Fatal(e)
	}
	c := mk(0, "files-api/qv", false)
	if h := other.quotaStats(); h["limit"].(int64)-h["consumed"].(int64) < 64<<20 {
		t.Fatalf("the other mount holds %v: not the room the writes need", h)
	}
	var wg sync.WaitGroup
	var nospc atomic.Int64
	for w := 0; w < 16; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for n := 0; n < 4; n++ {
				ino, e := c.LibCreate(root, fmt.Sprintf("f-%d-%d", w, n), 0o644)
				if e != 0 {
					t.Errorf("create: %v", e)
					return
				}
				_, e = c.LibWriteFrom(ino, bytes.NewReader(bytes.Repeat([]byte{byte(w)}, 1<<20)))
				if e == syscall.ENOSPC {
					nospc.Add(1)
				} else if e != 0 {
					t.Errorf("write: %v", e)
				}
			}
		}(w)
	}
	wg.Wait()
	st := c.quotaStats()
	t.Logf("writer quota %v", st)
	if n := nospc.Load(); n > 0 {
		t.Fatalf("%d writes refused ENOSPC on a volume with room for all of them", n)
	}
	if st["waits"].(int64) == 0 {
		t.Fatal("no write waited: the other mount's held budget was not in the way (the test lost its point)")
	}
	u, err := srvs[0].Usage("qv", false)
	if err != nil {
		t.Fatal(err)
	}
	if u.Bytes != 964<<20 {
		t.Fatalf("volume holds %d bytes, want %d", u.Bytes, 964<<20)
	}
	// and a volume that is truly full still refuses at once
	ino, _ := c.LibCreate(root, "too-big", 0o644)
	t0 := time.Now()
	if _, e := c.LibWriteFrom(ino, bytes.NewReader(make([]byte, 128<<20))); e != syscall.ENOSPC {
		t.Fatalf("a write past the quota: %v, want ENOSPC", e)
	}
	if d := time.Since(t0); d > quotaWait/2 {
		t.Fatalf("a full volume's refusal took %v", d)
	}
}
