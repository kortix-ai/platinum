package client2

import (
	"crypto/tls"
	"net"
	"testing"
	"time"
)

// A client whose reader is behind (here held on its frame queue; under
// load, a CPU-starved process that does not schedule it) leaves metad's
// ping replies unread in the socket. metad answered: the connection is not
// dropped as "metad silent", and its chunk requests are not cut off.
// Before: dropped once the reader had stamped nothing for deadAfter (1.2 s
// here), as TestUploadTimeoutPerChunk saw under -race on a loaded runner.
func TestUnreadReplyIsNotSilence(t *testing.T) {
	f, err := RunFake("127.0.0.1:0", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	mk := func(id string) *Client {
		c, err := New(Config{Metad: f.Ops.Addr().String(), HTTP: f.HTTP.Addr().String(), Vol: "t", Cache: t.TempDir(), ID: id, Mountpoint: "/x",
			ReqTimeout: 3 * time.Second, NoLeases: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		return c
	}
	a, b := mk("a"), mk("b")
	t.Cleanup(func() { a.Close(); b.Close(); f.Close() })
	_, deadAfter := a.k.silence()
	r0 := a.stats.reconnects.Load()

	// a's reader takes the event of b's create and then waits on a's frame
	// queue: everything metad sends a after it stays in the socket
	func() {
		a.fqmu.Lock()
		defer a.fqmu.Unlock() // also on t.Fatal: Close waits on it
		create(t, b, "x")
		time.Sleep(2*deadAfter + time.Second)
	}()

	if n := a.stats.deadConns.Load(); n != 0 {
		t.Fatalf("metad answered every ping, yet the client called it silent %d times", n)
	}
	if r := a.stats.reconnects.Load(); r != r0 {
		t.Fatalf("connection dropped and redialed %d times", r-r0)
	}
	if p := a.stats.pings.Load(); p < 2 {
		t.Fatalf("%d pings in %v of silence: the test did not exercise the health check", p, 2*deadAfter)
	}
}

// lastDataRecv sees bytes the kernel took and nobody read, through a TLS
// wrapper too.
func TestLastDataRecvUnread(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	acc := make(chan net.Conn, 1)
	go func() {
		s, _ := ln.Accept()
		acc <- s
	}()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	s := <-acc
	defer s.Close()
	time.Sleep(300 * time.Millisecond)
	before, ok := lastDataRecv(c)
	if !ok {
		t.Fatal("no TCP_INFO on a TCP connection")
	}
	if age := time.Since(before); age < 200*time.Millisecond {
		t.Fatalf("nothing sent yet, but data seen %v ago", age)
	}
	sent := time.Now()
	if _, err := s.Write([]byte("pong")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	for _, nc := range []net.Conn{c, tls.Client(c, &tls.Config{})} {
		// the latest the kernel's clock allows: never before the bytes left
		at, ok := lastDataRecv(nc)
		if !ok || at.Before(sent) || !at.After(before) {
			t.Fatalf("%T: unread data not seen (ok=%v, %v ago, sent %v ago)", nc, ok, time.Since(at), time.Since(sent))
		}
	}
}
