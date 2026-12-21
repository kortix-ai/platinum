package metad

import (
	"bytes"
	"crypto/rand"
	"os"
	"strings"
	"testing"
	"time"
)

func s3Store(t *testing.T, dir, url, durability string, cacheMax int64) (*ChunkStore, chan struct{}) {
	t.Helper()
	cs, err := NewChunkStore(dir, false, "")
	if err != nil {
		t.Fatal(err)
	}
	c, _ := NewS3(url, "fr-par", "bkt", "t/", "AK", "SK")
	c.EnsureBucket() // may fail while the fake is down; uploads retry
	quit := make(chan struct{})
	if err := cs.EnableS3(c, durability, cacheMax, quit); err != nil {
		t.Fatal(err)
	}
	return cs, quit
}

func randChunk(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(45 * time.Second) // uploads wait up to a second for a batch; -race on a busy host is slow
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout: %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestS3WriteBehindRetryAndResume(t *testing.T) {
	f, url := newFakeS3(t)
	dir := t.TempDir()
	cs, quit := s3Store(t, dir, url, "node", 0)
	f.fail.Store(5) // transient 503s are retried
	var shas []string
	for i := 0; i < 20; i++ {
		b := randChunk(4096)
		shas = append(shas, shaHex(b))
		if err := cs.putReplicated(shaHex(b), b); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, "drain", func() bool { return cs.pending.Load() == 0 && f.count() == 20 })
	if cs.s3Retries.Load() == 0 {
		t.Fatal("no retries recorded")
	}
	for _, sh := range shas {
		if fi, _ := os.Stat(cs.path(sh)); fi.Mode().Perm()&0o200 != 0 {
			t.Fatal("uploaded chunk not marked confirmed")
		}
	}
	// S3 down: new chunks stay pending; a restart re-queues them from disk
	f.down.Store(true)
	more := randChunk(4096)
	cs.putReplicated(shaHex(more), more)
	time.Sleep(200 * time.Millisecond)
	close(quit)
	cs2, quit2 := s3Store2(t, dir, url, f)
	defer close(quit2)
	waitFor(t, "resume after restart", func() bool { return cs2.pending.Load() == 0 && f.count() == 21 })
	// re-upload of an existing object is a 412 = success
	f.mu.Lock()
	var pk string
	for k := range f.objs {
		if strings.HasPrefix(k, "/bkt/t/packs/") {
			pk = strings.TrimPrefix(k, "/bkt/")
		}
	}
	f.mu.Unlock()
	if created, err := cs2.s3.putObject(pk, []byte("x"), "", true); created || err != nil {
		t.Fatalf("create-only PUT over an existing pack: created=%v %v", created, err)
	}
	if f.p412.Load() == 0 {
		t.Fatal("no create-only 412")
	}
	if f.authBad.Load() != 0 {
		t.Fatal("unsigned request")
	}
}

// s3Store2 restarts with S3 back up shortly after.
func s3Store2(t *testing.T, dir, url string, f *fakeS3) (*ChunkStore, chan struct{}) {
	go func() { time.Sleep(300 * time.Millisecond); f.down.Store(false) }()
	return s3Store(t, dir, url, "node", 0)
}

func TestS3EvictOnlyConfirmedAndReadBack(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 64<<10)
	defer close(quit)
	f.down.Store(true)
	var data [][]byte
	for i := 0; i < 32; i++ { // 32 × 8 KiB = 256 KiB ≫ 64 KiB cache
		b := randChunk(8192)
		data = append(data, b)
		cs.putReplicated(shaHex(b), b)
	}
	time.Sleep(1500 * time.Millisecond) // housekeeper ran: nothing unconfirmed may go
	for _, b := range data {
		if !cs.Has(shaHex(b)) {
			t.Fatal("evicted a chunk not yet in S3")
		}
	}
	f.down.Store(false)
	waitFor(t, "upload+evict", func() bool {
		st := cs.Stats()
		return st["s3_pending"] == 0 && st["local_bytes"] <= 64<<10
	})
	// every chunk still readable: local → S3 fill
	for _, b := range data {
		got, err := cs.getAny(shaHex(b))
		if err != nil || !bytes.Equal(got, b) {
			t.Fatalf("read back: %v", err)
		}
	}
	if cs.s3Gets.Load() == 0 {
		t.Fatal("no S3 reads")
	}
	if n := cs.DropCache(true); n == 0 || cs.Stats()["local_chunks"] != 0 {
		t.Fatalf("drop cache evicted %d", n)
	}
}

func TestS3DurabilityWaits(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(quit)
	b := randChunk(1000)
	f.fail.Store(2)
	if err := cs.putReplicated(shaHex(b), b); err != nil {
		t.Fatal(err)
	}
	if f.count() != 1 {
		t.Fatal("durability=s3 returned before the S3 PUT")
	}
	f.down.Store(true)
	c := randChunk(1000)
	t0 := time.Now()
	cs.s3.client.Timeout = time.Second
	_ = t0
	go func() { time.Sleep(500 * time.Millisecond); f.down.Store(false) }()
	if err := cs.putReplicated(shaHex(c), c); err != nil {
		t.Fatalf("durability=s3 with S3 recovering: %v", err)
	}
}

// Real S3 (any S3-compatible endpoint): SFS_S3_ENDPOINT + S3_ACCESS_KEY/S3_SECRET_KEY.
func TestS3RealEndpoint(t *testing.T) {
	ep := os.Getenv("SFS_S3_ENDPOINT")
	if ep == "" {
		t.Skip("SFS_S3_ENDPOINT not set")
	}
	c, err := NewS3(ep, "us-east-1", "sharedfs-test", "t/", os.Getenv("S3_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY"))
	if err != nil {
		t.Fatal(err)
	}
	if err := c.EnsureBucket(); err != nil {
		t.Fatal(err)
	}
	b := randChunk(1 << 20)
	key := c.objKey(kRecipes, shaHex(b))
	if created, err := c.putObject(key, b, "", true); err != nil || !created {
		t.Fatal(created, err)
	}
	if created, err := c.putObject(key, b, "", true); err != nil || created { // 412: success
		t.Fatal(created, err)
	}
	got, err := c.getRange(key, 1000, 5000)
	if err != nil || !bytes.Equal(got, b[1000:6000]) {
		t.Fatalf("range get: %v", err)
	}
	if _, ok, err := c.head(key); !ok || err != nil {
		t.Fatal("head")
	}
	if err := c.deleteObject(key); err != nil {
		t.Fatal(err)
	}
	if _, err := c.getObject(key, 2<<20); err != ErrNotFound {
		t.Fatalf("missing: %v", err)
	}
}

// A compressible chunk is stored as a zstd envelope: its upload must sign
// the envelope's hash, not the chunk name (S3 checks x-amz-content-sha256
// against the body: 400 XAmzContentSHA256Mismatch otherwise).
func TestS3UploadsEncodedChunk(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	raw := bytes.Repeat([]byte("compressible chunk body "), 4096)
	sha := shaHex(raw)
	if err := cs.putRaw(sha, raw); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.ReadFile(cs.path(sha)); bytes.Equal(st, raw) {
		t.Fatal("chunk stored bare: the test needs an encoded one")
	}
	waitFor(t, "encoded chunk in S3", func() bool { return cs.pending.Load() == 0 && f.count() == 1 })
	if cs.DropCache(true) != 1 {
		t.Fatal("chunk not confirmed")
	}
	got, err := cs.GetRaw(sha)
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("read back from S3: %v", err)
	}
}

// A chunk S3 keeps refusing never leaves the queue: it is counted and
// listed as stuck, retried, and stored once S3 accepts it.
func TestS3RefusedChunkStaysQueued(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	f.reject.Store(true)
	var shas []string
	for i := 0; i < 5; i++ {
		b := randChunk(2048)
		shas = append(shas, shaHex(b))
		cs.putReplicated(shaHex(b), b)
	}
	waitFor(t, "stuck counted", func() bool { return cs.Stats()["s3_stuck"] == 5 })
	st := cs.S3Status(10)
	if st["stuck"] != 5 || len(st["stuck_chunks"].([]UploadStuck)) != 5 || cs.pending.Load() != 5 {
		t.Fatalf("status %+v pending %d", st, cs.pending.Load())
	}
	if l := st["stuck_chunks"].([]UploadStuck)[0]; l.Attempts < 1 || !strings.Contains(l.LastErr, "400") {
		t.Fatalf("stuck entry %+v", l)
	}
	f.reject.Store(false)
	waitFor(t, "stored after refusal", func() bool {
		return f.count() == 5 && cs.pending.Load() == 0 && cs.Stats()["s3_stuck"] == 0
	})
	for _, sh := range shas {
		if fi, _ := os.Stat(cs.path(sh)); fi.Mode().Perm()&0o200 != 0 {
			t.Fatal("stored chunk not confirmed")
		}
	}
}

// TestS3StalledPutIsRetried: a chunk request the store holds without
// answering gets a hedge after s3Hedge; the first answer wins, so the
// durable ack does not wait out the stall.
func TestS3StalledPutIsRetried(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(quit)
	saved, savedR := s3Hedge.Load(), s3HedgeRead.Load()
	s3Hedge.Store(int64(300 * time.Millisecond))
	s3HedgeRead.Store(int64(300 * time.Millisecond))
	defer func() { s3Hedge.Store(saved); s3HedgeRead.Store(savedR) }()
	b := randChunk(1000)
	f.hang.Store(1)
	t0 := time.Now()
	if err := cs.putReplicated(shaHex(b), b); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 2*time.Second || f.count() != 1 {
		t.Fatalf("put took %v, %d objects", d, f.count())
	}
	f.hang.Store(1)
	t0 = time.Now()
	got, err := cs.fetchS3(shaHex(b))
	if err != nil || !bytes.Equal(got, b) || time.Since(t0) > 2*time.Second {
		t.Fatalf("GET past a held request: %v in %v", err, time.Since(t0))
	}
}

// An fsync of one chunk (-durability s3) waits for its upload batch, and
// that batch must not sit out a fill window when no other PUT is on its way:
// lone PUTs never wait for the fill timer. PUTs that arrive together still
// share packs.
func TestS3AckBatchFill(t *testing.T) {
	_, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(quit)
	for i := 0; i < 20; i++ {
		b := randChunk(64 << 10)
		if err := cs.putReplicated(shaHex(b), b); err != nil {
			t.Fatal(err)
		}
	}
	if n := cs.fillWaits.Load(); n != 0 {
		t.Fatalf("lone durable PUTs waited for the fill timer %d times", n)
	}
	if n := cs.arriving.Load(); n != 0 {
		t.Fatalf("arriving = %d after every PUT returned", n)
	}
	packs := cs.packPuts.Load()
	const burst = 32
	errs := make(chan error, burst)
	// Prepare bodies before starting the burst. Generating random data
	// serially between arrivals can span multiple fill windows under -race.
	start := make(chan struct{})
	for i := 0; i < burst; i++ {
		b := randChunk(64 << 10)
		sha := shaHex(b)
		arrived := cs.arrival()
		go func() {
			defer arrived()
			<-start
			errs <- cs.putReplicatedA(sha, b, false, nil, arrived)
		}()
	}
	close(start)
	for i := 0; i < burst; i++ {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if n := cs.packPuts.Load() - packs; n > burst/4 {
		t.Fatalf("a burst of %d PUTs took %d packs: arrivals were not batched", burst, n)
	}
	if n := cs.arriving.Load(); n != 0 {
		t.Fatalf("arriving = %d after every PUT returned", n)
	}
}

// A batch's chunk PUT through another metad of the store (-durability s3,
// no peer: the client's ops connection failed over, its chunks did not)
// counts as stored here: it is in S3. Before, this metad answered "chunks
// not yet stored" for as long as it held no copy, and the holder's lease
// was recalled and broken with every op queued behind the batch.
func TestS3NeedsStoredThroughOtherMetad(t *testing.T) {
	_, url := newFakeS3(t)
	a, qa := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(qa)
	b, qb := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(qb)
	c := randChunk(4000)
	sha := shaHex(c)
	if err := a.putReplicated(sha, c); err != nil {
		t.Fatal(err)
	}
	a.noteAcked(sha)
	if !b.needsStored([]string{sha}, 50*time.Millisecond) {
		t.Fatal("a chunk stored in S3 through the other metad is not stored for this one")
	}
	if b.needsStored([]string{shaHex(randChunk(4000))}, 50*time.Millisecond) {
		t.Fatal("a chunk stored nowhere counts as stored")
	}
}
