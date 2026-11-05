package volimg

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

// The control plane's _platform sweep (apps/api/src/vol/platformSweep.ts)
// quarantines a seed's or an empty image's object to _platform/trash/ once no
// retained commit names it. A read that still wants one (a commit the sweep
// should have seen) finds it there and puts it back, as a read does for an
// org's own trash, instead of failing the guest's I/O until the next sweep
// restores it.
func TestS3StoreReadsPlatformTrash(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	block := cdcData(91, BlockSize)
	sha, _, err := st.Put(ctx, PlatformOrg, block)
	if err != nil {
		t.Fatal(err)
	}
	seg := []byte("a seed's map segment")
	segSha, _, err := st.PutMeta(ctx, KindMaps, PlatformOrg, seg)
	if err != nil {
		t.Fatal(err)
	}
	quarantine := func(kind Kind, s string) {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		from, to := "vol/"+ObjectKey(PlatformOrg, kind, s), "vol/"+TrashKey(PlatformOrg, kind, s)
		fake.objs[to] = fake.objs[from]
		fake.mod[to] = fake.mod[from]
		delete(fake.objs, from)
	}
	quarantine(KindBlocks, sha)
	quarantine(KindMaps, segSha)
	has := func(key string) bool {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		_, ok := fake.objs[key]
		return ok
	}

	// A fresh store: no cache knows either object.
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	got, err := st2.Get(ctx, org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("an org's read of a quarantined seed block: %v", err)
	}
	if !has("vol/" + ObjectKey(PlatformOrg, KindBlocks, sha)) {
		t.Fatal("the block was not put back under _platform")
	}
	if b, err := st2.GetMeta(ctx, KindMaps, org, segSha); err != nil || !bytes.Equal(b, seg) {
		t.Fatalf("an org's read of a quarantined seed segment: %v", err)
	}
	if !has("vol/" + ObjectKey(PlatformOrg, KindMaps, segSha)) {
		t.Fatal("the segment was not put back under _platform")
	}

	// The gateway's own read of a seed object (org _platform) too.
	quarantine(KindBlocks, sha)
	st3 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if got, err := st3.Get(ctx, PlatformOrg, sha); err != nil || !bytes.Equal(got, block) {
		t.Fatalf("the gateway's read of a quarantined seed block: %v", err)
	}

	// Nothing anywhere is still not found.
	missing := Sum([]byte("nowhere")).String()
	if _, err := st3.Get(ctx, org, missing); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a block in no namespace: %v", err)
	}
}
