package main

import (
	"io"
	"net"
	"testing"
	"time"
)

// tcpPair is two ends of one loopback TCP connection: real sockets, so
// CloseWrite and deadlines behave as they do on the hijacked client conn and
// the guest's unix socket.
func tcpPair(t *testing.T) (net.Conn, net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		c, _ := ln.Accept()
		accepted <- c
	}()
	a, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	b := <-accepted
	if b == nil {
		t.Fatal("accept failed")
	}
	t.Cleanup(func() { a.Close(); b.Close() })
	return a, b
}

func withPTYRelayDrain(t *testing.T, d time.Duration) {
	t.Helper()
	old := ptyRelayDrainNs.Swap(int64(d))
	t.Cleanup(func() { ptyRelayDrainNs.Store(old) })
}

// runRelay starts relayPTY as the handler does (the guest side wrapped like
// every dialGuestVsock conn) and returns a channel closed when it returns,
// after which both conns are closed exactly as the handler's defers do.
//
// A relay still running at the end of its test is ended and waited for by a
// cleanup registered here, after withPTYRelayDrain's, so it runs before the
// drain is restored: otherwise the relay, woken by the conns closing, read
// ptyRelayDrain while the restore wrote it (a -race failure on CI,
// 2026-11-15, TestPTYRelayLeavesALiveSessionAlone).
func runRelay(t *testing.T, clientRelay, guestRelay net.Conn) <-chan struct{} {
	t.Helper()
	ended := make(chan struct{})
	gc := &guestConn{Conn: guestRelay}
	go func() {
		relayPTY(clientRelay, clientRelay, gc)
		gc.Close()
		clientRelay.Close()
		close(ended)
	}()
	t.Cleanup(func() {
		clientRelay.Close()
		guestRelay.Close()
		<-ended
	})
	return ended
}

// A guest agent that reads the client's EOF and then neither closes nor writes
// again used to hold the relay (its goroutines and both descriptors) until the
// VM stopped. The trailing output it sent first still reaches the client.
func TestPTYRelayEndsWhenTheGuestIgnoresEOF(t *testing.T) {
	withPTYRelayDrain(t, 300*time.Millisecond)
	clientSide, clientRelay := tcpPair(t)
	guestRelay, guestSide := tcpPair(t)
	ended := runRelay(t, clientRelay, guestRelay)

	go func() {
		_, _ = io.ReadAll(guestSide)          // the client's input, to its EOF
		_, _ = guestSide.Write([]byte("bye")) // trailing output, then silence; never closes
	}()
	if _, err := clientSide.Write([]byte("exit\n")); err != nil {
		t.Fatal(err)
	}
	if err := clientSide.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	_ = clientSide.SetReadDeadline(time.Now().Add(5 * time.Second))
	got, err := io.ReadAll(clientSide)
	if err != nil {
		t.Fatalf("client read: %v (got %q)", err, got)
	}
	if string(got) != "bye" {
		t.Fatalf("client got %q, want the guest's trailing output %q", got, "bye")
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("relay still running 5s after the client's EOF: the guest never closed and nothing bounded the wait")
	}
}

// The other direction: the guest ended its session, and a client that never
// closes its side must not keep the relay either.
func TestPTYRelayEndsWhenTheClientNeverCloses(t *testing.T) {
	withPTYRelayDrain(t, 300*time.Millisecond)
	clientSide, clientRelay := tcpPair(t)
	guestRelay, guestSide := tcpPair(t)
	ended := runRelay(t, clientRelay, guestRelay)

	if _, err := guestSide.Write([]byte("logout")); err != nil {
		t.Fatal(err)
	}
	guestSide.Close()
	_ = clientSide.SetReadDeadline(time.Now().Add(5 * time.Second))
	got, err := io.ReadAll(clientSide)
	if err != nil || string(got) != "logout" {
		t.Fatalf("client got %q, %v; want the guest's output then EOF", got, err)
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("relay still running 5s after the guest closed: the client never closed and nothing bounded the wait")
	}
}

// A session in use is not cut: both directions stay open past the drain
// interval while neither side has finished.
func TestPTYRelayLeavesALiveSessionAlone(t *testing.T) {
	withPTYRelayDrain(t, 100*time.Millisecond)
	clientSide, clientRelay := tcpPair(t)
	guestRelay, guestSide := tcpPair(t)
	ended := runRelay(t, clientRelay, guestRelay)

	time.Sleep(300 * time.Millisecond)
	if _, err := clientSide.Write([]byte("ls\n")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 3)
	_ = guestSide.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(guestSide, buf); err != nil || string(buf) != "ls\n" {
		t.Fatalf("guest got %q, %v", buf, err)
	}
	if _, err := guestSide.Write([]byte("ok")); err != nil {
		t.Fatal(err)
	}
	_ = clientSide.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(clientSide, buf[:2]); err != nil || string(buf[:2]) != "ok" {
		t.Fatalf("client got %q, %v", buf[:2], err)
	}
	select {
	case <-ended:
		t.Fatal("relay ended while both directions were open")
	default:
	}
}
