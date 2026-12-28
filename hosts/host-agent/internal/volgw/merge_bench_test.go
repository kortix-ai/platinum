package volgw

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// slowStore is a MemStore with an object store's first-read latency: a block
// or page this host neither wrote nor read before costs one round trip, the
// way S3Store's caches behave. It counts the cold reads.
type slowStore struct {
	*volimg.MemStore
	lat      atomic.Int64 // a time.Duration; read-ahead reads race a test setting it
	mu       sync.Mutex
	warm     map[string]bool
	cold     atomic.Int64
	inflight atomic.Int64
	peak     atomic.Int64
}

func newSlowStore(lat time.Duration) *slowStore {
	s := &slowStore{MemStore: volimg.NewMemStore(), warm: map[string]bool{}}
	s.lat.Store(int64(lat))
	return s
}

func (s *slowStore) touch(k string) {
	s.mu.Lock()
	hit := s.warm[k]
	s.warm[k] = true
	s.mu.Unlock()
	lat := time.Duration(s.lat.Load())
	if hit || lat == 0 {
		return
	}
	s.cold.Add(1)
	n := s.inflight.Add(1)
	for {
		p := s.peak.Load()
		if n <= p || s.peak.CompareAndSwap(p, n) {
			break
		}
	}
	time.Sleep(lat)
	s.inflight.Add(-1)
}

func (s *slowStore) forget() {
	s.mu.Lock()
	s.warm = map[string]bool{}
	s.mu.Unlock()
	s.cold.Store(0)
	s.peak.Store(0)
}

func (s *slowStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.touch("b" + sha)
	return s.MemStore.Get(ctx, org, sha)
}

func (s *slowStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	sha, up, err := s.MemStore.Put(ctx, org, raw)
	s.mu.Lock()
	s.warm["b"+sha] = true
	s.mu.Unlock()
	return sha, up, err
}

func (s *slowStore) GetMeta(ctx context.Context, kind volimg.Kind, org, sha string) ([]byte, error) {
	s.touch("m" + sha)
	return s.MemStore.GetMeta(ctx, kind, org, sha)
}

func (s *slowStore) PutMeta(ctx context.Context, kind volimg.Kind, org string, raw []byte) (string, bool, error) {
	sha, up, err := s.MemStore.PutMeta(ctx, kind, org, raw)
	s.mu.Lock()
	s.warm["m"+sha] = true
	s.mu.Unlock()
	return sha, up, err
}

// mergeRig builds real volume commits through pt-volfs for merge tests.
type mergeRig struct {
	t      *testing.T
	ctx    context.Context
	st     *slowStore
	helper string
	org    string
	vol    string
	n      int
	// tick is how much later each commit is taken than the one before.
	tick time.Duration
	// stamp gives the next side commit's entries at these paths another
	// commit's vid, as a drive sync's copy carries.
	stamp map[string][16]byte
}

func newMergeRig(t *testing.T, lat time.Duration) *mergeRig {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	return &mergeRig{t: t, ctx: context.Background(), st: newSlowStore(lat), helper: helper, org: "org", vol: "vol_bench"}
}

func (r *mergeRig) must(err error) {
	r.t.Helper()
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *mergeRig) commitID() string {
	r.n++
	id := fmt.Sprintf("vc_01M3WFYCJCNZN6Z7P83HT1F%03d", r.n)
	if r.tick == 0 {
		return id
	}
	v := volimg.VidOf(id)
	ms := uint64(time.Duration(r.n) * r.tick / time.Millisecond)
	for i := 5; i >= 0; i-- { // the first 6 bytes are the time
		ms += uint64(v[i])
		v[i], ms = byte(ms), ms>>8
	}
	return "vc_" + volimg.ULIDString(v)
}

// publish uploads a scratch image and its index as commit id.
func (r *mergeRig) publish(img *volimg.Layered, id string, idx *volimg.Index) volimg.CommitRef {
	dir := volimg.CommitDir(r.org, r.vol, id)
	m, sha, _, err := img.Publish(r.ctx, dir, 16)
	r.must(err)
	r.must(r.st.PutFile(r.ctx, dir+"/index.bin", idx.Raw))
	return volimg.CommitRef{CommitID: id, ImageSha: sha, IndexSha: idx.Sha, SizeBytes: m.Desc.SizeBytes}
}

// genesis makes the first commit: a fresh fs that fill populates.
func (r *mergeRig) genesis(size int64, fill func(fs *volimg.Volfs, img *volimg.Layered)) volimg.CommitRef {
	raw := filepath.Join(r.t.TempDir(), "img")
	if out, err := exec.Command(r.helper, "mkfs", "--size", fmt.Sprint(size), "--out", raw).CombinedOutput(); err != nil {
		r.t.Fatalf("mkfs: %v %s", err, out)
	}
	img := volimg.NewLayered(r.ctx, r.st, r.org, volimg.NewEmptyMap(size, volimg.FSInfo{Type: "ext4", BlockSize: 4096}), 4<<30)
	// Only the blocks mkfs wrote: a fresh fs is mostly zeros, and a GiB read
	// whole and written block by block costs several GiB under -race.
	f, err := os.Open(raw)
	r.must(err)
	buf := make([]byte, volimg.BlockSize)
	zero := make([]byte, volimg.BlockSize)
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
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper, RW: true}, img)
	r.must(err)
	fill(fs, img)
	r.must(fs.Close())
	fs, err = volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, img)
	r.must(err)
	id := r.commitID()
	ops, err := volimg.FullIndex(context.Background(), fs, volimg.VidOf(id))
	r.must(err)
	fs.Kill()
	idx, err := volimg.WriteIndex(r.ctx, r.st, r.org, nil, ops)
	r.must(err)
	return r.publish(img, id, idx)
}

// side makes a commit over base the way a mount's commit is made: change
// the image, then index what the changed fs blocks hold.
func (r *mergeRig) side(base volimg.CommitRef, change func(fs *volimg.Volfs, img *volimg.Layered)) volimg.CommitRef {
	bm, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, base)
	r.must(err)
	bidx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, base)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, bm, 4<<30)
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper, RW: true}, img)
	r.must(err)
	change(fs, img)
	r.must(fs.Close())
	orig := volimg.NewLayered(r.ctx, r.st, r.org, bm, 4<<30)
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
	fs, err = volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, img)
	r.must(err)
	id := r.commitID()
	ops, _, err := volimg.BuildDelta(r.ctx, fs, bidx, dirty, id)
	r.must(err)
	fs.Kill()
	for _, op := range ops {
		if op.Entry == nil {
			continue
		}
		if v, ok := r.stamp[op.Entry.Path]; ok {
			op.Entry.Vid = v // a copy a drive sync gave the mount
		}
	}
	idx, err := volimg.WriteIndex(r.ctx, r.st, r.org, bidx, ops)
	r.must(err)
	return r.publish(img, id, idx)
}

func benchBytes(seed, n int) []byte {
	b := make([]byte, n)
	x := uint32(seed*2654435761 + 1)
	for i := range b {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		b[i] = byte(x)
	}
	return b
}

func writeBench(r *mergeRig, fs *volimg.Volfs, img *volimg.Layered, p string, data []byte) {
	if _, err := fs.Stat(p); err == nil {
		r.must(fs.Remove(p, false))
	}
	_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}, &volimg.BytesFile{Data: data}, nil)
	r.must(err)
}

// churnBatch is the drive torture's merge batch: writers each rewriting a
// few hundred small files of their own folder (and one shared folder), all
// based on the same head.
type churnBatch struct {
	head volimg.CommitRef
	jobs []MergeJob
}

func buildChurn(r *mergeRig, writers, files int) churnBatch {
	head := r.genesis(512<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("shared", volimg.Attrs{Mode: 0o755})
		r.must(err)
		for w := 0; w < writers; w++ {
			d := fmt.Sprintf("w%d", w)
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			r.must(err)
			for i := 0; i < files; i++ {
				writeBench(r, fs, img, fmt.Sprintf("%s/f%04d", d, i), benchBytes(w*100000+i, 2000+(i%7)*1500))
			}
		}
	})
	var jobs []MergeJob
	for w := 0; w < writers; w++ {
		side := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
			d := fmt.Sprintf("w%d", w)
			for i := 0; i < files; i++ {
				if i%3 == 0 {
					continue
				}
				writeBench(r, fs, img, fmt.Sprintf("%s/f%04d", d, i), benchBytes(w*100000+i+7, 1000+(i%11)*900))
			}
			for i := 0; i < files/10; i++ {
				writeBench(r, fs, img, fmt.Sprintf("%s/new%04d", d, i), benchBytes(w*7000+i, 3000))
			}
			if w%2 == 0 { // a big file: whole blocks shared, edges read
				writeBench(r, fs, img, fmt.Sprintf("%s/big", d), benchBytes(w, 3<<20+12345))
			}
			for i := 0; i < 5; i++ { // the shared folder: drive conflicts
				writeBench(r, fs, img, fmt.Sprintf("shared/s%d", i), benchBytes(w*10+i, 4000))
			}
			r.must(fs.Remove(fmt.Sprintf("%s/f%04d", d, 3), false))
		})
		jobs = append(jobs, MergeJob{JobID: fmt.Sprintf("job%d", w), Side: side, Base: head, KeepBoth: true})
	}
	return churnBatch{head: head, jobs: jobs}
}

// runMerge merges the batch into a fresh commit.
func runMerge(r *mergeRig, g *Gateway, b churnBatch) *MergeComplete {
	out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: b.head, NewCommitID: r.commitID(), Jobs: b.jobs})
	r.must(err)
	return out
}

// A drive batch merged into head must come out the same however the apply
// reads its inputs: the first run has no read-ahead history, the second
// reads ahead what the first read, and every small file is written into
// stored blocks without reading them first. It also times the merge against
// an object store's first-read latency: PT_MERGE_BENCH_LAT=30ms.
func TestMergeBatchIsDeterministicAndTimed(t *testing.T) {
	lat := time.Duration(0)
	if v := os.Getenv("PT_MERGE_BENCH_LAT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			t.Fatal(err)
		}
		lat = d
	}
	r := newMergeRig(t, 0)
	b := buildChurn(r, 7, 300)
	var perf string
	var mu sync.Mutex
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(f string, a ...any) {
		mu.Lock()
		perf = fmt.Sprintf(f, a...)
		mu.Unlock()
	}})
	r.must(err)
	var refs []string
	for run := 0; run < 2; run++ {
		r.st.forget()
		r.st.lat.Store(int64(lat))
		out := runMerge(r, g, b)
		r.st.lat.Store(int64(0))
		mu.Lock()
		line := perf
		mu.Unlock()
		t.Logf("run %d: image=%s cold reads=%d peak in flight=%d %s", run, out.ImageSha[:12], r.st.cold.Load(), r.st.peak.Load(), line[strings.Index(line, " image="):])
		// Each run makes its own commit (vids, times), so compare what each
		// job reported and every entry with its content.
		refs = append(refs, describeMerge(r, out))
	}
	if refs[0] != refs[1] {
		t.Fatalf("two merges of the same batch differ:\n%s\n---\n%s", refs[0], refs[1])
	}
}

// describeMerge lists every entry of a merged commit with its content.
func describeMerge(r *mergeRig, out *MergeComplete) string {
	ref := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	var sb strings.Builder
	for _, j := range out.Jobs {
		fmt.Fprintf(&sb, "job %s overwritten=%d skipped=%d %v %v\n", j.JobID, j.OverwrittenCount, j.SkippedCount, j.Overwritten, j.Skipped)
	}
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		fmt.Fprintf(&sb, "%s t=%d m=%o size=%d ino=%d", e.Path, e.Type, e.Mode, e.Size, e.Ino)
		if e.Type == volimg.TypeFile {
			f := &volimg.ImageFile{Img: img, Entry: e}
			buf := make([]byte, e.Size)
			_, err := f.ReadAt(buf, 0)
			r.must(err)
			fmt.Fprintf(&sb, " sum=%x", volimg.Sum(buf))
		}
		sb.WriteByte('\n')
		return true
	}))
	return sb.String()
}
