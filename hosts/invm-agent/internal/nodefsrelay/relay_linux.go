// Package nodefsrelay mounts a node share in the guest: a FUSE mount whose
// every request is carried to the host's nodefs server over a SOCK_SEQPACKET
// socket (vsock) and whose every reply comes back the same way, one FUSE
// message per socket message (docs/internal/volume-node-share.md).
//
// No device is added to the VM: the kernel's own /dev/fuse is the guest end.
// That is the whole point after virtio-fs, whose vhost-user device could not
// be snapshotted, left ghost PCI devices behind restores and wedged guests
// in D state. A relay that loses its socket aborts the FUSE connection, so
// a caller gets ENOTCONN and never waits forever.
//
// The relay does not parse FUSE messages beyond telling a reply from a
// notification; it only copies them. The server decides everything,
// including the INIT negotiation.
package nodefsrelay

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

// MaxWrite matches the host server's nodefs.MaxWrite: one FUSE message must
// fit one seqpacket message, and a request is at most a WRITE header plus
// MaxWrite bytes. The server picks max_write in INIT; mounting with
// max_read=MaxWrite bounds READ replies the same way.
const MaxWrite = 128 << 10

// bufSize holds the largest request (a WRITE: 80 bytes of headers plus
// MaxWrite) and the kernel's minimum read size for /dev/fuse, with room
// to spare.
const bufSize = MaxWrite + 64<<10

// Options say where and how to mount.
type Options struct {
	// Target is the mount point. It must exist.
	Target string
	// ReadOnly mounts read-only in the guest too (the server refuses
	// writes on a read-only attachment either way).
	ReadOnly bool
	// Workers is the number of goroutines copying in each direction, i.e.
	// how many requests can be read from the kernel at once. Zero means 4.
	Workers int
}

// Relay is one mounted node share.
type Relay struct {
	target string
	dev    int // /dev/fuse
	sock   int
	connID uint64 // fusectl connection id, for abort

	notes chan []byte // notifications, written by one goroutine of their own

	wg       sync.WaitGroup
	failOnce sync.Once
	err      error
	done     chan struct{}

	closeOnce sync.Once
}

// ErrClosed is the error of a relay that was closed by Close.
var ErrClosed = errors.New("nodefsrelay: closed")

// Mount mounts a FUSE file system at opts.Target and starts relaying it over
// sock, a connected SOCK_SEQPACKET socket. Mount takes ownership of sock
// and switches it to blocking mode, so the caller must not use it again.
// It returns once the mount exists; the server answers INIT when it reads
// it, and the first access to the mount waits for that.
func Mount(sock int, opts Options) (*Relay, error) {
	if opts.Workers <= 0 {
		opts.Workers = 4
	}
	if err := unix.SetNonblock(sock, false); err != nil {
		unix.Close(sock)
		return nil, fmt.Errorf("nodefsrelay: socket: %w", err)
	}
	growSocketBuffers(sock)

	dev, err := unix.Open("/dev/fuse", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		unix.Close(sock)
		return nil, fmt.Errorf("nodefsrelay: open /dev/fuse: %w", err)
	}
	target := filepath.Clean(opts.Target)
	flags := uintptr(unix.MS_NOSUID | unix.MS_NODEV)
	if opts.ReadOnly {
		flags |= unix.MS_RDONLY
	}
	// default_permissions: the guest kernel checks modes and owners itself,
	// as on its own ext4, so the server never sees a request the guest
	// user may not make (a hostile guest root can still forge any request;
	// the server confines those). allow_other: the share belongs to every
	// user in the sandbox, not to whoever mounted it.
	data := fmt.Sprintf("fd=%d,rootmode=40000,user_id=0,group_id=0,allow_other,default_permissions,max_read=%d", dev, MaxWrite)
	if err := unix.Mount("nodefs", target, "fuse.nodefs", flags, data); err != nil {
		unix.Close(dev)
		unix.Close(sock)
		return nil, fmt.Errorf("nodefsrelay: mount %s: %w", target, err)
	}
	// The fusectl id is needed to abort. stat(target) would give it, but
	// the kernel answers that only after INIT, which is in flight on a
	// socket nobody reads yet; mountinfo names the device without asking.
	r := &Relay{target: target, dev: dev, sock: sock, done: make(chan struct{}), notes: make(chan []byte, 1024)}
	r.connID = connIDOf(target)

	r.wg.Add(1)
	go r.notifications()
	for i := 0; i < opts.Workers; i++ {
		r.wg.Add(2)
		go r.toServer()
		go r.toKernel()
	}
	return r, nil
}

// connIDOf finds the fusectl id of the FUSE mount at target in
// /proc/self/mountinfo. fusectl names a connection by the kernel-internal
// dev_t (major<<20 | minor), not the user-space encoding of st_dev.
func connIDOf(target string) uint64 {
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return 0
	}
	var id uint64
	for _, line := range strings.Split(string(b), "\n") {
		var mid, pid, major, minor uint64
		var root, mnt string
		if n, _ := fmt.Sscanf(line, "%d %d %d:%d %s %s", &mid, &pid, &major, &minor, &root, &mnt); n != 6 {
			continue
		}
		if unescapeMountinfo(mnt) == target {
			id = major<<20 | minor // last match wins: the newest mount on top
		}
	}
	return id
}

// unescapeMountinfo undoes mountinfo's octal escapes (\040 for space).
func unescapeMountinfo(s string) string {
	isOct := func(c byte) bool { return c >= '0' && c <= '7' }
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) && isOct(s[i+1]) && isOct(s[i+2]) && isOct(s[i+3]) {
			out = append(out, (s[i+1]-'0')<<6|(s[i+2]-'0')<<3|(s[i+3]-'0'))
			i += 3
			continue
		}
		out = append(out, s[i])
	}
	return string(out)
}

// toServer copies requests from the kernel to the socket. Several run at
// once: the kernel hands each request to one reader, and the server answers
// them in any order by their unique ids.
func (r *Relay) toServer() {
	defer r.wg.Done()
	buf := make([]byte, bufSize)
	for {
		n, err := unix.Read(r.dev, buf)
		switch err {
		case nil:
		case unix.EINTR, unix.EAGAIN:
			continue
		case unix.ENOENT:
			continue // the request was interrupted before we read it
		case unix.ENODEV:
			r.fail(errors.New("nodefsrelay: fuse connection ended"))
			return
		default:
			r.fail(fmt.Errorf("nodefsrelay: read /dev/fuse: %w", err))
			return
		}
		if err := sendAll(r.sock, buf[:n]); err != nil {
			r.fail(fmt.Errorf("nodefsrelay: send: %w", err))
			return
		}
	}
}

func sendAll(sock int, msg []byte) error {
	for {
		// MSG_NOSIGNAL: a dead peer is an error to handle, not SIGPIPE.
		_, err := unix.SendmsgN(sock, msg, nil, nil, unix.MSG_NOSIGNAL)
		if err == unix.EINTR {
			continue
		}
		return err
	}
}

// toKernel copies replies and notifications from the socket to the kernel.
func (r *Relay) toKernel() {
	defer r.wg.Done()
	buf := make([]byte, bufSize)
	for {
		n, _, flags, _, err := unix.Recvmsg(r.sock, buf, nil, 0)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			r.fail(fmt.Errorf("nodefsrelay: recv: %w", err))
			return
		}
		if n == 0 {
			r.fail(errors.New("nodefsrelay: server closed the channel"))
			return
		}
		if flags&unix.MSG_TRUNC != 0 {
			r.fail(fmt.Errorf("nodefsrelay: server message larger than %d bytes", len(buf)))
			return
		}
		if n >= 16 && binary.LittleEndian.Uint64(buf[8:16]) == 0 {
			// unique 0: a notification, not a reply. Writing one can block
			// (FUSE_NOTIFY_INVAL_INODE waits for the page locks of a READ
			// in flight), and that READ's reply would then wait for a free
			// copier: with every copier stuck in a notification, the guest
			// deadlocks. So notifications queue for their own writer, and
			// replies never wait behind them. A full queue drops one: they
			// only speed up cache expiry, the server never relies on them.
			select {
			case r.notes <- append([]byte(nil), buf[:n]...):
			default:
			}
			continue
		}
		err = writeDev(r.dev, buf[:n])
		switch err {
		case nil, unix.ENOENT:
			// ENOENT: a reply to a request the kernel already gave up on
			// (interrupted). Nothing to do.
		case unix.ENODEV:
			r.fail(errors.New("nodefsrelay: fuse connection ended"))
			return
		default:
			// A malformed message from the server fails that one message
			// in the kernel; the connection itself is still good.
		}
	}
}

func writeDev(dev int, msg []byte) error {
	for {
		_, err := unix.Write(dev, msg)
		if err != unix.EINTR {
			return err
		}
	}
}

// notifications writes the server's cache invalidations to the kernel, one
// at a time, off the reply path.
func (r *Relay) notifications() {
	defer r.wg.Done()
	for {
		select {
		case <-r.done:
			return
		case msg := <-r.notes:
			if writeDev(r.dev, msg) == unix.ENODEV {
				r.fail(errors.New("nodefsrelay: fuse connection ended"))
				return
			}
		}
	}
}

// fail ends the relay on the first error: the FUSE connection is aborted,
// so every pending and future request on the mount fails with ENOTCONN
// instead of waiting for a server that is gone, and the socket is shut down
// so the other direction stops too.
//
// TODO(P1): reconnect instead of aborting when the channel drops across a
// pause/resume or host-agent restart, re-walking handles by path.
func (r *Relay) fail(err error) {
	r.failOnce.Do(func() {
		r.err = err
		r.abort()
		unix.Shutdown(r.sock, unix.SHUT_RDWR)
		close(r.done)
	})
}

// abort aborts the FUSE connection through fusectl. Closing /dev/fuse
// would too, but not while our own readers sit in read(2) on it: they hold
// the file open, so the abort would wait for a request that never comes.
func (r *Relay) abort() {
	if r.connID == 0 {
		r.connID = connIDOf(r.target)
	}
	p := fmt.Sprintf("/sys/fs/fuse/connections/%d/abort", r.connID)
	if r.connID != 0 {
		if err := os.WriteFile(p, []byte("1"), 0); err == nil {
			return
		}
		// fusectl may not be mounted in a minimal guest.
		os.MkdirAll("/sys/fs/fuse/connections", 0o755)
		unix.Mount("fusectl", "/sys/fs/fuse/connections", "fusectl", 0, "")
		if err := os.WriteFile(p, []byte("1"), 0); err == nil {
			return
		}
	}
	// Last resort: a detached unmount with no users left destroys the
	// superblock, which aborts the connection as well.
	unix.Unmount(r.target, unix.MNT_DETACH)
}

// Done is closed when the relay stopped (channel lost, or Close).
func (r *Relay) Done() <-chan struct{} { return r.done }

// Err is why the relay stopped, once Done is closed.
func (r *Relay) Err() error {
	select {
	case <-r.done:
		return r.err
	default:
		return nil
	}
}

// Close aborts the connection, detaches the mount and releases the fds.
func (r *Relay) Close() error {
	r.closeOnce.Do(func() {
		r.fail(ErrClosed)
		unix.Unmount(r.target, unix.MNT_DETACH)
		r.wg.Wait()
		unix.Close(r.dev)
		unix.Close(r.sock)
	})
	return nil
}

// growSocketBuffers lets many messages be in flight; a unix seqpacket
// message must also fit the send buffer whole. Failure only costs speed.
func growSocketBuffers(fd int) {
	const want = 4 << 20
	if unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUFFORCE, want) != nil {
		unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUF, want)
	}
	if unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, want) != nil {
		unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, want)
	}
}
