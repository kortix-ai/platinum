package main

// Cross-host fast-resume support. Mission of this file:
//
//	pause:    after stop-meta.json is written, async-upload the sandbox's
//	          rootfs.ext4 + stop-snap/memory-ranges to S3 via CAS, plus
//	          the tiny stop-snap sidecar files (config.json, state.json,
//	          stop-meta.json) bundled into one small tar.
//	migrate:  if S3 refs are present in the DB, target host pulls them via
//	          the same casMat used for templates instead of rsync over ssh.
//	          Fall back to rsync if any S3 step fails or the refs aren't set.
//
// Why we treat memory + rootfs as two independent CAS objects (rather than
// tarring the whole vms/<id>/ dir):
//
//	1. Chunks dedup globally via /var/platinum/data/cas-chunks/<sha>/. A
//	   sandbox's rootfs almost-entirely overlaps with its template's
//	   rootfs (template CAS already uploaded those chunks); a paused
//	   8 GiB memory dump is dominated by zero pages that hash to one
//	   well-known SHA. So the actual S3 PUT count after the first such
//	   sandbox lands is tiny — most chunks HEAD-hit and skip.
//	2. Materialization parallelism applies per-object (NewMaterializer
//	   collapses concurrent calls on the same id via singleflight). With
//	   two objects we can fetch both in parallel from the target host —
//	   network pipe stays full.
//	3. The sidecar trio is ~62 KiB total and changes every pause (mtime,
//	   vsock cid, ip slot encoded in stop-meta). Chunking those would be
//	   pure overhead; one tar PUT is the right tool.
//
// Failure model: every step is best-effort. A nil SnapRefs (or a struct
// with empty keys) means "no S3-backed snap exists for this sandbox" and
// the existing rsync-based migration path stays canonical. We never
// invalidate a working local stop-snap based on an S3 failure.

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/minio/minio-go/v7"
)

// SnapRefs are the S3 pointers for one sandbox's pause-time persistence.
// Each field is independent — a non-empty key means the corresponding
// object is present in S3 and ready to be materialized by any host.
// The caller checks per-field and falls back gracefully when a field
// is empty (e.g. a sandbox that was uploaded by an older host-agent
// that didn't know how to ship the rootfs).
// UnarchiveRefsWireVersion is the unarchive READER contract this binary
// implements: it says "my sandbox.unarchive can rebuild the jail directory from
// snap_refs over the CAS, and no longer needs archive/<id>.tar.zst".
//
// WHY IT EXISTS, and why it is a fleet gate rather than a flag. An archive
// tarball is the ONLY copy of an archived sandbox: the bucket has no lifecycle
// rule, versioning was never enabled, and archive tears down the local jaildir.
// The control plane may therefore delete a tarball only once EVERY host can
// restore without one — measured 2026-09-25, prod/archives is 71.7 TiB across
// 34,689 sandboxes and 29,248 of them carry complete, current refs, so the
// deletion is worth 59.4 TiB and is also irreversible.
//
// This is the same hazard cas.TrashWireVersion guards one prefix over, in its
// own words: "the sweep and the reader ship in the same commit but reach
// production on two different rollouts, and in between 'quarantined' and
// 'deleted' are the same thing to a host that does not look in the trash."
// Here, between "reader shipped" and "reaper enabled", a deleted tarball and an
// unrestorable sandbox are the same thing to a host that still only knows tar.
//
// A build constant, not a runtime probe, for cas.TrashWireVersion's reason: the
// fallback is a code path in this handler, so there is nothing to arm and it is
// already true at register. Bump ONLY together with a change to what the reader
// can consume, and expect the control plane to refuse to reap until the roll
// completes — that refusal is the feature.
// snapRefsMissingFromS3 HEADs every object a refs restore will read and returns
// a human-readable reason when one is absent, or "" when all four are present.
//
// The four are per-sandbox: the descriptor, both manifests and the sidecar. The
// thousands of chunk SHAs under those manifests are shared and separately
// protected by the control plane's live set, and walking them here would turn
// every archive into a full manifest read.
func snapRefsMissingFromS3(refs SnapRefs) string {
	if s3Client == nil {
		return "no S3 client, cannot verify refs"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	for _, k := range []string{refs.DescriptorKey, refs.RootfsManifestKey, refs.MemManifestKey, refs.SidecarS3Key} {
		if k == "" {
			return "refs incomplete (empty key)"
		}
		size, _, exists, err := s3Client.Stat(ctx, k)
		if err != nil {
			return fmt.Sprintf("refs do not resolve: stat %s: %v", k, err)
		}
		if !exists || size <= 0 {
			return fmt.Sprintf("refs do not resolve: %s absent or empty (size %d)", k, size)
		}
	}
	return ""
}

// UnarchiveRefsWireVersion (its contract is described above snapRefsMissingFromS3).
// v2: the reader also restores a DISK-ONLY generation (SnapRefs.DiskOnly): the
// control plane dropped an old archive's memory image (flags.archive_drop_memory,
// apps/api/src/archiveMemoryDrop.ts), so the unarchive materializes the rootfs
// and the stop metadata only, and the start cold-boots the disk. The control
// plane drops no memory reference until every host advertises 2: a v1 host
// handed disk-only refs falls back to the tarball, and a row whose tarball was
// already reaped would have nothing that host could restore it from.
const UnarchiveRefsWireVersion = 2

type SnapRefs struct {
	RootfsManifestKey string `json:"rootfsManifestKey,omitempty"`
	RootfsSizeBytes   int64  `json:"rootfsSizeBytes,omitempty"`
	MemManifestKey    string `json:"memManifestKey,omitempty"`
	MemSizeBytes      int64  `json:"memSizeBytes,omitempty"`
	SidecarS3Key      string `json:"sidecarS3Key,omitempty"`
	SidecarSizeBytes  int64  `json:"sidecarSizeBytes,omitempty"`
	S3Bucket          string `json:"s3Bucket,omitempty"`
	UploadedAtUnix    int64  `json:"uploadedAtUnix,omitempty"`
	DescriptorKey     string `json:"descriptorKey,omitempty"`
	DescriptorETag    string `json:"descriptorETag,omitempty"`
	Generation        string `json:"generation,omitempty"`
	CaptureToken      string `json:"captureToken,omitempty"`
	// DiskOnly: this generation's memory image was dropped on purpose (an old
	// archive, flags.archive_drop_memory) and MemManifestKey/MemSizeBytes are
	// empty. A restore materializes the rootfs and the sidecar's stop metadata,
	// rewrites the stop-meta as a disk-only stop, and never reads the memory
	// manifest the immutable descriptor still names: the start cold-boots the
	// disk. Explicit rather than inferred from an empty memory key, so refs that
	// merely LOST their memory pointer are still refused as incomplete.
	DiskOnly bool `json:"diskOnly,omitempty"`
	// The box's shape for that cold boot, from the unarchive payload. Used only
	// where the archived stop-meta lacks it (an older agent wrote it). Never on
	// the wire inside snapRefs.
	coldBoot diskOnlyShape
}

// diskOnlyShape is what a cold boot needs that a memory image used to carry.
type diskOnlyShape struct {
	Cpu   int
	RamMb int
	Cid   uint32
}

const resumeDescriptorVersion = 2

const maxResumeSidecarBytes int64 = 16 << 20

var resumeGenerationPattern = regexp.MustCompile(`^\d{10,16}-[0-9a-f]{32}$`)

type resumeDescriptorObject struct {
	ManifestKey    string `json:"manifestKey"`
	ManifestSHA256 string `json:"manifestSHA256"`
	LogicalSize    int64  `json:"logicalSize"`
	ChunkSize      int    `json:"chunkSize"`
}

type ResumeDescriptorV2 struct {
	Version    int                    `json:"version"`
	SandboxID  string                 `json:"sandboxId"`
	Generation string                 `json:"generation"`
	CreatedAt  time.Time              `json:"createdAt"`
	S3Bucket   string                 `json:"s3Bucket"`
	Rootfs     resumeDescriptorObject `json:"rootfs"`
	Memory     resumeDescriptorObject `json:"memory"`
	Sidecar    struct {
		Key    string `json:"key"`
		SHA256 string `json:"sha256"`
		Size   int64  `json:"size"`
	} `json:"sidecar"`
}

func newResumeGeneration() (string, error) {
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		return "", fmt.Errorf("resume generation entropy: %w", err)
	}
	return fmt.Sprintf("%d-%s", time.Now().UTC().UnixMilli(), hex.EncodeToString(random)), nil
}

// HasMemory returns true when a non-empty memory manifest pointer is
// present — i.e. this sandbox was paused (not just running) when the
// snap was taken. A running-VM CAS push (Phase 2 pre-warming) would
// leave MemManifestKey empty.
func (s SnapRefs) HasMemory() bool { return s.MemManifestKey != "" }

// HasRootfs returns true when the per-sandbox rootfs is in S3. False
// means the target host must obtain the rootfs some other way (rsync
// or template materialize + clone, depending on the sandbox lineage).
func (s SnapRefs) HasRootfs() bool { return s.RootfsManifestKey != "" }

// sidecarFileNames lists the small stop-snap files we tar+upload as a
// single blob (not chunked). All optional — the tar only includes files
// that exist.
var sidecarFileNames = []string{"config.json", "state.json", "stop-meta.json"}

// optionalSidecarFileNames travel with the sidecar when present. vol-meta.json
// names the volume mounts a memory resume must reopen (vol_attach.go); the
// volume overlays themselves never travel. vol-shares.json names the node
// shares the guest has mounted (vol_share.go): without it a cross-host resume
// could not tell that a share the image holds is no longer served (VolCapability 11).
var optionalSidecarFileNames = []string{volMetaFile, volShareSnapFile}

// hotSidecarFileName is Cloud Hypervisor's wake-up page list (patch 0008): the
// guest-physical pages its last on-demand restore served first, written beside
// memory-ranges by the next snapshot (at most 65,536 pages, 512 KiB). A local
// resume has it; a resume through CAS lost it, because the sidecar did not
// carry it, so every remote restore warmed every data byte of the image (2.4 GB
// for an 8 GiB guest on the bench twin) and CH had no wake-up set to replay.
const hotSidecarFileName = "memory-hot"

// sidecarCarriesHotPages reports whether the uploader packs memory-hot into the
// sidecar. Readers accept it unconditionally; the writer waits for
// PT_SIDECAR_MEMORY_HOT=1 because an older host refuses a sidecar with an entry
// it does not know, so the flag goes on only once every host runs this reader.
func sidecarCarriesHotPages() bool { return os.Getenv("PT_SIDECAR_MEMORY_HOT") == "1" }

// sidecarNames lists the stop-snap files the uploader packs, in order: the
// required trio, then the optional ones, then memory-hot when enabled.
func sidecarNames() []string {
	names := append(append([]string(nil), sidecarFileNames...), optionalSidecarFileNames...)
	if sidecarCarriesHotPages() {
		names = append(names, hotSidecarFileName)
	}
	return names
}

// uploadVMDirToS3 pushes the sandbox's rootfs + stop-snap to S3.
// Returns partial refs on partial success — the caller writes whichever
// keys are populated and the cross-host pull respects the same per-field
// fallback. Idempotent: re-running on a sandbox whose stop-snap matches
// what's already in S3 is essentially free (HEAD-hit on every chunk).
//
// Concurrency: the rootfs and memory uploads run at once. Each is latency
// bound, not bandwidth bound: a stop's upload is mostly existence checks of
// chunks S3 already holds (a 1 GiB guest's rootfs: 2048 chunks, about 1,900 of
// them already there, 1.5 s, then its memory 0.8 s, measured on Development).
// Run one after the other, they were most of a node-share move's 3–6 s
// (docs/internal/volume-node-share.md, P7). Each keeps its own error.
func uploadVMDirToS3(ctx context.Context, sandboxID, jailDir string) (SnapRefs, error) {
	refs := SnapRefs{}
	if s3Client == nil {
		return refs, fmt.Errorf("s3 not configured")
	}
	// A stop's snapshot upload has a deadline; the volume daemon yields most
	// of the bucket's request budget to it meanwhile.
	defer volUploadPressure()()
	refs.S3Bucket = s3Client.Bucket()
	generation, err := newResumeGeneration()
	if err != nil {
		return refs, err
	}
	refs.Generation = generation
	generationPrefix := s3Client.Key("vms", sandboxID, "generations", generation)

	t0 := time.Now()
	var rootManifest, memManifest *cas.Manifest

	// 1. Per-sandbox rootfs.ext4 → CAS at vms/<sbxID>/rootfs.manifest.
	// Skipped silently if the file doesn't exist (some lifecycle paths
	// strip rootfs eagerly, e.g. archive). Skipped quietly if the file
	// is zero-size — CAS rejects empty inputs.
	// 2. Per-sandbox stop-snap/memory-ranges → CAS at vms/<sbxID>/memory.manifest.
	// Only present after pauseAndSave. The dump is exactly RAM-size bytes
	// (sparse on disk doesn't carry over — ch-remote snapshot writes a
	// dense file). Zero-page chunks collapse to one S3 object thanks to
	// content-addressing. Both run at once (see above).
	rootfsPath := filepath.Join(jailDir, "rootfs.ext4")
	memPath := filepath.Join(jailDir, "stop-snap", "memory-ranges")
	// The staged clone (stageSnapUnderFence) is deleted after this upload, so
	// its page cache is only a second copy of the live image: drop it as read.
	dropClone := filepath.Clean(jailDir) == filepath.Clean(snapUploadStagingDir(sandboxID))
	var rootErr, memErr error
	var wg sync.WaitGroup
	if fi, err := os.Stat(rootfsPath); err == nil && fi.Size() > 0 {
		mkey := generationPrefix + "/rootfs.manifest"
		wg.Add(1)
		go func() {
			defer wg.Done()
			m, uerr := cas.ChunkAndUpload(ctx, s3Client, rootfsPath, sandboxID, cas.UploadOptions{
				ManifestKey:               mkey,
				ProducerEncodedChunkCache: regionalProducerCache(),
				Class:                     chunkclass.SnapRootfs,
				DropReadCache:             dropClone,
			})
			if uerr != nil {
				rootErr = fmt.Errorf("rootfs cas upload: %w", uerr)
				return
			}
			rootManifest = m
		}()
	}
	if fi, err := os.Stat(memPath); err == nil && fi.Size() > 0 {
		mkey := generationPrefix + "/memory.manifest"
		wg.Add(1)
		go func() {
			defer wg.Done()
			m, uerr := cas.ChunkAndUpload(ctx, s3Client, memPath, sandboxID, cas.UploadOptions{
				ManifestKey:               mkey,
				ProducerEncodedChunkCache: regionalProducerCache(),
				Class:                     chunkclass.SnapMem,
				DropReadCache:             dropClone,
				CloneSourceCache:          dropClone,
			})
			if uerr != nil {
				memErr = fmt.Errorf("memory cas upload: %w", uerr)
				return
			}
			memManifest = m
		}()
	}
	wg.Wait()
	if rootErr != nil {
		return refs, rootErr
	}
	if rootManifest != nil {
		refs.RootfsManifestKey = generationPrefix + "/rootfs.manifest"
		refs.RootfsSizeBytes = rootManifest.TotalSize
	}
	if memErr != nil {
		return refs, memErr
	}
	if memManifest != nil {
		refs.MemManifestKey = generationPrefix + "/memory.manifest"
		refs.MemSizeBytes = memManifest.TotalSize
	}

	// 3. Sidecar files → one in-memory tar, single S3 PUT.
	// These files change every pause (mtime, ip, cid) so chunking would
	// always miss — direct PUT is simpler and the total payload (~62 KiB)
	// is well below the multipart threshold.
	sidecarBuf := &bytes.Buffer{}
	tw := tar.NewWriter(sidecarBuf)
	var nIncluded int
	snapSubdir := filepath.Join(jailDir, "stop-snap")
	for i, name := range sidecarNames() {
		optional := i >= len(sidecarFileNames)
		data, rerr := readFileInJailCapped(snapSubdir, name, 16<<20)
		if rerr != nil {
			// File missing (or refused as symlink/non-regular) — skip it.
			// Materialize will tolerate absence (loadAndResume only requires
			// stop-meta.json; CH --restore uses config.json + state.json).
			continue
		}
		hdr := &tar.Header{
			Name:    name,
			Mode:    0o644,
			Size:    int64(len(data)),
			ModTime: time.Now(),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return refs, fmt.Errorf("sidecar tar header %s: %w", name, err)
		}
		if _, err := tw.Write(data); err != nil {
			return refs, fmt.Errorf("sidecar tar write %s: %w", name, err)
		}
		if !optional {
			nIncluded++
		}
	}
	if err := tw.Close(); err != nil {
		return refs, fmt.Errorf("sidecar tar close: %w", err)
	}
	if nIncluded > 0 {
		skey := generationPrefix + "/sidecar.tar"
		body := sidecarBuf.Bytes()
		pctx, pcancel := context.WithTimeout(ctx, 30*time.Second)
		perr := pts3.Retry(pctx, pts3.RetryAttempts, func(ctx context.Context) error {
			_, err := s3Client.Mc().PutObject(ctx, s3Client.Bucket(), skey,
				bytes.NewReader(body), int64(len(body)),
				minio.PutObjectOptions{ContentType: "application/x-tar"})
			return err
		})
		pcancel()
		if perr != nil {
			return refs, fmt.Errorf("sidecar PUT: %w", perr)
		}
		refs.SidecarS3Key = skey
		refs.SidecarSizeBytes = int64(len(body))
	}
	if rootManifest != nil && memManifest != nil && nIncluded != len(sidecarFileNames) {
		return refs, fmt.Errorf("resume sidecar incomplete: included %d of %d required files", nIncluded, len(sidecarFileNames))
	}

	// The immutable descriptor is the commit record for one stop generation.
	// Chunks, manifests, and the sidecar are durable before this object appears;
	// the control plane never points readers at a half-published generation.
	if rootManifest != nil && memManifest != nil {
		rootBody, rootSHA, err := rootManifest.Encode()
		if err != nil {
			return refs, fmt.Errorf("rootfs manifest identity: %w", err)
		}
		if len(rootBody) == 0 {
			return refs, errors.New("rootfs manifest identity: empty canonical body")
		}
		memBody, memSHA, err := memManifest.Encode()
		if err != nil {
			return refs, fmt.Errorf("memory manifest identity: %w", err)
		}
		if len(memBody) == 0 {
			return refs, errors.New("memory manifest identity: empty canonical body")
		}
		descriptor := ResumeDescriptorV2{
			Version: resumeDescriptorVersion, SandboxID: sandboxID, Generation: generation,
			CreatedAt: time.Now().UTC(), S3Bucket: refs.S3Bucket,
			Rootfs: resumeDescriptorObject{ManifestKey: refs.RootfsManifestKey, ManifestSHA256: rootSHA, LogicalSize: refs.RootfsSizeBytes, ChunkSize: rootManifest.ChunkSize},
			Memory: resumeDescriptorObject{ManifestKey: refs.MemManifestKey, ManifestSHA256: memSHA, LogicalSize: refs.MemSizeBytes, ChunkSize: memManifest.ChunkSize},
		}
		descriptor.Sidecar.Key = refs.SidecarS3Key
		descriptor.Sidecar.Size = refs.SidecarSizeBytes
		if refs.SidecarS3Key != "" {
			sum := sha256.Sum256(sidecarBuf.Bytes())
			descriptor.Sidecar.SHA256 = hex.EncodeToString(sum[:])
		}
		body, err := json.Marshal(descriptor)
		if err != nil {
			return refs, fmt.Errorf("resume descriptor encode: %w", err)
		}
		dkey := generationPrefix + "/resume-v2.json"
		pctx, pcancel := context.WithTimeout(ctx, 30*time.Second)
		var info minio.UploadInfo
		perr := pts3.Retry(pctx, pts3.RetryAttempts, func(ctx context.Context) (err error) {
			info, err = s3Client.Mc().PutObject(ctx, refs.S3Bucket, dkey, bytes.NewReader(body), int64(len(body)), minio.PutObjectOptions{ContentType: "application/json"})
			return err
		})
		pcancel()
		if perr != nil {
			return refs, fmt.Errorf("resume descriptor PUT: %w", perr)
		}
		refs.DescriptorKey = dkey
		refs.DescriptorETag = info.ETag
	}

	refs.UploadedAtUnix = time.Now().Unix()
	if memManifest != nil && rootManifest != nil {
		rememberUploadedChunks(refs.Generation, memManifest.Chunks, rootManifest.Chunks)
	}
	log.Printf("[host-agent] sandbox %s snap → S3 elapsed=%dms rootfs=%dB mem=%dB sidecar=%dB",
		sandboxID, time.Since(t0).Milliseconds(),
		refs.RootfsSizeBytes, refs.MemSizeBytes, refs.SidecarSizeBytes)
	return refs, nil
}

// downloadVMDirFromS3 is the inverse of uploadVMDirToS3. Used by the
// cross-host fetch_snap command on the target host: pulls rootfs.ext4
// + stop-snap/memory-ranges via CAS (which hits the per-host chunk cache
// for any chunks we already have — e.g. template-shared zero pages or
// chunks left from a prior tenant), then GETs and untars the sidecar.
//
// Idempotent. Safe to retry. Concurrent calls on the same sandbox are
// serialized inside casMat via singleflight on the id parameter.
func downloadVMDirFromS3(ctx context.Context, sandboxID, jailDir string, refs SnapRefs) error {
	return downloadVMDirFromS3WithLifecycle(ctx, sandboxID, jailDir, refs, false, false, false)
}

func downloadVMDirFromS3Background(ctx context.Context, sandboxID, jailDir string, refs SnapRefs) error {
	return downloadVMDirFromS3WithLifecycle(ctx, sandboxID, jailDir, refs, false, false, true)
}

// backgroundLowerIO returns the idle-I/O lowerer for a BACKGROUND snapshot
// materialize (warm, prewarm, rebalance/migrate target-pull) so its chunk
// fetch+pwrite yields to a co-resident guest boot's best-effort reads, and nil
// for a FOREGROUND user create/resume — that fetch IS what the user is waiting
// on, so it must stay at best-effort. Mirrors the heavyOp vs heavyOpBackground
// split the same `background` flag already drives on the gate.
func backgroundLowerIO(background bool) func() (ok bool, unlock func()) {
	if background {
		return ioprioSetIdleSelf
	}
	return nil
}

func downloadVMDirFromS3WithLifecycle(ctx context.Context, sandboxID, jailDir string, refs SnapRefs, lifecycleHeld, allowReplacement, background bool) (retErr error) {
	timing := newResumePhaseRecorder("stop_snapshot_fetch", sandboxID, "preflight")
	timing.mode = "cas_tiered"
	timing.setLogicalBytes("rootfs", refs.RootfsSizeBytes)
	timing.setLogicalBytes("memory", refs.MemSizeBytes)
	timing.setLogicalBytes("sidecar", refs.SidecarSizeBytes)
	defer func() { timing.emit(retErr) }()
	// A disk-only generation (SnapRefs.DiskOnly) has its own envelope: rootfs,
	// sidecar and descriptor pinned as strictly, the memory pointer absent.
	if err := validateResumeRefsEnvelope(sandboxID, refs); err != nil {
		timing.markFailurePhase("descriptor_preflight")
		return err
	}
	if !refs.HasRootfs() && !refs.HasMemory() {
		return fmt.Errorf("refs empty: no rootfs and no memory pointer")
	}
	if err := os.MkdirAll(jailDir, chPerVMPrivateDirPerm()); err != nil {
		return fmt.Errorf("mkdir jail: %w", err)
	}
	var observed localStopSnapshotObservation
	if lifecycleHeld {
		if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
			return fmt.Errorf("recover prior snapshot publication: %w", err)
		}
		if localSnapshotMatchesRefs(jailDir, refs) {
			warmOneSnapshot(filepath.Join(jailDir, "stop-snap"))
			return nil
		}
		observed = observeLocalStopSnapshot(jailDir)
	} else {
		unlock := lockSnapLifecycle(sandboxID)
		if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
			unlock()
			return fmt.Errorf("recover prior snapshot publication: %w", err)
		}
		if localSnapshotMatchesRefs(jailDir, refs) {
			warmOneSnapshot(filepath.Join(jailDir, "stop-snap"))
			unlock()
			return nil
		}
		observed = observeLocalStopSnapshot(jailDir)
		unlock()
	}
	if casMat == nil || s3Client == nil {
		return fmt.Errorf("s3/cas not configured on this host")
	}
	// The lifecycle lock may be held by sandbox.start. Every other download
	// releases its lifecycle observation before taking this gate and releases the
	// gate before publication re-enters lifecycle, establishing lifecycle ->
	// heavy as the only nested order and keeping local fast paths off the gate.
	heavyOpsGate.acquire(background)
	heavyHeld := true
	// Only a paused authoritative start lends its full-warm reader across
	// publication. Failure must join before rollback or candidate cleanup.
	var handedWarm *fetchedFullWarm
	defer func() {
		if retErr != nil {
			handedWarm.join()
		}
	}()
	defer func() {
		if heavyHeld {
			heavyOpsGate.release(background)
		}
	}()
	timing.begin("descriptor_fetch")
	descriptor, err := fetchAndValidateResumeDescriptor(ctx, sandboxID, refs)
	if err != nil {
		timing.markFailurePhase("descriptor_fetch")
		return err
	}
	rootfsManifestSHA := descriptor.Rootfs.ManifestSHA256
	memoryManifestSHA := descriptor.Memory.ManifestSHA256
	sidecarSHA := descriptor.Sidecar.SHA256
	candidateDir, err := newSnapshotRestoreCandidate(jailDir, refs.Generation)
	if err != nil {
		return fmt.Errorf("create restore candidate: %w", err)
	}
	defer func() {
		if retErr != nil {
			handedWarm.join()
		}
		removeRestoreCandidateUnlessJournaled(jailDir, candidateDir)
	}()
	snapDir := filepath.Join(candidateDir, "stop-snap")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		return fmt.Errorf("mkdir snap: %w", err)
	}

	t0 := time.Now()

	// 1. Sidecar first — it's tiny and contains stop-meta.json which the
	// rest of the resume path reads. Failure here is fatal (no metadata
	// = no resume).
	timing.begin("sidecar_fetch")
	if refs.SidecarS3Key != "" {
		gctx, gcancel := context.WithTimeout(ctx, 60*time.Second)
		var body []byte
		gerr := pts3.Retry(gctx, pts3.RetryAttempts, func(ctx context.Context) error {
			obj, err := s3Client.Mc().GetObject(ctx, refsBucket(refs), refs.SidecarS3Key, minio.GetObjectOptions{})
			if err != nil {
				return fmt.Errorf("sidecar GET: %w", err)
			}
			defer obj.Close()
			if body, err = io.ReadAll(io.LimitReader(obj, maxResumeSidecarBytes+1)); err != nil {
				return fmt.Errorf("sidecar read: %w", err)
			}
			return nil
		})
		gcancel()
		if gerr != nil {
			return gerr
		}
		if int64(len(body)) > maxResumeSidecarBytes {
			return fmt.Errorf("sidecar exceeds %d bytes", maxResumeSidecarBytes)
		}
		if refs.SidecarSizeBytes > 0 && int64(len(body)) != refs.SidecarSizeBytes {
			return fmt.Errorf("sidecar size mismatch: got %d want %d", len(body), refs.SidecarSizeBytes)
		}
		if sidecarSHA != "" {
			sum := sha256.Sum256(body)
			if hex.EncodeToString(sum[:]) != sidecarSHA {
				return errors.New("sidecar sha256 mismatch")
			}
		}
		if err := untarBytesInto(body, snapDir); err != nil {
			return fmt.Errorf("sidecar untar: %w", err)
		}
	}
	// A disk-only generation: the sidecar above is the full stop's (validated
	// as one), but its memory image is gone. Keep only its stop metadata, as a
	// disk-only stop, so the start cold-boots the disk and nothing on this host
	// claims a RAM image it does not have.
	if refs.DiskOnly {
		if err := downgradeSidecarToDiskOnly(snapDir, refs.coldBoot); err != nil {
			return fmt.Errorf("disk-only sidecar: %w", err)
		}
	}
	timing.begin("") // rootfs and memory phases below overlap.

	// 2. Rootfs + memory in parallel (independent CAS objects; the
	// materializer's internal parallelism already saturates its share
	// of the pipe, but the two objects can stream concurrently).
	type ferr struct {
		name          string
		err           error
		materializeMS int64
		prefaultMS    int64
	}
	errs := make(chan ferr, 2)
	pending := 0
	var rootfsStats, memoryStats cas.MaterializeStats

	if refs.HasRootfs() {
		pending++
		go func() {
			phaseAt := time.Now()
			// Same host, evicted stop-snap: the disk is still in the jail
			// (stopsnap_rootfs_reuse.go). Only memory goes through CAS then.
			if ok, took := reuseEvictedRootfsTimed(sandboxID, jailDir, refs, filepath.Join(candidateDir, "rootfs.ext4"), rootfsManifestSHA, background); ok {
				rootfsStats = cas.MaterializeStats{Outcome: "local_reflink", WallMS: took.Milliseconds()}
				errs <- ferr{name: "rootfs", materializeMS: time.Since(phaseAt).Milliseconds()}
				return
			}
			err := casMat.MaterializeWith(snapshotLabels(ctx, chunkclass.SnapRootfs, refs), cas.MaterializeRequest{
				Bucket: refsBucket(refs), TemplateID: sandboxID + ":rootfs", ManifestS3Key: refs.RootfsManifestKey,
				RootfsPath: filepath.Join(candidateDir, "rootfs.ext4"), ExpectedSize: refs.RootfsSizeBytes,
				ManifestSHA256: rootfsManifestSHA, Stats: &rootfsStats,
				LowerIOPriority: backgroundLowerIO(background),
			})
			errs <- ferr{name: "rootfs", err: err, materializeMS: time.Since(phaseAt).Milliseconds()}
		}()
	}
	if refs.HasMemory() {
		pending++
		go func() {
			phaseAt := time.Now()
			err := casMat.MaterializeWith(snapshotLabels(ctx, chunkclass.SnapMem, refs), cas.MaterializeRequest{
				Bucket: refsBucket(refs), TemplateID: sandboxID + ":memory", ManifestS3Key: refs.MemManifestKey,
				RootfsPath: filepath.Join(snapDir, "memory-ranges"), ExpectedSize: refs.MemSizeBytes,
				ManifestSHA256: memoryManifestSHA, Stats: &memoryStats,
				LowerIOPriority: backgroundLowerIO(background),
			})
			materializeMS := time.Since(phaseAt).Milliseconds()
			var prefaultMS int64
			if err == nil {
				// loadAndResume hands CH this exact file with
				// memory_restore_mode=ondemand, so its UFFD handler faults guest
				// RAM out of it while the vCPUs run: a cold file turns every
				// fault into a disk read (17 s to first response vs ~2.5 s warm,
				// see main.go:815). Materialize does not leave it resident —
				// FICLONERANGE *invalidates* the destination range's page cache
				// (the bytes it read landed in the chunk files' inodes, and page
				// cache is per-inode), and the "already materialized" fast return
				// never touches the bytes at all. One sequential read restores the
				// residency the old unconditional pwrite used to provide for free.
				// Runs inside this goroutine so it overlaps with the rootfs
				// materialize alongside it.
				prefaultAt := time.Now()
				if !background && fetchedHotPlan(snapDir) {
					// A foreground fetch is followed at once by the resume, and
					// this warm is on its critical path: the memory side
					// (materialize + full warm, ~357 + ~390 ms on the bench
					// twin) outlasted the rootfs materialize (~550 ms) beside
					// it. With the guest's wake-up pages in hand (memory-hot,
					// PT_RESUME_SYNC_WARM_HOT) the resume's own sync warm reads
					// only those (≤256 MiB instead of every data byte), so run
					// that one here; the resume then finds them resident.
					// Without memory-hot keep the full sequential read: the
					// parallel data warm only moved the time into the rootfs
					// materialize it shares the disk with (twin ABBA, 2026-11-02).
					warmStopSnapMemorySync(sandboxID, snapDir, stopSnapSyncWarmBudget())
				} else {
					w, _ := ctx.Value(fetchedFullWarmKey{}).(*fetchedFullWarm)
					if !background && lifecycleHeld && allowReplacement && resumeRestorePaused() && w.begin(snapDir) {
						handedWarm = w
					} else {
						warmOneSnapshot(snapDir)
					}
				}
				prefaultMS = time.Since(prefaultAt).Milliseconds()
			}
			errs <- ferr{name: "memory", err: err, materializeMS: materializeMS, prefaultMS: prefaultMS}
		}()
	}
	var firstErr *ferr
	for i := 0; i < pending; i++ {
		// The <-errs receive is the happens-before edge for rootfsStats /
		// memoryStats: each goroutine above finishes its MaterializeWith call
		// (which fills in its stats out-param) strictly before sending on
		// errs, so reading the corresponding stats value here is race-free.
		fe := <-errs
		timing.setPhaseMS(fe.name+"_materialize", time.Duration(fe.materializeMS)*time.Millisecond)
		if fe.name == "rootfs" {
			timing.setTierStats("rootfs", &rootfsStats)
		} else {
			timing.setTierStats("memory", &memoryStats)
			timing.setPhaseMS("memory_pagecache_warm", time.Duration(fe.prefaultMS)*time.Millisecond)
		}
		if fe.err != nil && firstErr == nil {
			copy := fe
			firstErr = &copy
		}
	}
	if firstErr != nil {
		timing.markFailurePhase(firstErr.name + "_materialize")
		return fmt.Errorf("%s materialize: %w", firstErr.name, firstErr.err)
	}
	timing.activePhase = ""
	var stagedErr error
	if refs.DiskOnly {
		stagedErr = validateStagedDiskOnlySnapshot(candidateDir, refs, rootfsManifestSHA, timing)
	} else {
		stagedErr = validateStagedSnapshot(candidateDir, refs, rootfsManifestSHA, memoryManifestSHA, timing)
	}
	if stagedErr != nil {
		timing.markFailurePhase("staged_validation")
		return fmt.Errorf("staged snapshot validation: %w", stagedErr)
	}
	if handedWarm != nil {
		// Preserve the I/O permit until BOTH validation and the original full
		// read finish, even though publication/paused startup may now proceed.
		go func() {
			handedWarm.join()
			heavyOpsGate.release(background)
		}()
	} else {
		heavyOpsGate.release(background)
	}
	heavyHeld = false

	if !lifecycleHeld {
		unlock := lockSnapLifecycle(sandboxID)
		defer unlock()
	}
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		timing.markFailurePhase("transaction_recovery")
		return fmt.Errorf("recover prior snapshot publication: %w", err)
	}
	if snapshotSandboxRunning(sandboxID, jailDir) {
		return errors.New("refusing to publish a restored snapshot while the sandbox is running")
	}
	if localSnapshotMatchesRefs(jailDir, refs) {
		return nil
	}
	if !allowReplacement && !sameLocalStopSnapshot(observed, observeLocalStopSnapshot(jailDir)) {
		return errors.New("local stop snapshot changed while this generation downloaded; refusing stale publication")
	}
	if err := publishStagedSnapshot(jailDir, candidateDir, refs); err != nil {
		handedWarm.join()
		rollbackErr := recoverSnapshotRestoreTransaction(sandboxID, jailDir)
		if rollbackErr != nil {
			return fmt.Errorf("publish restored snapshot: %v (rollback failed: %w)", err, rollbackErr)
		}
		return fmt.Errorf("publish restored snapshot: %w", err)
	}
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		return fmt.Errorf("finalize restored snapshot publication: %w", err)
	}
	// The record described the rootfs the publication just replaced; the live
	// stop-snap carries the identity again.
	_ = os.Remove(evictedStopCapturePath(jailDir))

	log.Printf("[host-agent] sandbox %s snap ← S3 elapsed=%dms rootfs=%dB mem=%dB disk_only=%t",
		sandboxID, time.Since(t0).Milliseconds(),
		refs.RootfsSizeBytes, refs.MemSizeBytes, refs.DiskOnly)
	return nil
}

// validateImmutableResumeRefsEnvelope rejects the rolling-upgrade compatibility
// shape at the final host boundary. Older control planes may still send mutable
// fixed S3 keys without a descriptor; materializing those remotely can combine
// rootfs, RAM and sidecar objects from different pauses. Same-host legacy resume
// remains unaffected because it reads the already-local stop snapshot and never
// calls this S3 download path.
func validateImmutableResumeRefsEnvelope(sandboxID string, refs SnapRefs) error {
	if refs.DiskOnly {
		// A disk-only generation has no memory image: it must never pass as the
		// memory resume this envelope vouches for.
		return errors.New("disk-only refs are not a memory resume snapshot")
	}
	if refs.DescriptorKey == "" || refs.DescriptorETag == "" || refs.Generation == "" {
		return errors.New("cross-host S3 restore requires an immutable resume descriptor")
	}
	if refs.S3Bucket == "" || refs.RootfsManifestKey == "" || refs.MemManifestKey == "" || refs.SidecarS3Key == "" {
		return errors.New("immutable resume descriptor requires bucket, rootfs, memory, and sidecar pointers")
	}
	if refs.RootfsSizeBytes <= 0 || refs.RootfsSizeBytes > 256<<30 ||
		refs.MemSizeBytes <= 0 || refs.MemSizeBytes > 64<<30 ||
		refs.SidecarSizeBytes <= 0 || refs.SidecarSizeBytes > maxResumeSidecarBytes {
		return errors.New("immutable resume descriptor object size is invalid")
	}
	if !resumeGenerationPattern.MatchString(refs.Generation) {
		return errors.New("immutable resume generation is invalid")
	}
	generationPath := "/generations/" + refs.Generation + "/"
	sandboxPath := "/vms/" + sandboxID + "/"
	for _, key := range []string{refs.RootfsManifestKey, refs.MemManifestKey, refs.SidecarS3Key, refs.DescriptorKey} {
		if !strings.Contains(key, sandboxPath) || !strings.Contains(key, generationPath) {
			return errors.New("immutable resume object is outside the sandbox generation")
		}
	}
	if !strings.HasSuffix(refs.DescriptorKey, "/resume-v2.json") {
		return errors.New("immutable resume descriptor key is invalid")
	}
	return nil
}

// validateDiskOnlyResumeRefsEnvelope is validateImmutableResumeRefsEnvelope for
// a generation whose memory image was dropped (SnapRefs.DiskOnly). Everything a
// cold boot reads is pinned exactly as the full envelope pins it: the
// descriptor with its etag, the rootfs manifest and the sidecar, all under one
// generation of this sandbox, with bounded sizes. The memory pointer must be
// ABSENT: refs that carry one are a contradiction, refused rather than
// half-used.
func validateDiskOnlyResumeRefsEnvelope(sandboxID string, refs SnapRefs) error {
	if !refs.DiskOnly {
		return errors.New("refs are not marked disk-only")
	}
	if refs.MemManifestKey != "" || refs.MemSizeBytes != 0 {
		return errors.New("disk-only refs must not carry a memory image")
	}
	if refs.DescriptorKey == "" || refs.DescriptorETag == "" || refs.Generation == "" {
		return errors.New("disk-only restore requires an immutable resume descriptor")
	}
	if refs.S3Bucket == "" || refs.RootfsManifestKey == "" || refs.SidecarS3Key == "" {
		return errors.New("disk-only resume descriptor requires bucket, rootfs, and sidecar pointers")
	}
	if refs.RootfsSizeBytes <= 0 || refs.RootfsSizeBytes > 256<<30 ||
		refs.SidecarSizeBytes <= 0 || refs.SidecarSizeBytes > maxResumeSidecarBytes {
		return errors.New("disk-only resume descriptor object size is invalid")
	}
	if !resumeGenerationPattern.MatchString(refs.Generation) {
		return errors.New("immutable resume generation is invalid")
	}
	generationPath := "/generations/" + refs.Generation + "/"
	sandboxPath := "/vms/" + sandboxID + "/"
	for _, key := range []string{refs.RootfsManifestKey, refs.SidecarS3Key, refs.DescriptorKey} {
		if !strings.Contains(key, sandboxPath) || !strings.Contains(key, generationPath) {
			return errors.New("immutable resume object is outside the sandbox generation")
		}
	}
	if !strings.HasSuffix(refs.DescriptorKey, "/resume-v2.json") {
		return errors.New("immutable resume descriptor key is invalid")
	}
	return nil
}

// validateResumeRefsEnvelope checks the envelope the refs claim: a memory
// resume or a disk-only generation. Each validator refuses the other's shape.
func validateResumeRefsEnvelope(sandboxID string, refs SnapRefs) error {
	if refs.DiskOnly {
		return validateDiskOnlyResumeRefsEnvelope(sandboxID, refs)
	}
	return validateImmutableResumeRefsEnvelope(sandboxID, refs)
}

func fetchAndValidateResumeDescriptor(ctx context.Context, sandboxID string, refs SnapRefs) (ResumeDescriptorV2, error) {
	var descriptor ResumeDescriptorV2
	if s3Client == nil {
		return descriptor, errors.New("resume descriptor: s3 is not configured")
	}
	gctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var info minio.ObjectInfo
	var body []byte
	err := pts3.Retry(gctx, pts3.RetryAttempts, func(ctx context.Context) error {
		obj, err := s3Client.Mc().GetObject(ctx, refsBucket(refs), refs.DescriptorKey, minio.GetObjectOptions{})
		if err != nil {
			return fmt.Errorf("resume descriptor GET: %w", err)
		}
		defer obj.Close()
		if info, err = obj.Stat(); err != nil {
			return fmt.Errorf("resume descriptor stat: %w", err)
		}
		if body, err = io.ReadAll(io.LimitReader(obj, (1<<20)+1)); err != nil {
			return fmt.Errorf("resume descriptor read: %w", err)
		}
		return nil
	})
	if err != nil {
		return descriptor, err
	}
	if refs.DescriptorETag != "" && strings.Trim(info.ETag, "\"") != strings.Trim(refs.DescriptorETag, "\"") {
		return descriptor, fmt.Errorf("resume descriptor ETag mismatch: got %q want %q", info.ETag, refs.DescriptorETag)
	}
	if len(body) > 1<<20 {
		return descriptor, errors.New("resume descriptor exceeds 1 MiB")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&descriptor); err != nil {
		return descriptor, fmt.Errorf("resume descriptor decode: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return descriptor, errors.New("resume descriptor contains trailing data")
	}
	validate := validateResumeDescriptor
	if refs.DiskOnly {
		validate = validateDiskOnlyResumeDescriptor
	}
	if err := validate(sandboxID, refs, descriptor); err != nil {
		return descriptor, err
	}
	return descriptor, nil
}

// validateDiskOnlyResumeDescriptor is validateResumeDescriptor for a disk-only
// restore. The descriptor is immutable and still names the memory manifest its
// generation was captured with; that entry is neither compared (the refs carry
// no memory pointer, by design) nor read. Every object the restore DOES read is
// pinned as strictly as the full check pins it.
func validateDiskOnlyResumeDescriptor(sandboxID string, refs SnapRefs, descriptor ResumeDescriptorV2) error {
	validSHA := func(value string) bool {
		if len(value) != sha256.Size*2 || strings.ToLower(value) != value {
			return false
		}
		_, err := hex.DecodeString(value)
		return err == nil
	}
	if descriptor.Version != resumeDescriptorVersion || descriptor.SandboxID != sandboxID || descriptor.Generation == "" || descriptor.Generation != refs.Generation {
		return errors.New("resume descriptor identity mismatch")
	}
	generationPath := "/generations/" + refs.Generation + "/"
	sandboxPath := "/vms/" + sandboxID + "/"
	if !resumeGenerationPattern.MatchString(refs.Generation) || refs.DescriptorETag == "" ||
		!strings.Contains(refs.DescriptorKey, sandboxPath) || !strings.Contains(refs.DescriptorKey, generationPath) || !strings.HasSuffix(refs.DescriptorKey, "/resume-v2.json") ||
		!strings.Contains(refs.RootfsManifestKey, sandboxPath) || !strings.Contains(refs.RootfsManifestKey, generationPath) ||
		!strings.Contains(refs.SidecarS3Key, sandboxPath) || !strings.Contains(refs.SidecarS3Key, generationPath) {
		return errors.New("resume descriptor storage identity mismatch")
	}
	if descriptor.CreatedAt.IsZero() || descriptor.CreatedAt.After(time.Now().UTC().Add(5*time.Minute)) {
		return errors.New("resume descriptor creation time is invalid")
	}
	if descriptor.S3Bucket != refsBucket(refs) {
		return errors.New("resume descriptor bucket mismatch")
	}
	if descriptor.Rootfs.ManifestKey != refs.RootfsManifestKey || descriptor.Rootfs.LogicalSize != refs.RootfsSizeBytes ||
		descriptor.Sidecar.Key != refs.SidecarS3Key || descriptor.Sidecar.Size != refs.SidecarSizeBytes {
		return errors.New("resume descriptor object pointer mismatch")
	}
	if descriptor.Rootfs.ChunkSize <= 0 || descriptor.Rootfs.ChunkSize > 16<<20 || !validSHA(descriptor.Rootfs.ManifestSHA256) {
		return errors.New("resume descriptor manifest identity is invalid")
	}
	if descriptor.Rootfs.LogicalSize <= 0 || descriptor.Rootfs.LogicalSize > 256<<30 {
		return errors.New("resume descriptor logical size is invalid")
	}
	if descriptor.Sidecar.Key == "" || descriptor.Sidecar.Size <= 0 || descriptor.Sidecar.Size > maxResumeSidecarBytes || !validSHA(descriptor.Sidecar.SHA256) {
		return errors.New("resume descriptor sidecar identity is invalid")
	}
	return nil
}

func validateResumeDescriptor(sandboxID string, refs SnapRefs, descriptor ResumeDescriptorV2) error {
	validSHA := func(value string) bool {
		if len(value) != sha256.Size*2 || strings.ToLower(value) != value {
			return false
		}
		_, err := hex.DecodeString(value)
		return err == nil
	}
	if descriptor.Version != resumeDescriptorVersion || descriptor.SandboxID != sandboxID || descriptor.Generation == "" || descriptor.Generation != refs.Generation {
		return errors.New("resume descriptor identity mismatch")
	}
	generationPath := "/generations/" + refs.Generation + "/"
	sandboxPath := "/vms/" + sandboxID + "/"
	if !resumeGenerationPattern.MatchString(refs.Generation) || refs.DescriptorETag == "" ||
		!strings.Contains(refs.DescriptorKey, sandboxPath) || !strings.Contains(refs.DescriptorKey, generationPath) || !strings.HasSuffix(refs.DescriptorKey, "/resume-v2.json") ||
		!strings.Contains(refs.RootfsManifestKey, sandboxPath) || !strings.Contains(refs.RootfsManifestKey, generationPath) ||
		!strings.Contains(refs.MemManifestKey, sandboxPath) || !strings.Contains(refs.MemManifestKey, generationPath) ||
		!strings.Contains(refs.SidecarS3Key, sandboxPath) || !strings.Contains(refs.SidecarS3Key, generationPath) {
		return errors.New("resume descriptor storage identity mismatch")
	}
	if descriptor.CreatedAt.IsZero() || descriptor.CreatedAt.After(time.Now().UTC().Add(5*time.Minute)) {
		return errors.New("resume descriptor creation time is invalid")
	}
	if descriptor.S3Bucket != refsBucket(refs) {
		return errors.New("resume descriptor bucket mismatch")
	}
	if descriptor.Rootfs.ManifestKey != refs.RootfsManifestKey || descriptor.Rootfs.LogicalSize != refs.RootfsSizeBytes ||
		descriptor.Memory.ManifestKey != refs.MemManifestKey || descriptor.Memory.LogicalSize != refs.MemSizeBytes ||
		descriptor.Sidecar.Key != refs.SidecarS3Key || descriptor.Sidecar.Size != refs.SidecarSizeBytes {
		return errors.New("resume descriptor object pointer mismatch")
	}
	if descriptor.Rootfs.ChunkSize <= 0 || descriptor.Rootfs.ChunkSize > 16<<20 || descriptor.Memory.ChunkSize <= 0 || descriptor.Memory.ChunkSize > 16<<20 ||
		!validSHA(descriptor.Rootfs.ManifestSHA256) || !validSHA(descriptor.Memory.ManifestSHA256) {
		return errors.New("resume descriptor manifest identity is invalid")
	}
	if descriptor.Rootfs.LogicalSize <= 0 || descriptor.Rootfs.LogicalSize > 256<<30 ||
		descriptor.Memory.LogicalSize <= 0 || descriptor.Memory.LogicalSize > 64<<30 {
		return errors.New("resume descriptor logical size is invalid")
	}
	if descriptor.Sidecar.Key == "" || descriptor.Sidecar.Size <= 0 || descriptor.Sidecar.Size > maxResumeSidecarBytes || !validSHA(descriptor.Sidecar.SHA256) {
		return errors.New("resume descriptor sidecar identity is invalid")
	}
	return nil
}

// refsBucket prefers an explicit bucket from the refs payload (in case
// the operator moved buckets between pause and resume), falling back to
// the host's configured bucket. Two-tier so a misconfigured target can
// still pull from the source's bucket — the keys are absolute within
// whatever bucket we point at.
// snapshotLabels labels one object of a snapshot fetch with its class and the
// snapshot's age, keeping the cause the command set.
func snapshotLabels(ctx context.Context, class string, refs SnapRefs) context.Context {
	l := chunkclass.From(ctx)
	l.Class = class
	if refs.UploadedAtUnix > 0 {
		if age := time.Since(time.Unix(refs.UploadedAtUnix, 0)); age > 0 {
			l.SnapshotAge = age
		}
	}
	return chunkclass.With(ctx, l)
}

func refsBucket(r SnapRefs) string {
	if r.S3Bucket != "" {
		return r.S3Bucket
	}
	return s3Client.Bucket()
}

// untarBytesInto extracts a tar archive into destDir. Used for the
// stop-snap sidecar trio. Strict: rejects any header pointing outside
// destDir, defends against the classic "../" symlink trick. Files only
// (no symlinks, no devices) — the sidecar only ever contains regular
// JSON files.
func untarBytesInto(body []byte, destDir string) error {
	tr := tar.NewReader(bytes.NewReader(body))
	cleanDest, err := filepath.Abs(destDir)
	if err != nil {
		return fmt.Errorf("abs dest: %w", err)
	}
	allowed := make(map[string]struct{}, len(sidecarFileNames)+len(optionalSidecarFileNames))
	for _, name := range sidecarFileNames {
		allowed[name] = struct{}{}
	}
	for _, name := range optionalSidecarFileNames {
		allowed[name] = struct{}{}
	}
	allowed[hotSidecarFileName] = struct{}{} // accepted whether or not this host writes it
	seen := make(map[string]struct{}, len(sidecarFileNames))
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("tar next: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			return fmt.Errorf("sidecar tar contains non-regular entry %q", hdr.Name)
		}
		if _, ok := allowed[hdr.Name]; !ok {
			return fmt.Errorf("sidecar tar contains unexpected entry %q", hdr.Name)
		}
		if _, duplicate := seen[hdr.Name]; duplicate {
			return fmt.Errorf("sidecar tar contains duplicate entry %q", hdr.Name)
		}
		if hdr.Size < 0 || hdr.Size > maxResumeSidecarBytes {
			return fmt.Errorf("sidecar tar entry %q has invalid size %d", hdr.Name, hdr.Size)
		}
		seen[hdr.Name] = struct{}{}
		out := filepath.Join(cleanDest, hdr.Name)
		if !isUnder(cleanDest, out) {
			return fmt.Errorf("tar entry escapes dest: %s", hdr.Name)
		}
		if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
			return fmt.Errorf("mkdir %s: %w", filepath.Dir(out), err)
		}
		f, err := os.OpenFile(out, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, os.FileMode(hdr.Mode&0o777))
		if err != nil {
			return fmt.Errorf("create %s: %w", out, err)
		}
		if _, err := io.Copy(f, tr); err != nil {
			_ = f.Close()
			return fmt.Errorf("copy %s: %w", out, err)
		}
		if err := f.Close(); err != nil {
			return fmt.Errorf("close %s: %w", out, err)
		}
	}
	required := 0
	for _, name := range sidecarFileNames {
		if _, ok := seen[name]; ok {
			required++
		}
	}
	if required != len(sidecarFileNames) {
		missing := make([]string, 0, len(sidecarFileNames)-required)
		for _, name := range sidecarFileNames {
			if _, ok := seen[name]; !ok {
				missing = append(missing, name)
			}
		}
		return fmt.Errorf("sidecar tar missing required entries: %s", strings.Join(missing, ", "))
	}
	return validateResumeSidecarDir(cleanDest)
}

// isUnder reports whether `child` is inside (or equal to) `parent`.
// Both must already be absolute + clean. Belt-and-braces for tar safety.
func isUnder(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	// Any "../" prefix means we escaped the parent.
	if len(rel) >= 3 && rel[0] == '.' && rel[1] == '.' && (rel[2] == '/' || rel[2] == filepath.Separator) {
		return false
	}
	if rel == ".." {
		return false
	}
	return true
}

// postSnapRefs notifies the CP that S3-backed snap refs are now durable
// for this sandbox. Uses the existing internal /sandboxes/:id/snap-refs
// endpoint (registered in api/hosts.ts). Idempotent on the CP — multiple
// pauses on the same sandbox simply overwrite the columns.
func postSnapRefs(sandboxID string, refs SnapRefs, captureToken ...string) error {
	if len(captureToken) > 0 {
		refs.CaptureToken = captureToken[0]
	}
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/snap-refs", hostID, sandboxID)
	return postSnapRefsBody(path, refs, refs.CaptureToken)
}

// postSnapRefsCleared nulls the CP's snap-ref POINTERS for this sandbox.
// Called by stopDiskOnly: a disk-only stop produced no memory image, so
// pointers from a PRIOR full stop now reference stale RAM — a cross-host
// /resume that trusted them would restore pre-stop memory. Strictly a DB
// column clear on the CP; no S3 object (manifest or CAS chunk) is ever
// deleted — chunks are content-addressed and shared across sandboxes/
// templates/orgs, so deletion is never safe from a per-sandbox path.
func postSnapRefsCleared(sandboxID string, captureToken ...string) error {
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/snap-refs", hostID, sandboxID)
	token := ""
	if len(captureToken) > 0 {
		token = captureToken[0]
	}
	return postSnapRefsBody(path, map[string]any{"cleared": true, "captureToken": token}, token)
}

// The snapshot uploader starts before the sandbox.stop completion is posted, so
// a tiny snapshot can reach this endpoint before its command id has been recorded
// as the row's capture token. Retry that narrow registration race. A genuinely
// stale upload keeps receiving 409 and is abandoned after a bounded 1.5 seconds.
func postSnapRefsBody(path string, body any, captureToken string) error {
	var err error
	for attempt, backoff := 0, 100*time.Millisecond; attempt < 5; attempt, backoff = attempt+1, backoff*2 {
		err = postJSON(path, body, nil)
		if err == nil || captureToken == "" || !strings.Contains(err.Error(), "status=409") {
			return err
		}
		if attempt == 4 {
			break
		}
		time.Sleep(backoff)
	}
	return err
}

// postReplicaArrived notifies the CP that this host now holds a warm-cache
// copy of the named sandbox's snap at the given snap_version. The CP
// UPSERTs into sandbox_replicas so the /resume scheduler can prefer this
// host as a fast-resume target for future migrations of that sandbox.
// Phase 2 of the H2H replica architecture (see schema.ts sandbox_replicas).
//
// Idempotent on the CP — repeated arrivals with the same (sandboxID,
// hostID) just bump warmed_at. A snap_version older than the row's
// current snap_version is ignored on the CP side (a peer that finishes
// warming v3 after we've already moved on to v4 isn't a fast-resume
// candidate). Errors are surfaced to the warm_chunks handler which logs
// + drops them — the chunks are on disk regardless, and the next CP
// reconciler cycle can re-derive replica state if needed.
func postReplicaArrived(sandboxID string, snapVersion int64) error {
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/replica-arrived", hostID, sandboxID)
	body := map[string]any{"snapVersion": snapVersion}
	return postJSON(path, body, nil)
}

// postStoppedWithoutSnapshot tells the CP that this sandbox was torn down with
// NO stop-snapshot, so it cannot resume where it left off.
//
// pauseAndSave has two paths that force a VM down and then `return nil` —
// `pause` failing on a wedged VMM, and snapshot-then-resume both failing. Both
// are correct to bring the VM down and correct not to keep the old snapshot
// (stale RAM against a newer disk is the corruption postSnapRefsCleared exists
// to prevent). What was wrong is that they said NOTHING: the CP recorded a
// clean 'stopped', and the user only discovered it minutes or hours later when
// /start failed with
//
//	read stop-meta: open …/stop-snap/stop-meta.json: no such file or directory
//
// Telling the CP at STOP time is what makes recovery possible while it is still
// cheap: restoreLostStopSnap() can restore from a FRESH backup before the user
// ever touches the sandbox, and when the backup is too old to be safe the
// sandbox carries an honest explanation instead of a filesystem error.
//
// Best-effort by design: a failed report must never turn a completed teardown
// into a failed stop. The /start path still detects the missing snapshot on its
// own, so this is an early warning, not the only line of defence.
func postStoppedWithoutSnapshot(sandboxID, reason string) error {
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/no-stop-snapshot", hostID, sandboxID)
	return postJSON(path, map[string]any{"reason": reason}, nil)
}

// postPrefaultRAMDiscarded tells the CP that a stop completed NORMALLY but threw
// the guest's RAM away: the UFFD prefault could not be confirmed in time, so the
// stop degraded to disk-only and the next start cold-boots.
//
// A SEPARATE channel from postStoppedWithoutSnapshot, deliberately, because the
// two outcomes are not the same and must not be conflated:
//
//	no-stop-snapshot     the sandbox CANNOT resume at all; recovery is
//	                     restoreLostStopSnap() from a backup, and the CP keys
//	                     that sweep off a 'stop-meta' substring in error_message.
//	prefault-ram-discarded
//	                     the sandbox is perfectly resumable — its DISK is intact
//	                     and a cold boot is a valid, supported outcome. Only the
//	                     in-memory process state is gone.
//
// Reusing the first for the second would hand a healthy sandbox to the
// lost-snapshot restore sweep and roll it back to a BACKUP, destroying the disk
// state this path exists to preserve. So this endpoint records a host_event and
// touches no sandbox column at all.
//
// Best-effort: a failed report must never turn a completed stop into a failed
// one. The journal line and captureErr still fire regardless.
func postPrefaultRAMDiscarded(sandboxID string, ramMb int, budgetS, waitedS int, cause string) error {
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/prefault-ram-discarded", hostID, sandboxID)
	return postJSON(path, map[string]any{
		"ramMb": ramMb, "budgetS": budgetS, "waitedS": waitedS, "cause": cause,
	}, nil)
}

// postGuestStateEvent rides the same endpoint deliberately.
//
// It is already in hostConfinement.ts ALLOWED, and a new host->CP route that is
// not in that list 403s silently -- which is how a previous fix shipped dead.
// The endpoint's contract is "this stop/start did something to the guest's
// memory that the tenant will notice and nothing else records"; the CP maps
// `cause` to the event kind. snapshot-state-quarantined
// (stop_snapshot_sweep.go) uses the same endpoint through transportEventPath.
func postGuestStateEvent(sandboxID, cause, detail string) error {
	return postJSON(transportEventPath(sandboxID), map[string]any{"cause": cause, "detail": detail}, nil)
}

func transportEventPath(sandboxID string) string {
	return fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/prefault-ram-discarded", hostID, sandboxID)
}
