//go:build linux

package main

// The guest-RAM image an S3-backed resume pulls down must be page-cache
// resident when downloadVMDirFromS3 returns. loadAndResume hands the file to CH
// with memory_restore_mode=ondemand, so its UFFD handler faults guest RAM out of
// it *while the vCPUs run*: a cold file turns every fault into a disk read and
// the guest crawls (17 s to first response vs ~2.5 s warm — main.go:815).
//
// This used to hold by accident, because materialize pwrote every chunk into the
// destination and left the pages dirty-then-clean in its page cache. It stopped
// holding the moment assembly could take a path that doesn't write the bytes
// (extent cloning invalidates the destination range instead of populating it,
// and the "already materialized" fast return never touches the bytes at all), so
// it is pinned here rather than left as an emergent property of how chunks land.

import (
	"context"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"golang.org/x/sys/unix"
)

// residentFraction reports what share of path's pages are in the page cache,
// via mincore(2) over a read-only mapping. Mapping alone populates nothing, so
// measuring does not perturb what it measures.
func residentFraction(t *testing.T, path string) float64 {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	n := int(fi.Size())
	if n == 0 {
		t.Fatalf("%s is empty", path)
	}
	m, err := unix.Mmap(int(f.Fd()), 0, n, unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		t.Fatalf("mmap %s: %v", path, err)
	}
	defer unix.Munmap(m)
	vec := make([]byte, (n+os.Getpagesize()-1)/os.Getpagesize())
	// x/sys/unix has no Mincore wrapper; the raw syscall is three arguments.
	if _, _, errno := unix.Syscall(unix.SYS_MINCORE,
		uintptr(unsafe.Pointer(&m[0])), uintptr(len(m)), uintptr(unsafe.Pointer(&vec[0]))); errno != 0 {
		t.Fatalf("mincore %s: %v", path, errno)
	}
	resident := 0
	for _, b := range vec {
		if b&1 == 1 {
			resident++
		}
	}
	return float64(resident) / float64(len(vec))
}

// evictPageCache puts path into the state a clone-assembled (or already-present)
// memory image is in: bytes on disk, nothing in this inode's page cache.
func evictPageCache(t *testing.T, path string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	if err := unix.Fsync(int(f.Fd())); err != nil {
		t.Fatalf("fsync %s: %v", path, err)
	}
	if err := unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED); err != nil {
		t.Fatalf("fadvise DONTNEED %s: %v", path, err)
	}
}

func TestS3ResumeLeavesGuestRAMImageResident(t *testing.T) {
	const size = 8 << 20

	dir := t.TempDir()
	jailDir := filepath.Join(dir, "vms", "sbx-warm")
	snapDir := filepath.Join(jailDir, "stop-snap")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand: %v", err)
	}
	memPath := filepath.Join(snapDir, "memory-ranges")
	if err := os.WriteFile(memPath, buf, 0o644); err != nil {
		t.Fatalf("write memory-ranges: %v", err)
	}

	// The only S3 call this test permits is the freshness HEAD, and it answers
	// with the ETag already recorded in the sidecar — so Materialize takes its
	// already-materialized fast return and never writes a byte. That return is
	// exactly the cold-destination state under test: the bytes are on disk and
	// nothing put them in this inode's page cache.
	//
	// The HEAD has to succeed for that to happen. Materialize used to fall back
	// to a size-only check when the HEAD failed, so a closed port reached the
	// same fast return; the freshness gate now fails closed (an unresolved HEAD
	// re-materializes rather than trusting a possibly stale replica), so a dead
	// endpoint here would test the re-fetch path instead of the one described
	// above. Anything other than a HEAD reaching the server means we are on that
	// re-fetch path and the residency assertion below would be measuring the
	// wrong thing — so it is a failure, not a detail.
	const manifestETag = "b0ba1e7ec0ffee00b0ba1e7ec0ffee00"
	var nonHead atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			nonHead.Add(1)
			w.WriteHeader(500)
			return
		}
		w.Header().Set("Content-Length", "4096")
		w.Header().Set("ETag", `"`+manifestETag+`"`)
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.WriteHeader(200)
	}))
	t.Cleanup(srv.Close)
	c, err := s3.New(s3.Config{
		Endpoint: strings.TrimPrefix(srv.URL, "http://"),
		Region:   "fr-par", // set, so minio skips the bucket-location round trip
		Bucket:   "test", AccessKey: "k", SecretKey: "s", UseSSL: false,
	})
	if err != nil {
		t.Fatalf("s3 client: %v", err)
	}
	// The sidecar Materialize compares the HEAD against. Written next to the
	// image, as doMaterialize leaves it after a real fetch.
	if err := os.WriteFile(memPath+".manifest-etag", []byte(manifestETag), 0o644); err != nil {
		t.Fatalf("write etag sidecar: %v", err)
	}
	prevS3, prevMat := s3Client, casMat
	t.Cleanup(func() { s3Client, casMat = prevS3, prevMat })
	s3Client = c
	casMat = cas.NewMaterializer(c.Mc(), "test", "")

	evictPageCache(t, memPath)
	if before := residentFraction(t, memPath); before > 0.10 {
		t.Skipf("page cache not evictable here (resident=%.0f%%) — needs a disk-backed TMPDIR, not tmpfs", before*100)
	}

	refs := SnapRefs{
		MemManifestKey: "test/vms/sbx-warm/memory.manifest.json",
		MemSizeBytes:   size,
	}
	if err := downloadVMDirFromS3(context.Background(), "sbx-warm", jailDir, refs); err != nil {
		t.Fatalf("downloadVMDirFromS3: %v", err)
	}
	if n := nonHead.Load(); n > 0 {
		t.Fatalf("%d non-HEAD request(s) reached S3: the fetch re-materialized instead of "+
			"taking the already-materialized fast return, so page-cache residency here would "+
			"prove nothing about the path that leaves the image cold", n)
	}

	if after := residentFraction(t, memPath); after < 0.95 {
		t.Fatalf("guest RAM image only %.0f%% page-cache resident after the S3 resume fetch; "+
			"CH restores it with memory_restore_mode=ondemand, so each UFFD fault becomes a disk read "+
			"while the vCPUs run", after*100)
	}
}
