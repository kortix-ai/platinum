package nodefs

import (
	"bytes"
	"context"
	"encoding/binary"
	"math/rand"
	"net"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

// The framing fuzz: a hostile guest writes malformed frames. Whatever it
// sends, its own connection is closed and its session (if it got one) is
// ended, while the server, and another guest on the same hub, carry on.
func TestMalformedFramesCloseOnlyTheirSession(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub(Config{HandshakeTimeout: 500 * time.Millisecond})
	good := mountGuest(t, hub, Options{Root: root})
	if err := writeFile(good.path("ok"), []byte("before"), 0o644); err != nil {
		t.Fatal(err)
	}
	peer, id := grantRaw(t, Options{Root: root})
	seed := time.Now().UnixNano()
	rnd := rand.New(rand.NewSource(seed))
	t.Logf("seed %d", seed)

	validReq := func(op uint32, unique uint64, body []byte) []byte {
		msg := make([]byte, 40+len(body))
		binary.LittleEndian.PutUint32(msg[0:], uint32(len(msg)))
		binary.LittleEndian.PutUint32(msg[4:], op)
		binary.LittleEndian.PutUint64(msg[8:], unique)
		binary.LittleEndian.PutUint64(msg[16:], 1)
		copy(msg[40:], body)
		return msg
	}
	initBody := make([]byte, 64)
	binary.LittleEndian.PutUint32(initBody[0:], 7)
	binary.LittleEndian.PutUint32(initBody[4:], 38)
	binary.LittleEndian.PutUint32(initBody[8:], 128<<10)

	const rounds = 300
	for i := 0; i < rounds; i++ {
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
		var out bytes.Buffer
		kind := rnd.Intn(9)
		hello := nodefswire.AppendFrame(nil, nodefswire.Hello, 0, 0, nodefswire.HelloMsg{Attachment: id}.Encode())
		switch kind {
		case 0: // garbage instead of HELLO (sometimes too short: the handshake times out)
			if rnd.Intn(10) == 0 {
				b := make([]byte, 1+rnd.Intn(23))
				rnd.Read(b)
				out.Write(b)
			} else {
				out.Write(garbage(rnd))
			}
		case 1: // HELLO with bytes flipped
			b := append([]byte(nil), hello...)
			b[rnd.Intn(len(b))] ^= byte(1 + rnd.Intn(255))
			out.Write(b)
		default:
			out.Write(hello)
			seq := uint64(1)
			if rnd.Intn(2) == 0 {
				out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq, 0, validReq(nodefswire.OpInit, 1, initBody)))
				seq++
			}
			switch kind {
			case 2: // bad version / flags / huge length / unknown type
				var hb [nodefswire.HeaderLen]byte
				nodefswire.PutHeader(hb[:], nodefswire.Header{Len: 8, Type: nodefswire.Request, Seq: seq})
				switch rnd.Intn(4) {
				case 0:
					hb[4] = 99
				case 1:
					hb[6] = 1
				case 2:
					binary.LittleEndian.PutUint32(hb[0:], nodefswire.MaxPayload+1+uint32(rnd.Intn(1<<30)))
				case 3:
					hb[5] = nodefswire.Note + 1 + byte(rnd.Intn(200))
				}
				out.Write(hb[:])
				out.Write(make([]byte, 8))
			case 3: // a sequence gap
				out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq+1+uint64(rnd.Intn(100)), 0, validReq(3, 2, nil)))
			case 4: // inner FUSE length disagrees with the frame
				m := validReq(3, 2, make([]byte, 16))
				binary.LittleEndian.PutUint32(m[0:], uint32(len(m)+1+rnd.Intn(1000)))
				out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq, 0, m))
			case 5: // too short for a FUSE header, or unique 0
				if rnd.Intn(2) == 0 {
					out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq, 0, make([]byte, rnd.Intn(40))))
				} else {
					out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq, 0, validReq(3, 0, nil)))
				}
			case 6: // a frame type the server never accepts
				typ := []uint8{nodefswire.Hello, nodefswire.Welcome, nodefswire.Reject, nodefswire.Reply, nodefswire.End}[rnd.Intn(5)]
				out.Write(nodefswire.AppendFrame(nil, typ, seq, 0, []byte("x")))
			case 7: // a duplicate unique in flight, then garbage
				out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq, 0, validReq(3, 7, nil)))
				out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq+1, 0, validReq(3, 7, nil)))
				out.Write(garbage(rnd))
			case 8: // random FUSE opcode and body behind a valid header
				body := make([]byte, rnd.Intn(300))
				rnd.Read(body)
				out.Write(nodefswire.AppendFrame(nil, nodefswire.Request, seq, 0, validReq(uint32(rnd.Intn(60)), 3, body)))
				out.Write(garbage(rnd))
			}
		}
		go func() { cli.Write(out.Bytes()) }()
		r := <-ch
		// The connection must end, from the server's side, without our help.
		closed := make(chan struct{})
		go func() {
			buf := make([]byte, 64<<10)
			cli.SetReadDeadline(time.Now().Add(10 * time.Second))
			for {
				if _, err := cli.Read(buf); err != nil {
					if ne, ok := err.(net.Error); ok && ne.Timeout() {
						return
					}
					close(closed)
					return
				}
			}
		}()
		if r.err == nil {
			select {
			case <-r.s.Done():
			case <-time.After(10 * time.Second):
				t.Fatalf("round %d (kind %d): session survived malformed frames", i, kind)
			}
		}
		select {
		case <-closed:
		case <-time.After(10 * time.Second):
			t.Fatalf("round %d (kind %d): server kept the connection open", i, kind)
		}
		cli.Close()
	}
	if err := writeFile(good.path("ok"), []byte("after"), 0o644); err != nil {
		t.Fatalf("good guest after the fuzz: %v", err)
	}
	if got, err := readFile(good.path("ok")); err != nil || string(got) != "after" {
		t.Fatalf("good guest reads %q, %v", got, err)
	}
	waitFor(t, "hostile sessions to go", 5*time.Second, func() bool { return hub.Sessions() == 1 })
}

// garbage is random bytes that are never a valid frame header.
func garbage(rnd *rand.Rand) []byte {
	b := make([]byte, nodefswire.HeaderLen+rnd.Intn(300))
	rnd.Read(b)
	b[4] = 0xee
	return b
}

func FuzzDecodeHello(f *testing.F) {
	f.Add(nodefswire.HelloMsg{Attachment: "a"}.Encode())
	f.Add(nodefswire.HelloMsg{Session: 3, Recv: 9, Attachment: "vol/x/children/a"}.Encode())
	f.Fuzz(func(t *testing.T, b []byte) {
		m, err := nodefswire.DecodeHello(b)
		if err == nil {
			if again, err := nodefswire.DecodeHello(m.Encode()); err != nil || again != m {
				t.Fatalf("round trip %+v: %+v %v", m, again, err)
			}
		}
		nodefswire.ParseHeader(b)
	})
}
