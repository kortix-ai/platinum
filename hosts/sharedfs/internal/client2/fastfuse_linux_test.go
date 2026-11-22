//go:build linux

package client2

// fastfuse kernel-level tests (real FUSE mounts; root and /dev/fuse):
//   SFS_FUSE_TEST=1 ./client2.test -test.run 'FUSEFast'
// - permission checks in the daemon (exp nodefperm) agree with the kernel's
//   own checks on a local filesystem for every mode/owner/caller case below
// - kernel caches enabled by the experiments are invalidated when another
//   mount changes what this mount's kernel cached (lease end, recall)

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

func fuseMountsX(t *testing.T, n int, exp string) []string {
	if os.Getenv("SFS_FUSE_TEST") == "" || os.Geteuid() != 0 {
		t.Skip("set SFS_FUSE_TEST=1 and run as root")
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "fusetest", t.TempDir(), false
	cfg.LeaseTTL = 3 * time.Second
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	var mnts []string
	for i := 0; i < n; i++ {
		m := filepath.Join(t.TempDir(), "m")
		os.MkdirAll(m, 0o755)
		c := Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "fv", Cache: t.TempDir(),
			ID: "fuse" + string(rune('a'+i)), Mountpoint: m, ReqTimeout: 5 * time.Second, Exp: exp}
		go Mount(c)
		for k := 0; k < 100; k++ {
			var st syscall.Statfs_t
			if syscall.Statfs(m, &st) == nil && st.Type == 0x65735546 {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		mnts = append(mnts, m)
	}
	t.Cleanup(func() {
		for _, m := range mnts {
			syscall.Unmount(m, 2)
		}
		s.Close()
	})
	return mnts
}

// asUser runs fn on a locked thread with fsuid/fsgid = uid/gid (the FUSE
// header carries them; the kernel drops CAP_DAC_* for a non-zero fsuid).
func asUser(uid, gid int, fn func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread() // the thread is discarded with its creds (never unlocked)
		unix.Setfsgid(gid)
		unix.Setfsuid(uid)
		fn()
	}()
	<-done
}

// searchable makes p and its parents up to / searchable by everyone
// (t.TempDir makes 0700 dirs: other uids could not even reach the test tree).
func searchable(p string) {
	for d := p; d != "/" && d != "."; d = filepath.Dir(d) {
		var st syscall.Stat_t
		if syscall.Stat(d, &st) == nil && st.Mode&0o011 != 0o011 {
			os.Chmod(d, os.FileMode(st.Mode&0o7777|0o011))
		}
	}
}

func errnoOf(err error) syscall.Errno {
	if err == nil {
		return 0
	}
	if e, ok := err.(syscall.Errno); ok {
		return e
	}
	return syscall.EIO
}

type permCase struct {
	dmode, fmode uint32
	fuid, fgid   int
	cuid, cgid   int
}

var permOps = []string{"stat", "open-r", "open-w", "open-rw-trunc", "create", "unlink", "rename", "mkdir", "rmdir",
	"chmod", "chgrp", "chown", "utimes-explicit", "utimes-now", "truncate", "access-r", "access-w", "access-x", "readdir", "exec-open"}

// setupCase makes base/d (dmode, owned by fuid/fgid) with d/f (fmode) and an
// empty dir d/e, as root.
func setupCase(base string, pc permCase) error {
	d := filepath.Join(base, "d")
	if err := os.Mkdir(d, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(d, "f"), []byte("data"), 0o600); err != nil {
		return err
	}
	if err := os.Mkdir(filepath.Join(d, "e"), 0o755); err != nil {
		return err
	}
	for _, p := range []string{filepath.Join(d, "f"), filepath.Join(d, "e"), d} {
		if err := os.Lchown(p, pc.fuid, pc.fgid); err != nil {
			return err
		}
	}
	if err := os.Chmod(filepath.Join(d, "f"), os.FileMode(pc.fmode&0o777)); err != nil {
		return err
	}
	return syscall.Chmod(d, pc.dmode)
}

func runPermOp(base, op string, cuid, cgid int) syscall.Errno {
	d := filepath.Join(base, "d")
	f := filepath.Join(d, "f")
	var e syscall.Errno
	asUser(cuid, cgid, func() {
		switch op {
		case "stat":
			var st syscall.Stat_t
			e = errnoOf(syscall.Stat(f, &st))
		case "open-r", "open-w", "open-rw-trunc", "exec-open":
			fl := map[string]int{"open-r": syscall.O_RDONLY, "open-w": syscall.O_WRONLY, "open-rw-trunc": syscall.O_RDWR | syscall.O_TRUNC, "exec-open": syscall.O_RDONLY}[op]
			fd, err := syscall.Open(f, fl, 0)
			if err == nil {
				syscall.Close(fd)
			}
			e = errnoOf(err)
		case "create":
			fd, err := syscall.Open(filepath.Join(d, "new"), syscall.O_CREAT|syscall.O_EXCL|syscall.O_WRONLY, 0o644)
			if err == nil {
				syscall.Close(fd)
			}
			e = errnoOf(err)
		case "unlink":
			e = errnoOf(syscall.Unlink(f))
		case "rename":
			e = errnoOf(syscall.Rename(f, filepath.Join(d, "g")))
		case "mkdir":
			e = errnoOf(syscall.Mkdir(filepath.Join(d, "sub"), 0o755))
		case "rmdir":
			e = errnoOf(syscall.Rmdir(filepath.Join(d, "e")))
		case "chmod":
			e = errnoOf(syscall.Chmod(f, 0o640))
		case "chgrp":
			e = errnoOf(syscall.Chown(f, -1, cgid))
		case "chown":
			e = errnoOf(syscall.Chown(f, cuid, -1))
		case "utimes-explicit":
			ts := []unix.Timespec{{Sec: 1000}, {Sec: 2000}}
			e = errnoOf(unix.UtimesNanoAt(unix.AT_FDCWD, f, ts, 0))
		case "utimes-now":
			ts := []unix.Timespec{{Nsec: unix.UTIME_NOW}, {Nsec: unix.UTIME_NOW}}
			e = errnoOf(unix.UtimesNanoAt(unix.AT_FDCWD, f, ts, 0))
		case "truncate":
			e = errnoOf(syscall.Truncate(f, 1))
		case "access-r", "access-w", "access-x":
			m := map[string]uint32{"access-r": 4, "access-w": 2, "access-x": 1}[op]
			e = errnoOf(unix.Faccessat(unix.AT_FDCWD, f, m, unix.AT_EACCESS))
		case "readdir":
			fd, err := syscall.Open(d, syscall.O_RDONLY|syscall.O_DIRECTORY, 0)
			if err == nil {
				buf := make([]byte, 4096)
				_, err = syscall.Getdents(fd, buf)
				syscall.Close(fd)
			}
			e = errnoOf(err)
		}
	})
	return e
}

func TestFUSEFastPermDifferential(t *testing.T) {
	m := fuseMountsX(t, 1, "nodefperm,noflush,leasettl,killpriv,memfile")[0]
	ref := t.TempDir()
	searchable(ref)
	searchable(m)
	var cases []permCase
	for _, dm := range []uint32{0o755, 0o700, 0o770, 0o711, 0o733, 0o1777} {
		for _, fm := range []uint32{0o644, 0o600, 0o640, 0o604, 0o666, 0o755, 0o4755} {
			for _, own := range [][2]int{{1000, 1000}, {0, 0}} {
				for _, cl := range [][2]int{{1000, 1000}, {1001, 1000}, {1002, 1002}, {0, 0}} {
					cases = append(cases, permCase{dm, fm, own[0], own[1], cl[0], cl[1]})
				}
			}
		}
	}
	bad := 0
	for i, pc := range cases {
		for _, op := range permOps {
			name := fmt.Sprintf("c%d-%s", i, op)
			rb, mb := filepath.Join(ref, name), filepath.Join(m, name)
			for _, b := range []string{rb, mb} {
				if err := os.Mkdir(b, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := setupCase(b, pc); err != nil {
					t.Fatalf("setup %s: %v", b, err)
				}
			}
			time.Sleep(10 * time.Millisecond) // past the ≤2-jiffy trust of uncached entries (perm.go traversal)
			want, got := runPermOp(rb, op, pc.cuid, pc.cgid), runPermOp(mb, op, pc.cuid, pc.cgid)
			if want != got {
				bad++
				if bad <= 40 {
					t.Errorf("%s dir %o file %o owner %d:%d caller %d:%d %s: kernel %v, daemon %v", name, pc.dmode, pc.fmode, pc.fuid, pc.fgid, pc.cuid, pc.cgid, op, want, got)
				}
			}
		}
	}
	t.Logf("%d cases x %d ops, %d mismatches", len(cases), len(permOps), bad)
}

// A dir that loses o+x must stop every non-owner walk through it at once,
// even through dentries the kernel cached while it was searchable.
func TestFUSEFastPermTraversal(t *testing.T) {
	m := fuseMountsX(t, 1, "nodefperm,leasettl")[0]
	for _, base := range []string{t.TempDir(), m} {
		searchable(base)
		d := filepath.Join(base, "tv")
		os.MkdirAll(filepath.Join(d, "s"), 0o777)
		os.WriteFile(filepath.Join(d, "s", "f"), []byte("x"), 0o644)
		os.Chmod(d, 0o755)
		var st syscall.Stat_t
		var e1, e2 syscall.Errno
		asUser(1000, 1000, func() { e1 = errnoOf(syscall.Stat(filepath.Join(d, "s", "f"), &st)) })
		if err := os.Chmod(d, 0o700); err != nil {
			t.Fatal(err)
		}
		// the kernel's cached dentries are dropped asynchronously after the
		// chmod returns (a notify cannot run inside the SETATTR): allow 100 ms
		for i := 0; i < 20; i++ {
			asUser(1000, 1000, func() { e2 = errnoOf(syscall.Stat(filepath.Join(d, "s", "f"), &st)) })
			if e2 == syscall.EACCES {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if e1 != 0 || e2 != syscall.EACCES {
			t.Errorf("%s: stat before chmod %v (want 0), after %v (want EACCES)", base, e1, e2)
		}
	}
}

// eventually: f returns "" within d, else the last complaint fails the test.
func eventually(t *testing.T, d time.Duration, f func() string) {
	t.Helper()
	var msg string
	for t0 := time.Now(); time.Since(t0) < d; time.Sleep(5 * time.Millisecond) {
		if msg = f(); msg == "" {
			return
		}
	}
	t.Fatal(msg)
}

func dirNames(dir string) map[string]bool {
	out := map[string]bool{}
	es, _ := os.ReadDir(dir)
	for _, e := range es {
		out[e.Name()] = true
	}
	return out
}

// Lease-long kernel caching (leasettl), the no-OPENDIR listing cache
// (noopendir) and the async publish (noflush): another mount changes what A's
// kernel cached under A's lease; the recall ends A's lease and A's kernel
// must answer with B's state (positive and negative entries, listings,
// attrs, contents).
func TestFUSEFastCrossClientRecall(t *testing.T) {
	ms := fuseMountsX(t, 2, "leasettl,noopendir,noflush,memfile,nodefperm,killpriv,rmtree,mmapjournal,cfr")
	a, b := ms[0], ms[1]
	d := filepath.Join(a, "d")
	if err := os.Mkdir(d, 0o755); err != nil { // A leases d
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(d, "f1"), []byte("from A"), 0o644)
	os.WriteFile(filepath.Join(d, "keep"), []byte("v1"), 0o644)
	var st syscall.Stat_t
	syscall.Stat(filepath.Join(d, "f1"), &st)
	if err := syscall.Stat(filepath.Join(d, "nx"), &st); err != syscall.ENOENT { // negative entry, lease-long
		t.Fatalf("nx: %v", err)
	}
	if n := dirNames(d); !n["f1"] || !n["keep"] {
		t.Fatalf("A listing %v", n)
	}
	bd := filepath.Join(b, "d")
	// B's first op in A's subtree recalls A's lease
	eventually(t, 10*time.Second, func() string {
		if dirNames(bd)["f1"] {
			return ""
		}
		return "B never saw f1"
	})
	if err := os.Remove(filepath.Join(bd, "f1")); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(bd, "nx"), []byte("from B"), 0o644)
	os.WriteFile(filepath.Join(bd, "keep"), []byte("v2 longer"), 0o644)
	eventually(t, 2*time.Second, func() string {
		if err := syscall.Stat(filepath.Join(d, "f1"), &st); err != syscall.ENOENT {
			return fmt.Sprintf("A still sees f1 (%v)", err)
		}
		if err := syscall.Stat(filepath.Join(d, "nx"), &st); err != nil {
			return fmt.Sprintf("A's negative entry for nx survived: %v", err)
		}
		if n := dirNames(d); n["f1"] || !n["nx"] {
			return fmt.Sprintf("A listing %v", n)
		}
		if b, _ := os.ReadFile(filepath.Join(d, "keep")); string(b) != "v2 longer" {
			return fmt.Sprintf("A reads keep = %q", b)
		}
		return ""
	})
}

// A mount without leases caches listings (noopendir) and entries; another
// mount's create and unlink must show up in them.
func TestFUSEFastCrossClientShared(t *testing.T) {
	ms := fuseMountsX(t, 2, "noopendir,leasettl,nodefperm")
	a, b := ms[0], ms[1]
	// make the dir from B so A holds no lease on it
	if err := os.Mkdir(filepath.Join(b, "s"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(b, "s", "x"), []byte("1"), 0o644)
	sa := filepath.Join(a, "s")
	eventually(t, 5*time.Second, func() string {
		if dirNames(sa)["x"] {
			return ""
		}
		return "A never listed x"
	})
	for i := 0; i < 3; i++ {
		dirNames(sa) // cached by A's kernel now
	}
	os.WriteFile(filepath.Join(b, "s", "y"), []byte("2"), 0o644)
	os.Remove(filepath.Join(b, "s", "x"))
	eventually(t, 3*time.Second, func() string {
		if n := dirNames(sa); n["x"] || !n["y"] {
			return fmt.Sprintf("A listing %v after B's create+unlink", n)
		}
		return ""
	})
}

// fastfuse2: a leased dir's cached listing follows this mount's own creates,
// unlinks and renames; copy_file_range of a big file is a chunk-list clone
// whose bytes read back on this mount and on another one (after a recall).
func TestFUSEFastListingCacheAndClone(t *testing.T) {
	ms := fuseMountsX(t, 2, "all")
	a, b := ms[0], ms[1]
	d := filepath.Join(a, "d")
	if err := os.Mkdir(d, 0o755); err != nil { // A leases d
		t.Fatal(err)
	}
	want := map[string]bool{}
	for i := 0; i < 60; i++ {
		n := fmt.Sprintf("f%02d", i)
		os.WriteFile(filepath.Join(d, n), []byte(n), 0o644)
		want[n] = true
	}
	same := func(tag string) {
		got := dirNames(d)
		delete(got, ".")
		delete(got, "..")
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("%s: listing %v, want %v", tag, got, want)
		}
	}
	same("after creates")
	same("cached")
	os.Remove(filepath.Join(d, "f07"))
	delete(want, "f07")
	same("after unlink")
	os.Rename(filepath.Join(d, "f08"), filepath.Join(d, "g08"))
	delete(want, "f08")
	want["g08"] = true
	same("after rename")
	os.Mkdir(filepath.Join(d, "node_modules"), 0o755)
	want["node_modules"] = true
	same("after mkdir node_modules")
	os.Remove(filepath.Join(d, "node_modules"))
	delete(want, "node_modules")
	same("after rmdir node_modules")

	data := make([]byte, 3<<20+4321)
	for i := range data {
		data[i] = byte(i*7 + i>>12)
	}
	src := filepath.Join(d, "big")
	if err := os.WriteFile(src, data, 0o644); err != nil {
		t.Fatal(err)
	}
	in, _ := os.Open(src)
	out, err := os.OpenFile(filepath.Join(d, "big2"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	var copied int
	for copied < len(data) {
		n, err := unix.CopyFileRange(int(in.Fd()), nil, int(out.Fd()), nil, len(data)-copied, 0)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		copied += n
	}
	in.Close()
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	if copied != len(data) {
		t.Fatalf("copied %d of %d", copied, len(data))
	}
	got, err := os.ReadFile(filepath.Join(d, "big2"))
	if err != nil || string(got) != string(data) {
		t.Fatalf("A: clone reads back wrong (err %v, %d bytes)", err, len(got))
	}
	// B reads it (recalls A's lease: everything is committed first)
	eventually(t, 10*time.Second, func() string {
		g, err := os.ReadFile(filepath.Join(b, "d", "big2"))
		if err != nil {
			return err.Error()
		}
		if string(g) != string(data) {
			return fmt.Sprintf("B: clone differs (%d bytes)", len(g))
		}
		return ""
	})
	// the source is unchanged by writes to the clone
	f, _ := os.OpenFile(filepath.Join(b, "d", "big2"), os.O_WRONLY, 0)
	f.WriteAt([]byte("only the clone"), 1<<20+5)
	f.Close()
	g, _ := os.ReadFile(filepath.Join(b, "d", "big"))
	if string(g) != string(data) {
		t.Fatal("source changed by a write to its clone")
	}
}
