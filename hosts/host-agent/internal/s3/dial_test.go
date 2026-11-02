package s3

import (
	"context"
	"net"
	"testing"
	"time"
)

// A black-holed IPv6 address (the 100::/64 discard prefix) next to a working
// IPv4 listener must not add latency to a new connection, now or later.
func TestDialSurvivesBlackholedIPv6(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())

	// The v6 attempt hangs until its context ends, as a dropped SYN does.
	var d net.Dialer
	sd := newStackDialer()
	sd.lookup = func(context.Context, string) ([]net.IP, error) {
		return []net.IP{net.ParseIP("100::1"), net.ParseIP("127.0.0.1")}, nil
	}
	sd.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if h, _, _ := net.SplitHostPort(addr); net.ParseIP(h).To4() == nil {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return d.DialContext(ctx, network, addr)
	}

	for i := 0; i < 3; i++ {
		start := time.Now()
		c, err := sd.DialContext(context.Background(), "tcp", net.JoinHostPort("s3.test", port))
		el := time.Since(start)
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		c.Close()
		if el > 100*time.Millisecond {
			t.Fatalf("dial %d took %v with IPv6 black-holed", i, el)
		}
		if i == 0 && !sd.isV6Bad("s3.test") {
			t.Fatal("IPv6 loss was not remembered")
		}
		if i > 0 && el > 20*time.Millisecond {
			t.Fatalf("dial %d took %v after IPv6 was marked bad; want IPv4 first", i, el)
		}
	}
}

func TestDialIPv6OnlyHost(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skip("no IPv6 loopback")
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	sd := newStackDialer()
	sd.lookup = func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("::1")}, nil }
	c, err := sd.DialContext(context.Background(), "tcp", net.JoinHostPort("v6.test", port))
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	if sd.isV6Bad("v6.test") {
		t.Fatal("v6-only host must not be marked")
	}
}
