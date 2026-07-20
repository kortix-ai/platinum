package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path"
	"path/filepath"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
)

// Warmer pre-fetches a chunked template's chunks into /var/platinum/data/cas-chunks/
// without materializing the rootfs file. The next spawn that lands on this
// host then hits the "chunks-cached" materialize fast-path (~800 ms for a
// 256 MiB template, ~couple-seconds for 8 GiB) instead of the cold-path
// (~5 s small / ~100 s big).
//
// Design notes:
//
//  - Single goroutine, parallelism 2 per chunk-fetch. Spawns get
//    parallelism=16 (the default in manifest.go). The warmer is INTENTIONALLY
//    half that so a spawn burst can keep S3 capacity to itself.
//
//  - CPU-throttled. The Warmer.shouldThrottle callback returns true when
//    the host is busy serving real work; the warmer pauses 5 s and re-checks.
//    No work happens while sandboxes are starting up.
//
//  - In-memory done-set only. After a host-agent restart the set is empty,
//    BUT verifying a template is fast (one os.Stat per chunk; ~50 µs each)
//    so re-marking 6 templates as warmed after a restart is a couple seconds
//    of zero-S3-traffic work. No persistence needed.
//
//  - The warmer NEVER touches /var/platinum/data/templates/<name>/rootfs.ext4.
//    Materialization happens only inside the sandbox.create path, where
//    the singleflight + size pre-check is. The warmer just primes chunks.

// WarmTarget is one chunked template the host should pre-warm. The CP
// embeds these in heartbeat responses.
type WarmTarget struct {
	TemplateID    string
	ManifestS3Key string
	TotalSize     int64
}

// Warmer is process-wide. Wire it up once at host-agent boot and call
// Run() in a goroutine. Enqueue() is called from the heartbeat handler.
type Warmer struct {
	mc     *minio.Client
	bucket string

	// throttle returns true when the host is too busy to spend cycles
	// pre-warming. Polled before each template's worth of work.
	throttle func() bool

	mu         sync.Mutex
	queue      []WarmTarget
	done       map[string]bool // templateID -> warmed
	inProgress string          // templateID currently being processed (or "")
}

func NewWarmer(mc *minio.Client, bucket string, throttle func() bool) *Warmer {
	if throttle == nil {
		throttle = func() bool { return false }
	}
	return &Warmer{
		mc:       mc,
		bucket:   bucket,
		throttle: throttle,
		done:     make(map[string]bool),
	}
}

// Enqueue adds warm targets to the queue. Idempotent: already-done or
// already-queued or in-progress templates are dropped. Called once per
// heartbeat with the CP's current warm list.
func (w *Warmer) Enqueue(targets []WarmTarget) {
	w.mu.Lock()
	defer w.mu.Unlock()
	seen := make(map[string]bool, len(w.queue))
	for _, q := range w.queue {
		seen[q.TemplateID] = true
	}
	for _, t := range targets {
		if t.TemplateID == "" || t.ManifestS3Key == "" {
			continue
		}
		if w.done[t.TemplateID] || seen[t.TemplateID] || t.TemplateID == w.inProgress {
			continue
		}
		w.queue = append(w.queue, t)
		seen[t.TemplateID] = true
	}
}

// Warmed returns the IDs of templates this warmer has pre-cached chunks
// for since process start. Reported in the heartbeat so the CP knows to
// stop including them in future warm lists.
func (w *Warmer) Warmed() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make([]string, 0, len(w.done))
	for k := range w.done {
		out = append(out, k)
	}
	return out
}

// QueueDepth returns the current queue size. Used for metrics + the
// admin dashboard's "warming N templates" indicator.
func (w *Warmer) QueueDepth() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.queue) + (func() int {
		if w.inProgress != "" {
			return 1
		}
		return 0
	}())
}

// Run drains the queue forever. Cancel via ctx. Single goroutine. The
// outer loop pulls one target at a time so we never warm two templates
// in parallel (real spawns get priority for S3 + disk bandwidth).
func (w *Warmer) Run(ctx context.Context) {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if w.throttle() {
			continue
		}
		w.mu.Lock()
		if len(w.queue) == 0 {
			w.mu.Unlock()
			continue
		}
		t := w.queue[0]
		w.queue = w.queue[1:]
		w.inProgress = t.TemplateID
		w.mu.Unlock()

		tStart := time.Now()
		err := w.warmOne(ctx, t)
		dur := time.Since(tStart)

		w.mu.Lock()
		w.inProgress = ""
		if err == nil {
			w.done[t.TemplateID] = true
		}
		w.mu.Unlock()

		if err != nil {
			log.Printf("[cas-warmer] template=%s failed after %s: %v (will retry next heartbeat)", t.TemplateID, dur, err)
		} else {
			log.Printf("[cas-warmer] template=%s warmed in %s", t.TemplateID, dur)
		}
	}
}

// warmOne fetches manifest + every missing chunk for one template.
// Existing chunks (os.Stat hit) are skipped. Bandwidth is bounded by
// `warmerParallelism` to keep this off the spawn path.
func (w *Warmer) warmOne(ctx context.Context, t WarmTarget) error {
	if w.mc == nil {
		return errors.New("warmer has no s3 client")
	}
	mctx, mcancel := context.WithTimeout(ctx, 30*time.Second)
	defer mcancel()
	obj, err := w.mc.GetObject(mctx, w.bucket, t.ManifestS3Key, minio.GetObjectOptions{})
	if err != nil {
		return fmt.Errorf("manifest GET: %w", err)
	}
	body, err := io.ReadAll(obj)
	_ = obj.Close()
	if err != nil {
		return fmt.Errorf("manifest read: %w", err)
	}
	manifest, err := DecodeManifest(body)
	if err != nil {
		return fmt.Errorf("manifest decode: %w", err)
	}

	chunkPrefix := chunkKeyPrefixFromManifest(t.ManifestS3Key)
	if err := os.MkdirAll(LocalChunkDir, 0o755); err != nil {
		return fmt.Errorf("mkdir chunks: %w", err)
	}

	const warmerParallelism = 2
	sem := make(chan struct{}, warmerParallelism)
	var wg sync.WaitGroup
	var firstErr error
	var errMu sync.Mutex
	var fetched, hits int

	for i, sha := range manifest.Chunks {
		if ctx.Err() != nil {
			break
		}
		// Pause inside the loop too — if a spawn burst starts we stop
		// adding new S3 GETs but let in-flight ones finish.
		if w.throttle() {
			break
		}
		localPath := LocalChunkPath(sha)
		if _, e := os.Stat(localPath); e == nil {
			hits++
			continue
		}
		expectedLen := manifest.chunkSizeFor(i)
		wg.Add(1)
		sem <- struct{}{}
		go func(sha string, expectedLen int) {
			defer wg.Done()
			defer func() { <-sem }()
			if err := w.fetchAndCache(ctx, chunkPrefix, sha, expectedLen); err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
				return
			}
			errMu.Lock()
			fetched++
			errMu.Unlock()
		}(sha, expectedLen)
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	log.Printf("[cas-warmer] template=%s chunks=%d already_cached=%d fetched=%d", t.TemplateID, manifest.ChunkCount, hits, fetched)
	return nil
}

func (w *Warmer) fetchAndCache(ctx context.Context, chunkPrefix, sha string, expectedLen int) error {
	key := path.Join(chunkPrefix, ChunkKeyPrefix, sha[:2], sha)
	gctx, gcancel := context.WithTimeout(ctx, 60*time.Second)
	defer gcancel()
	obj, err := w.mc.GetObject(gctx, w.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return fmt.Errorf("chunk %s GET: %w", sha, err)
	}
	blob, err := io.ReadAll(obj)
	_ = obj.Close()
	if err != nil {
		return fmt.Errorf("chunk %s read: %w", sha, err)
	}
	// S3 may hold a zstd-compressed (v2) chunk; the manifest length + SHA are
	// over the RAW bytes and the local cache must store RAW (see codec.go), so
	// decode first — same as Materializer.fetchChunk. Without this, every v2
	// chunk fails the size check below and the warm cache silently no-ops.
	data, err := decodeChunk(blob)
	if err != nil {
		return fmt.Errorf("chunk %s decode: %w", sha, err)
	}
	if len(data) != expectedLen {
		return fmt.Errorf("chunk %s size mismatch: got %d want %d", sha, len(data), expectedLen)
	}
	h := sha256.Sum256(data)
	if hex.EncodeToString(h[:]) != sha {
		return fmt.Errorf("chunk %s sha mismatch", sha)
	}
	localPath := LocalChunkPath(sha)
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return fmt.Errorf("chunk %s mkdir: %w", sha, err)
	}
	tmp := localPath + ".tmp." + sha[:8]
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return fmt.Errorf("chunk %s write: %w", sha, err)
	}
	if err := os.Rename(tmp, localPath); err != nil {
		_ = os.Remove(tmp)
		// Race with concurrent fetch — the file is likely already there.
		if _, e := os.Stat(localPath); e == nil {
			return nil
		}
		return fmt.Errorf("chunk %s rename: %w", sha, err)
	}
	return nil
}
