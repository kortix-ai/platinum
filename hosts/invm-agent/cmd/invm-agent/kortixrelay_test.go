package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func relayWait[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(5 * time.Second):
		t.Fatal("relay fixture did not finish")
		return *new(T)
	}
}

func relayFixture(t *testing.T, dial func(context.Context) (net.Conn, error), idle time.Duration) (string, func()) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "relay.sock")
	l, cleanup, err := listenKortixRelay(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { err := serveKortixRelay(ctx, l, dial, idle); cleanup(); done <- err }()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			if err := relayWait(t, done); err != nil {
				t.Error(err)
			}
		})
	}
	t.Cleanup(stop)
	return path, stop
}

func relayClient(t *testing.T, path string) *net.UnixConn {
	t.Helper()
	c, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(5 * time.Second))
	return c
}

func TestKortixRelayRawBytesAndHalfClose(t *testing.T) {
	// The first 32 bytes are opaque too: no guest identity/preamble insertion.
	sentinel := bytes.Repeat([]byte{0xa5}, 32)
	request := append(sentinel, bytes.Repeat([]byte{0, 255, '\r', '\n'}, 20000)...)
	response := append(bytes.Repeat([]byte{0x5a}, 32), []byte("HTTP/1.1 200 OK\r\n\r\nraw\x00\xff")...)
	upstream, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	upstreamDone := make(chan error, 1)
	go func() {
		c, err := upstream.Accept()
		if err != nil {
			upstreamDone <- err
			return
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(5 * time.Second))
		got, err := io.ReadAll(c)
		if err == nil && !bytes.Equal(got, request) {
			err = errors.New("request bytes or sentinel changed")
		}
		if err == nil {
			_, err = c.Write(response)
		}
		if err == nil {
			err = c.(*net.TCPConn).CloseWrite()
		}
		upstreamDone <- err
	}()
	path, stop := relayFixture(t, func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", upstream.Addr().String())
	}, time.Second)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("socket mode: %v", info.Mode())
	}
	c := relayClient(t, path)
	if _, err = c.Write(request); err != nil {
		t.Fatal(err)
	}
	if err = c.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(c)
	if err != nil || !bytes.Equal(got, response) {
		t.Fatalf("response changed: len=%d err=%v", len(got), err)
	}
	if err := relayWait(t, upstreamDone); err != nil {
		t.Fatal(err)
	}
	stop()
	if _, err = os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("owned socket survived stop: %v", err)
	}
}

func TestKortixRelayConcurrentCapAndCancellation(t *testing.T) {
	peers := make(chan net.Conn, 16)
	path, stop := relayFixture(t, func(ctx context.Context) (net.Conn, error) { a, b := net.Pipe(); peers <- b; return a, nil }, time.Minute)
	clients := make([]*net.UnixConn, 8)
	upstreams := make([]net.Conn, 8)
	for i := range clients {
		clients[i] = relayClient(t, path)
		upstreams[i] = relayWait(t, peers)
		defer upstreams[i].Close()
	}
	// Every admitted stream is independent and can carry simultaneous traffic.
	results := make(chan error, 8)
	for i, c := range clients {
		go func(i int, c net.Conn) {
			p := upstreams[i]
			p.SetDeadline(time.Now().Add(5 * time.Second))
			want := []byte{byte(i), 0, 255}
			echoed := make(chan error, 1)
			go func() {
				b := make([]byte, len(want))
				_, err := io.ReadFull(p, b)
				if err == nil && !bytes.Equal(b, want) {
					err = errors.New("crossed streams")
				}
				if err == nil {
					_, err = p.Write(b)
				}
				echoed <- err
			}()
			_, err := c.Write(want)
			b := make([]byte, len(want))
			if err == nil {
				_, err = io.ReadFull(c, b)
			}
			if err == nil && !bytes.Equal(b, want) {
				err = errors.New("bad echo")
			}
			peerErr := <-echoed
			if err == nil {
				err = peerErr
			}
			results <- err
		}(i, c)
	}
	for range clients {
		if err := relayWait(t, results); err != nil {
			t.Fatal(err)
		}
	}
	ninth := relayClient(t, path)
	var b [1]byte
	if _, err := ninth.Read(b[:]); err == nil {
		t.Fatal("ninth active connection was not refused")
	} else if n, ok := err.(net.Error); ok && n.Timeout() {
		t.Fatal("ninth connection was queued, not refused")
	}
	select {
	case p := <-peers:
		p.Close()
		t.Fatal("ninth connection dialed upstream")
	default:
	}
	stop()
	for _, p := range upstreams {
		p.SetReadDeadline(time.Now().Add(time.Second))
		if _, err := p.Read(b[:]); err == nil {
			t.Fatal("cancel left upstream open")
		}
	}
	for _, c := range clients {
		if _, err := c.Read(b[:]); err == nil {
			t.Fatal("cancel left client open")
		}
	}
}

func TestKortixRelayDisconnectAndDialFailure(t *testing.T) {
	peers := make(chan net.Conn, 1)
	path, _ := relayFixture(t, func(context.Context) (net.Conn, error) { a, b := net.Pipe(); peers <- b; return a, nil }, time.Minute)
	c := relayClient(t, path)
	p := relayWait(t, peers)
	p.Close() // net.Pipe has no half-close; disconnect must close both legs.
	var b [1]byte
	if _, err := c.Read(b[:]); err == nil {
		t.Fatal("upstream disconnect left client open")
	}
	failedPath, _ := relayFixture(t, func(context.Context) (net.Conn, error) { return nil, errors.New("refused") }, time.Minute)
	failed := relayClient(t, failedPath)
	if _, err := failed.Read(b[:]); err == nil {
		t.Fatal("dial refusal left client open")
	}
}

func TestKortixRelayClientDisconnect(t *testing.T) {
	peers := make(chan net.Conn, 1)
	path, _ := relayFixture(t, func(context.Context) (net.Conn, error) { a, b := net.Pipe(); peers <- b; return a, nil }, time.Minute)
	c := relayClient(t, path)
	p := relayWait(t, peers)
	defer p.Close()
	c.Close()
	// EOF propagates upstream; absent CloseWrite support it closes immediately.
	p.SetReadDeadline(time.Now().Add(time.Second))
	var b [1]byte
	if _, err := p.Read(b[:]); err == nil {
		t.Fatal("client disconnect left upstream open")
	}
}

func TestKortixRelayIdleRefreshAndStall(t *testing.T) {
	peers := make(chan net.Conn, 1)
	const idle = 200 * time.Millisecond
	path, _ := relayFixture(t, func(context.Context) (net.Conn, error) { a, b := net.Pipe(); peers <- b; return a, nil }, idle)
	c := relayClient(t, path)
	p := relayWait(t, peers)
	defer p.Close()
	// Keep both legs busy for longer than the idle budget: no total timeout.
	for range 8 {
		done := make(chan error, 1)
		go func() {
			var b [1]byte
			_, err := p.Read(b[:])
			if err == nil {
				_, err = p.Write(b[:])
			}
			done <- err
		}()
		if _, err := c.Write([]byte{42}); err != nil {
			t.Fatal(err)
		}
		var b [1]byte
		if _, err := io.ReadFull(c, b[:]); err != nil || b[0] != 42 {
			t.Fatalf("active stream: %v", err)
		}
		if err := relayWait(t, done); err != nil {
			t.Fatal(err)
		}
		time.Sleep(idle / 4)
	}
	var b [1]byte
	if _, err := c.Read(b[:]); err == nil {
		t.Fatal("idle stream stayed open")
	} else if n, ok := err.(net.Error); ok && n.Timeout() {
		t.Fatal("only fixture deadline stopped idle stream")
	}
	p.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := p.Read(b[:]); err == nil {
		t.Fatal("idle stream left upstream open")
	}
}

func TestKortixRelayDialBudgetAndCancel(t *testing.T) {
	entered := make(chan time.Duration, 1)
	exited := make(chan error, 1)
	path, stop := relayFixture(t, func(ctx context.Context) (net.Conn, error) {
		deadline, ok := ctx.Deadline()
		if !ok {
			entered <- 0
		} else {
			entered <- time.Until(deadline)
		}
		<-ctx.Done()
		exited <- ctx.Err()
		return nil, ctx.Err()
	}, time.Minute)
	c := relayClient(t, path)
	budget := relayWait(t, entered)
	if budget < 4*time.Second || budget > 5*time.Second {
		t.Fatalf("dial budget=%v", budget)
	}
	stop()
	if err := relayWait(t, exited); !errors.Is(err, context.Canceled) {
		t.Fatalf("dial cancellation=%v", err)
	}
	var b [1]byte
	if _, err := c.Read(b[:]); err == nil {
		t.Fatal("cancelled dial left client open")
	}
}

func TestKortixRelayBindPreservesExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.sock")
	original, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer original.Close()
	before, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if l, cleanup, err := listenKortixRelay(path); err == nil {
		cleanup()
		l.Close()
		t.Fatal("replaced existing listener")
	}
	after, err := os.Lstat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("existing socket changed: %v", err)
	}
	c := relayClient(t, path)
	defer c.Close()
	original.SetDeadline(time.Now().Add(time.Second))
	accepted, err := original.Accept()
	if err != nil {
		t.Fatal(err)
	}
	accepted.Close()
	// Nor may a stale socket, regular file or symlink be removed.
	original.SetUnlinkOnClose(false)
	original.Close()
	if _, _, err := listenKortixRelay(path); err == nil {
		t.Fatal("stale socket was replaced")
	}
	os.Remove(path)
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := listenKortixRelay(path); err == nil {
		t.Fatal("regular file was replaced")
	}
	got, _ := os.ReadFile(path)
	if string(got) != "keep" {
		t.Fatal("existing file changed")
	}
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err := listenKortixRelay(link); err == nil {
		t.Fatal("symlink was replaced")
	}
	missing := filepath.Join(t.TempDir(), "missing", "relay.sock")
	if _, _, err := listenKortixRelay(missing); err == nil {
		t.Fatal("created missing parent")
	}
	if _, err := os.Stat(filepath.Dir(missing)); !os.IsNotExist(err) {
		t.Fatalf("helper created parent: %v", err)
	}
}

func TestKortixRelayCleanupPreservesReplacement(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.sock")
	l, cleanup, err := listenKortixRelay(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	replacement, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer replacement.Close()
	before, _ := os.Lstat(path)
	cleanup()
	after, err := os.Lstat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("cleanup removed replacement: %v", err)
	}
}

func TestKortixRelayMulticallRejectsArgsBeforeBoot(t *testing.T) {
	if os.Getenv("PT_TEST_RELAY_MAIN") == "1" {
		os.Args = append([]string{"/some/path/pt-kortix-relay"}, os.Args[3:]...)
		main()
		os.Exit(90)
	}
	for _, args := range [][]string{{"--help"}, {"--platform-boot-abi"}, {"--version"}, {"--destination", "other"}} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		cmd := exec.CommandContext(ctx, os.Args[0], append([]string{"-test.run=^TestKortixRelayMulticallRejectsArgsBeforeBoot$", "--"}, args...)...)
		cmd.Env = append(os.Environ(), "PT_TEST_RELAY_MAIN=1")
		out, err := cmd.CombinedOutput()
		cancel()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 2 || strings.TrimSpace(string(out)) != "usage: pt-kortix-relay" {
			t.Fatalf("%v: exit=%v output=%q", args, err, out)
		}
	}
}

func TestKortixRelayUpstreamHalfCloseAndReset(t *testing.T) {
	for _, reset := range []bool{false, true} {
		t.Run(map[bool]string{false: "half-close", true: "reset"}[reset], func(t *testing.T) {
			upstream, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer upstream.Close()
			path, _ := relayFixture(t, func(ctx context.Context) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "tcp", upstream.Addr().String())
			}, time.Second)
			c := relayClient(t, path)
			upstream.(*net.TCPListener).SetDeadline(time.Now().Add(5 * time.Second))
			accepted, err := upstream.Accept()
			if err != nil {
				t.Fatal(err)
			}
			p := accepted.(*net.TCPConn)
			defer p.Close()
			p.SetDeadline(time.Now().Add(5 * time.Second))
			if reset {
				p.SetLinger(0)
				p.Close()
				var b [1]byte
				if _, err := c.Read(b[:]); err == nil {
					t.Fatal("reset left client open")
				} else if n, ok := err.(net.Error); ok && n.Timeout() {
					t.Fatal("reset did not close client")
				}
				return
			}
			want := []byte("response\x00\xff")
			if _, err := p.Write(want); err != nil {
				t.Fatal(err)
			}
			if err := p.CloseWrite(); err != nil {
				t.Fatal(err)
			}
			got, err := io.ReadAll(c)
			if err != nil || !bytes.Equal(got, want) {
				t.Fatalf("upstream half-close: %q %v", got, err)
			}
			// Receiving EOF must not prevent the remaining request bytes going upstream.
			if _, err := c.Write(want); err != nil {
				t.Fatal(err)
			}
			if err := c.CloseWrite(); err != nil {
				t.Fatal(err)
			}
			got, err = io.ReadAll(p)
			if err != nil || !bytes.Equal(got, want) {
				t.Fatalf("client half still open: %q %v", got, err)
			}
		})
	}
}

func TestKortixRelayBlockedWriteAndOneWayIdle(t *testing.T) {
	for _, blocked := range []bool{true, false} {
		t.Run(map[bool]string{true: "blocked-write", false: "one-way-idle"}[blocked], func(t *testing.T) {
			peers := make(chan net.Conn, 1)
			const idle = 200 * time.Millisecond
			path, _ := relayFixture(t, func(context.Context) (net.Conn, error) { a, b := net.Pipe(); peers <- b; return a, nil }, idle)
			c := relayClient(t, path)
			p := relayWait(t, peers)
			defer p.Close()
			if blocked {
				// net.Pipe has no buffering. With nobody reading p, upstream Write blocks.
				if _, err := c.Write([]byte("cannot drain upstream")); err != nil {
					t.Fatal(err)
				}
			} else {
				// Busy upstream->client must not keep an idle client->upstream leg alive.
				writer := make(chan error, 1)
				go func() {
					for {
						if _, err := p.Write([]byte{7}); err != nil {
							writer <- err
							return
						}
						time.Sleep(idle / 10)
					}
				}()
				if _, err := io.Copy(io.Discard, c); err != nil {
					if n, ok := err.(net.Error); ok && n.Timeout() {
						t.Fatal("only fixture deadline stopped idle leg")
					}
				}
				relayWait(t, writer)
				return
			}
			var b [1]byte
			if _, err := c.Read(b[:]); err == nil {
				t.Fatal("blocked write stayed open")
			} else if n, ok := err.(net.Error); ok && n.Timeout() {
				t.Fatal("only fixture deadline stopped blocked write")
			}
			p.SetReadDeadline(time.Now().Add(time.Second))
			if _, err := p.Read(b[:]); err == nil {
				t.Fatal("blocked write left upstream open")
			}
		})
	}
}

func TestKortixRelayDialTimeoutExpires(t *testing.T) {
	expired := make(chan error, 1)
	path, _ := relayFixture(t, func(ctx context.Context) (net.Conn, error) { <-ctx.Done(); expired <- ctx.Err(); return nil, ctx.Err() }, time.Minute)
	c := relayClient(t, path)
	// Fixture budget exceeds the production five-second dial deadline.
	c.SetDeadline(time.Now().Add(7 * time.Second))
	var b [1]byte
	if _, err := c.Read(b[:]); err == nil {
		t.Fatal("expired dial left client open")
	} else if n, ok := err.(net.Error); ok && n.Timeout() {
		t.Fatal("only fixture deadline stopped dial")
	}
	if err := relayWait(t, expired); err != context.DeadlineExceeded {
		t.Fatalf("dial ended with %v", err)
	}
}

func TestKortixRelayFixedSocket(t *testing.T) {
	if kortixRelaySocket != "/run/platinum/kortix/relay.sock" {
		t.Fatalf("fixed socket=%q", kortixRelaySocket)
	}
}

func TestKortixRelayProcessSignals(t *testing.T) {
	if path := os.Getenv("PT_TEST_RELAY_SIGNAL_SOCKET"); path != "" {
		err := runKortixRelay(path, func(context.Context) (net.Conn, error) {
			a, b := net.Pipe()
			go func() { defer b.Close(); _, _ = io.Copy(b, b) }()
			return a, nil
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGKILL} {
		t.Run(sig.String(), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "relay.sock")
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestKortixRelayProcessSignals$")
			cmd.Env = append(os.Environ(), "PT_TEST_RELAY_SIGNAL_SOCKET="+path)
			var output bytes.Buffer
			cmd.Stdout = &output
			cmd.Stderr = &output
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- cmd.Wait() }()
			joined := false
			t.Cleanup(func() {
				if !joined {
					cmd.Process.Kill()
					relayWait(t, done)
				}
			})
			var c net.Conn
			var err error
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				c, err = net.DialTimeout("unix", path, 100*time.Millisecond)
				if err == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if err != nil {
				t.Fatalf("helper not listening: %v", err)
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(5 * time.Second))
			// An actual echo proves signal setup, bind, chmod and active splice readiness.
			if _, err := c.Write([]byte("ready")); err != nil {
				t.Fatal(err)
			}
			got := make([]byte, 5)
			if _, err := io.ReadFull(c, got); err != nil || string(got) != "ready" {
				t.Fatalf("ready echo=%q err=%v", got, err)
			}
			before, err := os.Lstat(path)
			if err != nil {
				t.Fatal(err)
			}
			if before.Mode().Perm() != 0600 {
				t.Fatalf("mode=%v", before.Mode())
			}
			if err := cmd.Process.Signal(sig); err != nil {
				t.Fatal(err)
			}
			waitErr := relayWait(t, done)
			joined = true
			if sig == syscall.SIGKILL {
				var exit *exec.ExitError
				if !errors.As(waitErr, &exit) || !exit.Sys().(syscall.WaitStatus).Signaled() {
					t.Fatalf("SIGKILL result=%v output=%q", waitErr, output.String())
				}
				after, err := os.Lstat(path)
				if err != nil || !os.SameFile(before, after) {
					t.Fatalf("crash stale inode missing/changed: %v", err)
				}
				if l, cleanup, err := listenKortixRelay(path); err == nil {
					cleanup()
					l.Close()
					t.Fatal("crash stale socket replaced")
				}
				after, err = os.Lstat(path)
				if err != nil || !os.SameFile(before, after) {
					t.Fatalf("refusal changed stale inode: %v", err)
				}
			} else {
				if waitErr != nil {
					t.Fatalf("graceful exit=%v output=%q", waitErr, output.String())
				}
				if _, err := os.Lstat(path); !os.IsNotExist(err) {
					t.Fatalf("graceful exit left socket: %v", err)
				}
			}
			var b [1]byte
			if _, err := c.Read(b[:]); err == nil {
				t.Fatal("process exit left active client open")
			} else if n, ok := err.(net.Error); ok && n.Timeout() {
				t.Fatal("only fixture deadline closed client")
			}
		})
	}
}
