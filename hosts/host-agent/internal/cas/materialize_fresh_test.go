package cas

import (
	"context"
	"os"
	"testing"
	"time"
)

// Fresh is the ungated pre-check the create path runs before queueing on the
// host's heavy-op gate. Its contract is one-sided: TRUE must mean exactly what
// MaterializeFrom's fast path means (the bytes on disk are the bytes behind the
// manifest), and anything it cannot prove is FALSE, which sends the caller down
// the unchanged gated path. It must never touch the disk and never retry: its
// whole value is that it is cheap.

func (r *rig) fresh(size int64) bool {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return r.m.Fresh(ctx, r.bucket, r.manifest, r.rootfs, size)
}

func TestFreshHotTemplateIsOneHEADAndNoBytes(t *testing.T) {
	r := newRig(t, "tpl-hot")
	gen1 := generation(0x11, genSize)
	r.publish(gen1)
	r.seedCache(gen1, "etag-current")
	r.stub.fn = alwaysETag("etag-current")

	if !r.fresh(genSize) {
		t.Fatal("a cached replica whose sidecar ETag matches the manifest HEAD must be fresh")
	}
	if n := r.stub.count(); n != 1 {
		t.Errorf("Fresh must cost exactly one HEAD, got %d", n)
	}
	if n := r.fake.getCount(); n != 0 {
		t.Errorf("Fresh must not GET anything, got %d GETs", n)
	}
	r.assertRootfs(gen1, "gen1 untouched")

	// And it agrees with the gated path: MaterializeFrom takes its fast path too.
	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	if n := r.fake.getCount(); n != 0 {
		t.Errorf("MaterializeFrom disagreed with Fresh and fetched (%d GETs)", n)
	}
}

func TestFreshSaysNoWheneverItCannotProveFresh(t *testing.T) {
	gen1 := generation(0x11, genSize)
	cases := []struct {
		name  string
		setup func(r *rig)
		size  int64
		heads int // HEADs Fresh may issue for this case
	}{
		{"manifest changed (new generation)", func(r *rig) {
			r.seedCache(gen1, "etag-gen1")
			r.stub.fn = alwaysETag("etag-gen2")
		}, genSize, 1},
		{"HEAD fails: one attempt, no retry, answer no", func(r *rig) {
			r.seedCache(gen1, "etag-current")
			r.stub.fn = alwaysDown()
		}, genSize, 1},
		{"no sidecar (never recorded where it came from)", func(r *rig) {
			r.seedCache(gen1, "")
		}, genSize, 0},
		{"wrong size (interrupted earlier attempt)", func(r *rig) {
			r.seedCache(gen1[:len(gen1)/2], "etag-current")
		}, genSize, 0},
		{"nothing on disk", func(r *rig) {}, genSize, 0},
		{"a materialize of this path is in flight", func(r *rig) {
			r.seedCache(gen1, "etag-current")
			r.m.mu.Lock()
			r.m.inflight[r.rootfs] = &materializeJob{}
			r.m.mu.Unlock()
		}, genSize, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := newRig(t, "tpl-no")
			r.publish(gen1)
			tc.setup(r)
			var before []byte
			if b, err := os.ReadFile(r.rootfs); err == nil {
				before = b
			}
			if r.fresh(tc.size) {
				t.Fatal("Fresh answered true without proof")
			}
			if n := r.stub.count(); n > tc.heads {
				t.Errorf("Fresh issued %d HEADs, want at most %d", n, tc.heads)
			}
			if n := r.fake.getCount(); n != 0 {
				t.Errorf("Fresh must not GET anything, got %d", n)
			}
			after, _ := os.ReadFile(r.rootfs)
			if string(after) != string(before) {
				t.Error("Fresh changed the file on disk; it must be read-only")
			}
		})
	}
}
