//go:build linux

package client2

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
)

// lateMounts: two mounts, and the file that makes every save of the first fail
// while it is there.
func lateMounts(t *testing.T) (ms []string, fault string) {
	ms = fuseMountsX(t, 2, "pubfault")
	var n int
	fmt.Sscanf(filepath.Base(filepath.Dir(ms[0])), "%d", &n) // the mount's cache folder is the next one
	return ms, filepath.Join(filepath.Dir(filepath.Dir(ms[0])), fmt.Sprintf("%03d", n+1), "pubfault")
}

func putFile(t *testing.T, p string, b []byte) {
	t.Helper()
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func getFile(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// writeAt is a program that writes data at off, and what its close said.
func writeAt(t *testing.T, p, data string, off int64) error {
	t.Helper()
	f, err := os.OpenFile(p, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte(data), off); err != nil {
		t.Fatal(err)
	}
	return f.Close()
}

// Through the kernel: a program whose close fails ends, and the file is saved all
// the same once saves work again. If the other mount has saved it since, what a
// program here reads is that, also from pages the kernel had of ours.
func TestFUSEAFileWhoseLastCloseFailed(t *testing.T) {
	ms, fault := lateMounts(t)
	for _, size := range []int{5000, 2<<20 + 5000} {
		for _, theirs := range []bool{false, true} {
			t.Run(fmt.Sprintf("%d bytes, the other mount saves it too: %v", size, theirs), func(t *testing.T) {
				name := fmt.Sprintf("f%d%v", size, theirs)
				here, there := filepath.Join(ms[0], name), filepath.Join(ms[1], name)
				old := bytes.Repeat([]byte("."), size)
				ours := append([]byte("ours"), old[4:]...)
				putFile(t, there, old)
				both := func(want []byte) {
					t.Helper()
					inTime(t, func() bool { return bytes.Equal(getFile(t, here), want) && bytes.Equal(getFile(t, there), want) })
				}
				both(old)
				putFile(t, fault, nil)
				if writeAt(t, here, "ours", 0) == nil {
					t.Fatal("the close says that it has saved")
				}
				if !bytes.Equal(getFile(t, here), ours) || !bytes.Equal(getFile(t, there), old) {
					t.Fatal("unsaved bytes are not where they belong")
				}
				want := ours
				if theirs {
					want = append([]byte("them"), old[4:]...)
					putFile(t, there, want)
				}
				os.Remove(fault)
				t0 := time.Now()
				both(want)
				t.Logf("both mounts read it %v after saves worked again", time.Since(t0).Round(time.Millisecond))
				if err := writeAt(t, here, "next", 10); err != nil {
					t.Fatal(err)
				}
				copy(want[10:], "next")
				both(want)
			})
		}
	}
}

// A truncate by the file's path has no close. One that cannot be saved is saved
// later; one that can does not bring back what the other mount has saved over.
func TestFUSEATruncateOfAFileThatCannotBeSaved(t *testing.T) {
	ms, fault := lateMounts(t)
	here, there := filepath.Join(ms[0], "f"), filepath.Join(ms[1], "f")
	both := func(want string) {
		t.Helper()
		inTime(t, func() bool { return string(getFile(t, here)) == want && string(getFile(t, there)) == want })
	}
	putFile(t, there, []byte("before...."))
	both("before....")
	putFile(t, fault, nil)
	if err := os.Truncate(here, 6); err == nil {
		t.Fatal("the truncate says that it has saved")
	}
	if got := getFile(t, there); string(got) != "before...." {
		t.Fatalf("the other mount reads %q", got)
	}
	os.Remove(fault)
	both("before")

	putFile(t, fault, nil)
	if writeAt(t, here, "ours", 0) == nil {
		t.Fatal("the close says that it has saved")
	}
	putFile(t, there, []byte("theirs"))
	os.Remove(fault)
	if err := os.Truncate(here, 5); err != nil {
		t.Fatal(err)
	}
	both("their")
}

// At the limit no file is opened for writing, made or cut through the mount.
// Reading and deleting go on, and a delete makes room.
func TestFUSELateFilesAreBounded(t *testing.T) {
	keep := lateFiles
	t.Cleanup(func() { lateFiles = keep }) // after the mounts are gone
	lateFiles = 1
	ms, fault := lateMounts(t)
	at := func(name string) string { return filepath.Join(ms[0], name) }
	putFile(t, at("f"), []byte("before"))
	putFile(t, at("other"), []byte("other"))
	putFile(t, fault, nil)
	if writeAt(t, at("f"), "mine", 0) == nil {
		t.Fatal("the close says that it has saved")
	}
	for what, err := range map[string]error{
		"open":      func() error { _, err := os.OpenFile(at("other"), os.O_WRONLY, 0); return err }(),
		"rewrite":   os.WriteFile(at("other"), nil, 0o644),
		"create":    os.WriteFile(at("new"), nil, 0o644),
		"truncate":  os.Truncate(at("other"), 2),
		"open late": func() error { _, err := os.OpenFile(at("f"), os.O_WRONLY, 0); return err }(),
	} {
		if pe, ok := err.(*os.PathError); !ok || pe.Err != syscall.EIO {
			t.Errorf("%s at the limit: %v", what, err)
		}
	}
	if _, err := os.Stat(filepath.Join(ms[1], "new")); !os.IsNotExist(err) {
		t.Errorf("the create that was refused left a file: %v", err)
	}
	if a, b := getFile(t, at("f")), getFile(t, at("other")); string(a) != "minere" || string(b) != "other" {
		t.Errorf("at the limit it reads %q and %q", a, b)
	}
	if err := os.Remove(at("f")); err != nil {
		t.Fatal(err)
	}
	os.Remove(fault)
	inTime(t, func() bool { return os.WriteFile(at("other"), []byte("again"), 0o644) == nil })
}

// The mount may not write any more: what could not be saved is given up, and the
// kernel's pages with it, though the file is of no other version than before.
func TestFUSEAMountThatMayNotWriteAnyMore(t *testing.T) {
	if os.Getenv("SFS_FUSE_TEST") == "" || os.Geteuid() != 0 {
		t.Skip("set SFS_FUSE_TEST=1 and run as root")
	}
	_, ops, http := credMetad(t, true)
	keys := access.NewKeyring(credTestSecret)
	src, nonces := &credSource{}, make(chan string, 8)
	src.set(keys.Mint("h1", "va", access.RW, time.Minute))
	m, ended := t.TempDir(), make(chan error, 1)
	cfg := Config{Metad: ops, HTTP: http, Vol: "va", Cache: t.TempDir(), ID: "h1/va", Mountpoint: m,
		Cred: src.get, CredPoll: 50 * time.Millisecond, OnCred: func(n string) { nonces <- n }}
	go func() { ended <- Mount(cfg) }()
	waitNonce(t, nonces, "the first one")
	inTime(t, func() bool {
		var st syscall.Statfs_t
		return syscall.Statfs(m, &st) == nil && st.Type == 0x65735546
	})
	p := filepath.Join(m, "f")
	putFile(t, p, []byte("before"))
	src.set(keys.Mint("h1", "va", access.RO, 2*time.Minute))
	waitNonce(t, nonces, "the one to read with")
	f, err := os.Open(p) // a program that reads all the while
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if writeAt(t, p, "mine", 0) == nil {
		t.Fatal("the close says that it has saved")
	}
	mapped, err := syscall.Mmap(int(f.Fd()), 0, 6, syscall.PROT_READ, syscall.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	if string(mapped) != "minere" {
		t.Errorf("before it is given up: %q", mapped)
	}
	inTime(t, func() bool { return string(mapped) == "before" }) // asks for nothing but the page
	b := make([]byte, 6)
	if f.ReadAt(b, 0); string(b) != "before" || string(getFile(t, p)) != "before" {
		t.Errorf("once it is given up: %q and %q", b, getFile(t, p))
	}
	syscall.Munmap(mapped)
	f.Close()
	if err := syscall.Unmount(m, 0); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Error("the unmount waits")
	}
}
