package nodefs

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// A guest is root in its VM and owns its end of the channel, so it can send
// any FUSE message, not just what a kernel would. These tests are that
// guest: a raw client on the socket, no kernel in between.

type rawClient struct {
	t      *testing.T
	conn   net.Conn
	sess   *Session
	unique uint64
	seq    uint64
	buf    []byte
	// recv is the last reply Seq read, acknowledged on each request as a
	// relay does; noAck leaves every reply unacknowledged.
	recv  uint64
	noAck bool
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

// grantRaw grants opts to a fresh peer and returns the peer and attachment.
func grantRaw(t *testing.T, opts Options) (peer, id string) {
	n := guestSeq.Add(1)
	peer = fmt.Sprintf("/jail/raw%d/vsock.sock_18050", n)
	id = fmt.Sprintf("raw-%d", n)
	grants.Store(peer, []Attachment{{ID: id, Options: opts}})
	t.Cleanup(func() { grants.Delete(peer) })
	return peer, id
}

// hello sends a HELLO on conn and returns the reply frame type.
func hello(t *testing.T, conn net.Conn, m nodefswire.HelloMsg) (nodefswire.Header, []byte) {
	t.Helper()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer conn.SetDeadline(time.Time{})
	if _, err := conn.Write(nodefswire.AppendFrame(nil, nodefswire.Hello, 0, 0, m.Encode())); err != nil {
		t.Fatal(err)
	}
	h, p, err := nodefswire.ReadFrame(conn, make([]byte, nodefswire.MaxPayload))
	if err != nil {
		t.Fatalf("handshake: %v", err)
	}
	return h, p
}

func dialRaw(t *testing.T, opts Options) *rawClient {
	t.Helper()
	return dialRawOn(t, newTestHub(), opts)
}

// dialRawOn is dialRaw on hub.
func dialRawOn(t *testing.T, hub *Hub, opts Options) *rawClient {
	t.Helper()
	peer, id := grantRaw(t, opts)
	return dialRawAs(t, hub, peer, id)
}

// dialRawAs opens a new session of peer on attachment id (granted).
func dialRawAs(t *testing.T, hub *Hub, peer, id string) *rawClient {
	t.Helper()
	srv, cli, err := streamPair()
	if err != nil {
		t.Fatal(err)
	}
	type res struct {
		s   *Session
		err error
	}
	ch := make(chan res, 1)
	go func() {
		s, err := hub.ServeConn(context.Background(), srv, peer)
		ch <- res{s, err}
	}()
	c := &rawClient{t: t, conn: cli, buf: make([]byte, nodefswire.MaxPayload)}
	if h, _ := hello(t, cli, nodefswire.HelloMsg{Attachment: id}); h.Type != nodefswire.Welcome {
		t.Fatalf("HELLO answered with frame type %d", h.Type)
	}
	r := <-ch
	if r.err != nil {
		t.Fatal(r.err)
	}
	c.sess = r.s
	init := make([]byte, 64)
	binary.LittleEndian.PutUint32(init[0:], 7)
	binary.LittleEndian.PutUint32(init[4:], 38)
	binary.LittleEndian.PutUint32(init[8:], 128<<10)
	if errno, _ := c.call(rawInit, 0, init); errno != 0 {
		t.Fatalf("INIT: %v", errno)
	}
	t.Cleanup(func() {
		c.conn.Close()
		r.s.Close()
		<-r.s.Done()
	})
	return c
}

// send frames one raw FUSE request.
func (c *rawClient) send(msg []byte) {
	c.seq++
	var ack uint64
	if !c.noAck {
		ack = c.recv
	}
	if _, err := c.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Request, c.seq, ack, msg)); err != nil {
		c.t.Fatal(err)
	}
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
	c.send(msg)
	for {
		c.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		h, p, err := nodefswire.ReadFrame(c.conn, c.buf)
		if err != nil {
			c.t.Fatalf("reply: %v", err)
		}
		if h.Type == nodefswire.Reply && h.Seq > c.recv {
			c.recv = h.Seq
		}
		if h.Type != nodefswire.Reply || len(p) < 16 || binary.LittleEndian.Uint64(p[8:]) != c.unique {
			continue // a notification or an ack
		}
		errno := syscall.Errno(-int32(binary.LittleEndian.Uint32(p[4:])))
		return errno, append([]byte(nil), p[16:]...)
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
	hub := newTestHub()
	for _, sub := range []string{"..", "../x", "/etc", "link", "link/x", "missing"} {
		// A writable mount creates a missing folder; a read-only one cannot.
		peer, id := grantRaw(t, Options{Root: root, Subdir: sub, ReadOnly: sub == "missing"})
		srv, cli, err := streamPair()
		if err != nil {
			t.Fatal(err)
		}
		go cli.Write(nodefswire.AppendFrame(nil, nodefswire.Hello, 0, 0, nodefswire.HelloMsg{Attachment: id}.Encode()))
		_, err = hub.ServeConn(context.Background(), srv, peer)
		cli.Close()
		if err == nil {
			t.Errorf("Subdir %q was accepted", sub)
		}
	}
	if ents, _ := os.ReadDir(outside); len(ents) != 0 {
		t.Fatalf("a refused subdir created %d entries outside the root", len(ents))
	}
	if _, err := os.Stat(filepath.Join(root, "missing")); err == nil {
		t.Fatal("a read-only mount created its folder")
	}
}

// A writable mount of a folder that does not exist yet starts it empty
// (as a block volume's sub_path mount does) instead of failing the boot.
func TestWritableMountCreatesAMissingSubdir(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: root, Subdir: "Users/new-person"})
	if err := writeFile(g.path("hello.txt"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(root, "Users/new-person/hello.txt")); err != nil || string(b) != "hi" {
		t.Fatalf("root has %q, %v", b, err)
	}
}
