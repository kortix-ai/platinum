//go:build linux

package main

import (
	"archive/tar"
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

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// THE HOST HALF OF A DISK-ONLY UNARCHIVE, through the real handler.
//
// The control plane sends a row whose memory image archiveMemoryDrop.ts dropped
// as snapRefs{diskOnly:true} with no memory pointer, plus the box's shape. The
// real `case "sandbox.unarchive"` must rebuild the jail from the CAS as a
// disk-only stop: this generation's rootfs, a stop-meta marked disk_only, and
// NO memory image — so the start that follows takes loadAndResumeLocked's cold
// boot branch (localStopSnapshotValid reports a valid disk-only pair) — and it
// must never read the memory manifest the immutable descriptor still names: the
// chunk sweep may already have reclaimed it.
//
// Before this change the same payload fell through to the tarball (the refs
// path required a memory pointer) and failed with "archive not found locally
// and no s3 key": a row whose tarball was reaped could not be restored at all.

type diskOnlyFakeS3 struct {
	refs           SnapRefs
	descriptorBody []byte
	sidecar        []byte
	rootManifest   []byte
	memoryReads    atomic.Int64
}

func newDiskOnlyFakeS3(t *testing.T, stopMeta string) (*diskOnlyFakeS3, string) {
	t.Helper()
	sandboxID, refs, descriptor := diskOnlyRefsFixture()
	refs.CaptureToken = "cmd_01KTESTDISKONLYUNARCHIVE00"
	refs.RootfsSizeBytes = 4096
	descriptor.Rootfs.LogicalSize, descriptor.Rootfs.ChunkSize = 4096, 4096
	zero := make([]byte, 4096)
	zeroSum := sha256.Sum256(zero)
	manifest := &cas.Manifest{
		Version: cas.ManifestVersion, ChunkSize: 4096, TotalSize: 4096, ChunkCount: 1,
		HashAlgo: "sha256", Chunks: []string{hex.EncodeToString(zeroSum[:])},
	}
	rootBody, rootSHA, err := manifest.Encode()
	if err != nil {
		t.Fatal(err)
	}
	descriptor.Rootfs.ManifestSHA256 = rootSHA
	sidecar := tarBody(t, []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":2},"memory":{"size":1073741824}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		{"stop-meta.json", tar.TypeReg, stopMeta},
		{"memory-hot", tar.TypeReg, "hot pages of the dropped image"},
	})
	sidecarSum := sha256.Sum256(sidecar)
	refs.SidecarSizeBytes = int64(len(sidecar))
	descriptor.Sidecar.Size = int64(len(sidecar))
	descriptor.Sidecar.SHA256 = hex.EncodeToString(sidecarSum[:])
	descriptorBody, err := json.Marshal(descriptor)
	if err != nil {
		t.Fatal(err)
	}
	f := &diskOnlyFakeS3{refs: refs, descriptorBody: descriptorBody, sidecar: sidecar, rootManifest: rootBody}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"fixture-etag"`)
		var body []byte
		switch {
		case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
			body = f.descriptorBody
			w.Header().Set("ETag", `"`+refs.DescriptorETag+`"`)
		case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
			body = f.sidecar
		case strings.HasSuffix(r.URL.Path, "/rootfs.manifest"):
			body = f.rootManifest
		case strings.HasSuffix(r.URL.Path, "/memory.manifest"):
			// The dropped image. Its chunks may be swept: reading it is the bug.
			f.memoryReads.Add(1)
			http.Error(w, "swept", http.StatusNotFound)
			return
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
	return f, sandboxID
}

func runDiskOnlyUnarchive(t *testing.T, sandboxID, cmdID string, refs SnapRefs, shape string) map[string]any {
	t.Helper()
	completions := handlerTestCP(t)
	refsJSON, err := json.Marshal(refs)
	if err != nil {
		t.Fatal(err)
	}
	payload := `{"sandboxId":"` + sandboxID + `","snapRefs":` + string(refsJSON) + shape + `}`
	sbx := sandboxID
	runHandlerWithin(t, 30*time.Second, hostCommand{ID: cmdID, SandboxID: &sbx, Op: "sandbox.unarchive", Payload: json.RawMessage(payload)})
	for _, c := range completions() {
		if c["commandId"] == cmdID || c["id"] == cmdID {
			return c
		}
	}
	got := completions()
	if len(got) == 0 {
		t.Fatal("the unarchive posted no completion")
	}
	return got[len(got)-1]
}

func TestUnarchiveDiskOnlyRefsMaterializesTheRootfsForAColdBoot(t *testing.T) {
	withSweepTestDataRoot(t)
	stopMeta := `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-1234","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4","cpu":2,"ram_mb":1024,"cid":1234,"fs_frozen":true}`
	fake, sandboxID := newDiskOnlyFakeS3(t, stopMeta)
	completion := runDiskOnlyUnarchive(t, sandboxID, "cmd_unarchive_disk_only", fake.refs, `,"cpu":2,"ramMb":1024,"vsockCid":1234`)
	if completion["status"] != "done" {
		t.Fatalf("disk-only unarchive did not complete: %#v", completion)
	}
	jail := filepath.Join(dataRoot, "vms", sandboxID)

	// The generation's rootfs, materialized from the CAS.
	info, err := os.Stat(filepath.Join(jail, "rootfs.ext4"))
	if err != nil || info.Size() != 4096 {
		t.Fatalf("rootfs not materialized: %v %v", info, err)
	}
	// A disk-only stop and nothing that claims a RAM image.
	snapDir := filepath.Join(jail, "stop-snap")
	for _, gone := range []string{"memory-ranges", "config.json", "state.json", "memory-hot"} {
		if _, err := os.Lstat(filepath.Join(snapDir, gone)); !os.IsNotExist(err) {
			t.Errorf("stop-snap/%s survived a disk-only unarchive (%v)", gone, err)
		}
	}
	var meta stopSnapMeta
	b, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err != nil || json.Unmarshal(b, &meta) != nil {
		t.Fatalf("stop-meta unreadable: %v %s", err, b)
	}
	if !meta.DiskOnly || meta.FsFrozen || meta.IP != "10.42.0.2" || meta.Cpu != 2 || meta.RamMb != 1024 || meta.Cid != 1234 {
		t.Fatalf("stop-meta is not the archived stop as a disk-only stop: %+v", meta)
	}
	// What the start reads: a valid DISK-ONLY local pair, so loadAndResumeLocked
	// cold-boots it, and a stop record that says no memory was saved.
	if valid, diskOnly := localStopSnapshotValid(jail); !valid || !diskOnly {
		t.Fatalf("localStopSnapshotValid = (%t, %t); want a valid disk-only stop", valid, diskOnly)
	}
	if saved, known := stopMemorySaved(jail); !known || saved {
		t.Fatalf("stopMemorySaved = (%t, %t); the jail claims a RAM image", saved, known)
	}
	if err := startResumeIPPrecheck(sandboxID, "10.42.0.2", nil); err != nil {
		t.Fatalf("a disk-only start was refused on its address: %v", err)
	}
	marker, err := readStopSnapIncarnation(snapDir)
	if err != nil || marker.Generation != fake.refs.Generation {
		t.Fatalf("the disk-only stop does not carry its generation: %+v %v", marker, err)
	}
	// The dropped memory manifest was never asked for.
	if n := fake.memoryReads.Load(); n != 0 {
		t.Fatalf("the disk-only restore read the dropped memory manifest %d time(s)", n)
	}

	// A retry of the same unarchive keeps the local disk: the generation is
	// already here, and re-fetching would roll a booted disk back.
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte(strings.Repeat("w", 4096)), 0o644); err != nil {
		t.Fatal(err)
	}
	again := runDiskOnlyUnarchive(t, sandboxID, "cmd_unarchive_disk_only_retry", fake.refs, `,"cpu":2,"ramMb":1024`)
	if again["status"] != "done" {
		t.Fatalf("retried disk-only unarchive failed: %#v", again)
	}
	if b, _ := os.ReadFile(filepath.Join(jail, "rootfs.ext4")); string(b) != strings.Repeat("w", 4096) {
		t.Fatal("a retried unarchive replaced the local disk with the archived bytes")
	}
}

func TestUnarchiveDiskOnlyWithoutAShapeFallsBackInsteadOfBootingZeroVCPUs(t *testing.T) {
	withSweepTestDataRoot(t)
	// An older agent's stop-meta, and no shape in the payload either.
	fake, sandboxID := newDiskOnlyFakeS3(t, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-1234","rootfs":"/r"}`)
	completion := runDiskOnlyUnarchive(t, sandboxID, "cmd_unarchive_disk_only_noshape", fake.refs, ``)
	if completion["status"] == "done" {
		t.Fatalf("a disk-only restore with no cpu/ram completed: %#v", completion)
	}
	if msg, _ := completion["errorMessage"].(string); !strings.Contains(msg, "archive not found locally and no s3 key") {
		t.Fatalf("want the tarball fallback's refusal, got %#v", completion)
	}
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	if _, err := os.Stat(filepath.Join(jail, "stop-snap", "stop-meta.json")); !os.IsNotExist(err) {
		t.Fatalf("a refused disk-only restore published a stop-snap (%v)", err)
	}
}
