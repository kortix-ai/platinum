package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

const reuseGen = "1786663000123-0123456789abcdef0123456789abcdef"
const reuseToken = "cmd_00000000000000000000000001"

// plainCopyClone stands in for FICLONE on a filesystem without reflink. It
// only reads the source, so it moves none of the source's fingerprint.
func plainCopyClone(_ string, src, dst string, _ bool) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, b, 0o644)
}

func withCloner(t *testing.T, fn func(string, string, string, bool) error) {
	t.Helper()
	prev := cloneEvictedRootfs
	cloneEvictedRootfs = fn
	t.Cleanup(func() { cloneEvictedRootfs = prev })
}

func randomBytes(t *testing.T, n int) []byte {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return b
}

// intactPushedPair lays out what a pushed, not-yet-evicted stop leaves in a
// jail: the rootfs, a complete memory pair, and a marker carrying this
// capture's token and its published generation.
func intactPushedPair(t *testing.T, jail string, rootfs []byte, diskOnly bool) string {
	t.Helper()
	snap := filepath.Join(jail, "stop-snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	meta := `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/x/rootfs.ext4"`
	if diskOnly {
		meta += `,"disk_only":true`
	}
	for name, body := range map[string]string{
		"config.json":    `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`,
		"state.json":     `{"device_manager":{"id":"fixture"}}`,
		"stop-meta.json": meta + "}",
	} {
		if err := os.WriteFile(filepath.Join(snap, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(snap, "memory-ranges"), make([]byte, 1<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeStopSnapIncarnation(snap, SnapRefs{Generation: reuseGen, CaptureToken: reuseToken}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), rootfs, 0o644); err != nil {
		t.Fatal(err)
	}
	return snap
}

func evictOnly(t *testing.T, id string) {
	t.Helper()
	prevFn := evictableStopSnaps
	t.Cleanup(func() { evictableStopSnaps = prevFn })
	evictableStopSnaps = func(time.Duration, int, bool) ([]string, error) { return []string{id}, nil }
	if n, _ := evictPushedStopSnaps(time.Hour, "test"); n != 1 {
		t.Fatalf("evicted %d, want 1", n)
	}
}

func useDataRoot(t *testing.T) {
	t.Helper()
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
}

func TestEvictionRecordsAnIntactPublishedPairAndKeepsItsDisk(t *testing.T) {
	useDataRoot(t)
	id := "sbx_reuse_record"
	jail := filepath.Join(dataRoot, "vms", id)
	rootfs := randomBytes(t, 4096)
	intactPushedPair(t, jail, rootfs, false)
	want, err := statRootfsFingerprint(filepath.Join(jail, "rootfs.ext4"))
	if err != nil {
		t.Fatal(err)
	}

	evictOnly(t, id)

	if _, err := os.Stat(filepath.Join(jail, "stop-snap")); !os.IsNotExist(err) {
		t.Fatal("the memory pair was not evicted")
	}
	if got, _ := os.ReadFile(filepath.Join(jail, "rootfs.ext4")); !bytes.Equal(got, rootfs) {
		t.Fatal("eviction touched the rootfs")
	}
	rec, err := readEvictedStopCapture(jail)
	if err != nil {
		t.Fatalf("no reuse record after evicting an intact published pair: %v", err)
	}
	if rec.Generation != reuseGen || rec.CaptureToken != reuseToken || rec.Rootfs != want {
		t.Fatalf("record %+v does not name the evicted capture and its rootfs %+v", rec, want)
	}
}

func TestEvictionRecordsNothingItCannotProve(t *testing.T) {
	cases := map[string]func(t *testing.T, jail string){
		// A resume consumed the image (stop-meta disk_only, written before CH
		// ran): the guest may have written the disk since.
		"consumed by a resume": func(t *testing.T, jail string) {
			intactPushedPair(t, jail, randomBytes(t, 4096), true)
		},
		// The push never landed for this capture: no generation names its bytes.
		"unpublished capture": func(t *testing.T, jail string) {
			snap := intactPushedPair(t, jail, randomBytes(t, 4096), false)
			if err := writeLocalStopCapture(snap, reuseToken); err != nil {
				t.Fatal(err)
			}
		},
		// A record from an older capture must not outlive this eviction.
		"stale record from an older capture": func(t *testing.T, jail string) {
			snap := intactPushedPair(t, jail, randomBytes(t, 4096), false)
			if err := writeLocalStopCapture(snap, reuseToken); err != nil {
				t.Fatal(err)
			}
			if err := writeJSONDurable(evictedStopCapturePath(jail), evictedStopCapture{
				Version: evictedStopCaptureVersion, Generation: "1786000000000-0123456789abcdef0123456789abcdef"}); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			useDataRoot(t)
			id := "sbx_reuse_norecord"
			jail := filepath.Join(dataRoot, "vms", id)
			setup(t, jail)
			evictOnly(t, id)
			if _, err := os.Stat(evictedStopCapturePath(jail)); !os.IsNotExist(err) {
				t.Fatalf("a reuse record exists for a pair that cannot be proven intact (stat err=%v)", err)
			}
		})
	}
}

// evictedJail is a jail as the evictor leaves it: the rootfs and the record.
func evictedJail(t *testing.T, rootfs []byte) string {
	t.Helper()
	useDataRoot(t)
	id := "sbx_reuse_jail"
	jail := filepath.Join(dataRoot, "vms", id)
	intactPushedPair(t, jail, rootfs, false)
	evictOnly(t, id)
	if _, err := readEvictedStopCapture(jail); err != nil {
		t.Fatal(err)
	}
	return jail
}

func TestReuseEvictedRootfsOnlyForTheProvenSameBytes(t *testing.T) {
	refs := SnapRefs{Generation: reuseGen, CaptureToken: reuseToken, RootfsSizeBytes: 4096}
	sha := strings.Repeat("a", 64)
	cases := []struct {
		name    string
		mutate  func(t *testing.T, jail string, refs *SnapRefs)
		cloner  func(string, string, string, bool) error
		wantOK  bool
		wantWhy string
	}{
		{"same capture", nil, nil, true, rootfsReuseSameCapture},
		{"refs without a token still match by generation", func(t *testing.T, _ string, r *SnapRefs) { r.CaptureToken = "" }, nil, true, rootfsReuseSameCapture},
		{"another generation", func(t *testing.T, _ string, r *SnapRefs) {
			r.Generation = "1786663000999-0123456789abcdef0123456789abcdef"
		}, nil, false, rootfsReuseOtherGeneration},
		{"another capture token", func(t *testing.T, _ string, r *SnapRefs) { r.CaptureToken = "cmd_00000000000000000000000002" }, nil, false, rootfsReuseOtherCapture},
		{"rootfs written after eviction", func(t *testing.T, jail string, _ *SnapRefs) {
			time.Sleep(20 * time.Millisecond) // past the coarse timestamp tick
			f, err := os.OpenFile(filepath.Join(jail, "rootfs.ext4"), os.O_WRONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.WriteAt([]byte{0xff}, 100); err != nil {
				t.Fatal(err)
			}
			f.Close()
		}, nil, false, rootfsReuseRootfsChanged},
		{"rootfs replaced after eviction", func(t *testing.T, jail string, _ *SnapRefs) {
			p := filepath.Join(jail, "rootfs.ext4")
			b, _ := os.ReadFile(p)
			if err := os.WriteFile(p+".new", b, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(p+".new", p); err != nil {
				t.Fatal(err)
			}
		}, nil, false, rootfsReuseRootfsChanged},
		{"refs name another size", func(t *testing.T, _ string, r *SnapRefs) { r.RootfsSizeBytes = 8192 }, nil, false, rootfsReuseSizeMismatch},
		{"no reflink on this filesystem", nil, func(string, string, string, bool) error {
			return fmt.Errorf("cp: failed to clone: Operation not supported")
		}, false, rootfsReuseCloneFailed},
		{"rootfs written while it was cloned", nil, func(id, src, dst string, bg bool) error {
			if err := plainCopyClone(id, src, dst, bg); err != nil {
				return err
			}
			time.Sleep(20 * time.Millisecond)
			f, err := os.OpenFile(src, os.O_WRONLY, 0)
			if err != nil {
				return err
			}
			defer f.Close()
			_, err = f.WriteAt([]byte{0xee}, 7)
			return err
		}, false, rootfsReuseChangedInClone},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rootfs := randomBytes(t, 4096)
			jail := evictedJail(t, rootfs)
			r := refs
			if c.mutate != nil {
				c.mutate(t, jail, &r)
			}
			cl := c.cloner
			if cl == nil {
				cl = plainCopyClone
			}
			withCloner(t, cl)
			dst := filepath.Join(jail, ".stop-snap-restore-x", "rootfs.ext4")
			if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
				t.Fatal(err)
			}
			ok, why := reuseEvictedRootfs("sbx_reuse_jail", jail, r, dst, sha, false)
			if ok != c.wantOK || why != c.wantWhy {
				t.Fatalf("reuse = %v (%s), want %v (%s)", ok, why, c.wantOK, c.wantWhy)
			}
			got, err := os.ReadFile(dst)
			if !ok {
				if err == nil {
					t.Fatal("a refused reuse left a rootfs in the candidate; the CAS materialize would have to overwrite it")
				}
				if _, err := os.Stat(dst + ".manifest-sha256"); err == nil {
					t.Fatal("a refused reuse left an identity sidecar in the candidate")
				}
				return
			}
			if !bytes.Equal(got, rootfs) {
				t.Fatal("the reused rootfs is not the jail's bytes")
			}
			if s, _ := os.ReadFile(dst + ".manifest-sha256"); string(s) != sha {
				t.Fatalf("manifest sidecar %q, want the descriptor's %q", s, sha)
			}
		})
	}
}

// The whole fetch, against S3 that serves the descriptor, sidecar and both
// manifests. After an eviction on this host the rootfs manifest is never
// requested and the published rootfs is the jail's own bytes; for a
// generation the record does not name, the rootfs comes from CAS as before.
func TestFetchAfterEvictionClonesTheDiskAndFetchesOnlyMemory(t *testing.T) {
	for _, sameCapture := range []bool{true, false} {
		t.Run(fmt.Sprintf("same capture %v", sameCapture), func(t *testing.T) {
			withCloner(t, plainCopyClone)
			sandboxID, refs, descriptor := validResumeDescriptorFixture()
			refs.CaptureToken = reuseToken
			refs.RootfsSizeBytes, refs.MemSizeBytes = 4096, 4096
			descriptor.Rootfs.LogicalSize, descriptor.Memory.LogicalSize = 4096, 4096
			descriptor.Rootfs.ChunkSize, descriptor.Memory.ChunkSize = 4096, 4096
			zero := make([]byte, 4096)
			zeroSum := sha256.Sum256(zero)
			manifest := &cas.Manifest{
				Version: cas.ManifestVersion, ChunkSize: 4096, TotalSize: 4096, ChunkCount: 1,
				HashAlgo: "sha256", Chunks: []string{hex.EncodeToString(zeroSum[:])},
			}
			manifestBody, manifestSHA, err := manifest.Encode()
			if err != nil {
				t.Fatal(err)
			}
			descriptor.Rootfs.ManifestSHA256 = manifestSHA
			descriptor.Memory.ManifestSHA256 = manifestSHA
			sidecar := tarBody(t, []struct {
				name     string
				typeflag byte
				body     string
			}{
				{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
				{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
				{"stop-meta.json", tar.TypeReg, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4"}`},
			})
			sidecarSum := sha256.Sum256(sidecar)
			refs.SidecarSizeBytes = int64(len(sidecar))
			descriptor.Sidecar.Size = int64(len(sidecar))
			descriptor.Sidecar.SHA256 = hex.EncodeToString(sidecarSum[:])
			descriptorBody, err := json.Marshal(descriptor)
			if err != nil {
				t.Fatal(err)
			}
			var rootfsManifestReqs, memoryManifestReqs atomic.Int64
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.Header().Set("ETag", `"fixture-etag"`)
				var body []byte
				switch {
				case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
					body = descriptorBody
					w.Header().Set("ETag", `"`+refs.DescriptorETag+`"`)
				case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
					body = sidecar
				case strings.HasSuffix(r.URL.Path, "/rootfs.manifest"):
					rootfsManifestReqs.Add(1)
					body = manifestBody
				case strings.HasSuffix(r.URL.Path, "/memory.manifest"):
					memoryManifestReqs.Add(1)
					body = manifestBody
				default:
					http.Error(w, "unexpected object", http.StatusNotFound)
					return
				}
				w.Header().Set("Content-Length", fmt.Sprint(len(body)))
				if r.Method != http.MethodHead {
					_, _ = w.Write(body)
				}
			}))
			t.Cleanup(srv.Close)
			client, err := s3.New(s3.Config{
				Endpoint: strings.TrimPrefix(srv.URL, "http://"), Region: "fr-par", Bucket: refs.S3Bucket,
				AccessKey: "test", SecretKey: "test", UseSSL: false,
			})
			if err != nil {
				t.Fatal(err)
			}
			previousS3, previousMaterializer, previousChunkDir := s3Client, casMat, cas.LocalChunkDir
			t.Cleanup(func() { s3Client, casMat, cas.LocalChunkDir = previousS3, previousMaterializer, previousChunkDir })
			s3Client = client
			casMat = cas.NewMaterializer(client.Mc(), refs.S3Bucket, "")
			cas.LocalChunkDir = t.TempDir()

			// The jail as the evictor leaves it: the disk, and the record.
			jail := t.TempDir()
			local := randomBytes(t, 4096)
			if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), local, 0o644); err != nil {
				t.Fatal(err)
			}
			fp, err := statRootfsFingerprint(filepath.Join(jail, "rootfs.ext4"))
			if err != nil {
				t.Fatal(err)
			}
			recGen := refs.Generation
			if !sameCapture {
				recGen = "1786663000001-0123456789abcdef0123456789abcdef"
			}
			if err := writeJSONDurable(evictedStopCapturePath(jail), evictedStopCapture{
				Version: evictedStopCaptureVersion, CaptureToken: reuseToken, Generation: recGen, Rootfs: fp}); err != nil {
				t.Fatal(err)
			}

			if err := downloadVMDirFromS3(context.Background(), sandboxID, jail, refs); err != nil {
				t.Fatalf("fetch: %v", err)
			}

			got, err := os.ReadFile(filepath.Join(jail, "rootfs.ext4"))
			if err != nil {
				t.Fatal(err)
			}
			if memoryManifestReqs.Load() == 0 {
				t.Fatal("memory was not fetched through CAS")
			}
			if _, err := os.Stat(filepath.Join(jail, "stop-snap", "memory-ranges")); err != nil {
				t.Fatalf("published generation has no memory image: %v", err)
			}
			if sha, _ := os.ReadFile(filepath.Join(jail, "rootfs.ext4.manifest-sha256")); strings.TrimSpace(string(sha)) != manifestSHA {
				t.Fatalf("published rootfs identity %q, want the descriptor's %q", sha, manifestSHA)
			}
			if sameCapture {
				if n := rootfsManifestReqs.Load(); n != 0 {
					t.Fatalf("the rootfs manifest was requested %d time(s): the disk was rebuilt through CAS although the jail held it", n)
				}
				if !bytes.Equal(got, local) {
					t.Fatal("the published rootfs is not the jail's disk")
				}
				if _, err := os.Stat(evictedStopCapturePath(jail)); !os.IsNotExist(err) {
					t.Fatal("the record outlived the publication that replaced its rootfs")
				}
				return
			}
			if rootfsManifestReqs.Load() == 0 {
				t.Fatal("a record for another generation was trusted: the rootfs did not come from CAS")
			}
			if !bytes.Equal(got, zero) {
				t.Fatal("the published rootfs is not the generation's bytes from CAS")
			}
		})
	}
}

// FICLONE itself must not move the source's fingerprint, or the after-clone
// check would refuse every reuse on prod. Runs only where TMPDIR can reflink
// (XFS with reflink=1, btrfs); skipped elsewhere.
func TestRealReflinkLeavesTheSourceFingerprintAlone(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(src, randomBytes(t, 1<<20), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("cp", "--reflink=always", src, filepath.Join(dir, "probe")).CombinedOutput(); err != nil {
		t.Skipf("TMPDIR cannot reflink (%s); run on XFS/btrfs", strings.TrimSpace(string(out)))
	}
	time.Sleep(20 * time.Millisecond)
	before, err := statRootfsFingerprint(src)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	dst := filepath.Join(dir, "clone.ext4")
	if err := cloneEvictedRootfs("sbx_real_reflink", src, dst, false); err != nil {
		t.Fatalf("real clone: %v", err)
	}
	after, err := statRootfsFingerprint(src)
	if err != nil {
		t.Fatal(err)
	}
	if after != before {
		t.Fatalf("FICLONE moved the source fingerprint %+v -> %+v: every reuse would be refused", before, after)
	}
	a, _ := os.ReadFile(src)
	b, _ := os.ReadFile(dst)
	if !bytes.Equal(a, b) {
		t.Fatal("the clone differs from its source")
	}
}
