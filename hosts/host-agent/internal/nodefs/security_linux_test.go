package nodefs

import (
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A guest is root in its VM and owns its end of the channel, so it can send
// any FUSE message, not just what a kernel would. These tests are that
// guest: a raw client on the socket, no kernel in between.

type rawClient struct {
	t      *testing.T
	fd     int
	unique uint64
}

const (
	rawLookup  = 1
	rawGetattr = 3
	rawSymlink = 6
	rawMknod   = 8
	rawMkdir   = 9
	rawRename  = 12
	rawLink    = 13
	rawOpen    = 14
	rawRead    = 15
	rawInit    = 26
	rawCreate  = 35
)

func dialRaw(t *testing.T, opts Options) *rawClient {
	t.Helper()
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	c := &rawClient{t: t, fd: fds[1]}
	type res struct {
		s   *Session
		err error
	}
	ch := make(chan res, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		s, err := NewHub().Serve(ctx, fds[0], opts)
		ch <- res{s, err}
	}()
	init := make([]byte, 64)
	binary.LittleEndian.PutUint32(init[0:], 7)
	binary.LittleEndian.PutUint32(init[4:], 38)
	binary.LittleEndian.PutUint32(init[8:], 128<<10)
	if errno, _ := c.call(rawInit, 0, init); errno != 0 {
		t.Fatalf("INIT: %v", errno)
	}
	r := <-ch
	if r.err != nil {
		t.Fatal(r.err)
	}
	t.Cleanup(func() {
		unix.Close(c.fd)
		r.s.Close()
		<-r.s.Done()
	})
	return c
}

// call sends one request and waits for its reply.
func (c *rawClient) call(op uint32, nodeid uint64, payload ...[]byte) (syscall.Errno, []byte) {
	c.unique++
	var body []byte
	for _, p := range payload {
		body = append(body, p...)
	}
	msg := make([]byte, 40+len(body))
	binary.LittleEndian.PutUint32(msg[0:], uint32(len(msg)))
	binary.LittleEndian.PutUint32(msg[4:], op)
	binary.LittleEndian.PutUint64(msg[8:], c.unique)
	binary.LittleEndian.PutUint64(msg[16:], nodeid)
	copy(msg[40:], body)
	if _, err := unix.Write(c.fd, msg); err != nil {
		c.t.Fatal(err)
	}
	buf := make([]byte, 256<<10)
	for {
		n, err := unix.Read(c.fd, buf)
		if err != nil || n < 16 {
			c.t.Fatalf("reply: %d bytes, %v", n, err)
		}
		if binary.LittleEndian.Uint64(buf[8:]) != c.unique {
			continue // a notification
		}
		errno := syscall.Errno(-int32(binary.LittleEndian.Uint32(buf[4:])))
		return errno, append([]byte(nil), buf[16:n]...)
	}
}

func cstr(s string) []byte { return append([]byte(s), 0) }

// lookup returns the nodeid and mode of name in dir.
func (c *rawClient) lookup(dir uint64, name string) (uint64, uint32, syscall.Errno) {
	errno, out := c.call(rawLookup, dir, cstr(name))
	if errno != 0 {
		return 0, 0, errno
	}
	return binary.LittleEndian.Uint64(out[0:]), binary.LittleEndian.Uint32(out[40+60:]), 0
}

func (c *rawClient) open(nodeid uint64, flags uint32) syscall.Errno {
	in := make([]byte, 8)
	binary.LittleEndian.PutUint32(in, flags)
	errno, _ := c.call(rawOpen, nodeid, in)
	return errno
}

func u32s(v ...uint32) []byte {
	b := make([]byte, 4*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint32(b[4*i:], x)
	}
	return b
}

func u64(v uint64) []byte {
	b := make([]byte, 8)
	binary.LittleEndian.PutUint64(b, v)
	return b
}

func TestAHostileGuestCannotLeaveItsSubdir(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (bind mount, device node checks)")
	}
	root := t.TempDir()
	outside := t.TempDir()
	os.WriteFile(filepath.Join(outside, "passwd"), []byte("host secret"), 0o600)
	os.WriteFile(filepath.Join(root, "parent-secret"), []byte("parent only"), 0o600)
	a := filepath.Join(root, "children/a")
	os.MkdirAll(filepath.Join(a, "d"), 0o755)
	os.WriteFile(filepath.Join(a, "f"), []byte("mine"), 0o644)
	os.Symlink(outside, filepath.Join(a, "esc"))
	os.Symlink("../..", filepath.Join(a, "up"))
	os.Mkdir(filepath.Join(a, "mnt"), 0o755)
	if err := unix.Mount(outside, filepath.Join(a, "mnt"), "", unix.MS_BIND, ""); err != nil {
		t.Fatalf("bind mount: %v", err)
	}
	t.Cleanup(func() { unix.Unmount(filepath.Join(a, "mnt"), unix.MNT_DETACH) })

	c := dialRaw(t, Options{Root: root, Subdir: "children/a"})

	for _, name := range []string{"..", ".", "../parent-secret", "d/../../parent-secret", "", "a\x00b"} {
		if _, _, errno := c.lookup(1, name); errno == 0 {
			t.Errorf("LOOKUP(root, %q) succeeded", name)
		}
	}
	// A symlink is a node, never a directory to walk through or a file to
	// open on the host.
	for _, l := range []string{"esc", "up"} {
		id, mode, errno := c.lookup(1, l)
		if errno != 0 || mode&syscall.S_IFMT != syscall.S_IFLNK {
			t.Fatalf("LOOKUP(%s) = mode %o, %v; want the symlink itself", l, mode, errno)
		}
		if _, _, errno := c.lookup(id, "passwd"); errno == 0 {
			t.Errorf("LOOKUP(%s, passwd) walked through the symlink", l)
		}
		if _, _, errno := c.lookup(id, "parent-secret"); errno == 0 {
			t.Errorf("LOOKUP(%s, parent-secret) walked through the symlink", l)
		}
		if errno := c.open(id, syscall.O_RDONLY); errno == 0 {
			t.Errorf("OPEN(%s) opened the symlink's target on the host", l)
		}
	}
	// A mount under the root is not part of the share.
	if _, _, errno := c.lookup(1, "mnt"); errno == 0 {
		t.Error("LOOKUP(mnt) crossed into a mount under the root")
	}
	// A directory the guest holds is swapped on the host for a symlink to
	// outside: the held node must not follow it.
	did, _, errno := c.lookup(1, "d")
	if errno != 0 {
		t.Fatal(errno)
	}
	os.Rename(filepath.Join(a, "d"), filepath.Join(a, "d.old"))
	os.Symlink(outside, filepath.Join(a, "d"))
	if _, _, errno := c.lookup(did, "passwd"); errno == 0 {
		t.Error("LOOKUP through a directory swapped for a symlink reached outside")
	}
	// Names with a slash or dot-dot are refused on every op that takes one.
	for _, bad := range []string{"../x", "x/../../y", "..", "/etc/x"} {
		if errno, _ := c.call(rawCreate, 1, u32s(syscall.O_WRONLY|syscall.O_CREAT, 0o644, 0, 0), cstr(bad)); errno == 0 {
			t.Errorf("CREATE %q succeeded", bad)
		}
		if errno, _ := c.call(rawMkdir, 1, u32s(0o755, 0), cstr(bad)); errno == 0 {
			t.Errorf("MKDIR %q succeeded", bad)
		}
		if errno, _ := c.call(rawSymlink, 1, cstr(bad), cstr("/etc")); errno == 0 {
			t.Errorf("SYMLINK %q succeeded", bad)
		}
		if errno, _ := c.call(rawRename, 1, u64(1), cstr("f"), cstr(bad)); errno == 0 {
			t.Errorf("RENAME f -> %q succeeded", bad)
		}
	}
	// Device nodes would be host device nodes.
	for _, typ := range []uint32{syscall.S_IFCHR, syscall.S_IFBLK} {
		if errno, _ := c.call(rawMknod, 1, u32s(typ|0o666, uint32(unix.Mkdev(1, 3)), 0, 0), cstr("dev")); errno != syscall.EPERM {
			t.Errorf("MKNOD type %o: %v, want EPERM", typ, errno)
		}
	}
	// A FIFO may exist, but is never opened on the host.
	if errno, _ := c.call(rawMknod, 1, u32s(syscall.S_IFIFO|0o644, 0, 0, 0), cstr("fifo")); errno != 0 {
		t.Fatalf("MKNOD fifo: %v", errno)
	}
	fid, _, _ := c.lookup(1, "fifo")
	if errno := c.open(fid, syscall.O_RDONLY); errno == 0 {
		t.Error("OPEN of a FIFO was performed on the host")
	}
	// LINK can only name inodes the guest holds; a made-up nodeid is not a
	// way to hard-link something else in.
	if errno, _ := c.call(rawLink, 1, u64(99999), cstr("stolen")); errno == 0 {
		t.Error("LINK of an unknown nodeid succeeded")
	}

	// Nothing outside the subdir changed, and nothing was created outside.
	if b, _ := os.ReadFile(filepath.Join(outside, "passwd")); string(b) != "host secret" {
		t.Fatal("outside file changed")
	}
	ents, _ := os.ReadDir(root)
	if len(ents) != 2 { // children, parent-secret
		t.Fatalf("root now has %d entries: %v", len(ents), ents)
	}
	if _, err := os.Lstat(filepath.Join(a, "stolen")); err == nil {
		t.Fatal("LINK created an entry")
	}
}

func TestSubdirOptionMustStayBelowTheRoot(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	os.Symlink(outside, filepath.Join(root, "link"))
	for _, sub := range []string{"..", "../x", "/etc", "link", "missing"} {
		fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
		if err != nil {
			t.Fatal(err)
		}
		_, err = NewHub().Serve(context.Background(), fds[0], Options{Root: root, Subdir: sub})
		unix.Close(fds[1])
		if err == nil {
			t.Errorf("Subdir %q was accepted", sub)
		}
	}
}
