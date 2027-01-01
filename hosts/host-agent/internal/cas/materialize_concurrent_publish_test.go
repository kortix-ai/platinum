package cas

import (
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
)

// A caller whose freshness check went stale while another caller published must
// not delete what the other caller published.
//
// The build host of a fresh template has its flat rootfs.ext4 but no
// .manifest-etag sidecar, so its first two creates both see "manifest changed".
// The freshness check runs OUTSIDE the per-path singleflight. The caller that
// HEADs slower used to os.Remove(rootfsPath) after the faster one had already
// re-published it, and the faster caller's create then booted from a path that
// no longer existed: "template rootfs … missing on this host (not built here)",
// both creates failed-start (giga template.deep.*, dev 2026-10-16).
func TestStaleFreshnessCheckNeverDeletesAPublishedRootfs(t *testing.T) {
	r := newRig(t, "tpl-fresh-build")
	gen1 := generation(0x5a, genSize)
	r.publish(gen1)
	r.seedCache(gen1, "") // the build host: right bytes, no sidecar

	// HEAD #1 (the slow caller) is held until the fast caller has published.
	release := make(chan struct{})
	r.stub.fn = func(n int) (minio.ObjectInfo, error) {
		if n == 1 {
			<-release
		}
		return minio.ObjectInfo{ETag: "etag-current"}, nil
	}

	slowDone := make(chan error, 1)
	go func() { slowDone <- r.materialize(genSize) }()
	// Wait until the slow caller is parked in its HEAD (it has already read
	// the rootfs and the empty sidecar).
	for deadline := time.Now().Add(5 * time.Second); r.stub.count() < 1; {
		if time.Now().After(deadline) {
			t.Fatal("slow caller never reached its HEAD")
		}
		time.Sleep(time.Millisecond)
	}

	// The fast caller: HEAD #2 answers at once, it re-materializes and publishes.
	if err := r.materialize(genSize); err != nil {
		t.Fatalf("fast caller: %v", err)
	}
	r.assertRootfs(gen1, "after the fast caller published")

	// From here on the fast caller's create is booting from this path: it must
	// never disappear, whatever the slow caller decides.
	var missing atomic.Int64
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			if _, err := os.Stat(r.rootfs); err != nil {
				missing.Add(1)
			}
		}
	}()

	close(release)
	if err := <-slowDone; err != nil {
		t.Fatalf("slow caller: %v", err)
	}
	close(stop)
	wg.Wait()

	if n := missing.Load(); n > 0 {
		t.Fatalf("the published rootfs vanished %d times while the slow caller ran: a stale freshness check deleted it", n)
	}
	r.assertRootfs(gen1, "after both callers")
}

// A rootfs of the wrong size is replaced by the atomic rename, not deleted up
// front, so a concurrent reader never sees the path empty.
func TestWrongSizeRootfsIsReplacedNotDeleted(t *testing.T) {
	r := newRig(t, "tpl-wrong-size")
	gen1 := generation(0x33, genSize)
	r.publish(gen1)
	r.seedCache(gen1[:len(gen1)/2], "etag-current")
	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen1, "re-materialized over the truncated copy")
}
