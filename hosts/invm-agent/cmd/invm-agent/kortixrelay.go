package main

// Explicit image-supervisor multicall, never started by guest init. This is a
// raw byte bridge, not an identity boundary: neither the socket mode nor any
// guest-supplied bytes establish which sandbox the host is serving.

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/mdlayher/vsock"
)

const (
	kortixRelaySocket      = "/run/platinum/kortix/relay.sock"
	kortixRelayPort        = 18061
	kortixRelayLimit       = 8
	kortixRelayDialTimeout = 5 * time.Second
	kortixRelayIdleTimeout = 600 * time.Second
)

func maybeRunKortixRelay() {
	if len(os.Args) == 0 || filepath.Base(os.Args[0]) != "pt-kortix-relay" {
		return
	}
	if len(os.Args) != 1 {
		fmt.Fprintln(os.Stderr, "usage: pt-kortix-relay")
		os.Exit(2)
	}
	err := runKortixRelay(kortixRelaySocket, dialKortixRelay)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pt-kortix-relay: %v\n", err)
		os.Exit(1)
	}
	os.Exit(0)
}

// path/dial are internal fixture seams, never CLI or environment options.
func runKortixRelay(path string, dial func(context.Context) (net.Conn, error)) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	l, cleanup, err := listenKortixRelay(path)
	if err != nil {
		return err
	}
	defer cleanup()
	return serveKortixRelay(ctx, l, dial, kortixRelayIdleTimeout)
}

// The image must provide /run/platinum/kortix owned by the daemon user,
// leaving provider-owned /run/platinum unchanged. Bind fails for every existing
// entry, including a stale socket. Never unlink on startup, and only remove the
// inode we bound during shutdown.
func listenKortixRelay(path string) (*net.UnixListener, func(), error) {
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, nil, err
	}
	l.SetUnlinkOnClose(false)
	own, err := os.Lstat(path)
	if err != nil {
		l.Close()
		return nil, nil, err
	}
	cleanup := func() {
		l.Close()
		if current, err := os.Lstat(path); err == nil && os.SameFile(own, current) {
			_ = os.Remove(path)
		}
	}
	if err := os.Chmod(path, 0600); err != nil {
		cleanup()
		return nil, nil, err
	}
	return l, cleanup, nil
}

// vsock v1.2.1 has no DialContext. Stop waiting at the caller's deadline and
// close a late result. Bound outstanding library calls too, so repeated dial
// timeouts cannot accumulate unbounded goroutines if the kernel stalls.
var kortixRelayDials = make(chan struct{}, kortixRelayLimit)

func dialKortixRelay(ctx context.Context) (net.Conn, error) {
	select {
	case kortixRelayDials <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	type result struct {
		conn net.Conn
		err  error
	}
	ready := make(chan result)
	go func() {
		defer func() { <-kortixRelayDials }()
		c, err := vsock.Dial(vsock.Host, kortixRelayPort, nil)
		// Do not box a nil *vsock.Conn in a non-nil net.Conn interface.
		if err != nil {
			select {
			case ready <- result{err: err}:
			case <-ctx.Done():
			}
			return
		}
		select {
		case ready <- result{conn: c}:
		case <-ctx.Done():
			c.Close()
		}
	}()
	select {
	case r := <-ready:
		return r.conn, r.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func serveKortixRelay(ctx context.Context, l net.Listener, dial func(context.Context) (net.Conn, error), idle time.Duration) error {
	ctx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	stop := context.AfterFunc(ctx, func() { l.Close() })
	defer func() { cancel(); l.Close(); workers.Wait(); stop() }()
	slots := make(chan struct{}, kortixRelayLimit)
	for {
		client, err := l.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			workers.Go(func() {
				defer func() { <-slots }()
				defer client.Close()
				stopClient := context.AfterFunc(ctx, func() { client.Close() })
				defer stopClient()
				dialCtx, stopDial := context.WithTimeout(ctx, kortixRelayDialTimeout)
				upstream, err := dial(dialCtx)
				stopDial()
				if err != nil {
					return
				}
				spliceKortixRelay(ctx, client, upstream, idle)
			})
		default:
			client.Close()
		}
	}
}

// Plain io.Copy with rolling per-operation deadlines. Wrapping net.Conn keeps
// ReaderFrom/WriterTo fast paths from bypassing the idle deadline refresh.
// A clean EOF shuts down only the opposite write half: HTTP responses must
// still drain after a client CloseWrite. Errors/cancellation close both legs.
type kortixRelayIdleConn struct {
	net.Conn
	idle time.Duration
}

func (c kortixRelayIdleConn) Read(p []byte) (int, error) {
	if err := c.SetReadDeadline(time.Now().Add(c.idle)); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}
func (c kortixRelayIdleConn) Write(p []byte) (int, error) {
	if err := c.SetWriteDeadline(time.Now().Add(c.idle)); err != nil {
		return 0, err
	}
	return c.Conn.Write(p)
}

func spliceKortixRelay(ctx context.Context, a, b net.Conn, idle time.Duration) {
	closeBoth := func() { a.Close(); b.Close() }
	defer closeBoth()
	stop := context.AfterFunc(ctx, closeBoth)
	defer stop()
	done := make(chan error, 2)
	copyLeg := func(dst, src net.Conn) {
		_, err := io.Copy(kortixRelayIdleConn{dst, idle}, kortixRelayIdleConn{src, idle})
		if err == nil {
			if cw, ok := dst.(interface{ CloseWrite() error }); ok {
				err = cw.CloseWrite()
			} else {
				err = io.ErrClosedPipe
			}
		}
		done <- err
	}
	go copyLeg(a, b)
	go copyLeg(b, a)
	if err := <-done; err != nil {
		closeBoth()
	}
	<-done
}
