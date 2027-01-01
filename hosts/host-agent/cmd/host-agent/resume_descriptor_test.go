package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

func validResumeDescriptorFixture() (string, SnapRefs, ResumeDescriptorV2) {
	sandboxID := "sbx_descriptor_test"
	generation := "1786663000123-0123456789abcdef0123456789abcdef"
	prefix := "dev/vms/" + sandboxID + "/generations/" + generation
	refs := SnapRefs{
		RootfsManifestKey: prefix + "/rootfs.manifest", RootfsSizeBytes: 8 << 30,
		MemManifestKey: prefix + "/memory.manifest", MemSizeBytes: 4 << 30,
		SidecarS3Key: prefix + "/sidecar.tar", SidecarSizeBytes: 4096,
		S3Bucket: "platinum-test", DescriptorKey: prefix + "/resume-v2.json",
		DescriptorETag: "descriptor-etag", Generation: generation,
	}
	descriptor := ResumeDescriptorV2{
		Version: resumeDescriptorVersion, SandboxID: sandboxID, Generation: generation,
		CreatedAt: time.Now().UTC().Add(-time.Minute), S3Bucket: refs.S3Bucket,
		Rootfs: resumeDescriptorObject{ManifestKey: refs.RootfsManifestKey, ManifestSHA256: strings.Repeat("a", 64), LogicalSize: refs.RootfsSizeBytes, ChunkSize: 1 << 20},
		Memory: resumeDescriptorObject{ManifestKey: refs.MemManifestKey, ManifestSHA256: strings.Repeat("b", 64), LogicalSize: refs.MemSizeBytes, ChunkSize: 1 << 20},
	}
	descriptor.Sidecar.Key = refs.SidecarS3Key
	descriptor.Sidecar.SHA256 = strings.Repeat("c", 64)
	descriptor.Sidecar.Size = refs.SidecarSizeBytes
	return sandboxID, refs, descriptor
}

func TestNewResumeGenerationIsUniqueAndCanonical(t *testing.T) {
	seen := map[string]struct{}{}
	for i := 0; i < 128; i++ {
		generation, err := newResumeGeneration()
		if err != nil {
			t.Fatal(err)
		}
		if !resumeGenerationPattern.MatchString(generation) {
			t.Fatalf("generation %q is not canonical", generation)
		}
		if _, duplicate := seen[generation]; duplicate {
			t.Fatalf("duplicate generation %q", generation)
		}
		seen[generation] = struct{}{}
	}
}

func TestValidateResumeDescriptorPinsEveryObject(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	if err := validateResumeDescriptor(sandboxID, refs, descriptor); err != nil {
		t.Fatalf("valid descriptor rejected: %v", err)
	}

	cases := map[string]func(*SnapRefs, *ResumeDescriptorV2){
		"sandbox": func(_ *SnapRefs, d *ResumeDescriptorV2) { d.SandboxID = "sbx_other" },
		"generation": func(_ *SnapRefs, d *ResumeDescriptorV2) {
			d.Generation = "1786663000123-ffffffffffffffffffffffffffffffff"
		},
		"bucket":        func(_ *SnapRefs, d *ResumeDescriptorV2) { d.S3Bucket = "other" },
		"root key":      func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Rootfs.ManifestKey += ".other" },
		"memory size":   func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Memory.LogicalSize++ },
		"manifest sha":  func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Memory.ManifestSHA256 = strings.Repeat("g", 64) },
		"sidecar sha":   func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Sidecar.SHA256 = strings.Repeat("A", 64) },
		"sidecar bound": func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Sidecar.Size = maxResumeSidecarBytes + 1 },
		"future time":   func(_ *SnapRefs, d *ResumeDescriptorV2) { d.CreatedAt = time.Now().UTC().Add(10 * time.Minute) },
		"missing etag":  func(r *SnapRefs, _ *ResumeDescriptorV2) { r.DescriptorETag = "" },
		"cross-sandbox key": func(r *SnapRefs, _ *ResumeDescriptorV2) {
			r.DescriptorKey = strings.ReplaceAll(r.DescriptorKey, sandboxID, "sbx_other")
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r, d := refs, descriptor
			mutate(&r, &d)
			if err := validateResumeDescriptor(sandboxID, r, d); err == nil {
				t.Fatal("mutated descriptor was accepted")
			}
		})
	}
}

func TestValidateImmutableResumeRefsEnvelopeRejectsLegacyAndPartialRefs(t *testing.T) {
	sandboxID, refs, _ := validResumeDescriptorFixture()
	if err := validateImmutableResumeRefsEnvelope(sandboxID, refs); err != nil {
		t.Fatalf("valid immutable refs rejected: %v", err)
	}

	cases := map[string]func(*SnapRefs){
		"legacy descriptor-less": func(r *SnapRefs) {
			r.DescriptorKey, r.DescriptorETag, r.Generation = "", "", ""
		},
		"missing sidecar":  func(r *SnapRefs) { r.SidecarS3Key = "" },
		"missing bucket":   func(r *SnapRefs) { r.S3Bucket = "" },
		"zero rootfs size": func(r *SnapRefs) { r.RootfsSizeBytes = 0 },
		"oversized memory": func(r *SnapRefs) { r.MemSizeBytes = (64 << 30) + 1 },
		"wrong sandbox": func(r *SnapRefs) {
			r.MemManifestKey = strings.ReplaceAll(r.MemManifestKey, sandboxID, "sbx_other")
		},
		"wrong generation": func(r *SnapRefs) {
			r.SidecarS3Key = strings.ReplaceAll(r.SidecarS3Key, r.Generation, "1786663000123-ffffffffffffffffffffffffffffffff")
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r := refs
			mutate(&r)
			if err := validateImmutableResumeRefsEnvelope(sandboxID, r); err == nil {
				t.Fatal("unsafe resume refs were accepted")
			}
		})
	}
}

func tarBody(t *testing.T, entries []struct {
	name     string
	typeflag byte
	body     string
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, entry := range entries {
		h := &tar.Header{Name: entry.name, Typeflag: entry.typeflag, Mode: 0o644, Size: int64(len(entry.body))}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if entry.typeflag == tar.TypeReg || entry.typeflag == tar.TypeRegA {
			if _, err := tw.Write([]byte(entry.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestUntarResumeSidecarRejectsUnexpectedDuplicateAndNonRegularEntries(t *testing.T) {
	valid := []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		{"stop-meta.json", tar.TypeReg, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4"}`},
	}
	if err := untarBytesInto(tarBody(t, valid), t.TempDir()); err != nil {
		t.Fatalf("valid sidecar rejected: %v", err)
	}
	for name, entries := range map[string][]struct {
		name     string
		typeflag byte
		body     string
	}{
		"unexpected": {{"../escape", tar.TypeReg, "x"}},
		"duplicate":  {{"config.json", tar.TypeReg, "x"}, {"config.json", tar.TypeReg, "y"}},
		"symlink":    {{"config.json", tar.TypeSymlink, ""}},
	} {
		t.Run(name, func(t *testing.T) {
			if err := untarBytesInto(tarBody(t, entries), t.TempDir()); err == nil {
				t.Fatal("unsafe sidecar accepted")
			}
		})
	}
}

func TestUntarResumeSidecarRequiresCompleteValidJSONTrio(t *testing.T) {
	valid := []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		{"stop-meta.json", tar.TypeReg, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4"}`},
	}

	for name, entries := range map[string][]struct {
		name     string
		typeflag byte
		body     string
	}{
		"empty":               {},
		"missing config":      valid[1:],
		"missing state":       {valid[0], valid[2]},
		"missing stop meta":   valid[:2],
		"invalid config json": {{"config.json", tar.TypeReg, `{not json`}, valid[1], valid[2]},
		"invalid state json":  {valid[0], {"state.json", tar.TypeReg, `{not json`}, valid[2]},
		"invalid stop meta":   {valid[0], valid[1], {"stop-meta.json", tar.TypeReg, `{not json`}},
		"empty config object": {{"config.json", tar.TypeReg, `{}`}, valid[1], valid[2]},
		"empty state object":  {valid[0], {"state.json", tar.TypeReg, `{}`}, valid[2]},
	} {
		t.Run(name, func(t *testing.T) {
			if err := untarBytesInto(tarBody(t, entries), t.TempDir()); err == nil {
				t.Fatal("incomplete or invalid sidecar was accepted")
			}
		})
	}
}

func TestDownloadRejectsHashValidIncompleteSidecarWithoutTouchingLiveGeneration(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	refs.CaptureToken = "cmd_01KTESTCAPTURETOKEN00000000"
	sidecar := tarBody(t, []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		// stop-meta.json deliberately absent. The archive itself is well formed
		// and its exact SHA is pinned by the immutable descriptor.
	})
	sidecarSum := sha256.Sum256(sidecar)
	refs.SidecarSizeBytes = int64(len(sidecar))
	descriptor.Sidecar.Size = int64(len(sidecar))
	descriptor.Sidecar.SHA256 = hex.EncodeToString(sidecarSum[:])
	descriptorBody, err := json.Marshal(descriptor)
	if err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		switch {
		case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
			w.Header().Set("ETag", `"`+refs.DescriptorETag+`"`)
			w.Header().Set("Content-Length", fmt.Sprint(len(descriptorBody)))
			_, _ = w.Write(descriptorBody)
		case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
			w.Header().Set("Content-Length", fmt.Sprint(len(sidecar)))
			_, _ = w.Write(sidecar)
		default:
			http.Error(w, "unexpected object", http.StatusNotFound)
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
	previousS3, previousMaterializer := s3Client, casMat
	t.Cleanup(func() { s3Client, casMat = previousS3, previousMaterializer })
	s3Client = client
	casMat = cas.NewMaterializer(client.Mc(), refs.S3Bucket, "")

	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "old")
	oldRoot, oldMemory, oldConfig := restoreTestContents(t, jail)
	err = downloadVMDirFromS3(context.Background(), sandboxID, jail, refs)
	if err == nil || !strings.Contains(err.Error(), "missing required entries: stop-meta.json") {
		t.Fatalf("hash-valid incomplete sidecar was not rejected: %v", err)
	}
	root, memory, config := restoreTestContents(t, jail)
	if root != oldRoot || memory != oldMemory || config != oldConfig {
		t.Fatalf("failed download changed live generation: root=%q memory=%q config=%q", root, memory, config)
	}
	if _, err := os.Stat(snapshotRestoreJournalPath(jail)); !os.IsNotExist(err) {
		t.Fatalf("failed validation created a publication journal: %v", err)
	}
	matches, err := filepath.Glob(filepath.Join(jail, ".stop-snap-restore-*"))
	if err != nil || len(matches) != 0 {
		t.Fatalf("failed validation left candidate dirs: %v %v", matches, err)
	}
}

func TestDownloadMaterializeFailurePreservesLiveGeneration(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	refs.CaptureToken = "cmd_new_generation"
	refs.RootfsSizeBytes, refs.MemSizeBytes = 4096, 4096
	descriptor.Rootfs.LogicalSize, descriptor.Memory.LogicalSize = 4096, 4096
	descriptor.Rootfs.ChunkSize, descriptor.Memory.ChunkSize = 4096, 4096
	zero := make([]byte, 4096)
	zeroSum := sha256.Sum256(zero)
	rootManifest := &cas.Manifest{
		Version: cas.ManifestVersion, ChunkSize: 4096, TotalSize: 4096, ChunkCount: 1,
		HashAlgo: "sha256", Chunks: []string{hex.EncodeToString(zeroSum[:])},
	}
	rootBody, rootSHA, err := rootManifest.Encode()
	if err != nil {
		t.Fatal(err)
	}
	// Hash-pinned but structurally invalid: the memory materializer reaches its
	// real manifest decoder and fails after the rootfs materializer can finish.
	memoryBody := []byte(`{"not":"a cas manifest"}`)
	memorySum := sha256.Sum256(memoryBody)
	descriptor.Rootfs.ManifestSHA256 = rootSHA
	descriptor.Memory.ManifestSHA256 = hex.EncodeToString(memorySum[:])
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
			body = rootBody
		case strings.HasSuffix(r.URL.Path, "/memory.manifest"):
			body = memoryBody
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
	// Hermetic: unlike the sidecar-validation tests around this one, this
	// test's rootfs materialize actually reaches the chunk cache, which
	// otherwise defaults to /var/platinum/data/cas-chunks — not writable (or
	// present) on a CI runner or non-root dev box. Mirrors the override a few
	// tests down in TestDownloadReleasesTransferGateBeforeLifecyclePublication.
	cas.LocalChunkDir = t.TempDir()

	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "old")
	oldRoot, oldMemory, oldConfig := restoreTestContents(t, jail)
	err = downloadVMDirFromS3(context.Background(), sandboxID, jail, refs)
	if err == nil || !strings.Contains(err.Error(), "memory materialize") {
		t.Fatalf("invalid memory manifest did not fail its materializer: %v", err)
	}
	root, memory, config := restoreTestContents(t, jail)
	if root != oldRoot || memory != oldMemory || config != oldConfig {
		t.Fatalf("one-of-two materialize failure changed live generation: root=%q memory=%q config=%q", root, memory, config)
	}
}

func TestDownloadReleasesTransferGateBeforeLifecyclePublication(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	refs.CaptureToken = "cmd_gate_order"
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
		case strings.HasSuffix(r.URL.Path, "/rootfs.manifest"), strings.HasSuffix(r.URL.Path, "/memory.manifest"):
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
	previousHook := snapshotRestorePublishHook
	t.Cleanup(func() {
		s3Client, casMat, cas.LocalChunkDir = previousS3, previousMaterializer, previousChunkDir
		snapshotRestorePublishHook = previousHook
	})
	s3Client = client
	casMat = cas.NewMaterializer(client.Mc(), refs.S3Bucket, "")
	cas.LocalChunkDir = t.TempDir()
	publicationObserved := false
	snapshotRestorePublishHook = func(phase string) error {
		if phase == "before_old_rootfs_moved" {
			publicationObserved = true
			if inUse, _, _ := heavyOpsGate.stats(); inUse != 0 {
				return fmt.Errorf("publication entered lifecycle while %d transfer gate slots remained held", inUse)
			}
		}
		return nil
	}
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "old")
	track(t, sandboxID, &vmEntry{})
	if err := downloadVMDirFromS3(context.Background(), sandboxID, jail, refs); err == nil || publicationObserved {
		t.Fatalf("published over the disk of a running VM (%v)", err)
	}
	vmsMu.Lock()
	delete(vms, sandboxID)
	vmsMu.Unlock()
	if err := downloadVMDirFromS3(context.Background(), sandboxID, jail, refs); err != nil {
		t.Fatal(err)
	}
	if !publicationObserved {
		t.Fatal("download never reached transactional publication")
	}
}

func TestCompleteSidecarSurvivesCleanupBetweenUntarAndMemoryMaterialize(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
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
	memoryManifestRequested := make(chan struct{})
	releaseMemoryManifest := make(chan struct{})
	var signalOnce sync.Once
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
			body = manifestBody
		case strings.HasSuffix(r.URL.Path, "/memory.manifest"):
			if r.Method == http.MethodGet {
				signalOnce.Do(func() { close(memoryManifestRequested) })
				<-releaseMemoryManifest
			}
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
	t.Cleanup(func() {
		s3Client, casMat, cas.LocalChunkDir = previousS3, previousMaterializer, previousChunkDir
	})
	s3Client = client
	casMat = cas.NewMaterializer(client.Mc(), refs.S3Bucket, "")
	cas.LocalChunkDir = t.TempDir()
	jail := t.TempDir()
	done := make(chan error, 1)
	go func() { done <- downloadVMDirFromS3(context.Background(), sandboxID, jail, refs) }()
	select {
	case <-memoryManifestRequested:
	case err := <-done:
		close(releaseMemoryManifest)
		t.Fatalf("download ended before the materialization barrier: %v", err)
	case <-time.After(5 * time.Second):
		close(releaseMemoryManifest)
		t.Fatal("memory materialization did not reach its deterministic barrier")
	}
	// Materialization and sidecar extraction are parallel. Wait until the full
	// trio is visible either in the old live destination or in the patched
	// candidate before simulating cleanup, so this proves the precise incident
	// window: complete untar succeeded, then metadata vanished before CAS ended.
	sidecarReady := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		dirs := []string{filepath.Join(jail, "stop-snap")}
		candidates, _ := filepath.Glob(filepath.Join(jail, ".stop-snap-restore-*", "stop-snap"))
		dirs = append(dirs, candidates...)
		for _, dir := range dirs {
			complete := true
			for _, name := range []string{"config.json", "state.json", "stop-meta.json"} {
				if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
					complete = false
					break
				}
			}
			if complete {
				sidecarReady = true
				break
			}
		}
		if sidecarReady {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !sidecarReady {
		close(releaseMemoryManifest)
		t.Fatal("complete sidecar was not untarred before the materialization barrier")
	}
	// This is the old eviction window: the complete sidecar has been untarred,
	// but memory CAS has not yet created/published memory-ranges. The old path
	// wrote both directly into live stop-snap, so cleanup removed the metadata
	// and CAS then recreated only the parent plus memory file.
	if err := os.RemoveAll(filepath.Join(jail, "stop-snap")); err != nil {
		close(releaseMemoryManifest)
		t.Fatal(err)
	}
	close(releaseMemoryManifest)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	missing := make([]string, 0, 4)
	for _, name := range []string{"config.json", "state.json", "stop-meta.json", "memory-ranges"} {
		if _, err := os.Stat(filepath.Join(jail, "stop-snap", name)); err != nil {
			missing = append(missing, name)
		}
	}
	if len(missing) != 0 {
		t.Fatalf("complete downloaded generation lost files across cleanup race: %s", strings.Join(missing, ", "))
	}
}

func TestDownloadRejectsDescriptorAndSidecarIdentityMismatchWithoutTouchingLiveGeneration(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*ResumeDescriptorV2, []byte) []byte
		want   string
	}{
		{
			name: "descriptor object differs from refs",
			mutate: func(descriptor *ResumeDescriptorV2, sidecar []byte) []byte {
				descriptor.Rootfs.ManifestKey += ".other"
				return sidecar
			},
			want: "resume descriptor object pointer mismatch",
		},
		{
			name: "sidecar bytes differ from descriptor checksum",
			mutate: func(_ *ResumeDescriptorV2, sidecar []byte) []byte {
				corrupt := append([]byte(nil), sidecar...)
				corrupt[len(corrupt)/2] ^= 0x01
				return corrupt
			},
			want: "sidecar sha256 mismatch",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sandboxID, refs, descriptor := validResumeDescriptorFixture()
			refs.CaptureToken = "cmd_identity_mismatch"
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
			servedSidecar := tc.mutate(&descriptor, sidecar)
			descriptorBody, err := json.Marshal(descriptor)
			if err != nil {
				t.Fatal(err)
			}

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				var body []byte
				switch {
				case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
					body = descriptorBody
					w.Header().Set("ETag", `"`+refs.DescriptorETag+`"`)
				case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
					body = servedSidecar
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
			previousS3, previousMaterializer := s3Client, casMat
			t.Cleanup(func() { s3Client, casMat = previousS3, previousMaterializer })
			s3Client = client
			casMat = cas.NewMaterializer(client.Mc(), refs.S3Bucket, "")

			jail := t.TempDir()
			writeRestoreTestGeneration(t, jail, "old")
			oldRoot, oldMemory, oldConfig := restoreTestContents(t, jail)
			err = downloadVMDirFromS3(context.Background(), sandboxID, jail, refs)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("identity mismatch was not rejected with %q: %v", tc.want, err)
			}
			root, memory, config := restoreTestContents(t, jail)
			if root != oldRoot || memory != oldMemory || config != oldConfig {
				t.Fatalf("identity mismatch changed live generation: root=%q memory=%q config=%q", root, memory, config)
			}
		})
	}
}

func TestSidecarCarriesMemoryHotOnlyWhenEnabledAndAlwaysAcceptsIt(t *testing.T) {
	has := func() bool {
		for _, n := range sidecarNames() {
			if n == hotSidecarFileName {
				return true
			}
		}
		return false
	}
	t.Setenv("PT_SIDECAR_MEMORY_HOT", "")
	if has() {
		t.Fatal("memory-hot packed without PT_SIDECAR_MEMORY_HOT=1: an older host would refuse the sidecar")
	}
	t.Setenv("PT_SIDECAR_MEMORY_HOT", "1")
	if !has() {
		t.Fatal("PT_SIDECAR_MEMORY_HOT=1 did not pack memory-hot")
	}
	names := sidecarNames()
	for i, want := range sidecarFileNames {
		if names[i] != want {
			t.Fatalf("required sidecar files moved: %v", names)
		}
	}

	hot := append([]byte("PTHOT001"), make([]byte, 8+2*8)...)
	hot[8] = 2
	entries := []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		{"stop-meta.json", tar.TypeReg, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4"}`},
		{hotSidecarFileName, tar.TypeReg, string(hot)},
	}
	t.Setenv("PT_SIDECAR_MEMORY_HOT", "")
	dst := t.TempDir()
	if err := untarBytesInto(tarBody(t, entries), dst); err != nil {
		t.Fatalf("a sidecar carrying memory-hot was refused by a host that does not write it: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(dst, hotSidecarFileName))
	if err != nil || string(got) != string(hot) {
		t.Fatalf("memory-hot after the sidecar: %v %q", err, got)
	}
}
