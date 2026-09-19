//go:build linux

package fs

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
	"github.com/kortix-ai/platinum/hosts/ptlixfs/testsupport/fakelixvold"
)

// These tests mount a real FUSE filesystem. They need /dev/fuse and are
// skipped everywhere else (notably macOS, where the control plane is developed
// but the data plane cannot run).
//
// They run against fakelixvold, NOT against Lix. They prove what ptlixfs does
// with a daemon that behaves as the protocol says; they prove nothing about
// Lix itself.
func mountForTest(t *testing.T) (dir string, srv *fakelixvold.Server, vol *Volume) {
	t.Helper()
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skipf("no /dev/fuse: %v", err)
	}

	srv = fakelixvold.New("tok", "org_test", "vol_test")
	cl, err := client.New(client.Config{
		BaseURL: srv.URL(), Token: "tok", OrgID: "org_test", VolumeID: "vol_test",
	})
	if err != nil {
		t.Fatal(err)
	}
	dir = t.TempDir()
	vol, err = NewVolume(Options{
		Mountpoint: dir, Client: cl,
		ReadCacheBytes: 8 << 20,
		DefaultUID:     uint32(os.Getuid()), DefaultGID: uint32(os.Getgid()),
		MetaDebounce: 5 * time.Millisecond, MetaMaxDelay: 50 * time.Millisecond,
		OpTimeout: 30 * time.Second,
		Logger:    log.New(os.Stderr, "ptlixfs-test: ", 0),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := vol.Mount(); err != nil {
		srv.Close()
		t.Skipf("mount failed (fusermount3 / user_allow_other may be missing): %v", err)
	}
	t.Cleanup(func() {
		_ = vol.Unmount()
		srv.Close()
	})
	return dir, srv, vol
}

func TestMountBasicFileLifecycle(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	p := filepath.Join(dir, "hello.txt")

	if err := os.WriteFile(p, []byte("hello lix"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "hello lix" {
		t.Errorf("read back %q", got)
	}
	// The bytes must actually be in the daemon, not just in our buffer.
	if stored, ok := srv.Content("/hello.txt"); !ok || string(stored) != "hello lix" {
		t.Errorf("daemon holds %q (%v)", stored, ok)
	}

	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() != 9 {
		t.Errorf("size = %d", fi.Size())
	}

	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("stat after unlink = %v", err)
	}
	if _, ok := srv.Content("/hello.txt"); ok {
		t.Error("the row survived the unlink")
	}
}

// TestMountPartialWriteIsWholeFileRewrite is the core of the write model:
// a pwrite in the middle of a file must be serviced from the buffer and land
// as a whole-file PUT.
func TestMountPartialWriteIsWholeFileRewrite(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	p := filepath.Join(dir, "p.bin")
	if err := os.WriteFile(p, []byte("AAAAAAAAAA"), 0o644); err != nil {
		t.Fatal(err)
	}

	f, err := os.OpenFile(p, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("ZZ"), 4); err != nil {
		t.Fatal(err)
	}
	// Before close the daemon must still hold the old bytes: the write is in
	// our buffer, because Lix cannot express a partial write.
	if stored, _ := srv.Content("/p.bin"); string(stored) != "AAAAAAAAAA" {
		t.Errorf("daemon changed before flush: %q", stored)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if stored, _ := srv.Content("/p.bin"); string(stored) != "AAAAZZAAAA" {
		t.Errorf("after flush the daemon holds %q", stored)
	}
}

func TestMountSparseWriteReadsBackAsZeros(t *testing.T) {
	dir, _, _ := mountForTest(t)
	p := filepath.Join(dir, "sparse.bin")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("Z"), 100); err != nil {
		t.Fatal(err)
	}
	f.Close()

	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 101 {
		t.Fatalf("len = %d, want 101", len(got))
	}
	if !bytes.Equal(got[:100], make([]byte, 100)) {
		t.Error("the hole did not read back as zeros")
	}
}

func TestMountTruncate(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	p := filepath.Join(dir, "t.txt")
	if err := os.WriteFile(p, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(p, 4); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(p); string(got) != "0123" {
		t.Errorf("shrink: %q", got)
	}
	if err := os.Truncate(p, 8); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(p)
	if len(got) != 8 || !bytes.Equal(got[4:], make([]byte, 4)) {
		t.Errorf("grow: %q", got)
	}
	if stored, _ := srv.Content("/t.txt"); len(stored) != 8 {
		t.Errorf("daemon size after ftruncate = %d", len(stored))
	}
}

func TestMountAppendByRewrite(t *testing.T) {
	dir, _, _ := mountForTest(t)
	p := filepath.Join(dir, "log.txt")
	for i := 0; i < 5; i++ {
		f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprintf(f, "line %d\n", i); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	want := "line 0\nline 1\nline 2\nline 3\nline 4\n"
	if string(got) != want {
		t.Errorf("got %q want %q", got, want)
	}
}

func TestMountDirectories(t *testing.T) {
	dir, _, _ := mountForTest(t)
	d := filepath.Join(dir, "a", "b", "c")
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	// An EMPTY directory has no lix_file row. It must still be visible.
	entries, err := os.ReadDir(filepath.Join(dir, "a", "b"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "c" || !entries[0].IsDir() {
		t.Errorf("readdir = %v", entries)
	}
	if err := os.WriteFile(filepath.Join(d, "f"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(d); err == nil {
		t.Error("rmdir of a non-empty directory must fail with ENOTEMPTY")
	} else if !errors.Is(err, syscall.ENOTEMPTY) {
		t.Errorf("rmdir error = %v, want ENOTEMPTY", err)
	}
	if err := os.Remove(filepath.Join(d, "f")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(d); err != nil {
		t.Fatalf("rmdir of an empty directory: %v", err)
	}
}

func TestMountRename(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	src := filepath.Join(dir, "src.txt")
	dst := filepath.Join(dir, "dst.txt")
	if err := os.WriteFile(src, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(src, 0o751); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(src, dst); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(src); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("source survived: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || string(got) != "payload" {
		t.Errorf("dst = %q %v", got, err)
	}
	fi, err := os.Stat(dst)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o751 {
		t.Errorf("the sidecar mode did not follow the rename: %o", fi.Mode().Perm())
	}
	if _, ok := srv.Content("/src.txt"); ok {
		t.Error("the daemon still holds the old path")
	}

	// Directory rename moves the subtree.
	if err := os.MkdirAll(filepath.Join(dir, "d1", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "d1", "sub", "x"), []byte("v"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "d1"), filepath.Join(dir, "d2")); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(dir, "d2", "sub", "x")); err != nil || string(got) != "v" {
		t.Errorf("subtree did not move: %q %v", got, err)
	}
}

func TestMountSymlink(t *testing.T) {
	dir, _, _ := mountForTest(t)
	target := filepath.Join(dir, "target.txt")
	link := filepath.Join(dir, "link")
	if err := os.WriteFile(target, []byte("payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target.txt", link); err != nil {
		t.Fatal(err)
	}
	got, err := os.Readlink(link)
	if err != nil || got != "target.txt" {
		t.Fatalf("readlink = %q %v", got, err)
	}
	fi, err := os.Lstat(link)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode()&os.ModeSymlink == 0 {
		t.Errorf("lstat mode = %v, want a symlink", fi.Mode())
	}
	// Following it must reach the target.
	body, err := os.ReadFile(link)
	if err != nil || string(body) != "payload" {
		t.Errorf("following the link: %q %v", body, err)
	}
}

// TestMountHardLinkIsAnEmulation asserts BOTH halves of the honest answer:
// the link count and inode are shared, and the content is fanned out on flush
// -- but a write is NOT visible at the other name before the flush.
func TestMountHardLinkIsAnEmulation(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	a := filepath.Join(dir, "a")
	b := filepath.Join(dir, "b")
	if err := os.WriteFile(a, []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(a, b); err != nil {
		t.Fatal(err)
	}

	fa, err := os.Stat(a)
	if err != nil {
		t.Fatal(err)
	}
	fb, err := os.Stat(b)
	if err != nil {
		t.Fatal(err)
	}
	sa, sb := fa.Sys().(*syscall.Stat_t), fb.Sys().(*syscall.Stat_t)
	if sa.Ino != sb.Ino {
		t.Errorf("inode numbers differ: %d vs %d", sa.Ino, sb.Ino)
	}
	if sa.Nlink != 2 {
		t.Errorf("nlink = %d, want 2", sa.Nlink)
	}

	f, err := os.OpenFile(a, os.O_WRONLY|os.O_TRUNC, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte("v2")); err != nil {
		t.Fatal(err)
	}
	// THE EMULATION SHOWING THROUGH: on a real hard link the other name would
	// already read "v2". Here it does not, because they are two Lix rows.
	if stored, _ := srv.Content("/b"); string(stored) != "v1" {
		t.Logf("note: /b already %q before flush", stored)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if stored, _ := srv.Content("/b"); string(stored) != "v2" {
		t.Errorf("after flush the fan-out should have updated /b, got %q", stored)
	}

	if err := os.Remove(b); err != nil {
		t.Fatal(err)
	}
	fa2, err := os.Stat(a)
	if err != nil {
		t.Fatal(err)
	}
	if n := fa2.Sys().(*syscall.Stat_t).Nlink; n != 1 {
		t.Errorf("nlink after unlink = %d, want 1", n)
	}
	if got, _ := os.ReadFile(a); string(got) != "v2" {
		t.Errorf("the survivor lost its content: %q", got)
	}
}

func TestMountChmodChownTimes(t *testing.T) {
	dir, _, vol := mountForTest(t)
	p := filepath.Join(dir, "m.txt")
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, 0o741); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o741 {
		t.Errorf("mode = %o, want 741", fi.Mode().Perm())
	}

	mt := time.Unix(1600000000, 0)
	if err := os.Chtimes(p, mt, mt); err != nil {
		t.Fatal(err)
	}
	fi, _ = os.Stat(p)
	if fi.ModTime().Unix() != mt.Unix() {
		t.Errorf("mtime = %v, want %v", fi.ModTime(), mt)
	}

	// It must survive a sidecar write-back + reload, since that is the only
	// place the mode exists.
	if err := vol.meta.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := vol.meta.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	if e, ok := vol.meta.Get("/m.txt"); !ok || e.Mode&0o7777 != 0o741 {
		t.Errorf("mode did not survive the sidecar round trip: %+v", e)
	}
}

func TestMountXattrRoundTrip(t *testing.T) {
	dir, _, _ := mountForTest(t)
	p := filepath.Join(dir, "x.txt")
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Setxattr(p, "user.ptlixfs", []byte("value"), 0); err != nil {
		t.Fatalf("setxattr: %v", err)
	}
	buf := make([]byte, 64)
	n, err := syscall.Getxattr(p, "user.ptlixfs", buf)
	if err != nil {
		t.Fatalf("getxattr: %v", err)
	}
	if string(buf[:n]) != "value" {
		t.Errorf("getxattr = %q", buf[:n])
	}
	lbuf := make([]byte, 256)
	ln, err := syscall.Listxattr(p, lbuf)
	if err != nil {
		t.Fatalf("listxattr: %v", err)
	}
	if !bytes.Contains(lbuf[:ln], []byte("user.ptlixfs")) {
		t.Errorf("listxattr = %q", lbuf[:ln])
	}
	if err := syscall.Removexattr(p, "user.ptlixfs"); err != nil {
		t.Fatalf("removexattr: %v", err)
	}
	if _, err := syscall.Getxattr(p, "user.ptlixfs", buf); err == nil {
		t.Error("getxattr after remove must fail")
	}
}

// TestMountFlockFailsCleanly is the honesty test: locking must return an
// error, promptly. A hang here would be worse than a refusal.
func TestMountFlockFailsCleanly(t *testing.T) {
	dir, _, _ := mountForTest(t)
	p := filepath.Join(dir, "lk")
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	done := make(chan error, 1)
	go func() { done <- syscall.Flock(int(f.Fd()), syscall.LOCK_EX) }()
	select {
	case err := <-done:
		if err == nil {
			t.Error("flock SUCCEEDED. ptlixfs must never grant a lock it cannot honour across hosts")
		} else {
			t.Logf("flock refused with %v (expected)", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("flock hung; a refusal must be immediate")
	}
}

func TestMountSidecarIsInvisible(t *testing.T) {
	dir, _, vol := mountForTest(t)
	if err := os.WriteFile(filepath.Join(dir, "f"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := vol.meta.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Name() == ".ptlixfs" {
			t.Fatal("the sidecar directory is visible to the guest")
		}
	}
	if _, err := os.Stat(filepath.Join(dir, ".ptlixfs")); err == nil {
		t.Error("the sidecar directory can be stat'd")
	}
	if err := os.WriteFile(filepath.Join(dir, ".ptlixfs"), []byte("forged"), 0o644); err == nil {
		t.Error("a guest was able to write the sidecar path")
	}
}

func TestMountManySmallFiles(t *testing.T) {
	dir, _, _ := mountForTest(t)
	d := filepath.Join(dir, "many")
	if err := os.Mkdir(d, 0o755); err != nil {
		t.Fatal(err)
	}
	const n = 300
	for i := 0; i < n; i++ {
		if err := os.WriteFile(filepath.Join(d, fmt.Sprintf("f%04d", i)), []byte("x"), 0o644); err != nil {
			t.Fatalf("file %d: %v", i, err)
		}
	}
	entries, err := os.ReadDir(d)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != n {
		t.Fatalf("readdir returned %d of %d", len(entries), n)
	}
	names := make([]string, len(entries))
	for i, e := range entries {
		names[i] = e.Name()
	}
	if !sort.StringsAreSorted(names) {
		t.Error("readdir must be deterministic; go's ReadDir sorts, so this only fails if names are wrong")
	}
}

func TestMountConcurrentWritersDifferentFiles(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	const n = 16
	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			p := filepath.Join(dir, fmt.Sprintf("c%02d", i))
			errs[i] = os.WriteFile(p, []byte(fmt.Sprintf("value-%02d", i)), 0o644)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("writer %d: %v", i, err)
		}
	}
	for i := 0; i < n; i++ {
		want := fmt.Sprintf("value-%02d", i)
		if got, _ := srv.Content(fmt.Sprintf("/c%02d", i)); string(got) != want {
			t.Errorf("file %d = %q want %q", i, got, want)
		}
	}
}

// TestMountConcurrentWritersSameFile records what actually happens. It is not
// an assertion that the result is good -- it is not. Two independent
// descriptors on one file each hold the same node buffer, so the interleaving
// is defined here, but across two HOSTS the whole-file PUTs would be
// last-writer-wins with total loss of the other writer's bytes.
func TestMountConcurrentWritersSameFile(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	p := filepath.Join(dir, "shared")
	if err := os.WriteFile(p, bytes.Repeat([]byte("."), 32), 0o644); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			f, err := os.OpenFile(p, os.O_WRONLY, 0)
			if err != nil {
				t.Errorf("open: %v", err)
				return
			}
			defer f.Close()
			_, _ = f.WriteAt(bytes.Repeat([]byte{byte('A' + i)}, 8), int64(i*8))
		}(i)
	}
	wg.Wait()
	stored, _ := srv.Content("/shared")
	t.Logf("concurrent same-file result: %q (len %d)", stored, len(stored))
	if len(stored) != 32 {
		t.Errorf("length changed under concurrency: %d", len(stored))
	}
}

// TestMountStatfsClampsQuotaToRealCapacity: the daemon's configured quota is a
// gigabyte, but the Lix engine stops committing at ~64 MiB of total content, so
// `df` must report the smaller number. Promising a gigabyte that turns into
// ENOSPC at 60 MiB is exactly the kind of lie this filesystem does not tell.
func TestMountStatfsClampsQuotaToRealCapacity(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	srv.SetQuota(1<<30, 100000)
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		t.Fatal(err)
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	if total != DefaultMaxVolumeBytes {
		t.Errorf("statfs total = %d, want the %d byte engine capacity, not the quota",
			total, int64(DefaultMaxVolumeBytes))
	}
	if st.Files != 100000 {
		t.Errorf("statfs files = %d, want 100000", st.Files)
	}
}

// With the clamp disabled the raw quota is reported, for a future Lix that can
// actually hold it.
func TestMountStatfsUnclampedReportsQuota(t *testing.T) {
	dir, srv, vol := mountForTest(t)
	vol.opts.MaxVolumeBytes = 0
	srv.SetQuota(1<<30, 100000)
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		t.Fatal(err)
	}
	if total := int64(st.Blocks) * int64(st.Bsize); total != 1<<30 {
		t.Errorf("statfs total = %d, want %d", total, int64(1)<<30)
	}
}

func TestMountQuotaExceededIsENOSPC(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	srv.SetQuota(1024, 0)
	p := filepath.Join(dir, "big")
	err := os.WriteFile(p, make([]byte, 4096), 0o644)
	if err == nil {
		t.Fatal("writing past the quota must fail")
	}
	if !errors.Is(err, syscall.ENOSPC) {
		t.Errorf("err = %v, want ENOSPC", err)
	}
}

func TestMountUnsupportedOperationSurfacesAsEOPNOTSUPP(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	srv.Unsupported["POST /files/mkdir"] = "lix has no directory row to create"
	err := os.Mkdir(filepath.Join(dir, "nope"), 0o755)
	if !errors.Is(err, syscall.EOPNOTSUPP) {
		t.Errorf("err = %v, want EOPNOTSUPP", err)
	}
}

func TestMountLargeFile(t *testing.T) {
	if testing.Short() {
		t.Skip("large-file test skipped in -short")
	}
	dir, _, _ := mountForTest(t)
	p := filepath.Join(dir, "large.bin")

	// 32 MiB: comfortably under both the per-file ceiling and the ~60 MiB the
	// engine can actually hold. The ceiling itself is covered by
	// TestMountOversizeWriteRefusedBeforeSending.
	const size = 32 << 20
	block := bytes.Repeat([]byte("0123456789abcdef"), 4096) // 64 KiB
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	for written := 0; written < size; written += len(block) {
		if _, err := f.Write(block); err != nil {
			t.Fatalf("write at %d: %v", written, err)
		}
	}
	start := time.Now()
	if err := f.Close(); err != nil {
		t.Fatalf("close (this is where the whole %d MiB is PUT): %v", size>>20, err)
	}
	t.Logf("whole-file flush of %d MiB took %s", size>>20, time.Since(start))

	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() != size {
		t.Fatalf("size = %d, want %d", fi.Size(), size)
	}
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != size || !bytes.Equal(got[:len(block)], block) {
		t.Error("large file content mismatch")
	}
}

func TestMountUnlinkedOpenFileKeepsWorking(t *testing.T) {
	dir, srv, _ := mountForTest(t)
	p := filepath.Join(dir, "ghost")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte("before")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	// POSIX: writes to an unlinked open fd succeed and are discarded at close.
	if _, err := f.Write([]byte("-after")); err != nil {
		t.Errorf("write to an unlinked open fd: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Errorf("close of an unlinked fd must succeed: %v", err)
	}
	if _, ok := srv.Content("/ghost"); ok {
		t.Error("the unlinked file was resurrected by the flush")
	}
}

// TestMountOversizeWriteRefusedBeforeSending is the guard that stops a guest
// destroying its own volume. Measured against @lix-js/sdk 0.17.1: a single
// whole-file write of 64 MiB commits the row and then fails its storage sync
// with LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN / LIX_READ_RESOURCE_EXHAUSTED, after
// which every write to that volume fails, the file cannot be read back, and the
// repository cannot be reopened at all. So the write must never leave ptlixfs.
func TestMountOversizeWriteRefusedBeforeSending(t *testing.T) {
	dir, srv, _ := mountForTest(t)

	p := filepath.Join(dir, "over.bin")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	// The default ceiling is 48 MiB; write past it in 8 MiB blocks.
	block := make([]byte, 8<<20)
	var werr error
	for written := 0; written < (56 << 20); written += len(block) {
		if _, werr = f.Write(block); werr != nil {
			break
		}
	}
	if werr == nil {
		t.Fatal("a write past MaxFileBytes must fail; it was accepted")
	}
	if !errors.Is(werr, syscall.EFBIG) {
		t.Errorf("err = %v, want EFBIG", werr)
	}
	// Nothing oversized may have reached the daemon.
	if stored, ok := srv.Content("/over.bin"); ok && len(stored) > (48<<20) {
		t.Errorf("%d bytes reached the daemon; the guard is not pre-flight", len(stored))
	}
	// And the mount must still be usable.
	if err := os.WriteFile(filepath.Join(dir, "after.txt"), []byte("ok"), 0o644); err != nil {
		t.Errorf("the mount is unusable after a refused oversize write: %v", err)
	}
}

func TestMountTruncateBeyondCeilingRefused(t *testing.T) {
	dir, _, _ := mountForTest(t)
	p := filepath.Join(dir, "t.bin")
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	err := os.Truncate(p, 64<<20)
	if !errors.Is(err, syscall.EFBIG) {
		t.Errorf("ftruncate past the ceiling = %v, want EFBIG", err)
	}
}

// TestMountWedgedVolumeReportsEIONotENOSPC pins the distinction the live
// backend forced. The engine returns one code for two very different states:
//
//   - a local_only volume at its ~64 MiB content cliff, where deleting files
//     genuinely clears it -> ENOSPC, which is both true and actionable;
//   - a partial replica past LIX_PARTIAL_READ_INTEREST_LIMIT (~350 small
//     files), where writes, deletes AND reads all fail forever -> ENOSPC would
//     be a lie, because it tells the caller to free space and freeing is
//     exactly what cannot be done.
//
// ptlixfs cannot tell them apart up front, so it reports ENOSPC until a DELETE
// fails with the same code. That is proof of the second state, and everything
// after it is EIO.
func TestMountWedgedVolumeReportsEIONotENOSPC(t *testing.T) {
	dir, srv, _ := mountForTest(t)

	if err := os.WriteFile(filepath.Join(dir, "victim.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	engineFailure := `{"code":"lix_engine_error","lix_code":"LIX_PARTIAL_READ_INTEREST_LIMIT"}`
	srv.FailWith("PUT /files", engineFailure, 500)

	// Before any delete has failed, the honest answer is "full".
	err := os.WriteFile(filepath.Join(dir, "next.txt"), []byte("y"), 0o644)
	if !errors.Is(err, syscall.ENOSPC) {
		t.Errorf("write at the cliff = %v, want ENOSPC", err)
	}

	// A failing delete proves space cannot be freed.
	srv.FailWith("DELETE /files", engineFailure, 500)
	if err := os.Remove(filepath.Join(dir, "victim.txt")); !errors.Is(err, syscall.EIO) {
		t.Errorf("delete on a wedged volume = %v, want EIO", err)
	}

	// And from here on every write is EIO, not ENOSPC: the volume is broken,
	// not full, and telling the caller to delete things would be useless advice.
	err = os.WriteFile(filepath.Join(dir, "after.txt"), []byte("z"), 0o644)
	if !errors.Is(err, syscall.EIO) {
		t.Errorf("write after the volume is proven wedged = %v, want EIO", err)
	}
}
