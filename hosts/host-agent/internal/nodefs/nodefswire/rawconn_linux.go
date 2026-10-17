package nodefswire

import (
	"errors"
	"io"
	"net"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Blocking turns a socket connection into one driven by blocking system
// calls on its own thread, the way both ends drive /dev/fuse and go-fuse's
// socket. Through Go's netpoller every frame would be a park and a wakeup
// that needs a free P, and with the Ps held by threads blocked in FUSE
// reads that wait cost about 200 µs per round trip on a 2-vCPU node
// (measured: stat 255 µs against 60 µs blocking). Call it after the
// handshake (which uses deadlines). It takes ownership of c; a connection
// that is not a socket (net.Pipe) is returned as is.
func Blocking(c net.Conn) net.Conn {
	sc, ok := c.(syscall.Conn)
	if !ok {
		return c
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return c
	}
	fd := -1
	raw.Control(func(f uintptr) {
		if d, err := syscall.Dup(int(f)); err == nil {
			fd = d
		}
	})
	if fd < 0 {
		return c
	}
	syscall.CloseOnExec(fd)
	// O_NONBLOCK is shared with c's descriptor, which is closed right
	// after: nothing else uses it.
	if err := syscall.SetNonblock(fd, false); err != nil {
		syscall.Close(fd)
		return c
	}
	c.Close()
	return &rawConn{fd: fd, local: c.LocalAddr(), remote: c.RemoteAddr()}
}

// rawConn is a connected stream socket used with blocking calls. Close
// shuts the socket down, which wakes a thread blocked on it, and closes the
// fd once no call is using it, so a number in use is never reused.
type rawConn struct {
	fd            int
	mu            sync.RWMutex
	closed        bool
	shut          sync.Once
	local, remote net.Addr
}

var errClosed = errors.New("nodefswire: use of closed connection")

func (c *rawConn) Read(b []byte) (int, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed {
		return 0, errClosed
	}
	for {
		n, err := syscall.Read(c.fd, b)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return 0, err
		}
		if n == 0 && len(b) > 0 {
			return 0, io.EOF
		}
		return n, nil
	}
}

func (c *rawConn) Write(b []byte) (int, error) {
	return c.writev([][]byte{b})
}

// WriteFrame writes a header and its payload with one writev.
func (c *rawConn) WriteFrame(hdr, payload []byte) error {
	_, err := c.writev([][]byte{hdr, payload})
	return err
}

func (c *rawConn) writev(bufs [][]byte) (int, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed {
		return 0, errClosed
	}
	total := 0
	for len(bufs) > 0 {
		iov := make([]syscall.Iovec, 0, len(bufs))
		for _, b := range bufs {
			if len(b) > 0 {
				v := syscall.Iovec{Base: &b[0]}
				v.SetLen(len(b))
				iov = append(iov, v)
			}
		}
		if len(iov) == 0 {
			return total, nil
		}
		// A dead peer is EPIPE: Go's runtime turns SIGPIPE on any fd but
		// stdout and stderr into the error.
		n, _, e := syscall.Syscall(syscall.SYS_WRITEV, uintptr(c.fd), uintptr(unsafe.Pointer(&iov[0])), uintptr(len(iov)))
		if e == syscall.EINTR {
			continue
		}
		if e != 0 {
			return total, e
		}
		total += int(n)
		// Drop what was written.
		k := int(n)
		for len(bufs) > 0 && k >= len(bufs[0]) {
			k -= len(bufs[0])
			bufs = bufs[1:]
		}
		if len(bufs) > 0 {
			bufs[0] = bufs[0][k:]
		}
	}
	return total, nil
}

func (c *rawConn) Close() error {
	c.shut.Do(func() {
		syscall.Shutdown(c.fd, syscall.SHUT_RDWR)
		go func() {
			c.mu.Lock() // waits for calls in progress, which the shutdown ends
			c.closed = true
			syscall.Close(c.fd)
			c.mu.Unlock()
		}()
	})
	return nil
}

func (c *rawConn) LocalAddr() net.Addr  { return c.local }
func (c *rawConn) RemoteAddr() net.Addr { return c.remote }

func (c *rawConn) SetDeadline(t time.Time) error {
	if err := c.SetReadDeadline(t); err != nil {
		return err
	}
	return c.SetWriteDeadline(t)
}

func (c *rawConn) SetReadDeadline(t time.Time) error { return c.timeout(syscall.SO_RCVTIMEO, t) }

func (c *rawConn) SetWriteDeadline(t time.Time) error { return c.timeout(syscall.SO_SNDTIMEO, t) }

// timeout sets a socket timeout for blocking calls from a deadline (zero:
// none). It bounds each call, which is all the ends need: a write that
// must not hang forever.
func (c *rawConn) timeout(opt int, t time.Time) error {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed {
		return errClosed
	}
	var tv syscall.Timeval
	if !t.IsZero() {
		d := time.Until(t)
		if d < time.Millisecond {
			d = time.Millisecond
		}
		tv = syscall.NsecToTimeval(int64(d))
	}
	return syscall.SetsockoptTimeval(c.fd, syscall.SOL_SOCKET, opt, &tv)
}

// FrameWriter is a connection that writes a frame in one call.
type FrameWriter interface {
	WriteFrame(hdr, payload []byte) error
}
