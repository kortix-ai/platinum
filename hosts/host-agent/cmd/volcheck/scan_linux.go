//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// roTransport lets only reads through and counts reads that needed the
// trash: a commit that is readable only from the trash is a GC defect
// waiting to become a loss, and a read-only checker must not resurrect it.
type roTransport struct {
	next    http.RoundTripper
	trash   atomic.Int64
	refused atomic.Int64
	gets    atomic.Int64
	mu      sync.Mutex
	trashed []string
}

func (t *roTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		t.refused.Add(1)
		return nil, errors.New("volcheck scan is read-only")
	}
	t.gets.Add(1)
	resp, err := t.next.RoundTrip(req)
	if err == nil && resp.StatusCode/100 == 2 && strings.Contains(req.URL.Path, "trash") {
		t.trash.Add(1)
		t.mu.Lock()
		if len(t.trashed) < 50 {
			t.trashed = append(t.trashed, req.URL.Path)
		}
		t.mu.Unlock()
	}
	return resp, err
}

func scanMain(ctx context.Context, in, out string, workers int) error {
	cfg := s3.FromEnv()
	if cfg.Endpoint == "" {
		return errors.New("PT_S3_* not set")
	}
	base, err := minio.DefaultTransport(cfg.UseSSL)
	if err != nil {
		return err
	}
	rt := &roTransport{next: base}
	mc, err := minio.New(cfg.Endpoint, &minio.Options{Creds: credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""), Secure: cfg.UseSSL, Region: cfg.Region, Transport: rt})
	if err != nil {
		return err
	}
	root := "vol"
	if p := strings.Trim(cfg.Prefix, "/"); p != "" {
		root = p + "/vol"
	}
	st := volimg.NewS3Store(volimg.S3Config{Client: mc, Bucket: cfg.Bucket, Root: root, Parallelism: 32, BlockCache: 256 << 20})

	f, err := os.Open(in)
	if err != nil {
		return err
	}
	defer f.Close()
	var rows []*dbCommit
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		if line := bytes.TrimSpace(sc.Bytes()); len(line) > 0 {
			c := &dbCommit{}
			if err := json.Unmarshal(line, c); err != nil {
				return fmt.Errorf("bad row %q: %w", line, err)
			}
			rows = append(rows, c)
		}
	}
	done := map[string]bool{}
	if b, err := os.ReadFile(out); err == nil {
		for _, l := range bytes.Split(b, []byte("\n")) {
			var t tree
			if json.Unmarshal(l, &t) == nil && t.Commit != "" && t.Err == "" {
				done[t.Commit] = true
			}
		}
	}
	of, err := os.OpenFile(out, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer of.Close()
	var omu sync.Mutex
	enc := json.NewEncoder(of)
	cache := &fileCache{m: map[string]*parsed{}}
	ch := make(chan *dbCommit)
	var wg sync.WaitGroup
	var n, bad atomic.Int64
	start := time.Now()
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for c := range ch {
				t := scanCommit(ctx, st, cache, c)
				if t.Err != "" {
					bad.Add(1)
				}
				omu.Lock()
				_ = enc.Encode(t)
				omu.Unlock()
				if k := n.Add(1); k%50 == 0 {
					log.Printf("scanned %d commits (%d errors, %d GETs, %s)", k, bad.Load(), rt.gets.Load(), time.Since(start).Round(time.Second))
				}
			}
		}()
	}
	for _, c := range rows {
		if done[c.ID] || c.Purged {
			continue
		}
		ch <- c
	}
	close(ch)
	wg.Wait()
	log.Printf("scan done: %d commits, %d errors, %d GETs, %d trash reads, %d writes refused", n.Load(), bad.Load(), rt.gets.Load(), rt.trash.Load(), rt.refused.Load())
	for _, p := range rt.trashed {
		log.Printf("trash read: %s", p)
	}
	return nil
}

type fileCache struct {
	mu sync.Mutex
	m  map[string]*parsed
}

// key names a file's bytes by the stored shas of all its 1 MiB pieces; ""
// when any piece has none (small files, unaligned extents): those are read.
func key(f *volimg.ImageFile) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d:", f.Size())
	for off := int64(0); off < f.Size(); off += volimg.BlockSize {
		s, ok := f.Share(off)
		if !ok {
			if off+volimg.BlockSize > f.Size() && off > 0 {
				// The tail is not a whole block; key on the vid for it.
				fmt.Fprintf(&b, "tail-%x", f.Entry.Vid)
				return b.String()
			}
			return ""
		}
		b.WriteString(s.String()[:16])
	}
	return b.String()
}

func scanCommit(ctx context.Context, st *volimg.S3Store, cache *fileCache, c *dbCommit) tree {
	t := tree{Commit: c.ID, Volume: c.VolumeID, Files: map[string]*parsed{}}
	if c.IndexSha == "" {
		t.Err = "no index"
		return t
	}
	ref := volimg.CommitRef{CommitID: c.ID, ImageSha: c.ImageSha, IndexSha: c.IndexSha, SizeBytes: c.SizeBytes}
	var err error
	for try := 0; try < 3; try++ {
		if err = scanOnce(ctx, st, cache, c, ref, &t); err == nil {
			return t
		}
		time.Sleep(time.Duration(try+1) * time.Second)
	}
	t.Err = err.Error()
	return t
}

func scanOnce(ctx context.Context, st *volimg.S3Store, cache *fileCache, c *dbCommit, ref volimg.CommitRef, t *tree) error {
	vctx := volimg.WithVolume(ctx, c.VolumeID)
	idx, err := volimg.LoadIndex(vctx, st, c.OrgID, c.VolumeID, ref)
	if err != nil {
		return fmt.Errorf("index: %w", err)
	}
	m, err := volimg.LoadImage(vctx, st, c.OrgID, c.VolumeID, ref)
	if err != nil {
		return fmt.Errorf("image: %w", err)
	}
	img := volimg.NewLayered(vctx, st, c.OrgID, m, 1)
	var ents []*volimg.Entry
	err = idx.Walk(vctx, "", func(e *volimg.Entry) bool {
		cp := *e
		ents = append(ents, &cp)
		return true
	})
	if err != nil {
		return fmt.Errorf("walk: %w", err)
	}
	t.Files = map[string]*parsed{}
	t.Dirs = nil
	for _, e := range ents {
		p := "/" + strings.TrimPrefix(e.Path, "/")
		switch e.Type {
		case volimg.TypeFile:
		case volimg.TypeDir:
			t.Dirs = append(t.Dirs, p)
			continue
		default:
			t.Files[p] = &parsed{Bad: fmt.Sprintf("type %d", e.Type)}
			continue
		}
		if strings.HasPrefix(p, "/lost+found") {
			continue
		}
		f := &volimg.ImageFile{Img: img, BlockSHA: m.BlockSHA, Entry: e}
		k := key(f)
		if k != "" {
			cache.mu.Lock()
			hit := cache.m[k]
			cache.mu.Unlock()
			if hit != nil {
				cp := *hit
				cp.Vid = volimg.VidString(e.Vid)
				t.Files[p] = &cp
				continue
			}
		}
		buf := make([]byte, f.Size())
		if len(buf) > 0 {
			if _, err := f.ReadAt(buf, 0); err != nil && !errors.Is(err, io.EOF) {
				return fmt.Errorf("read %s: %w", p, err)
			}
		}
		pr := verify(buf)
		if k != "" {
			cp := pr
			cache.mu.Lock()
			cache.m[k] = &cp
			cache.mu.Unlock()
		}
		pr.Vid = volimg.VidString(e.Vid)
		t.Files[p] = &pr
	}
	return nil
}
