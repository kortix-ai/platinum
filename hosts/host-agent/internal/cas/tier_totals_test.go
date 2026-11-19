package cas

import (
	"bytes"
	"context"
	"path"
	"path/filepath"
	"testing"
	"time"
)

// tierTotalsDelta subtracts two snapshots field by field.
func tierTotalsDelta(after, before TierTotals) TierTotals {
	return TierTotals{
		Materializes: after.Materializes - before.Materializes,
		L1:           after.L1 - before.L1,
		L2:           after.L2 - before.L2,
		S3:           after.S3 - before.S3,
		Trash:        after.Trash - before.Trash,
		Zeroed:       after.Zeroed - before.Zeroed,
		L2Attempts:   after.L2Attempts - before.L2Attempts,
		L2Misses:     after.L2Misses - before.L2Misses,
		L2Timeouts:   after.L2Timeouts - before.L2Timeouts,
		L2Errors:     after.L2Errors - before.L2Errors,
		S3Attempts:   after.S3Attempts - before.S3Attempts,
		S3Errors:     after.S3Errors - before.S3Errors,
		BytesL2:      after.BytesL2 - before.BytesL2,
		BytesS3:      after.BytesS3 - before.BytesS3,
		BytesTrash:   after.BytesTrash - before.BytesTrash,
	}
}

// statsAsTotals maps one per-call MaterializeStats onto the totals shape.
func statsAsTotals(s MaterializeStats) TierTotals {
	return TierTotals{
		Materializes: 1,
		L1:           s.L1Clone + s.L1Read,
		L2:           s.L2Hit,
		S3:           s.S3Hit,
		Trash:        s.TrashHit,
		Zeroed:       s.Zeroed,
		L2Attempts:   s.L2Attempts,
		L2Misses:     s.L2Misses,
		L2Timeouts:   s.L2Timeouts,
		L2Errors:     s.L2Errors,
		S3Attempts:   s.S3Attempts,
		S3Errors:     s.S3Errors,
		BytesL2:      s.BytesL2,
		BytesS3:      s.BytesS3,
		BytesTrash:   s.BytesTrash,
	}
}

// The process totals are exactly the per-call stats, whichever entry point ran.
func TestTierTotals_MatchPerCallStats(t *testing.T) {
	r := newRig(t, "tpl-tier-totals-match")
	r.m.encodedChunkCache = &fakeEncodedChunkCache{waitFor: time.Second}
	r.m.encodedChunkCacheTimeout = 10 * time.Millisecond
	content := bytes.Repeat([]byte("tier-totals-match"), 256*1024)
	r.publish(content)

	before := TierTotalsSnapshot()
	var stats MaterializeStats
	if err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
		Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
		RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
	}); err != nil {
		t.Fatal(err)
	}
	got := tierTotalsDelta(TierTotalsSnapshot(), before)
	if want := statsAsTotals(stats); got != want {
		t.Fatalf("totals delta = %+v, want %+v", got, want)
	}
	if got.L2Timeouts == 0 || got.S3 == 0 {
		t.Fatalf("expected L2 timeouts falling through to S3, got %+v", got)
	}
	if sum := got.L1 + got.L2 + got.S3 + got.Trash + got.Zeroed; sum != stats.Chunks {
		t.Fatalf("tier sum = %d, want %d chunks", sum, stats.Chunks)
	}
}

// A caller that never asks for stats (template spawn, template.patch) is still
// counted, and an already-fresh replica does no chunk work and adds nothing.
func TestTierTotals_NilStatsCountedFreshAddsNothing(t *testing.T) {
	r := newRig(t, "tpl-tier-totals-nil")
	content := bytes.Repeat([]byte("tier-totals-nil"), 128*1024)
	r.publish(content)
	r.stub.fn = alwaysETag(r.fake.etagOf(r.manifest)) // the manifest is unchanged

	before := TierTotalsSnapshot()
	if err := r.materialize(int64(len(content))); err != nil {
		t.Fatal(err)
	}
	mid := TierTotalsSnapshot()
	first := tierTotalsDelta(mid, before)
	if first.Materializes != 1 {
		t.Fatalf("Materializes = %d, want 1", first.Materializes)
	}
	chunks := int64((len(content) + ChunkSize - 1) / ChunkSize)
	if sum := first.L1 + first.L2 + first.S3 + first.Trash + first.Zeroed; sum != chunks {
		t.Fatalf("tier sum = %d, want %d chunks", sum, chunks)
	}

	if err := r.materialize(int64(len(content))); err != nil {
		t.Fatal(err)
	}
	if again := tierTotalsDelta(TierTotalsSnapshot(), mid); again != (TierTotals{}) {
		t.Fatalf("fresh re-materialize added %+v, want nothing", again)
	}
}

// A materialize that fails partway still reports the chunks it did serve.
func TestTierTotals_FailedMaterializeStillAdds(t *testing.T) {
	r := newRig(t, "tpl-tier-totals-failed")
	seg := bytes.Repeat([]byte{7}, ChunkSize)
	content := append(append([]byte(nil), seg...), bytes.Repeat([]byte{9}, ChunkSize)...)
	r.publish(content)
	// Remove the second chunk from the store so the materialize fails on it.
	r.fake.mu.Lock()
	delete(r.fake.objs, path.Join(r.prefix, ChunkKeyPrefix, shaHex(content[ChunkSize:])[:2], shaHex(content[ChunkSize:])))
	r.fake.mu.Unlock()

	before := TierTotalsSnapshot()
	err := r.m.MaterializeFrom(context.Background(), r.bucket, r.tplID, r.manifest, filepath.Join(r.dir, "failed.ext4"), int64(len(content)))
	if err == nil {
		t.Fatal("materialize with a missing chunk succeeded")
	}
	got := tierTotalsDelta(TierTotalsSnapshot(), before)
	if got.Materializes != 1 {
		t.Fatalf("Materializes = %d, want 1 — failures must be counted", got.Materializes)
	}
	if got.S3Attempts == 0 {
		t.Fatalf("S3Attempts = 0, want the failed chunk's attempts recorded: %+v", got)
	}
}
