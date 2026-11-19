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
	"archive/tar"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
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
	const rootfsSize = 4096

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
	rootfsPath := filepath.Join(jailDir, "rootfs.ext4")
	if err := os.WriteFile(rootfsPath, make([]byte, rootfsSize), 0o644); err != nil {
		t.Fatalf("write rootfs: %v", err)
	}

	// The complete local generation (sidecar, identity marker, rootfs and memory)
	// matches the immutable refs, so the restore takes its local fast return
	// before acquiring a transfer slot or contacting S3 and never rewrites the
	// memory image. The marker was itself written only after descriptor-validated
	// materialization and durable publication.
	// That return is exactly the cold-memory state under test: the bytes are on
	// disk and nothing put them in this inode's page cache.
	//
	// The HEAD has to succeed for that to happen. Materialize used to fall back
	// to a size-only check when the HEAD failed, so a closed port reached the
	// same fast return; the freshness gate now fails closed (an unresolved HEAD
	// re-materializes rather than trusting a possibly stale replica), so a dead
	// endpoint here would test the re-fetch path instead of the one described
	// above. Any manifest GET means we are on that re-fetch path and the residency
	// assertion below would be measuring the wrong thing, so it is a failure.
	const manifestETag = "b0ba1e7ec0ffee00b0ba1e7ec0ffee00"
	const descriptorETag = "d0ba1e7ec0ffee00d0ba1e7ec0ffee00"
	const sandboxID = "sbx-warm"
	const generation = "1786663000123-0123456789abcdef0123456789abcdef"
	prefix := "test/vms/" + sandboxID + "/generations/" + generation
	rootfsManifestSHA := strings.Repeat("a", 64)
	memoryManifestSHA := strings.Repeat("b", 64)
	sidecarBody := tarBody(t, []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		{"stop-meta.json", tar.TypeReg, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/var/platinum/data/vms/sbx-warm/rootfs.ext4"}`},
	})
	sidecarSum := sha256.Sum256(sidecarBody)
	refs := SnapRefs{
		RootfsManifestKey: prefix + "/rootfs.manifest", RootfsSizeBytes: rootfsSize,
		MemManifestKey: prefix + "/memory.manifest", MemSizeBytes: size,
		SidecarS3Key: prefix + "/sidecar.tar", SidecarSizeBytes: int64(len(sidecarBody)),
		S3Bucket: "test", DescriptorKey: prefix + "/resume-v2.json",
		DescriptorETag: descriptorETag, Generation: generation,
	}
	descriptor := ResumeDescriptorV2{
		Version: resumeDescriptorVersion, SandboxID: sandboxID, Generation: generation,
		CreatedAt: time.Now().UTC().Add(-time.Minute), S3Bucket: refs.S3Bucket,
		Rootfs: resumeDescriptorObject{ManifestKey: refs.RootfsManifestKey, ManifestSHA256: rootfsManifestSHA, LogicalSize: rootfsSize, ChunkSize: 1 << 20},
		Memory: resumeDescriptorObject{ManifestKey: refs.MemManifestKey, ManifestSHA256: memoryManifestSHA, LogicalSize: size, ChunkSize: 1 << 20},
	}
	descriptor.Sidecar.Key = refs.SidecarS3Key
	descriptor.Sidecar.SHA256 = hex.EncodeToString(sidecarSum[:])
	descriptor.Sidecar.Size = int64(len(sidecarBody))
	descriptorBody, err := json.Marshal(descriptor)
	if err != nil {
		t.Fatalf("marshal descriptor: %v", err)
	}

	var unexpected, descriptorGets, sidecarGets atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setObjectHeaders := func(size int, etag string) {
			w.Header().Set("Content-Length", fmt.Sprint(size))
			w.Header().Set("ETag", `"`+etag+`"`)
			w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
			setObjectHeaders(len(descriptorBody), descriptorETag)
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
				return
			}
			if r.Method == http.MethodGet {
				descriptorGets.Add(1)
				_, _ = w.Write(descriptorBody)
				return
			}
		case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
			setObjectHeaders(len(sidecarBody), "sidecar-etag")
			if r.Method == http.MethodGet {
				sidecarGets.Add(1)
				_, _ = w.Write(sidecarBody)
				return
			}
		case strings.HasSuffix(r.URL.Path, "/rootfs.manifest"), strings.HasSuffix(r.URL.Path, "/memory.manifest"):
			setObjectHeaders(4096, manifestETag)
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
				return
			}
		}
		unexpected.Add(1)
		if r.Method != http.MethodHead {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(404)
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
	// Materialize compares both the mutable transport ETag and the immutable
	// descriptor SHA against these sidecars before taking the fast return.
	for path, manifestSHA := range map[string]string{rootfsPath: rootfsManifestSHA, memPath: memoryManifestSHA} {
		if err := os.WriteFile(path+".manifest-etag", []byte(manifestETag), 0o644); err != nil {
			t.Fatalf("write etag sidecar: %v", err)
		}
		if err := os.WriteFile(path+".manifest-sha256", []byte(manifestSHA), 0o644); err != nil {
			t.Fatalf("write sha sidecar: %v", err)
		}
	}
	if err := untarBytesInto(sidecarBody, snapDir); err != nil {
		t.Fatalf("install complete local sidecar: %v", err)
	}
	if err := writeStopSnapIncarnation(snapDir, refs); err != nil {
		t.Fatalf("write incarnation: %v", err)
	}
	if !stopSnapshotMatchesRefs(jailDir, refs) {
		marker, markerErr := readStopSnapIncarnation(snapDir)
		rootInfo, rootErr := os.Lstat(rootfsPath)
		memoryInfo, memoryErr := os.Lstat(memPath)
		t.Fatalf("complete local snapshot does not match immutable refs: marker=%#v markerErr=%v root=%v rootErr=%v memory=%v memoryErr=%v sidecarErr=%v",
			marker, markerErr, rootInfo, rootErr, memoryInfo, memoryErr, validateResumeSidecarDir(snapDir))
	}
	prevS3, prevMat := s3Client, casMat
	t.Cleanup(func() { s3Client, casMat = prevS3, prevMat })
	s3Client = c
	casMat = cas.NewMaterializer(c.Mc(), "test", "")

	evictPageCache(t, memPath)
	if before := residentFraction(t, memPath); before > 0.10 {
		t.Skipf("page cache not evictable here (resident=%.0f%%) — needs a disk-backed TMPDIR, not tmpfs", before*100)
	}

	// The fetch and its strict checks run on every try (warmUntilResident): it
	// must take the local fast return and never contact S3. Only the residency
	// read is retried, because page reclaim on a busy CI runner can evict the
	// freshly warmed 8 MiB before mincore looks (the same family as #3374).
	got := warmUntilResident(t, memPath, func() {
		if err := downloadVMDirFromS3(context.Background(), sandboxID, jailDir, refs); err != nil {
			t.Fatalf("downloadVMDirFromS3: %v", err)
		}
		if n := unexpected.Load(); n > 0 {
			t.Fatalf("%d unexpected request(s) reached S3: the fetch re-materialized instead of "+
				"taking the already-materialized fast return, so page-cache residency here would "+
				"prove nothing about the path that leaves the image cold", n)
		}
		if descriptorGets.Load() != 0 || sidecarGets.Load() != 0 {
			t.Fatalf("local immutable restore contacted S3 (descriptor=%d sidecar=%d)", descriptorGets.Load(), sidecarGets.Load())
		}
	}, [2]int64{0, size})

	if after := got[0]; after < 0.95 {
		t.Fatalf("guest RAM image only %.0f%% page-cache resident after the S3 resume fetch; "+
			"CH restores it with memory_restore_mode=ondemand, so each UFFD fault becomes a disk read "+
			"while the vCPUs run", after*100)
	}
}
