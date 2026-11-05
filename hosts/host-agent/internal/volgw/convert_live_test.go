package volgw

// A conversion against a real object store, for throughput and for the
// scenarios the in-memory tests cannot show. Skipped unless PT_CONVERT_LIVE=1;
// it needs PT_VOLFS_TEST_HELPER and PT_S3_* (internal/s3), and writes only under
// PT_CONVERT_LIVE_PREFIX/vol (it refuses to run without one) and removes it.
//
//	PT_CONVERT_LIVE=1 PT_CONVERT_LIVE_PREFIX=vn-convert \
//	PT_CONVERT_LIVE_DIRS=small=/usr/share/doc:80,medium=/usr/lib:1500 \
//	PT_CONVERT_LIVE_CATALOG_MS=14 PT_CONVERT_LIVE_PARALLEL=2 PT_CONVERT_LIVE_BATCH=1024 go test -run TestConvertLive -v ./internal/volgw/
//
// PT_CONVERT_LIVE_DIRS is name=dir:MiB, comma separated: each volume is the
// first MiB of the directory's regular files (files over 128 MiB skipped) on a
// fresh ext4 image. PT_CONVERT_LIVE_CATALOG_MS is the round trip of the
// in-process chunk catalog that stands in for the control plane's (0: none).

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// liveCatalog is a chunk catalog in memory with a fixed round trip per call.
type liveCatalog struct {
	mu     sync.Mutex
	stored map[volimg.SHA]volimg.ChunkRef
	rtt    time.Duration
	claims int
}

func (c *liveCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []volimg.CatalogChunk, gone []volimg.SHA) ([]volimg.CatalogEntry, error) {
	time.Sleep(c.rtt)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.claims++
	for _, g := range gone {
		for s, r := range c.stored {
			if r.Pack == g {
				delete(c.stored, s)
			}
		}
	}
	var out []volimg.CatalogEntry
	for _, ch := range chunks {
		if r, ok := c.stored[ch.Sha]; ok {
			out = append(out, volimg.CatalogEntry{Sha: ch.Sha, State: volimg.CatalogStored, Ref: r})
		} else {
			out = append(out, volimg.CatalogEntry{Sha: ch.Sha, State: volimg.CatalogMine})
		}
	}
	return out, nil
}

func (c *liveCatalog) Stored(ctx context.Context, org, vol, upload string, refs []volimg.ChunkRef) error {
	time.Sleep(c.rtt)
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, r := range refs {
		c.stored[r.Sha] = r
	}
	return nil
}

type liveRig struct {
	t      *testing.T
	ctx    context.Context
	st     *volimg.S3Store
	helper string
	org    string
	vol    string
	n      int
}

func (r *liveRig) must(err error) {
	r.t.Helper()
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *liveRig) commitID() string {
	r.n++
	return fmt.Sprintf("vc_01M3WFYCJCNZN6Z7P83LV%04d", r.n)
}

func (r *liveRig) publish(img *volimg.Layered, id string, idx *volimg.Index) volimg.CommitRef {
	dir := volimg.CommitDir(r.org, r.vol, id)
	m, sha, _, err := img.Publish(r.ctx, dir, 32)
	r.must(err)
	r.must(r.st.PutFile(r.ctx, dir+"/index.bin", idx.Raw))
	return volimg.CommitRef{CommitID: id, ImageSha: sha, IndexSha: idx.Sha, SizeBytes: m.Desc.SizeBytes}
}

// genesis makes a format 1 commit holding the first maxBytes of dir's files.
func (r *liveRig) genesis(dir string, maxBytes int64) (volimg.CommitRef, int64, int) {
	size := (maxBytes*13/10 + 96<<20 + volimg.BlockSize - 1) / volimg.BlockSize * volimg.BlockSize
	raw := filepath.Join(r.t.TempDir(), "img")
	if out, err := exec.Command(r.helper, "mkfs", "--size", fmt.Sprint(size), "--out", raw).CombinedOutput(); err != nil {
		r.t.Fatalf("mkfs: %v %s", err, out)
	}
	img := volimg.NewLayered(r.ctx, r.st, r.org, volimg.NewEmptyMap(size, volimg.FSInfo{Type: "ext4", BlockSize: 4096}), 1<<30)
	img.SpillToStore()
	f, err := os.Open(raw)
	r.must(err)
	buf, zero := make([]byte, volimg.BlockSize), make([]byte, volimg.BlockSize)
	for off := int64(0); off < size; off += volimg.BlockSize {
		n, err := f.ReadAt(buf, off)
		if err != nil && err != io.EOF {
			r.t.Fatal(err)
		}
		if bytes.Equal(buf[:n], zero[:n]) {
			continue
		}
		_, err = img.WriteAt(buf[:n], off)
		r.must(err)
	}
	r.must(f.Close())
	r.must(os.Remove(raw))
	vfs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper, RW: true}, img)
	r.must(err)
	var total int64
	var files int
	made := map[string]bool{}
	attrs := volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}
	mkdirs := func(rel string) {
		var parts []string
		for d := filepath.Dir(rel); d != "." && d != "/"; d = filepath.Dir(d) {
			parts = append([]string{d}, parts...)
		}
		for _, d := range parts {
			if !made[d] {
				made[d] = true
				_, _ = vfs.Mkdir(d, volimg.Attrs{Mode: 0o755, MtimeNs: attrs.MtimeNs})
			}
		}
	}
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() || total >= maxBytes {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() > 128<<20 {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		mkdirs(rel)
		if _, err := volimg.WriteFile(vfs, img, rel, attrs, &volimg.BytesFile{Data: data}, nil); err != nil {
			return nil
		}
		total += int64(len(data))
		files++
		return nil
	})
	r.must(vfs.Close())
	vfs, err = volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, img)
	r.must(err)
	id := r.commitID()
	ops, err := volimg.FullIndex(r.ctx, vfs, volimg.VidOf(id))
	r.must(err)
	vfs.Kill()
	idx, err := volimg.WriteIndex(r.ctx, r.st, r.org, nil, ops)
	r.must(err)
	return r.publish(img, id, idx), total, files
}

// write makes a commit over base that adds n new files of the given size, the
// way a mount's commit is made.
func (r *liveRig) write(base volimg.CommitRef, n, sizeEach int) volimg.CommitRef {
	bm, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, base)
	r.must(err)
	bidx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, base)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, bm, 1<<30)
	img.SpillToStore()
	vfs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper, RW: true}, img)
	r.must(err)
	for i := 0; i < n; i++ {
		_, err := volimg.WriteFile(vfs, img, fmt.Sprintf("late%03d", i), volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000},
			&volimg.BytesFile{Data: benchBytes(7000+i, sizeEach)}, nil)
		r.must(err)
	}
	r.must(vfs.Close())
	orig := volimg.NewLayered(r.ctx, r.st, r.org, bm, 1<<30)
	var dirty []uint64
	a, b := make([]byte, volimg.BlockSize), make([]byte, volimg.BlockSize)
	for i := int64(0); i < bm.NumBlocks(); i++ {
		if sha, d := img.CurrentSHA(i); !d {
			if cur, _ := bm.BlockSHA(i); cur == sha {
				continue
			}
		}
		_, err := img.ReadAt(a, i*volimg.BlockSize)
		r.must(err)
		_, err = orig.ReadAt(b, i*volimg.BlockSize)
		r.must(err)
		for k := 0; k < volimg.BlockSize; k += 4096 {
			if !bytes.Equal(a[k:k+4096], b[k:k+4096]) {
				dirty = append(dirty, uint64((int(i)*volimg.BlockSize+k)/4096))
			}
		}
	}
	vfs, err = volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, img)
	r.must(err)
	id := r.commitID()
	ops, _, err := volimg.BuildDelta(r.ctx, vfs, bidx, dirty, id)
	r.must(err)
	vfs.Kill()
	idx, err := volimg.WriteIndex(r.ctx, r.st, r.org, bidx, ops)
	r.must(err)
	return r.publish(img, id, idx)
}

func TestConvertLive(t *testing.T) {
	if os.Getenv("PT_CONVERT_LIVE") != "1" {
		t.Skip("PT_CONVERT_LIVE is not 1")
	}
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	prefix := strings.Trim(os.Getenv("PT_CONVERT_LIVE_PREFIX"), "/")
	cfg := s3.FromEnv()
	if helper == "" || prefix == "" || !cfg.Enabled() {
		t.Skip("PT_VOLFS_TEST_HELPER, PT_CONVERT_LIVE_PREFIX and PT_S3_* are required")
	}
	c, err := s3.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	root := prefix + "/vol"
	st := volimg.NewS3Store(volimg.S3Config{Client: c.Mc(), Bucket: c.Bucket(), Root: root, Parallelism: 64})
	ctx := context.Background()
	rtt, _ := strconv.Atoi(os.Getenv("PT_CONVERT_LIVE_CATALOG_MS"))
	var cat *liveCatalog
	gwc := Config{Store: st, Helper: helper, ScratchDir: t.TempDir(), Logf: t.Logf}
	if rtt > 0 {
		cat = &liveCatalog{stored: map[volimg.SHA]volimg.ChunkRef{}, rtt: time.Duration(rtt) * time.Millisecond}
		gwc.Catalog = func(string) volimg.ChunkCatalog { return cat }
	}
	g, err := New(gwc)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// Only this run's prefix.
		for o := range c.Mc().ListObjects(ctx, c.Bucket(), minio.ListObjectsOptions{Prefix: root + "/", Recursive: true}) {
			if o.Err == nil {
				_ = c.Mc().RemoveObject(ctx, c.Bucket(), o.Key, minio.RemoveObjectOptions{})
			}
		}
	})
	for _, spec := range strings.Split(os.Getenv("PT_CONVERT_LIVE_DIRS"), ",") {
		name, rest, ok := strings.Cut(spec, "=")
		dir, mib, ok2 := strings.Cut(rest, ":")
		if !ok || !ok2 {
			continue
		}
		maxMiB, _ := strconv.Atoi(mib)
		r := &liveRig{t: t, ctx: ctx, st: st, helper: helper, org: "org_" + name, vol: "vol_" + name}
		t0 := time.Now()
		head, bytesIn, files := r.genesis(dir, int64(maxMiB)<<20)
		t.Logf("[%s] built %d MiB of %d files (image %d MiB) in %s", name, bytesIn>>20, files, head.SizeBytes>>20, time.Since(t0).Round(time.Second))
		cpu := func() float64 {
			var ru syscall.Rusage
			_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
			return float64(ru.Utime.Sec+ru.Stime.Sec) + float64(ru.Utime.Usec+ru.Stime.Usec)/1e6
		}
		cpu0 := cpu()
		report := func(label string, res ConvertResult, err error) {
			if err != nil {
				t.Fatalf("[%s] %s: %v", name, label, err)
			}
			if !res.AllVerified {
				t.Fatalf("[%s] %s: not verified: %+v", name, label, res)
			}
			t.Logf("[%s] %s: cpu %.1f s since the volume was built", name, label, cpu()-cpu0)
			t.Logf("[%s] %s: %d blocks (%d distinct) logical %d MiB; converted %d skipped %d; chunks %d new / %d dedup; uploaded %d MiB; index %d ms convert %d ms (%.0f MiB/s of image, %.0f MiB/s stored) verify %d ms (%d byte-compared); total %d ms",
				name, label, res.Blocks, res.Distinct, res.LogicalBytes>>20, res.Converted, res.Skipped, res.NewChunks, res.DedupChunks,
				res.UploadedBytes>>20, res.IndexMs, res.ConvertMs, res.ConvertMBps, res.StoredMBps, res.VerifyMs, res.WholeCompared, res.ElapsedMs)
		}
		par, _ := strconv.Atoi(os.Getenv("PT_CONVERT_LIVE_PARALLEL"))
		batch, _ := strconv.Atoi(os.Getenv("PT_CONVERT_LIVE_BATCH"))
		res, err := g.Convert(ctx, ConvertReq{OrgID: r.org, VolumeID: r.vol, Commit: head, Parallel: par, BatchBlocks: batch})
		report("cold convert", res, err)
		if os.Getenv("PT_CONVERT_LIVE_COLD_ONLY") == "1" {
			continue
		}
		again, err := g.Convert(ctx, ConvertReq{OrgID: r.org, VolumeID: r.vol, Commit: head})
		report("rerun", again, err)
		// Written to right before the conversion: a new head over the converted one.
		next := r.write(head, 40, 2<<20)
		res, err = g.Convert(ctx, ConvertReq{OrgID: r.org, VolumeID: r.vol, Commit: next})
		report("after a write (delta)", res, err)
	}
}
