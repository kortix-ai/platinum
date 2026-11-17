//go:build linux

package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// listenBacklog0 listens on dir/vsock.sock with a backlog of 0: one pending
// connection fills it, and the next connect is refused with EAGAIN, as CH's
// vsock socket refused every caller on prod node-5 (2026-11-02).
func listenBacklog0(t *testing.T, dir string) net.Listener {
	t.Helper()
	path := filepath.Join(dir, "vsock.sock")
	fd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Bind(fd, &syscall.SockaddrUnix{Name: path}); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Listen(fd, 0); err != nil {
		t.Fatal(err)
	}
	f := os.NewFile(uintptr(fd), path)
	ln, err := net.FileListener(f)
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln
}

// serveCH answers each connection's CONNECT line with OK (answer) or never
// (!answer), and keeps every connection open until the test ends.
func serveCH(t *testing.T, ln net.Listener, answer bool) {
	var mu sync.Mutex
	var conns []net.Conn
	t.Cleanup(func() {
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			c.Close()
		}
	})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
			if answer {
				go func() {
					line, _ := bufio.NewReader(c).ReadString('\n')
					if strings.HasPrefix(line, "CONNECT ") {
						fmt.Fprintf(c, "OK 1\n")
					}
				}()
			}
		}
	}()
}

// A connect refused because the listen backlog is full is a transient: the
// dial backs off and retries within its budget, and connects once the
// backlog drains.
func TestDialGuestVsockRidesOutAFullBacklog(t *testing.T) {
	dir := t.TempDir()
	ln := listenBacklog0(t, dir)
	path := filepath.Join(dir, "vsock.sock")
	var held []net.Conn
	defer func() {
		for _, c := range held {
			c.Close()
		}
	}()
	for len(held) < 8 {
		c, err := net.DialTimeout("unix", path, 100*time.Millisecond)
		if err != nil {
			if !errors.Is(err, syscall.EAGAIN) {
				t.Fatal(err)
			}
			break
		}
		held = append(held, c)
	}
	if _, err := net.DialTimeout("unix", path, 100*time.Millisecond); !errors.Is(err, syscall.EAGAIN) {
		t.Skipf("could not fill the listen backlog (%v)", err)
	}
	time.AfterFunc(400*time.Millisecond, func() { serveCH(t, ln, true) })
	t0 := time.Now()
	conn, err := dialGuestVsock(dir, guestPort, 3*time.Second)
	if err != nil {
		t.Fatalf("dial through a backlog that drains after 400ms: %v", err)
	}
	conn.Close()
	if d := time.Since(t0); d < 300*time.Millisecond || d > 2*time.Second {
		t.Fatalf("connected after %s", d)
	}

	// A backlog that never drains fails within the budget, and says so.
	dir2 := t.TempDir()
	listenBacklog0(t, dir2)
	path2 := filepath.Join(dir2, "vsock.sock")
	for i := 0; i < 8; i++ {
		c, err := net.DialTimeout("unix", path2, 100*time.Millisecond)
		if err != nil {
			break
		}
		held = append(held, c)
	}
	t0 = time.Now()
	_, err = dialGuestVsock(dir2, guestPort, 500*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "unreachable after 500ms") || !strings.Contains(err.Error(), "listen backlog full") {
		t.Fatalf("err = %v", err)
	}
	if d := time.Since(t0); d > 700*time.Millisecond {
		t.Fatalf("a 500ms dial took %s", d)
	}
}

// A guest that takes the CONNECT and never answers costs the caller its
// budget, not the 2 s CONNECT wait on top of it.
func TestDialGuestVsockKeepsToItsBudget(t *testing.T) {
	dir := t.TempDir()
	ln, err := net.Listen("unix", filepath.Join(dir, "vsock.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	serveCH(t, ln, false)
	t0 := time.Now()
	_, err = dialGuestVsock(dir, guestPort, 700*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "unreachable after 700ms") {
		t.Fatalf("err = %v", err)
	}
	if d := time.Since(t0); d > 900*time.Millisecond {
		t.Fatalf("a 700ms dial took %s", d)
	}
}

func TestVsockBackoff(t *testing.T) {
	for n, base := range map[int]time.Duration{1: 10 * time.Millisecond, 2: 20 * time.Millisecond, 5: 160 * time.Millisecond, 6: 320 * time.Millisecond, 40: 320 * time.Millisecond} {
		for i := 0; i < 20; i++ {
			if d := vsockBackoff(n); d < base || d > base+base/2 {
				t.Fatalf("vsockBackoff(%d) = %s, want %s..%s", n, d, base, base+base/2)
			}
		}
	}
}

// The readiness cadence changes only the pause: transient EOF/malformed
// CONNECT replies still retry, and a successful reply leaves the socket usable.
func TestDialGuestVsockReadinessRetries(t *testing.T) {
	dir := t.TempDir()
	ln, err := net.Listen("unix", filepath.Join(dir, "vsock.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	done := make(chan error, 1)
	go func() {
		for attempt := 0; attempt < 3; attempt++ {
			c, err := ln.Accept()
			if err != nil {
				done <- err
				return
			}
			line, err := bufio.NewReader(c).ReadString('\n')
			if err != nil || line != fmt.Sprintf("CONNECT %d\n", guestPort) {
				c.Close()
				done <- fmt.Errorf("CONNECT %q: %v", line, err)
				return
			}
			switch attempt {
			case 0: // guest transport not yet answering
			case 1:
				fmt.Fprint(c, "not ready\n")
			case 2:
				fmt.Fprint(c, "OK 1\npayload")
			}
			c.Close()
		}
		done <- nil
	}()
	conn, err := dialGuestVsockWithPause(dir, guestPort, time.Second, 5*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	b := make([]byte, 7)
	if _, err := io.ReadFull(conn, b); err != nil || string(b) != "payload" {
		t.Fatalf("payload = %q, %v", b, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
