//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const (
	scaleBaseID = "vc_01M3WFYCJCNZN6Z7P83HT1FEPW"
	scaleNextID = "vc_01M3WG3BS070W35862W6HM9S96"
)

// Raw, local disk objects keep a large fixture out of the Go heap. The input
// corpus is read-only during trials; each trial publishes into a fresh overlay.
// This is an ext4/index component experiment, not S3/compression/network timing.
type indexScaleStore struct {
	root, input                      string
	reads, readBytes, puts, putBytes atomic.Int64
}

func (s *indexScaleStore) read(key string) ([]byte, error) {
	b, err := os.ReadFile(filepath.Join(s.root, key))
	if os.IsNotExist(err) && s.input != "" {
		b, err = os.ReadFile(filepath.Join(s.input, key))
	}
	if os.IsNotExist(err) {
		return nil, volimg.ErrNotFound
	}
	if err == nil {
		s.reads.Add(1)
		s.readBytes.Add(int64(len(b)))
	}
	return b, err
}
func (s *indexScaleStore) put(key string, b []byte) error {
	path := filepath.Join(s.root, key)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".object-")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	_, err = f.Write(b)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err == nil {
		s.puts.Add(1)
		s.putBytes.Add(int64(len(b)))
	}
	return err
}
func scaleObject(org string, kind volimg.Kind, sha string) string {
	return filepath.Join("objects", org, string(kind), sha)
}
func (s *indexScaleStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	return s.GetMeta(ctx, volimg.KindBlocks, org, sha)
}
func (s *indexScaleStore) GetMeta(ctx context.Context, kind volimg.Kind, org, sha string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	b, err := s.read(scaleObject(org, kind, sha))
	if err == nil && volimg.Sum(b).String() != sha {
		return nil, errors.New("fixture object hash mismatch")
	}
	return b, err
}
func (s *indexScaleStore) Put(ctx context.Context, org string, b []byte) (string, bool, error) {
	if volimg.IsZero(b) {
		return "", false, nil
	}
	return s.PutMeta(ctx, volimg.KindBlocks, org, b)
}
func (s *indexScaleStore) PutMeta(ctx context.Context, kind volimg.Kind, org string, b []byte) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	sha := volimg.Sum(b).String()
	key := scaleObject(org, kind, sha)
	for _, dir := range []string{s.root, s.input} {
		if dir != "" {
			if _, err := os.Stat(filepath.Join(dir, key)); err == nil {
				return sha, false, nil
			}
		}
	}
	err := s.put(key, b)
	return sha, err == nil, err
}
func (s *indexScaleStore) Has(ctx context.Context, org, sha string) (bool, error) {
	for _, dir := range []string{s.root, s.input} {
		if dir == "" {
			continue
		}
		_, err := os.Stat(filepath.Join(dir, scaleObject(org, volimg.KindBlocks, sha)))
		if err == nil {
			return true, nil
		}
		if !os.IsNotExist(err) {
			return false, err
		}
	}
	return false, ctx.Err()
}
func (s *indexScaleStore) Claim(ctx context.Context, org, sha string) error {
	ok, err := s.Has(ctx, org, sha)
	if err == nil && !ok {
		return volimg.ErrNotFound
	}
	return err
}
func (s *indexScaleStore) GetFile(ctx context.Context, key string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return s.read(filepath.Join("files", key))
}
func (s *indexScaleStore) PutFile(ctx context.Context, key string, b []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return s.put(filepath.Join("files", key), b)
}

type indexScaleWant struct {
	Path   string
	Type   uint8
	Attrs  volimg.Attrs
	Data   []byte
	Target string
	Runs   []volimg.AllocRun
}
type indexScaleManifest struct {
	Files         int
	Size          int64
	Base, Current vold.CommitRef
	Want          []indexScaleWant
	Changed       []string
}

// Snapshot the actual image into raw content-addressed 1 MiB blocks without
// retaining an image-sized byte slice or making a second full-image copy.
func indexScaleSnapshot(tb testing.TB, f *indexBuildFixture, commit string) vold.CommitRef {
	tb.Helper()
	m := vold.EmptyImage(f.size)
	buf := make([]byte, vold.BlockSize)
	for i := range m.Blocks {
		if _, err := f.image.ReadAt(buf, int64(i)*vold.BlockSize); err != nil {
			tb.Fatal(err)
		}
		sha, _, err := f.store.Put(f.ctx, indexFixtureOrg, buf)
		if err != nil {
			tb.Fatal(err)
		}
		if sha != "" {
			m.Blocks[i], err = vold.ParseSha(sha)
			if err != nil {
				tb.Fatal(err)
			}
		}
	}
	desc, maps := m.Describe(map[int]bool{})
	for _, raw := range maps {
		if _, _, err := f.store.PutMeta(f.ctx, volimg.KindMaps, indexFixtureOrg, raw); err != nil {
			tb.Fatal(err)
		}
	}
	raw := desc.Canonical()
	if err := f.store.PutFile(f.ctx, volimg.CommitDir(indexFixtureOrg, indexFixtureVolume, commit)+"/image.json", raw); err != nil {
		tb.Fatal(err)
	}
	return vold.CommitRef{CommitID: commit, ImageSha: volimg.Sum(raw).String(), SizeBytes: f.size}
}

// Explicit preparation mode only. All image writes finish before trials, and
// both source arms consume this exact image, base, mutation and expected tree.
func TestPrepareVolumeIndexScaleFixture(t *testing.T) {
	preparationStart := time.Now()
	dir := os.Getenv("PT_INDEX_SCALE_PREPARE")
	if dir == "" {
		t.Skip("preparation is explicitly requested through PT_INDEX_SCALE_PREPARE")
	}
	files, err := strconv.Atoi(os.Getenv("PT_INDEX_SCALE_FILES"))
	if err != nil || files < 64 || files > 100_000 {
		t.Fatal("PT_INDEX_SCALE_FILES must be 64..100000")
	}
	size := int64(max(256, ((files+4096)*16384+(1<<20)-1)/(1<<20))) << 20
	if size > 2<<30 {
		t.Fatal("fixture exceeds 2 GiB")
	}
	st := &indexScaleStore{root: filepath.Join(dir, "store")}
	f := newIndexBuildFixtureOptions(t, files, size, dir, st)
	created := time.Now()
	base := indexScaleSnapshot(t, f, scaleBaseID)
	baseSnapshot := time.Now()
	result, err := f.indexer.Build(f.ctx, f.request(scaleBaseID, vold.CommitRef{}, nil))
	if err != nil {
		t.Fatal(err)
	}
	baseIndexed := time.Now()
	f.check(t, result, scaleBaseID, nil)
	baseChecked := time.Now()
	base.IndexSha = volimg.Sum(result.Root).String()
	f.mutate(t)
	changed := []string{"d00/f000", "d00/f001", "d00/new", "d00", "d01", "d01/f002"}
	// Spread 0.1% metadata changes across the populated directories. Keep
	// real byte mutation, create/delete, sparse and symlink cases above too.
	f.edit(t, func(fs *volimg.Volfs, _ *indexBuildWrites) {
		for i := 64; i < files; i += 1000 {
			path := fmt.Sprintf("bulk%03d/f%06d", (i-64)/512, i)
			w := f.want[path]
			w.attrs = indexBuildAttrs(0o604, 200_000+i)
			w.attrs.UID, w.attrs.GID = 90_003, 100_004
			if _, err := fs.SetAttr(path, w.attrs, false, nil); err != nil {
				t.Fatal(err)
			}
			f.want[path] = w
			changed = append(changed, path)
		}
	})
	mutated := time.Now()
	current := indexScaleSnapshot(t, f, scaleNextID)
	currentSnapshot := time.Now()
	manifest := indexScaleManifest{Files: files, Size: size, Base: base, Current: current, Changed: changed}
	paths := make([]string, 0, len(f.want))
	for path := range f.want {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		w := f.want[path]
		manifest.Want = append(manifest.Want, indexScaleWant{path, w.typ, w.attrs, w.data, w.target, w.runs})
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	var payload int64
	for _, want := range manifest.Want {
		payload += int64(len(want.Data))
	}
	timing := map[string]any{"create_ms": created.Sub(preparationStart).Milliseconds(), "snapshot_base_ms": baseSnapshot.Sub(created).Milliseconds(),
		"base_index_ms": baseIndexed.Sub(baseSnapshot).Milliseconds(), "base_oracle_ms": baseChecked.Sub(baseIndexed).Milliseconds(),
		"mutation_ms": mutated.Sub(baseChecked).Milliseconds(), "snapshot_current_ms": currentSnapshot.Sub(mutated).Milliseconds(),
		"manifest_ms": time.Since(currentSnapshot).Milliseconds(), "total_ms": time.Since(preparationStart).Milliseconds(), "payload_bytes": payload, "image_bytes": size}
	timingJSON, _ := json.Marshal(timing)
	t.Logf("INDEX_SCALE_PREPARE %s", timingJSON)
	t.Logf("prepared files=%d indexed_paths=%d image_bytes=%d manifest_sha256=%s base_image=%s current_image=%s", files, len(f.want), size, volimg.Sum(raw), base.ImageSha, current.ImageSha)
}

type indexScaleCP struct {
	mu      sync.Mutex
	reports []vold.IndexReport
}

func (*indexScaleCP) BeginIntent(context.Context, vold.IntentReq) (vold.Intent, error) {
	return vold.Intent{}, errors.New("unexpected intent in index-only benchmark")
}
func (*indexScaleCP) SubmitCommit(context.Context, vold.CommitReq) (vold.CommitResp, error) {
	return vold.CommitResp{}, errors.New("unexpected commit in index-only benchmark")
}
func (*indexScaleCP) AwaitHead(context.Context, string, string, time.Duration) (vold.HeadResp, error) {
	return vold.HeadResp{}, errors.New("unexpected head request")
}
func (*indexScaleCP) ReportMount(context.Context, string, vold.MountReport) error {
	return errors.New("unexpected mount report")
}
func (c *indexScaleCP) CommitIndexed(_ context.Context, _ string, r vold.IndexReport) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reports = append(c.reports, r)
	return nil
}

type indexScaleBuilder struct {
	inner         volIndexer
	mu            sync.Mutex
	req           vold.IndexReq
	result        vold.IndexResult
	start, finish time.Time
	err           error
	calls         int
}

func (x *indexScaleBuilder) Build(ctx context.Context, r vold.IndexReq) (vold.IndexResult, error) {
	start := time.Now()
	result, err := x.inner.Build(ctx, r)
	x.mu.Lock()
	defer x.mu.Unlock()
	x.req, x.result, x.start, x.finish, x.err = r, result, start, time.Now(), err
	x.calls++
	return result, err
}

func scaleProcKB(pid string, field string) int64 {
	b, err := os.ReadFile("/proc/" + pid + "/status")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == field+":" {
			n, _ := strconv.ParseInt(fields[1], 10, 64)
			return n
		}
	}
	return 0
}
func scaleAvailableKB() int64 {
	b, _ := os.ReadFile("/proc/meminfo")
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "MemAvailable:" {
			n, _ := strconv.ParseInt(fields[1], 10, 64)
			return n
		}
	}
	return 0
}
func scaleRSS() int64 {
	rss := scaleProcKB("self", "VmRSS")
	paths, _ := filepath.Glob("/proc/self/task/*/children")
	seen := map[string]bool{}
	for _, path := range paths {
		b, _ := os.ReadFile(path)
		for _, pid := range strings.Fields(string(b)) {
			if !seen[pid] {
				seen[pid] = true
				rss += scaleProcKB(pid, "VmRSS")
			}
		}
	}
	return rss
}

// One process/iteration only: a coordinator alternates source arms over a
// prepared immutable corpus. The timer includes queue persistence, real base
// selection/image diff, helper work, page/root publication and queue finish.
// The complete content/metadata/inode oracle runs after the timer stops.
func BenchmarkVolumeIndexLateScale(b *testing.B) {
	setupStart := time.Now()
	dir := os.Getenv("PT_INDEX_SCALE_FIXTURE")
	if dir == "" {
		b.Skip("PT_INDEX_SCALE_FIXTURE is not set")
	}
	if b.N != 1 {
		b.Fatal("run with -test.benchtime=1x; use separate processes for repeats")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		b.Fatal(err)
	}
	var manifest indexScaleManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		b.Fatal(err)
	}
	image, err := os.Open(filepath.Join(dir, "image.ext4"))
	if err != nil {
		b.Fatal(err)
	}
	defer image.Close()
	work := b.TempDir()
	st := &indexScaleStore{root: filepath.Join(work, "store"), input: filepath.Join(dir, "store")}
	f := &indexBuildFixture{ctx: context.Background(), helper: os.Getenv("PT_VOLFS_TEST_HELPER"), image: image, size: manifest.Size, store: st, want: map[string]indexBuildExpected{}}
	for _, w := range manifest.Want {
		f.want[w.Path] = indexBuildExpected{w.Type, w.Attrs, w.Data, w.Target, w.Runs}
	}
	builder := &indexScaleBuilder{inner: volIndexer{st: st}}
	cp := &indexScaleCP{}
	d, err := vold.New(vold.Config{DataDir: filepath.Join(work, "daemon"), L1Dir: filepath.Join(work, "l1"), L1MaxBytes: 128 << 20,
		Store: st, Objects: volObjects{st: st}, CP: cp, Index: builder, Helper: f.helper, Parallelism: 2})
	if err != nil {
		b.Fatal(err)
	}
	defer d.Shutdown()
	// The pre-optimization source ignores the unknown JSON "base" field.
	// Both arms therefore receive the identical external request bytes.
	request, err := json.Marshal(map[string]any{"orgId": indexFixtureOrg, "volumeId": indexFixtureVolume, "commit": manifest.Current, "base": manifest.Base, "format": 1})
	if err != nil {
		b.Fatal(err)
	}
	var req vold.IndexCommitReq
	if err := json.Unmarshal(request, &req); err != nil {
		b.Fatal(err)
	}
	if scaleAvailableKB() < 4<<20 {
		b.Fatal("less than 4 GiB RAM available before trial")
	}
	var peak atomic.Int64
	resourceErr := make(chan error, 1)
	stopSample, sampleDone := make(chan struct{}), make(chan struct{})
	sample := func() {
		rss := scaleRSS()
		for old := peak.Load(); rss > old && !peak.CompareAndSwap(old, rss); old = peak.Load() {
		}
		if rss > 2<<20 || scaleAvailableKB() < 2<<20 {
			select {
			case resourceErr <- fmt.Errorf("resource guard: rss_kib=%d available_kib=%d", rss, scaleAvailableKB()):
			default:
			}
		}
	}
	go func() {
		defer close(sampleDone)
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				sample()
			case <-stopSample:
				return
			}
		}
	}()
	sample()
	b.ResetTimer()
	start := time.Now()
	_, err = d.IndexCommit(req)
	if err == nil {
		for deadline := start.Add(2 * time.Minute); d.IndexBacklog()[indexFixtureVolume] > 0; {
			select {
			case err = <-resourceErr:
			default:
			}
			if err != nil {
				break
			}
			if time.Now().After(deadline) {
				err = errors.New("late index did not finish within two minutes")
				break
			}
			time.Sleep(time.Millisecond)
		}
	}
	elapsed := time.Since(start)
	b.StopTimer()
	close(stopSample)
	<-sampleDone
	if err == nil {
		select {
		case err = <-resourceErr:
		default:
		}
	}
	if err != nil {
		b.Fatal(err)
	}
	builder.mu.Lock()
	observed, result, began, ended, buildErr, calls := builder.req, builder.result, builder.start, builder.finish, builder.err, builder.calls
	builder.mu.Unlock()
	if buildErr != nil || calls != 1 {
		b.Fatalf("builds=%d err=%v", calls, buildErr)
	}
	expectBase := os.Getenv("PT_INDEX_SCALE_EXPECT_BASE") == "1"
	if (observed.Base.IndexSha != "") != expectBase {
		b.Fatalf("selected base %q; expected base=%v", observed.Base.CommitID, expectBase)
	}
	cp.mu.Lock()
	reports := append([]vold.IndexReport(nil), cp.reports...)
	cp.mu.Unlock()
	if len(reports) != 1 || reports[0].IndexSha != volimg.Sum(result.Root).String() {
		b.Fatal("publication/report mismatch")
	}
	versions := map[string][16]byte{}
	if expectBase {
		for path := range f.want {
			versions[path] = volimg.VidOf(scaleBaseID)
		}
		for _, path := range manifest.Changed {
			delete(versions, path)
		}
	}
	workReads, workReadBytes, workPuts, workPutBytes := st.reads.Load(), st.readBytes.Load(), st.puts.Load(), st.putBytes.Load()
	var self, children syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &self)
	_ = syscall.Getrusage(syscall.RUSAGE_CHILDREN, &children)
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	oracleStart := time.Now()
	f.check(b, result, scaleNextID, versions)
	oracleElapsed := time.Since(oracleStart)
	if result.DeletedPaths != 1 && expectBase {
		b.Fatalf("deleted paths=%d want 1", result.DeletedPaths)
	}
	var dirty4k int64
	for _, e := range observed.Dirty {
		dirty4k += (e.Len + 4095) / 4096
	}
	var payload int64
	var files, dirs, links int
	for _, w := range manifest.Want {
		payload += int64(len(w.Data))
		switch w.Type {
		case volimg.TypeFile:
			files++
		case volimg.TypeDir:
			dirs++
		case volimg.TypeSymlink:
			links++
		}
	}
	metric := map[string]any{"files": manifest.Files, "paths": len(f.want), "manifest_sha256": volimg.Sum(raw).String(), "request_sha256": volimg.Sum(request).String(),
		"regular_files": files, "directories": dirs, "symlinks": links, "payload_bytes": payload, "image_bytes": manifest.Size,
		"setup_ms": start.Sub(setupStart).Milliseconds(), "oracle_ms": oracleElapsed.Milliseconds(), "index_sha256": volimg.Sum(result.Root).String(),
		"selected_base": observed.Base.CommitID, "job_ms": float64(elapsed.Microseconds()) / 1000, "before_build_ms": float64(began.Sub(start).Microseconds()) / 1000,
		"build_ms": float64(ended.Sub(began).Microseconds()) / 1000, "after_build_ms": float64(start.Add(elapsed).Sub(ended).Microseconds()) / 1000,
		"parent_maxrss_kib": self.Maxrss, "helper_maxrss_kib": children.Maxrss, "sampled_stage_peakrss_kib": peak.Load(), "sample_interval_ms": 20,
		"heap_inuse_bytes": mem.HeapInuse, "dirty_extents": len(observed.Dirty), "dirty4k": dirty4k, "changed_paths": result.ChangedPaths, "deleted_paths": result.DeletedPaths,
		"object_reads": workReads, "object_read_bytes": workReadBytes, "object_puts": workPuts, "object_put_bytes": workPutBytes, "oracle": "PASS"}
	out, _ := json.Marshal(metric)
	b.Logf("INDEX_SCALE_RESULT %s", out)
	b.ReportMetric(float64(elapsed.Nanoseconds()), "job-ns/op")
}
