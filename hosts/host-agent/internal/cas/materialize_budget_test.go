package cas

import (
	"context"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// hostSlotsHeld is every host-wide chunk budget slot in use: the local
// clone/pwrite budget plus the network fetch budget when it is split off.
func hostSlotsHeld() int {
	n := len(materializeInflight)
	if fetchInflight != nil {
		n += len(fetchInflight)
	}
	return n
}

func budgetTestMaterializer(t *testing.T, fake *fakeS3, prefix string) *Materializer {
	t.Helper()
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse test server url: %v", err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Secure:       false,
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}
	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat
	return m
}

// A zero chunk is already in place (the target is a truncated sparse file), so
// it needs no I/O at all — and therefore no host-wide slot. Before 2026-10-17
// the zero check sat BELOW the slot acquire: every zero chunk took and returned
// a host slot, 10,075 of a 10,240-chunk snapshot rootfs and 2,303 of a
// 4,096-chunk memory file on prod .122, so a resume's real fetches queued behind
// its own zeros. With every local slot held by someone else, an all-zero
// materialize must still finish.
func TestMaterialize_ZeroChunksTakeNoHostSlot(t *testing.T) {
	const chunks, size = 512, 4096
	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}}
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	const prefix, tpl = "test-prefix", "tpl-zero"
	key := ManifestKey(prefix, tpl)

	man := &Manifest{Version: ManifestVersion, ChunkSize: size, HashAlgo: "sha256"}
	zero := zeroChunkSHA(size)
	for c := 0; c < chunks; c++ {
		man.Chunks = append(man.Chunks, zero)
	}
	man.ChunkCount, man.TotalSize = chunks, int64(chunks*size)
	body, _, err := man.Encode()
	if err != nil {
		t.Fatalf("encode manifest: %v", err)
	}
	fake.put(key, body)
	m := budgetTestMaterializer(t, fake, prefix)

	// Every local slot is busy elsewhere on the host.
	for i := 0; i < cap(materializeInflight); i++ {
		materializeInflight <- struct{}{}
	}
	defer func() {
		for i := 0; i < cap(materializeInflight); i++ {
			<-materializeInflight
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var stats MaterializeStats
	if err := m.MaterializeWith(ctx, MaterializeRequest{
		Bucket: fake.bucket, TemplateID: tpl, ManifestS3Key: key,
		RootfsPath: filepath.Join(dir, tpl+".ext4"), ExpectedSize: int64(chunks * size), Stats: &stats,
	}); err != nil {
		t.Fatalf("an all-zero materialize waited on a host slot it never needed: %v", err)
	}
	if stats.Zeroed != chunks {
		t.Fatalf("zeroed = %d, want %d", stats.Zeroed, chunks)
	}
	if stats.SlotWait.Samples != 0 {
		t.Fatalf("slot_wait samples = %d for an all-zero materialize, want 0", stats.SlotWait.Samples)
	}
}

// A chunk being fetched over the network must not hold a LOCAL (clone/pwrite)
// slot while it waits on the GET. One shared budget made every remote chunk hold
// its slot for GET + decode + verify + publish (100-200 ms on prod against a
// 25-50 ms GET), so concurrent resumes' fetches and every clone on the host
// queued for the same 64 slots: a 13.5 s remote resume on prod .122 spent
// 6.45 s of its 6.67 s memory phase with workers waiting for a slot.
func TestMaterialize_RemoteFetchHoldsNoLocalSlot(t *testing.T) {
	if fetchInflight == nil {
		t.Skip("PT_CAS_FETCH_INFLIGHT=0: fetches share the local budget by configuration")
	}
	const chunks, size = 32, 512
	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}}
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	const prefix, tpl = "test-prefix", "tpl-remote"
	key := ManifestKey(prefix, tpl)
	publishSmallChunks(t, fake, prefix, key, 0xC3, chunks, size)

	gate := make(chan struct{})
	var inGet atomic.Int64
	fake.beforeGet = func(k string, _ int) {
		if strings.Contains(k, "/"+ChunkKeyPrefix+"/") {
			inGet.Add(1)
			<-gate
		}
	}
	m := budgetTestMaterializer(t, fake, prefix)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- m.MaterializeFrom(ctx, fake.bucket, tpl, key, filepath.Join(dir, tpl+".ext4"), int64(chunks*size))
	}()

	deadline := time.After(10 * time.Second)
	for inGet.Load() < 8 {
		select {
		case err := <-done:
			t.Fatalf("materialize finished before its GETs were held: %v", err)
		case <-deadline:
			t.Fatalf("only %d chunk GETs reached the endpoint", inGet.Load())
		default:
			time.Sleep(time.Millisecond)
		}
	}
	// Workers blocked on the network: they hold fetch slots, not local ones.
	time.Sleep(20 * time.Millisecond)
	local := len(materializeInflight)
	close(gate)
	if err := <-done; err != nil {
		t.Fatalf("materialize: %v", err)
	}
	if local != 0 {
		t.Fatalf("%d local slot(s) held by workers waiting on chunk GETs — the network fetch is occupying the clone/pwrite budget", local)
	}
	if n := hostSlotsHeld(); n != 0 {
		t.Fatalf("%d host slot(s) leaked after the materialize", n)
	}
}
