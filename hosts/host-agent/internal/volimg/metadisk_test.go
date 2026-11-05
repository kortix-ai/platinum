package volimg

import (
	"bytes"
	"context"
	"fmt"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// newDiskStore is a store over fake (one bucket shared by every store a test
// makes, as by every process of a host) whose index pages also go to dir.
func newDiskStore(t *testing.T, fake *fakeS3, dir string, max int64) *S3Store {
	t.Helper()
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("k", "secretsecret", ""), Region: "us-east-1",
		BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	return NewS3Store(S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4, MetaDiskDir: dir, MetaDiskBytes: max})
}

func (f *fakeS3) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.objs)
}

func (f *fakeS3) wipe() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objs = map[string][]byte{}
}

// A restarted process (a new store over the same directory) reads the index
// pages the last one wrote from disk: the bucket is not asked at all.
func TestIndexPagesSurviveARestartOnDisk(t *testing.T) {
	ctx := context.Background()
	fake := &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}
	dir := t.TempDir()
	a := newDiskStore(t, fake, dir, 64<<20)
	var shas []string
	for i := 0; i < 20; i++ {
		sha, _, err := a.PutMeta(ctx, KindIdx, "org_a", []byte(fmt.Sprintf("index page %d", i)))
		if err != nil {
			t.Fatal(err)
		}
		shas = append(shas, sha)
	}
	if fake.count() == 0 {
		t.Fatal("the pages never reached the bucket")
	}
	fake.wipe() // anything read from here on came from disk

	b := newDiskStore(t, fake, dir, 64<<20)
	for i, sha := range shas {
		raw, err := b.GetMeta(ctx, KindIdx, "org_a", sha)
		if err != nil {
			t.Fatalf("page %d after the restart: %v", i, err)
		}
		if want := fmt.Sprintf("index page %d", i); string(raw) != want {
			t.Fatalf("page %d = %q, want %q", i, raw, want)
		}
	}
	// Another org's name for the same page is another file: no cross-org read.
	if _, err := b.GetMeta(ctx, KindIdx, "org_b", shas[0]); err == nil {
		t.Fatal("org_b read org_a's cached page")
	}
}

// A page read from the bucket is filled to disk; a damaged file is a miss
// that the bucket answers, and is rewritten whole.
func TestIndexPageDiskFillAndDamage(t *testing.T) {
	ctx := context.Background()
	fake := &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}
	writer := newDiskStore(t, fake, "", 0) // memory only: nothing on disk yet
	body := bytes.Repeat([]byte("p"), 4096)
	sha, _, err := writer.PutMeta(ctx, KindIdx, "org_a", body)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	r := newDiskStore(t, fake, dir, 64<<20)
	if _, err := r.GetMeta(ctx, KindIdx, "org_a", sha); err != nil {
		t.Fatal(err)
	}
	s, _ := ParseSHA(sha)
	p, _ := r.disk.path(KindIdx, "org_a", s)
	got, err := os.ReadFile(p)
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("the read did not fill the disk: %v", err)
	}
	// Torn on disk: the next process still reads the right bytes.
	if err := os.WriteFile(p, body[:100], 0o600); err != nil {
		t.Fatal(err)
	}
	r2 := newDiskStore(t, fake, dir, 64<<20)
	raw, err := r2.GetMeta(ctx, KindIdx, "org_a", sha)
	if err != nil || !bytes.Equal(raw, body) {
		t.Fatalf("a torn file was served: %v", err)
	}
	if got, _ := os.ReadFile(p); !bytes.Equal(got, body) {
		t.Fatal("the torn file was not rewritten whole")
	}
}

// Only index pages go to disk, and an org that is not a plain name is never
// a path.
func TestMetaDiskKeepsOnlyIndexPages(t *testing.T) {
	ctx := context.Background()
	fake := &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}
	dir := t.TempDir()
	st := newDiskStore(t, fake, dir, 64<<20)
	if _, _, err := st.PutMeta(ctx, KindMaps, "org_a", []byte("a map")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.PutMeta(ctx, KindIdx, "../escape", []byte("a page")); err != nil {
		t.Fatal(err)
	}
	if n := st.disk.Size(); n != 0 {
		t.Fatalf("disk holds %d bytes; want none", n)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(dir), "escape")); err == nil {
		t.Fatal("an org name escaped the cache directory")
	}
}

// Over its bound the cache drops the least recently used files; a page read
// recently stays.
func TestMetaDiskEvictsLeastRecentlyUsed(t *testing.T) {
	dir := t.TempDir()
	d := newMetaDisk(dir, 100<<10, nil) // 100 KiB
	page := func(i int) []byte { return bytes.Repeat([]byte{byte(i)}, 10<<10) }
	old := time.Now().Add(-time.Hour)
	for i := 0; i < 9; i++ {
		raw := page(i)
		d.put(KindIdx, "org_a", Sum(raw), raw)
		p, _ := d.path(KindIdx, "org_a", Sum(raw))
		_ = os.Chtimes(p, old.Add(time.Duration(i)*time.Minute), old.Add(time.Duration(i)*time.Minute))
	}
	// Page 0 is the oldest by write, but read now.
	if _, ok := d.get(KindIdx, "org_a", Sum(page(0))); !ok {
		t.Fatal("page 0 missing")
	}
	for i := 9; i < 14; i++ {
		raw := page(i)
		d.put(KindIdx, "org_a", Sum(raw), raw)
	}
	d.evict() // what a put over the bound starts; run here to wait for it
	if n := d.Size(); n > 100<<10 {
		t.Fatalf("cache holds %d bytes, past its bound", n)
	}
	if _, ok := d.get(KindIdx, "org_a", Sum(page(0))); !ok {
		t.Fatal("the recently read page was evicted")
	}
	if _, ok := d.get(KindIdx, "org_a", Sum(page(1))); ok {
		t.Fatal("the least recently used page was kept")
	}
}
