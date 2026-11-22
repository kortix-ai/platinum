//go:build linux

package cas

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	"golang.org/x/sys/unix"
)

// A real FIFO makes read ordering observable without a latency threshold: the
// object server releases the local record only while serving the target GET.
// A serial implementation has no reader yet and cannot obtain the seed.
func TestSeedRecordReadStartsBeforeManifestReturns(t *testing.T) {
	seedCopyForTest(t)
	r := newRig(t, "seed-preload-order")
	data := bytes.Repeat([]byte{0x61}, 10*ChunkSize)
	root := filepath.Join(r.dir, "templates")
	p := makeTestSeed(t, root, data) + seedSuffix + ".json"
	record, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if err = unix.Mkfifo(p, 0600); err != nil {
		t.Fatal(err)
	}
	r.publish(data)
	r.m.seedTemplateRoot = root
	var once sync.Once
	readerSeen := false
	r.fake.beforeGet = func(key string, _ int) {
		if key != r.manifest {
			return
		}
		once.Do(func() {
			until := time.Now().Add(2 * time.Second)
			for time.Now().Before(until) {
				fd, e := unix.Open(p, unix.O_WRONLY|unix.O_NONBLOCK, 0)
				if e == nil {
					f := os.NewFile(uintptr(fd), p)
					_, e = f.Write(record)
					f.Close()
					if e != nil {
						t.Errorf("release record: %v", e)
					} else {
						readerSeen = true
					}
					return
				}
				if e != unix.ENXIO {
					t.Errorf("FIFO writer: %v", e)
					break
				}
				time.Sleep(time.Millisecond)
			}
			// Ensure a serial control returns rather than hanging on a FIFO later.
			os.Remove(p)
		})
	}
	ctx := chunkclass.WithClass(context.Background(), chunkclass.SnapRootfs)
	if err := r.m.MaterializeWith(ctx, MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: r.rootfs, ExpectedSize: int64(len(data))}); err != nil {
		t.Fatal(err)
	}
	if !readerSeen {
		t.Fatal("target GET returned without any concurrent seed record reader")
	}
	r.assertRootfs(data, "preloaded seed exact bytes")
	if gets := r.fake.getCount(); gets != 1 {
		t.Fatalf("GETs=%d, expected only manifest", gets)
	}
}
