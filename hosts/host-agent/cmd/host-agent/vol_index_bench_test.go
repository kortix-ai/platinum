package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const (
	indexFixtureOrg    = "org_index_fixture"
	indexFixtureVolume = "vol_index_fixture"
)

type indexBuildExpected struct {
	typ    uint8
	attrs  volimg.Attrs
	data   []byte
	target string
	runs   []volimg.AllocRun
}

type indexBuildFixture struct {
	ctx     context.Context
	helper  string
	image   *os.File
	size    int64
	store   volimg.BlockStore
	indexer volIndexer
	want    map[string]indexBuildExpected
	partial []vold.Extent
}

// A request borrows this file only while Build runs. Mutation sessions finish,
// flush and close their RW helper before any frozen read-only build starts.
// No full-image copy or image-sized dirty-discovery buffer is needed.
type indexBuildImageView struct {
	file *os.File
	size int64
}

func (v indexBuildImageView) Size() int64 { return v.size }
func (v indexBuildImageView) ReadAt(ctx context.Context, p []byte, off int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	n, err := v.file.ReadAt(p, off)
	if err == nil && n != len(p) {
		return io.ErrUnexpectedEOF
	}
	return err
}

// Both helper metadata writes and direct file-data writes use this recorder.
// Record successful writes, not differences from a second copy of the image.
type indexBuildWrites struct {
	imgFile
	mu     sync.Mutex
	writes []vold.Extent
}

func (w *indexBuildWrites) WriteAt(p []byte, off int64) (int, error) {
	n, err := w.imgFile.WriteAt(p, off)
	if n > 0 {
		w.mu.Lock()
		lo := off / volimg.FSBlockSize * volimg.FSBlockSize
		hi := (off + int64(n) + volimg.FSBlockSize - 1) / volimg.FSBlockSize * volimg.FSBlockSize
		w.writes = append(w.writes, vold.Extent{Off: lo, Len: hi - lo})
		w.mu.Unlock()
	}
	return n, err
}

func (w *indexBuildWrites) dirty() []vold.Extent {
	w.mu.Lock()
	defer w.mu.Unlock()
	sort.Slice(w.writes, func(i, j int) bool { return w.writes[i].Off < w.writes[j].Off })
	var out []vold.Extent
	for _, e := range w.writes {
		if len(out) > 0 {
			last := &out[len(out)-1]
			if e.Off <= last.Off+last.Len {
				last.Len = max(last.Off+last.Len, e.Off+e.Len) - last.Off
				continue
			}
		}
		out = append(out, e)
	}
	return out
}

func indexBuildAttrs(mode uint32, ordinal int) volimg.Attrs {
	ts := int64(1_700_000_000+ordinal) * 1_000_000_000
	return volimg.Attrs{Mode: mode, UID: 70_001, GID: 80_002, AtimeNs: ts, MtimeNs: ts, CtimeNs: ts + 1_000_000_000}
}

func newIndexBuildFixture(tb testing.TB) *indexBuildFixture {
	return newIndexBuildFixtureOptions(tb, 64, 256<<20, "", nil)
}

// The scale benchmark prepares one immutable corpus shared by both source
// arms. Ordinary tests keep the compact fixture and automatic cleanup.
func newIndexBuildFixtureOptions(tb testing.TB, files int, size int64, persistent string, store volimg.BlockStore) *indexBuildFixture {
	tb.Helper()
	if files < 64 || files > 100_000 || size < 256<<20 || size > 2<<30 {
		tb.Fatal("index fixture must have 64..100000 regular files and a 256 MiB..2 GiB image")
	}
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		tb.Skip("unqualified real-image indexing: PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		tb.Skip("unqualified real-image indexing: mke2fs is not installed")
	}
	ctx, cancel := context.WithCancel(context.Background())
	tb.Cleanup(cancel)
	dir := persistent
	if dir == "" {
		dir = tb.TempDir()
	} else if err := os.Mkdir(dir, 0o700); err != nil {
		tb.Fatalf("claim fresh fixture directory: %v", err)
	}
	imagePath := filepath.Join(dir, "image.ext4")
	if out, err := exec.CommandContext(ctx, helper, "mkfs", "--size", fmt.Sprint(size), "--out", imagePath).CombinedOutput(); err != nil {
		tb.Fatalf("mkfs: %v: %s", err, out)
	}
	image, err := os.OpenFile(imagePath, os.O_RDWR, 0)
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() {
		if err := image.Close(); err != nil {
			tb.Errorf("close fixture image: %v", err)
		}
		if persistent == "" {
			if err := os.RemoveAll(dir); err != nil {
				tb.Errorf("remove fixture directory: %v", err)
			}
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				tb.Errorf("fixture directory remains after cleanup: %v", err)
			}
		}
	})
	if store == nil {
		store = volimg.NewMemStore()
	}
	f := &indexBuildFixture{ctx: ctx, helper: helper, image: image, size: size, store: store, indexer: volIndexer{st: store}, want: map[string]indexBuildExpected{}}
	f.edit(tb, func(fs *volimg.Volfs, writes *indexBuildWrites) {
		// Use the same compact working tree for correctness and benchmarks:
		// empty, binary, block-boundary and unaligned files in four directories.
		sizes := []int{37, 0, 1, 4095, 4096, 4097, 8192, 8203}
		for d := range 4 {
			dir := fmt.Sprintf("d%02d", d)
			a := indexBuildAttrs(0o750, d)
			if _, err := fs.Mkdir(dir, a); err != nil {
				tb.Fatalf("mkdir %s: %v", dir, err)
			}
			f.want[dir] = indexBuildExpected{typ: volimg.TypeDir, attrs: a}
			for n := range 16 {
				path := fmt.Sprintf("%s/f%03d", dir, n)
				size := sizes[n%len(sizes)]
				pattern := []byte(path + "\x00\xff\n")
				data := bytes.Repeat(pattern, (size+len(pattern)-1)/len(pattern))[:size]
				var runs []volimg.AllocRun
				if size > 0 {
					runs = []volimg.AllocRun{{NBlk: uint64((size + volimg.FSBlockSize - 1) / volimg.FSBlockSize), Phase: volimg.NoPhase}}
				}
				e := f.create(tb, fs, writes, path, indexBuildAttrs(0o640, 100+d*16+n), data, runs)
				if d == 0 && n == 0 {
					// A real data block, deliberately not the inode tables of
					// all files: no-base indexing must still publish the tree.
					f.partial = []vold.Extent{{Off: int64(e.Extents[0].ImageOff), Len: volimg.FSBlockSize}}
				}
			}
		}
		data := make([]byte, 5*volimg.FSBlockSize+37)
		copy(data, "sparse first block\x00\xff")
		copy(data[5*volimg.FSBlockSize:], "sparse tail with partial block\x00\xff")
		f.create(tb, fs, writes, "d02/sparse", indexBuildAttrs(0o600, 2200), data, []volimg.AllocRun{{NBlk: 1, Phase: volimg.NoPhase}, {LBlk: 5, NBlk: 1, Phase: volimg.NoPhase}})
		a := indexBuildAttrs(0o777, 2201)
		const target = "../d02/sparse"
		if _, err := fs.Symlink("d03/link", target, a); err != nil {
			tb.Fatal(err)
		}
		f.want["d03/link"] = indexBuildExpected{typ: volimg.TypeSymlink, attrs: a, target: target}
		for i := 64; i < files; i++ {
			dir := fmt.Sprintf("bulk%03d", (i-64)/512)
			if (i-64)%512 == 0 {
				a := indexBuildAttrs(0o750, 3000+i)
				if _, err := fs.Mkdir(dir, a); err != nil {
					tb.Fatal(err)
				}
				f.want[dir] = indexBuildExpected{typ: volimg.TypeDir, attrs: a}
			}
			path := fmt.Sprintf("%s/f%06d", dir, i)
			n := []int{0, 37, 127, 511}[i%4]
			pattern := []byte(path + "\x00\xff")
			data := bytes.Repeat(pattern, (n+len(pattern)-1)/len(pattern))[:n]
			var runs []volimg.AllocRun
			if n > 0 {
				runs = []volimg.AllocRun{{NBlk: 1, Phase: volimg.NoPhase}}
			}
			f.create(tb, fs, writes, path, indexBuildAttrs(0o640, 4000+i), data, runs)
		}
		// Seed system entries too: assertions must not pin mke2fs defaults.
		f.want[""] = indexBuildExpected{typ: volimg.TypeDir, attrs: indexBuildAttrs(0o751, 2300)}
		f.want[volimg.LostFound] = indexBuildExpected{typ: volimg.TypeDir, attrs: indexBuildAttrs(0o700, 2301)}
		for path, want := range f.want {
			if want.typ == volimg.TypeDir {
				if _, err := fs.SetAttr(path, want.attrs, false, nil); err != nil {
					tb.Fatalf("seed directory metadata %q: %v", path, err)
				}
			}
		}
	})
	return f
}

func (f *indexBuildFixture) edit(tb testing.TB, fn func(*volimg.Volfs, *indexBuildWrites)) []vold.Extent {
	tb.Helper()
	writes := &indexBuildWrites{imgFile: imgFile{f.image}}
	fs, err := volimg.StartVolfs(f.ctx, volimg.VolfsOptions{Helper: f.helper, RW: true}, writes)
	if err != nil {
		tb.Fatal(err)
	}
	closed := false
	defer func() {
		if !closed {
			fs.Kill()
		}
	}()
	fn(fs, writes)
	err = fs.Close()
	closed = true
	if err != nil {
		tb.Fatalf("close fixture helper: %v", err)
	}
	if err := f.image.Sync(); err != nil {
		tb.Fatal(err)
	}
	return writes.dirty()
}

func (f *indexBuildFixture) create(tb testing.TB, fs *volimg.Volfs, writes *indexBuildWrites, path string, attrs volimg.Attrs, data []byte, runs []volimg.AllocRun) *volimg.Entry {
	tb.Helper()
	e, err := fs.Create(path, attrs, uint64(len(data)), runs)
	if err != nil {
		tb.Fatalf("create %s: %v", path, err)
	}
	f.writeData(tb, writes, e, data)
	f.want[path] = indexBuildExpected{typ: volimg.TypeFile, attrs: attrs, data: data, runs: runs}
	return e
}

func (f *indexBuildFixture) writeData(tb testing.TB, writes *indexBuildWrites, e *volimg.Entry, data []byte) {
	tb.Helper()
	for _, x := range e.Extents {
		// Allocated bytes are uninitialised, including the last block's
		// padding. Always initialise the entire physical allocation.
		buf := make([]byte, x.Len)
		if x.FileOff < uint64(len(data)) {
			copy(buf, data[x.FileOff:])
		}
		if n, err := writes.WriteAt(buf, int64(x.ImageOff)); err != nil || n != len(buf) {
			tb.Fatalf("write %s at %d: %d/%d: %v", e.Path, x.ImageOff, n, len(buf), err)
		}
	}
}

func (f *indexBuildFixture) request(commit string, base vold.CommitRef, dirty []vold.Extent) vold.IndexReq {
	return vold.IndexReq{Org: indexFixtureOrg, VolumeID: indexFixtureVolume, CommitID: commit, Base: base,
		Image: indexBuildImageView{file: f.image, size: f.size}, Dirty: dirty, Helper: f.helper}
}

func (f *indexBuildFixture) check(tb testing.TB, result vold.IndexResult, commit string, versions map[string][16]byte) {
	tb.Helper()
	if !result.RootStored || len(result.Pages) != 0 {
		tb.Fatal("index root/pages were not published through the upload path")
	}
	raw, err := f.store.GetFile(f.ctx, volimg.CommitDir(indexFixtureOrg, indexFixtureVolume, commit)+"/index.bin")
	if err != nil {
		tb.Fatalf("published root: %v", err)
	}
	if !bytes.Equal(raw, result.Root) {
		tb.Fatal("published root differs from Build result")
	}
	root, err := volimg.DecodeRoot(raw)
	if err != nil {
		tb.Fatal(err)
	}
	// Fetch and decode every published page directly; global decoded caches
	// must not hide a missing upload, including an unchanged delta page.
	getPage := func(sha volimg.SHA) []byte {
		tb.Helper()
		raw, err := f.store.GetMeta(f.ctx, volimg.KindIdx, indexFixtureOrg, sha.String())
		if err != nil {
			tb.Fatalf("published page %s: %v", sha, err)
		}
		if volimg.Sum(raw) != sha {
			tb.Fatalf("published page %s has wrong hash", sha)
		}
		return raw
	}
	entries := make(map[string]volimg.Entry, len(f.want))
	previous := ""
	for _, p := range root.Pages {
		rows, err := volimg.DecodePage(getPage(p.Sha))
		if err != nil {
			tb.Fatal(err)
		}
		if len(rows) == 0 || uint32(len(rows)) != p.Entries || rows[0].Path != p.FirstKey {
			tb.Fatal("published index page does not match its root reference")
		}
		for _, e := range rows {
			if len(entries) > 0 && e.Path <= previous {
				tb.Fatalf("index paths not strictly ordered: %q after %q", e.Path, previous)
			}
			previous = e.Path
			entries[e.Path] = e
		}
	}
	if root.EntryCount != uint64(len(f.want)) || len(entries) != len(f.want) {
		tb.Fatalf("complete tree: root=%d decoded=%d want=%d", root.EntryCount, len(entries), len(f.want))
	}
	for path, e := range entries {
		want, ok := f.want[path]
		if !ok {
			tb.Fatalf("unexpected published path %q", path)
		}
		if e.Type != want.typ || e.Mode&0o7777 != want.attrs.Mode || e.UID != want.attrs.UID || e.GID != want.attrs.GID || e.MtimeNs != want.attrs.MtimeNs || e.CtimeNs != want.attrs.CtimeNs {
			tb.Fatalf("metadata %q: type=%d mode=%o uid=%d gid=%d mtime=%d ctime=%d; want type=%d attrs=%+v", path, e.Type, e.Mode, e.UID, e.GID, e.MtimeNs, e.CtimeNs, want.typ, want.attrs)
		}
		vid := volimg.VidOf(commit)
		if override, ok := versions[path]; ok {
			vid = override
		}
		if e.Vid != vid {
			tb.Fatalf("ownership %q: %x, want %x", path, e.Vid, vid)
		}
		if e.Ino == 0 || e.Nlink == 0 {
			tb.Fatalf("invalid published inode %q: ino=%d nlink=%d", path, e.Ino, e.Nlink)
		}
		switch want.typ {
		case volimg.TypeFile:
			if e.Size != uint64(len(want.data)) {
				tb.Fatalf("size %q: %d want %d", path, e.Size, len(want.data))
			}
			allocated := make([]bool, (len(want.data)+volimg.FSBlockSize-1)/volimg.FSBlockSize)
			for _, x := range e.Extents {
				if x.Len == 0 || x.FileOff%volimg.FSBlockSize != 0 || x.ImageOff%volimg.FSBlockSize != 0 || x.Len%volimg.FSBlockSize != 0 || x.FileOff+x.Len > uint64(len(allocated)*volimg.FSBlockSize) || x.ImageOff+x.Len > uint64(f.size) {
					tb.Fatalf("invalid file extent %q: %+v", path, x)
				}
				for b := x.FileOff / volimg.FSBlockSize; b < (x.FileOff+x.Len)/volimg.FSBlockSize; b++ {
					if allocated[b] {
						tb.Fatalf("overlapping file extent %q", path)
					}
					allocated[b] = true
				}
			}
			for b, got := range allocated {
				wantBlock := false
				for _, r := range want.runs {
					if uint64(b) >= r.LBlk && uint64(b) < r.LBlk+r.NBlk {
						wantBlock = true
					}
				}
				if got != wantBlock {
					tb.Fatalf("sparse allocation %q block %d: %v want %v", path, b, got, wantBlock)
				}
			}
			got := make([]byte, len(want.data))
			src := volimg.ImageFile{Img: f.image, Entry: &e}
			if n, err := src.ReadAt(got, 0); err != nil || n != len(got) {
				tb.Fatalf("consumer read %q: %d/%d: %v", path, n, len(got), err)
			}
			if !bytes.Equal(got, want.data) {
				tb.Fatalf("consumer bytes differ for %q (including sparse holes)", path)
			}
		case volimg.TypeSymlink:
			if e.Target != want.target || e.Size != uint64(len(want.target)) {
				tb.Fatalf("symlink %q: target=%q size=%d want=%q", path, e.Target, e.Size, want.target)
			}
		}
	}
	seenInodes := make(map[string]bool, len(entries))
	var lastIno uint64
	lastPath := ""
	for _, p := range root.InoPages {
		rows, err := volimg.DecodeInoPage(getPage(p.Sha))
		if err != nil {
			tb.Fatal(err)
		}
		if len(rows) == 0 || rows[0].Ino != p.FirstIno {
			tb.Fatal("published inode page does not match its root reference")
		}
		for _, r := range rows {
			e, ok := entries[r.Path]
			if !ok || seenInodes[r.Path] || r.Ino != e.Ino || r.Igen != e.Igen {
				tb.Fatalf("inode row does not match published entry: %+v", r)
			}
			if len(seenInodes) > 0 && (r.Ino < lastIno || r.Ino == lastIno && r.Path <= lastPath) {
				tb.Fatal("published inode rows not strictly ordered")
			}
			lastIno, lastPath = r.Ino, r.Path
			seenInodes[r.Path] = true
		}
	}
	if len(seenInodes) != len(entries) {
		tb.Fatalf("incomplete published inode map: %d want %d", len(seenInodes), len(entries))
	}
	if result.FileCount != int64(len(f.want)-2) {
		tb.Fatalf("consumer file count: %d want %d", result.FileCount, len(f.want)-2)
	}
}

func (f *indexBuildFixture) mutate(tb testing.TB) []vold.Extent {
	tb.Helper()
	return f.edit(tb, func(fs *volimg.Volfs, writes *indexBuildWrites) {
		const changed = "d00/f000"
		e, err := fs.Stat(changed)
		if err != nil {
			tb.Fatal(err)
		}
		want := f.want[changed]
		want.data = bytes.Repeat([]byte("changed\x00\xff"), 17)
		want.attrs = indexBuildAttrs(0o604, 2400)
		want.attrs.UID, want.attrs.GID = 90_003, 100_004
		// Keep the allocation, inode and size, but change the actual bytes.
		want.data = want.data[:len(f.want[changed].data)]
		f.writeData(tb, writes, e, want.data)
		if _, err := fs.SetAttr(changed, want.attrs, false, nil); err != nil {
			tb.Fatal(err)
		}
		f.want[changed] = want
		const metadata = "d00/f001"
		want = f.want[metadata]
		want.attrs = indexBuildAttrs(0o600, 2401)
		if _, err := fs.SetAttr(metadata, want.attrs, false, nil); err != nil {
			tb.Fatal(err)
		}
		f.want[metadata] = want
		if err := fs.Remove("d01/f002", false); err != nil {
			tb.Fatal(err)
		}
		delete(f.want, "d01/f002")
		f.create(tb, fs, writes, "d00/new", indexBuildAttrs(0o640, 2402), []byte("new file with real bytes\x00\xff\n"), []volimg.AllocRun{{NBlk: 1, Phase: volimg.NoPhase}})
		// Mirror guest directory metadata updates explicitly, rather than
		// relying on incidental helper timestamps when dirents change.
		for n, path := range []string{"d00", "d01"} {
			want := f.want[path]
			want.attrs = indexBuildAttrs(0o750, 2410+n)
			if _, err := fs.SetAttr(path, want.attrs, false, nil); err != nil {
				tb.Fatal(err)
			}
			f.want[path] = want
		}
	})
}

// Exercise the consumer-visible publication, not only FullIndex/BuildDelta:
// partial dirty input with no base -> actual image mutation/delta -> rebuild.
func TestVolumeIndexPreservesFullAndDeltaContent(t *testing.T) {
	f := newIndexBuildFixture(t)
	const first = "vc_01M3WFYCJCNZN6Z7P83HT1FEPW"
	const delta = "vc_01M3WG3BS070W35862W6HM9S96"
	const rebuild = "vc_01M3WG3BS070W35862W6HM9S97"
	result, err := f.indexer.Build(f.ctx, f.request(first, vold.CommitRef{}, f.partial))
	if err != nil {
		t.Fatal(err)
	}
	f.check(t, result, first, nil)
	base := vold.CommitRef{CommitID: first, IndexSha: volimg.Sum(result.Root).String(), SizeBytes: f.size}
	versions := make(map[string][16]byte, len(f.want))
	for path := range f.want {
		versions[path] = volimg.VidOf(first)
	}
	dirty := f.mutate(t)
	if len(dirty) == 0 {
		t.Fatal("real mutation recorded no image writes")
	}
	for _, path := range []string{"d00/f000", "d00/f001", "d00/new", "d00", "d01", "d01/f002"} {
		delete(versions, path)
	}
	// A root can survive while a lazily loaded page has been collected.
	// Such a base must select the no-base rebuild, not retry indefinitely.
	for _, kind := range []string{"path", "inode"} {
		t.Run("missing-base-"+kind+"-page", func(t *testing.T) {
			root, err := volimg.DecodeRoot(result.Root)
			if err != nil {
				t.Fatal(err)
			}
			missing := volimg.Sum([]byte("collected-base-" + kind))
			if kind == "path" {
				root.Pages[0].Sha = missing
			} else {
				root.InoPages[0].Sha = missing
			}
			raw := root.Encode()
			const stale = "vc_01M3WG3BS070W35862W6HM9S99"
			if err := f.store.PutFile(f.ctx, volimg.CommitDir(indexFixtureOrg, indexFixtureVolume, stale)+"/index.bin", raw); err != nil {
				t.Fatal(err)
			}
			broken := vold.CommitRef{CommitID: stale, IndexSha: volimg.Sum(raw).String(), SizeBytes: f.size}
			got, err := f.indexer.Build(f.ctx, f.request(delta, broken, dirty))
			if !errors.Is(err, vold.ErrBaseUnusable) || !errors.Is(err, volimg.ErrNotFound) {
				t.Fatalf("missing %s page: got %v, want retryable unusable base", kind, err)
			}
			if got.RootStored {
				t.Fatal("published an incomplete index")
			}
			if _, err := f.store.GetFile(f.ctx, volimg.CommitDir(indexFixtureOrg, indexFixtureVolume, delta)+"/index.bin"); !errors.Is(err, volimg.ErrNotFound) {
				t.Fatalf("failed build published a root: %v", err)
			}
			fresh, err := f.indexer.Build(f.ctx, f.request(rebuild, vold.CommitRef{}, dirty))
			if err != nil {
				t.Fatal(err)
			}
			f.check(t, fresh, rebuild, nil)
		})
	}
	result, err = f.indexer.Build(f.ctx, f.request(delta, base, dirty))
	if err != nil {
		t.Fatal(err)
	}
	f.check(t, result, delta, versions)
	if result.DeletedPaths != 1 {
		t.Fatalf("delta deletion count: %d want 1", result.DeletedPaths)
	}
	result, err = f.indexer.Build(f.ctx, f.request(rebuild, vold.CommitRef{}, nil))
	if err != nil {
		t.Fatal(err)
	}
	f.check(t, result, rebuild, nil)
}

// Time the production outer Build, including dirty processing, helper lifecycle,
// traversal, statistics and actual page/root publication. Validation is untimed.
func BenchmarkVolumeIndexBuild(b *testing.B) {
	for _, name := range []string{"full-no-dirty", "full-dense-dirty"} {
		b.Run(name, func(b *testing.B) {
			b.StopTimer()
			f := newIndexBuildFixture(b)
			var dirty []vold.Extent
			if name == "full-dense-dirty" {
				dirty = []vold.Extent{{Off: 0, Len: f.size}}
			}
			const commit = "vc_01M3WG3BS070W35862W6HM9S98"
			req := f.request(commit, vold.CommitRef{}, dirty)
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				b.StartTimer()
				result, err := f.indexer.Build(f.ctx, req)
				b.StopTimer()
				if err != nil {
					b.Fatal(err)
				}
				f.check(b, result, commit, nil)
			}
		})
	}
}
