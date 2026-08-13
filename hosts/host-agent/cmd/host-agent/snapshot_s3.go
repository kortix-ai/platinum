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
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/minio/minio-go/v7"
)

// SnapRefs are the S3 pointers for one sandbox's pause-time persistence.
// Each field is independent — a non-empty key means the corresponding
// object is present in S3 and ready to be materialized by any host.
// The caller checks per-field and falls back gracefully when a field
// is empty (e.g. a sandbox that was uploaded by an older host-agent
// that didn't know how to ship the rootfs).
type SnapRefs struct {
	RootfsManifestKey string `json:"rootfsManifestKey,omitempty"`
	RootfsSizeBytes   int64  `json:"rootfsSizeBytes,omitempty"`
	MemManifestKey    string `json:"memManifestKey,omitempty"`
	MemSizeBytes      int64  `json:"memSizeBytes,omitempty"`
	SidecarS3Key      string `json:"sidecarS3Key,omitempty"`
	SidecarSizeBytes  int64  `json:"sidecarSizeBytes,omitempty"`
	S3Bucket          string `json:"s3Bucket,omitempty"`
	UploadedAtUnix    int64  `json:"uploadedAtUnix,omitempty"`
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

// uploadVMDirToS3 pushes the sandbox's rootfs + stop-snap to S3.
// Returns partial refs on partial success — the caller writes whichever
// keys are populated and the cross-host pull respects the same per-field
// fallback. Idempotent: re-running on a sandbox whose stop-snap matches
// what's already in S3 is essentially free (HEAD-hit on every chunk).
//
// Concurrency: the rootfs + memory uploads run sequentially here, not
// in parallel. Reason: ChunkAndUpload already saturates the configured
// parallelism (default 16) within its own dispatch, and the two files
// share the same S3 endpoint. Parallelizing across files would dilute
// per-file parallelism without raising aggregate throughput, and would
// make error attribution harder.
func uploadVMDirToS3(ctx context.Context, sandboxID, jailDir string) (SnapRefs, error) {
	refs := SnapRefs{}
	if s3Client == nil {
		return refs, fmt.Errorf("s3 not configured")
	}
	refs.S3Bucket = s3Client.Bucket()

	t0 := time.Now()

	// 1. Per-sandbox rootfs.ext4 → CAS at vms/<sbxID>/rootfs.manifest.
	// Skipped silently if the file doesn't exist (some lifecycle paths
	// strip rootfs eagerly, e.g. archive). Skipped quietly if the file
	// is zero-size — CAS rejects empty inputs.
	rootfsPath := filepath.Join(jailDir, "rootfs.ext4")
	if fi, err := os.Stat(rootfsPath); err == nil && fi.Size() > 0 {
		mkey := s3Client.Key("vms", sandboxID, "rootfs.manifest")
		m, uerr := cas.ChunkAndUpload(ctx, s3Client, rootfsPath, sandboxID, cas.UploadOptions{
			ManifestKey: mkey,
		})
		if uerr != nil {
			return refs, fmt.Errorf("rootfs cas upload: %w", uerr)
		}
		refs.RootfsManifestKey = mkey
		refs.RootfsSizeBytes = m.TotalSize
	}

	// 2. Per-sandbox stop-snap/memory-ranges → CAS at vms/<sbxID>/memory.manifest.
	// Only present after pauseAndSave. The dump is exactly RAM-size bytes
	// (sparse on disk doesn't carry over — ch-remote snapshot writes a
	// dense file). Zero-page chunks collapse to one S3 object thanks to
	// content-addressing.
	memPath := filepath.Join(jailDir, "stop-snap", "memory-ranges")
	if fi, err := os.Stat(memPath); err == nil && fi.Size() > 0 {
		mkey := s3Client.Key("vms", sandboxID, "memory.manifest")
		m, uerr := cas.ChunkAndUpload(ctx, s3Client, memPath, sandboxID, cas.UploadOptions{
			ManifestKey: mkey,
		})
		if uerr != nil {
			return refs, fmt.Errorf("memory cas upload: %w", uerr)
		}
		refs.MemManifestKey = mkey
		refs.MemSizeBytes = m.TotalSize
	}

	// 3. Sidecar files → one in-memory tar, single S3 PUT.
	// These files change every pause (mtime, ip, cid) so chunking would
	// always miss — direct PUT is simpler and the total payload (~62 KiB)
	// is well below the multipart threshold.
	sidecarBuf := &bytes.Buffer{}
	tw := tar.NewWriter(sidecarBuf)
	var nIncluded int
	for _, name := range sidecarFileNames {
		p := filepath.Join(jailDir, "stop-snap", name)
		data, rerr := os.ReadFile(p)
		if rerr != nil {
			// File missing — skip it. Materialize will tolerate absence
			// (loadAndResume only requires stop-meta.json; CH --restore
			// uses config.json + state.json from the snapDir).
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
		nIncluded++
	}
	if err := tw.Close(); err != nil {
		return refs, fmt.Errorf("sidecar tar close: %w", err)
	}
	if nIncluded > 0 {
		skey := s3Client.Key("vms", sandboxID, "sidecar.tar")
		body := sidecarBuf.Bytes()
		pctx, pcancel := context.WithTimeout(ctx, 30*time.Second)
		_, perr := s3Client.Mc().PutObject(pctx, s3Client.Bucket(), skey,
			bytes.NewReader(body), int64(len(body)),
			minio.PutObjectOptions{ContentType: "application/x-tar"})
		pcancel()
		if perr != nil {
			return refs, fmt.Errorf("sidecar PUT: %w", perr)
		}
		refs.SidecarS3Key = skey
		refs.SidecarSizeBytes = int64(len(body))
	}

	refs.UploadedAtUnix = time.Now().Unix()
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
func downloadVMDirFromS3(ctx context.Context, sandboxID, jailDir string, refs SnapRefs) (retErr error) {
	timing := newResumePhaseRecorder("stop_snapshot_fetch", sandboxID, "preflight")
	timing.mode = "cas_tiered"
	timing.setLogicalBytes("rootfs", refs.RootfsSizeBytes)
	timing.setLogicalBytes("memory", refs.MemSizeBytes)
	timing.setLogicalBytes("sidecar", refs.SidecarSizeBytes)
	defer func() { timing.emit(retErr) }()

	if casMat == nil || s3Client == nil {
		return fmt.Errorf("s3/cas not configured on this host")
	}
	if !refs.HasRootfs() && !refs.HasMemory() {
		return fmt.Errorf("refs empty: no rootfs and no memory pointer")
	}
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		return fmt.Errorf("mkdir jail: %w", err)
	}
	snapDir := filepath.Join(jailDir, "stop-snap")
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
		obj, gerr := s3Client.Mc().GetObject(gctx, refsBucket(refs), refs.SidecarS3Key, minio.GetObjectOptions{})
		if gerr != nil {
			gcancel()
			return fmt.Errorf("sidecar GET: %w", gerr)
		}
		body, rerr := io.ReadAll(obj)
		_ = obj.Close()
		gcancel()
		if rerr != nil {
			return fmt.Errorf("sidecar read: %w", rerr)
		}
		if err := untarBytesInto(body, snapDir); err != nil {
			return fmt.Errorf("sidecar untar: %w", err)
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

	if refs.HasRootfs() {
		pending++
		go func() {
			phaseAt := time.Now()
			err := casMat.Materialize(ctx, sandboxID+":rootfs", refs.RootfsManifestKey,
				filepath.Join(jailDir, "rootfs.ext4"), refs.RootfsSizeBytes)
			errs <- ferr{name: "rootfs", err: err, materializeMS: time.Since(phaseAt).Milliseconds()}
		}()
	}
	if refs.HasMemory() {
		pending++
		go func() {
			phaseAt := time.Now()
			err := casMat.Materialize(ctx, sandboxID+":memory", refs.MemManifestKey,
				filepath.Join(snapDir, "memory-ranges"), refs.MemSizeBytes)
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
				warmOneSnapshot(snapDir)
				prefaultMS = time.Since(prefaultAt).Milliseconds()
			}
			errs <- ferr{name: "memory", err: err, materializeMS: materializeMS, prefaultMS: prefaultMS}
		}()
	}
	var firstErr *ferr
	for i := 0; i < pending; i++ {
		fe := <-errs
		timing.setPhaseMS(fe.name+"_materialize", time.Duration(fe.materializeMS)*time.Millisecond)
		if fe.name == "memory" {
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

	log.Printf("[host-agent] sandbox %s snap ← S3 elapsed=%dms rootfs=%dB mem=%dB",
		sandboxID, time.Since(t0).Milliseconds(),
		refs.RootfsSizeBytes, refs.MemSizeBytes)
	return nil
}

// refsBucket prefers an explicit bucket from the refs payload (in case
// the operator moved buckets between pause and resume), falling back to
// the host's configured bucket. Two-tier so a misconfigured target can
// still pull from the source's bucket — the keys are absolute within
// whatever bucket we point at.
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
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("tar next: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			// Skip non-regular entries. Defense-in-depth: a poisoned
			// bucket can't slip a symlink past us.
			continue
		}
		// Defend against "../" path traversal. filepath.Join with a
		// crafted "../" leaves the join inside cleanDest only if the
		// joined-and-cleaned result stays under cleanDest.
		out := filepath.Join(cleanDest, filepath.Clean("/"+hdr.Name))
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
	return nil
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
func postSnapRefs(sandboxID string, refs SnapRefs) error {
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/snap-refs", hostID, sandboxID)
	return postJSON(path, refs, nil)
}

// postSnapRefsCleared nulls the CP's snap-ref POINTERS for this sandbox.
// Called by stopDiskOnly: a disk-only stop produced no memory image, so
// pointers from a PRIOR full stop now reference stale RAM — a cross-host
// /resume that trusted them would restore pre-stop memory. Strictly a DB
// column clear on the CP; no S3 object (manifest or CAS chunk) is ever
// deleted — chunks are content-addressed and shared across sandboxes/
// templates/orgs, so deletion is never safe from a per-sandbox path.
func postSnapRefsCleared(sandboxID string) error {
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/snap-refs", hostID, sandboxID)
	return postJSON(path, map[string]any{"cleared": true}, nil)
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
