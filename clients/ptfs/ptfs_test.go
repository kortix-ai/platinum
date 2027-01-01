package main

import (
	"bytes"
	"errors"
	"io"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

var live = Options{Live: true, Writable: true, FlushOnRelease: true}

func readAll(t *testing.T, v *Volume, p string) string {
	t.Helper()
	n := v.tree.Lookup(p)
	if n == nil {
		t.Fatalf("%s: not in the tree", p)
	}
	a := v.tree.Attr(n)
	b := make([]byte, a.Size+10)
	k, err := v.ReadAt(n, b, 0)
	if err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	return string(b[:k])
}

func write(t *testing.T, v *Volume, p, body string) {
	t.Helper()
	dir := v.tree.Lookup(parentOf(p))
	_, h, err := v.Create(dir, baseOf(p), 0o644, false)
	if err != nil {
		t.Fatalf("create %s: %v", p, err)
	}
	if _, err := h.WriteAt([]byte(body), 0); err != nil {
		t.Fatal(err)
	}
	if err := h.Flush(); err != nil {
		t.Fatalf("flush %s: %v", p, err)
	}
	if err := h.Release(); err != nil {
		t.Fatal(err)
	}
}

func parentOf(p string) string { i := strings.LastIndex(p, "/"); return "/" + strings.Trim(p[:i], "/") }
func baseOf(p string) string   { return p[strings.LastIndex(p, "/")+1:] }

// ---- read-only, pinned (block volumes, --at) --------------------------------

func blockFake() *fakeVol {
	f := newFakeVol("block")
	big := bytes.Repeat([]byte("0123456789abcdef"), (10<<20)/16+3) // > 2 blocks, not aligned
	f.edit(func(st map[string]*fent) error {
		f.mkdirs(st, "/a/b")
		st["/a/b/x.txt"] = &fent{typ: "file", data: []byte("hello"), mode: 0o644}
		st["/a/run.sh"] = &fent{typ: "file", data: []byte("#!/bin/sh\n"), mode: 0o755}
		st["/big.bin"] = &fent{typ: "file", data: big, mode: 0o644}
		st["/empty"] = &fent{typ: "file", mode: 0o644}
		st["/a/cur"] = &fent{typ: "symlink", target: "b/x.txt"}
		return nil
	})
	f.pageMax = 2
	return f
}

func TestPinnedTreeFromPagedListing(t *testing.T) {
	f := blockFake()
	v, _ := mountFake(t, f, Options{})
	files, _ := v.tree.Stats()
	if v.tree.Commit != f.head() || files != 5 {
		t.Fatalf("commit %s files %d", v.tree.Commit, files)
	}
	if a := v.tree.Attr(v.tree.Lookup("/a/run.sh")); a.Mode != 0o755 {
		t.Fatalf("run.sh = %+v", a)
	}
	var names []string
	for _, c := range v.tree.Children(v.tree.Root) {
		names = append(names, c.Name)
	}
	if strings.Join(names, ",") != "a,big.bin,empty" {
		t.Fatalf("root children %v", names)
	}
	if s, err := v.Readlink(v.tree.Lookup("/a/cur")); err != nil || s != "b/x.txt" {
		t.Fatalf("readlink %q %v", s, err)
	}
}

func TestPinnedReadsAreCorrectAndCached(t *testing.T) {
	f := blockFake()
	v, _ := mountFake(t, f, Options{})
	if got := readAll(t, v, "/a/b/x.txt"); got != "hello" {
		t.Fatalf("read %q", got)
	}
	buf := make([]byte, 64)
	k, _ := v.ReadAt(v.tree.Lookup("/a/b/x.txt"), buf, 2)
	if string(buf[:k]) != "llo" {
		t.Fatalf("offset read %q", buf[:k])
	}
	if f.reads.Load() != 1 {
		t.Fatalf("small file fetched %d times, want 1", f.reads.Load())
	}
	big := v.tree.Lookup("/big.bin")
	size := v.tree.Attr(big).Size
	got := make([]byte, size)
	for off := int64(0); off < size; {
		k, err := v.ReadAt(big, got[off:min(off+300_000, size)], off)
		if err != nil || k == 0 {
			t.Fatalf("big read at %d: %d %v", off, k, err)
		}
		off += int64(k)
	}
	want, _ := f.Get("/big.bin")
	if string(got) != want {
		t.Fatal("big file differs")
	}
	before := f.reads.Load()
	_, _ = v.ReadAt(big, got[:1000], 5<<20)
	if f.reads.Load() != before {
		t.Fatal("a cached block was fetched again")
	}
	if k, _ := v.ReadAt(v.tree.Lookup("/empty"), buf, 0); k != 0 {
		t.Fatal("empty file read bytes")
	}
}

func TestPinnedMountRefusesWrites(t *testing.T) {
	v, _ := mountFake(t, blockFake(), Options{})
	if _, _, err := v.Create(v.tree.Root, "new", 0o644, false); errnoOf(err) != syscall.EROFS {
		t.Fatalf("create: %v", err)
	}
	if _, err := v.Open(v.tree.Lookup("/a/run.sh"), true, false); errnoOf(err) != syscall.EROFS {
		t.Fatalf("open for write: %v", err)
	}
	if err := v.Unlink(v.tree.Lookup("/a"), "run.sh"); errnoOf(err) != syscall.EROFS {
		t.Fatalf("unlink: %v", err)
	}
}

func TestConcurrentReadsFetchOnce(t *testing.T) {
	f := blockFake()
	v, _ := mountFake(t, f, Options{})
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b := make([]byte, 8)
			if _, err := v.ReadAt(v.tree.Lookup("/a/run.sh"), b, 0); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if f.reads.Load() != 1 {
		t.Fatalf("fetched %d times", f.reads.Load())
	}
}

func TestRateLimitedAnswersAreRetried(t *testing.T) {
	f := blockFake()
	f.fail429.Store(2)
	v, _ := mountFake(t, f, Options{})
	if files, _ := v.tree.Stats(); files != 5 {
		t.Fatal("listing after 429s incomplete")
	}
}

// ---- read-write, live (shared volumes) -----------------------------------

func TestCreateWriteCloseUploadsOnce(t *testing.T) {
	f := newFakeVol("sharedfs")
	v, _ := mountFake(t, f, live)
	dir, err := v.Mkdir(v.tree.Root, "src", 0o755)
	if err != nil {
		t.Fatal(err)
	}
	_, h, err := v.Create(dir, "main.go", 0o644, true)
	if err != nil {
		t.Fatal(err)
	}
	for i, s := range []string{"package ", "main\n"} {
		off := int64(0)
		if i == 1 {
			off = 8
		}
		if _, err := h.WriteAt([]byte(s), off); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := f.Get("/src/main.go"); ok {
		t.Fatal("uploaded before close")
	}
	if got := readAll(t, v, "/src/main.go"); got != "package main\n" {
		t.Fatalf("read before close %q", got)
	}
	if err := h.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := h.Release(); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.Get("/src/main.go"); got != "package main\n" {
		t.Fatalf("volume has %q", got)
	}
	if f.puts.Load() != 1 {
		t.Fatalf("%d uploads, want 1", f.puts.Load())
	}
	// the written bytes are the cache of the new version: no fetch
	reads := f.reads.Load()
	if got := readAll(t, v, "/src/main.go"); got != "package main\n" || f.reads.Load() != reads {
		t.Fatalf("read after close %q, %d fetches", got, f.reads.Load()-reads)
	}
	// O_EXCL on an existing name
	if _, _, err := v.Create(dir, "main.go", 0o644, true); errnoOf(err) != syscall.EEXIST {
		t.Fatalf("exclusive create of an existing file: %v", err)
	}
}

func TestPartialOverwriteKeepsTheRest(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/doc.txt", "hello brave world")
	v, _ := mountFake(t, f, live)
	h, err := v.Open(v.tree.Lookup("/doc.txt"), true, false)
	if err != nil {
		t.Fatal(err)
	}
	h.WriteAt([]byte("BRAVE"), 6)
	h.WriteAt([]byte("!!"), 17) // append
	h.Flush()
	h.Release()
	if got, _ := f.Get("/doc.txt"); got != "hello BRAVE world!!" {
		t.Fatalf("volume has %q", got)
	}
	// truncate(2) without an open file
	sz := int64(5)
	if err := v.SetAttr(v.tree.Lookup("/doc.txt"), nil, &sz, nil); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.Get("/doc.txt"); got != "hello" {
		t.Fatalf("after truncate %q", got)
	}
	// open(O_TRUNC)
	h, _ = v.Open(v.tree.Lookup("/doc.txt"), true, true)
	h.WriteAt([]byte("new"), 0)
	h.Flush()
	h.Release()
	if got, _ := f.Get("/doc.txt"); got != "new" {
		t.Fatalf("after O_TRUNC %q", got)
	}
}

func TestOtherWritersChangesAppearOnRefresh(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/a.txt", "one")
	f.Set("/gone.txt", "bye")
	v, _ := mountFake(t, f, live)
	var seen []Change
	v.onChange = func(c []Change) { seen = append(seen, c...) }
	if readAll(t, v, "/a.txt") != "one" {
		t.Fatal("first read")
	}
	ino := v.tree.Lookup("/a.txt").Ino
	f.Set("/a.txt", "two!")
	f.Set("/dir/new.txt", "fresh")
	f.Del("/gone.txt")
	if err := v.Refresh(); err != nil {
		t.Fatal(err)
	}
	if got := readAll(t, v, "/a.txt"); got != "two!" {
		t.Fatalf("after refresh %q", got)
	}
	if v.tree.Lookup("/a.txt").Ino != ino {
		t.Fatal("a changed file got a new inode")
	}
	if readAll(t, v, "/dir/new.txt") != "fresh" || v.tree.Lookup("/gone.txt") != nil {
		t.Fatal("new or removed file not seen")
	}
	var content, removed int
	for _, c := range seen {
		if c.Content {
			content++
		}
		if c.Removed {
			removed++
		}
	}
	if content != 1 || removed != 1 {
		t.Fatalf("changes reported: %d content, %d removed", content, removed)
	}
	// an unchanged head costs one stat, no listing
	lists := f.lists.Load()
	v.Refresh()
	if f.lists.Load() != lists {
		t.Fatal("listed again with the head unchanged")
	}
}

func TestOlderListingDoesNotUndoLocalChanges(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/keep.txt", "k")
	f.Set("/old.txt", "o")
	v, a := mountFake(t, f, live)
	stale, entries, _ := a.List(t.Context(), "") // taken before the changes below
	// a file still being written, a removal and a rename done here
	_, h, _ := v.Create(v.tree.Root, "pending.txt", 0o644, false)
	h.WriteAt([]byte("p"), 0)
	if err := v.Unlink(v.tree.Root, "old.txt"); err != nil {
		t.Fatal(err)
	}
	if err := v.Rename(v.tree.Root, "keep.txt", v.tree.Root, "kept.txt", false); err != nil {
		t.Fatal(err)
	}
	v.tree.Apply(stale, entries)
	if v.tree.Lookup("/pending.txt") == nil {
		t.Fatal("a pending file was dropped by an older listing")
	}
	if v.tree.Lookup("/old.txt") != nil || v.tree.Lookup("/keep.txt") != nil {
		t.Fatal("an older listing brought back a removed or renamed file")
	}
	if v.tree.Lookup("/kept.txt") == nil {
		t.Fatal("the renamed file is gone")
	}
	h.Flush()
	h.Release()
	v.Refresh()
	for p, want := range map[string]string{"/pending.txt": "p", "/kept.txt": "k"} {
		if got := readAll(t, v, p); got != want {
			t.Fatalf("%s = %q", p, got)
		}
	}
}

func TestNamespaceOperations(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/d/f.txt", "x")
	v, _ := mountFake(t, f, live)
	d := v.tree.Lookup("/d")
	if err := v.Rmdir(v.tree.Root, "d"); errnoOf(err) != syscall.ENOTEMPTY {
		t.Fatalf("rmdir of a full folder: %v", err)
	}
	if err := v.Unlink(d, "nope"); errnoOf(err) != syscall.ENOENT {
		t.Fatalf("unlink of nothing: %v", err)
	}
	if _, err := v.Symlink(d, "link", "f.txt"); err != nil {
		t.Fatal(err)
	}
	if s, _ := v.Readlink(v.tree.Lookup("/d/link")); s != "f.txt" {
		t.Fatalf("link %q", s)
	}
	m := uint32(0o755)
	mt := time.UnixMilli(1_700_000_000_000)
	if err := v.SetAttr(v.tree.Lookup("/d/f.txt"), &m, nil, &mt); err != nil {
		t.Fatal(err)
	}
	if f.Mode("/d/f.txt") != 0o755 {
		t.Fatalf("mode on the volume %o", f.Mode("/d/f.txt"))
	}
	if err := v.Rename(v.tree.Root, "d", v.tree.Root, "e", false); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.Get("/e/f.txt"); got != "x" || v.tree.Lookup("/e/f.txt") == nil {
		t.Fatal("folder rename")
	}
	// rename over a non-empty folder refuses; over a file replaces it
	f.Set("/full/x", "x")
	v.Refresh()
	if err := v.Rename(v.tree.Root, "e", v.tree.Root, "full", false); errnoOf(err) != syscall.ENOTEMPTY {
		t.Fatalf("rename over a full folder: %v", err)
	}
	write(t, v, "/e/g.txt", "g")
	if err := v.Rename(v.tree.Lookup("/e"), "g.txt", v.tree.Lookup("/e"), "f.txt", false); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.Get("/e/f.txt"); got != "g" {
		t.Fatalf("rename over a file: %q", got)
	}
	if err := v.Unlink(v.tree.Lookup("/e"), "f.txt"); err != nil {
		t.Fatal(err)
	}
	if err := v.Unlink(v.tree.Lookup("/e"), "link"); err != nil {
		t.Fatal(err)
	}
	if err := v.Rmdir(v.tree.Root, "e"); err != nil {
		t.Fatal(err)
	}
	if _, ok := f.Get("/e"); ok {
		t.Fatal("folder still on the volume")
	}
}

func TestEditorSaveIsOneUploadAndOneMove(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/notes.md", "v1")
	v, _ := mountFake(t, f, live)
	write(t, v, "/.notes.md.swp", "v2")
	if err := v.Rename(v.tree.Root, ".notes.md.swp", v.tree.Root, "notes.md", false); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.Get("/notes.md"); got != "v2" {
		t.Fatalf("after save %q", got)
	}
	calls := strings.Join(f.Calls(), ",")
	if calls != "PUT /files/content,POST /files/move" {
		t.Fatalf("calls %s", calls)
	}
}

func TestUnlinkOfUnsavedFileCallsNothing(t *testing.T) {
	f := newFakeVol("sharedfs")
	v, _ := mountFake(t, f, Options{Live: true, Writable: true})
	_, h, _ := v.Create(v.tree.Root, "tmp", 0o644, false)
	h.WriteAt([]byte("scratch"), 0)
	if err := v.Unlink(v.tree.Root, "tmp"); err != nil {
		t.Fatal(err)
	}
	h.Release()
	v.FlushAll()
	if len(f.Calls()) != 0 {
		t.Fatalf("calls %v", f.Calls())
	}
}

func TestNFSWritesUploadWhenIdle(t *testing.T) {
	f := newFakeVol("sharedfs")
	v, _ := mountFake(t, f, Options{Live: true, Writable: true, Idle: 30 * time.Millisecond})
	// go-nfs opens and closes the file around every WRITE call
	_, h, _ := v.Create(v.tree.Root, "log", 0o644, false)
	h.Release()
	n := v.tree.Lookup("/log")
	for i := 0; i < 5; i++ {
		h, err := v.Open(n, true, false)
		if err != nil {
			t.Fatal(err)
		}
		h.WriteAt([]byte("line\n"), int64(i*5))
		h.Release()
	}
	v.flushIdle(false)
	if f.puts.Load() != 0 {
		t.Fatal("uploaded before the file was idle")
	}
	time.Sleep(40 * time.Millisecond)
	v.flushIdle(false)
	if got, _ := f.Get("/log"); got != strings.Repeat("line\n", 5) || f.puts.Load() != 1 {
		t.Fatalf("volume has %q after %d uploads", got, f.puts.Load())
	}
	if v.Pending() != 0 {
		t.Fatal("still pending")
	}
}

func TestReadOnlyKeyAndErrors(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.roKey = true
	_, a := mountFake(t, f, live)
	ok, err := a.CanWrite(t.Context())
	if err != nil || ok {
		t.Fatalf("a read-only key can write? %v %v", ok, err)
	}
	f.roKey = false
	if ok, err := a.CanWrite(t.Context()); err != nil || !ok {
		t.Fatalf("a full key cannot write? %v %v", ok, err)
	}
	if len(f.Calls()) != 0 {
		t.Fatal("the write check wrote")
	}
}

func TestQuotaRefusalIsENOSPCAndTheBytesAreKept(t *testing.T) {
	f := newFakeVol("sharedfs")
	v, _ := mountFake(t, f, live)
	_, h, _ := v.Create(v.tree.Root, "big", 0o644, false)
	h.WriteAt([]byte("data"), 0)
	srvFull := &fullVol{f}
	v.api.base = startServer(t, srvFull)
	if err := h.Flush(); errnoOf(err) != syscall.ENOSPC {
		t.Fatalf("flush on a full volume: %v", err)
	}
	if v.Pending() != 1 {
		t.Fatal("the unsaved file is not pending")
	}
	v.api.base = startServer(t, f)
	n := v.tree.Lookup("/big")
	n.wmu.Lock()
	n.wb.retryAt = time.Time{}
	n.wmu.Unlock()
	h.Release()
	if got, _ := f.Get("/big"); got != "data" {
		t.Fatalf("after room again %q", got)
	}
}

func TestReadPointGoneFallsBackToHead(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/a", "same")
	v, _ := mountFake(t, f, live)
	at := v.tree.Attr(v.tree.Lookup("/a")).At
	f.Set("/b", "other") // the head moves; /a keeps its version
	f.mu.Lock()
	delete(f.states, at)
	f.gone[at] = true
	f.mu.Unlock()
	if got := readAll(t, v, "/a"); got != "same" {
		t.Fatalf("read %q", got)
	}
	// a version the head no longer has is ESTALE
	f.Set("/c", "x")
	f.mu.Lock()
	for _, s := range f.stamps[:len(f.stamps)-1] {
		delete(f.states, s)
		f.gone[s] = true
	}
	f.mu.Unlock()
	f.Set("/a", "changed")
	n := v.tree.Lookup("/a")
	a := v.tree.Attr(n)
	if _, err := v.readClean(Attr{Path: a.Path, Type: "file", Size: 9, Version: "v-old", At: at}, make([]byte, 4), 0); errnoOf(err) != syscall.ESTALE {
		t.Fatalf("read of a collected version: %v", err)
	}
}

func TestErrnoMapping(t *testing.T) {
	for code, want := range map[string]syscall.Errno{
		"path_not_found": syscall.ENOENT, "path_exists": syscall.EEXIST, "not_empty": syscall.ENOTEMPTY,
		"not_a_directory": syscall.ENOTDIR, "is_a_directory": syscall.EISDIR, "quota_exceeded": syscall.ENOSPC,
		"insufficient_scope": syscall.EROFS, "block_unsupported": syscall.ENOTSUP, "read_point_gone": syscall.ESTALE,
		"not_found": syscall.ENOTSUP, // a route this API does not have yet
	} {
		if got := errnoOf(&APIError{Status: 400, Code: code}); got != want {
			t.Errorf("%s -> %v, want %v", code, got, want)
		}
	}
	if errnoOf(&APIError{Status: 500}) != syscall.EIO || errnoOf(errors.New("x")) != syscall.EIO || errnoOf(io.EOF) != syscall.EIO {
		t.Error("unknown errors are EIO")
	}
}

func TestMacMetadataStaysLocal(t *testing.T) {
	f := newFakeVol("sharedfs")
	o := live
	o.LocalOnly = func(name string) bool { return strings.HasPrefix(name, "._") }
	v, _ := mountFake(t, f, o)
	write(t, v, "/._doc", "xattrs")
	write(t, v, "/doc", "content")
	if got := readAll(t, v, "/._doc"); got != "xattrs" {
		t.Fatalf("local file reads %q", got)
	}
	f.Set("/other", "o") // the head moves: a new listing without ._doc
	v.Refresh()
	if v.tree.Lookup("/._doc") == nil {
		t.Fatal("a refresh dropped the local-only file")
	}
	if err := v.Rename(v.tree.Root, "._doc", v.tree.Root, "._doc2", false); err != nil {
		t.Fatal(err)
	}
	if err := v.Unlink(v.tree.Root, "._doc2"); err != nil {
		t.Fatal(err)
	}
	if calls := strings.Join(f.Calls(), ","); calls != "PUT /files/content" {
		t.Fatalf("calls %s", calls)
	}
}

func TestFolderMtimeMovesWhenItsEntriesChange(t *testing.T) {
	f := newFakeVol("sharedfs")
	v, _ := mountFake(t, f, live)
	before := v.tree.Attr(v.tree.Root).Mtime
	f.Set("/new", "n")
	v.Refresh()
	if !v.tree.Attr(v.tree.Root).Mtime.After(before) {
		t.Fatal("the root's mtime did not move when a file appeared (an NFS client would keep its old listing)")
	}
}

func TestLargeFileGoesUpInPartsWithItsMode(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.s3 = true
	v, _ := mountFake(t, f, live)
	big := bytes.Repeat([]byte("abcdefghij"), (multipartMin+3*partSize/2)/10) // 2.5 parts past the threshold
	_, h, _ := v.Create(v.tree.Root, "big file.bin", 0o755, false)
	h.WriteAt(big, 0)
	if err := h.Flush(); err != nil {
		t.Fatal(err)
	}
	h.Release()
	if got, _ := f.Get("/big file.bin"); got != string(big) {
		t.Fatalf("volume has %d bytes, want %d", len(got), len(big))
	}
	if want := int64((len(big) + partSize - 1) / partSize); f.partPuts.Load() != want || f.puts.Load() != 0 {
		t.Fatalf("%d parts and %d whole PUTs, want %d parts", f.partPuts.Load(), f.puts.Load(), want)
	}
	if f.Mode("/big file.bin") != 0o755 {
		t.Fatalf("mode %o", f.Mode("/big file.bin"))
	}
	a := v.tree.Attr(v.tree.Lookup("/big file.bin"))
	if a.Version == "" || a.At == "" {
		t.Fatalf("after upload: %+v", a)
	}
}

func TestLargeFileWithoutTheS3APIIsOnePut(t *testing.T) {
	f := newFakeVol("sharedfs") // no S3 API: the credential call is a 404
	v, _ := mountFake(t, f, live)
	big := bytes.Repeat([]byte("x"), multipartMin+1)
	write(t, v, "/big", string(big))
	write(t, v, "/big2", string(big))
	if got, _ := f.Get("/big"); len(got) != len(big) || f.puts.Load() != 2 {
		t.Fatalf("%d bytes, %d PUTs", len(got), f.puts.Load())
	}
}

func TestSigV4Encoding(t *testing.T) {
	if got := objectPath("/v1/s3", "my-vol", "/a b/c+d(1)~.txt"); got != "/v1/s3/my-vol/a%20b/c%2Bd%281%29~.txt" {
		t.Fatalf("path %s", got)
	}
	if got := canonicalQuery(url.Values{"uploadId": {"x/y"}, "partNumber": {"2"}, "uploads": {""}}); got != "partNumber=2&uploadId=x%2Fy&uploads=" {
		t.Fatalf("query %s", got)
	}
}

func TestFolderRenameSurvivesAnOlderListing(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/d/a.txt", "a")
	v, a := mountFake(t, f, live)
	stale, entries, _ := a.List(t.Context(), "") // before the rename
	if err := v.Rename(v.tree.Root, "d", v.tree.Root, "e", false); err != nil {
		t.Fatal(err)
	}
	v.tree.Apply(stale, entries)
	if v.tree.Lookup("/e/a.txt") == nil {
		t.Fatal("an older listing dropped a renamed folder's file")
	}
	if got := readAll(t, v, "/e/a.txt"); got != "a" {
		t.Fatalf("read %q", got)
	}
}

func TestFailedUnlinkKeepsPendingWrites(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/a.txt", "old")
	v, _ := mountFake(t, f, Options{Live: true, Writable: true}) // NFS-style: uploads when idle
	h, _ := v.Open(v.tree.Lookup("/a.txt"), true, true)
	h.WriteAt([]byte("new"), 0)
	h.Release()
	f.roKey = true // the remove is refused
	if err := v.Unlink(v.tree.Root, "a.txt"); err == nil {
		t.Fatal("unlink succeeded with the remove refused")
	}
	f.roKey = false
	if v.FlushAll() != 0 {
		t.Fatal("flush failed")
	}
	if got, _ := f.Get("/a.txt"); got != "new" {
		t.Fatalf("the write was dropped: volume has %q", got)
	}
}

// A second mount must neither replay a live writer nor overwrite a remote
// edit when it eventually takes over the abandoned write.
func TestRecoveryAfterWriterExit(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/doc", "old")
	v, _ := mountFake(t, f, live)
	n := v.tree.Lookup("/doc")
	h, err := v.Open(n, true, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.WriteAt([]byte("pending"), 0); err != nil {
		t.Fatal(err)
	}
	other, _ := mountFake(t, f, live)
	other.stageDir = v.stageDir
	if err = other.recoverWrites(); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.Get("/doc"); got != "old" {
		t.Fatalf("replayed active writer: %q", got)
	}
	f.Set("/doc", "remote")
	// Closing just the backing fd models process exit without Release.
	if err = n.wb.f.Close(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err = other.recoverWrites(); err != nil {
			t.Fatal(err)
		}
	}
	if got, _ := f.Get("/doc"); got != "remote" {
		t.Fatalf("overwrote competing save: %q", got)
	}
	children := other.tree.Children(other.tree.Root)
	if len(children) != 2 {
		t.Fatalf("expected one conflict copy, got %+v", children)
	}
	for _, a := range children {
		if a.Path != "/doc" && (!strings.HasPrefix(a.Path, "/doc.ptfs-conflict-") || readAll(t, other, a.Path) != "pending") {
			t.Fatalf("wrong conflict copy: %+v", a)
		}
	}
}

func TestNFSReplacementInvalidatesCachedPages(t *testing.T) {
	f := newFakeVol("sharedfs")
	f.Set("/doc", "old")
	v, _ := mountFake(t, f, live)
	stat := func() time.Time {
		i, err := (billyFS{v}).Stat("/doc")
		if err != nil {
			t.Fatal(err)
		}
		return i.ModTime()
	}
	before := stat()
	f.Set("/doc", "new")
	if err := v.Refresh(); err != nil {
		t.Fatal(err)
	}
	after := stat()
	if before.Equal(after) || before.UnixMilli() != after.UnixMilli() {
		t.Fatalf("mtime %v -> %v", before, after)
	}
	f.Set("/unrelated", "change")
	if err := v.Refresh(); err != nil {
		t.Fatal(err)
	}
	if !after.Equal(stat()) {
		t.Fatal("spurious mtime change")
	}
}
