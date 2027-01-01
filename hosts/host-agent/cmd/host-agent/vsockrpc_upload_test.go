package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

// pacedReader delivers buf in fixed-size chunks, sleeping between each. It
// stands in for a real client body whose bytes trickle in over the wire
// rather than arriving all at once — used to prove the vsock conn's read
// deadline is an absolute point in time (bounds a slow-body DoS) rather than
// an idle timer a well-paced drip could dodge forever.
type pacedReader struct {
	buf       []byte
	chunk     int
	pause     time.Duration
	firstRead bool
}

func (p *pacedReader) Read(dst []byte) (int, error) {
	if len(p.buf) == 0 {
		return 0, io.EOF
	}
	if p.firstRead {
		// Don't pause before the very first byte — that would only slow the
		// test down without exercising anything the pause after each chunk
		// doesn't already cover.
		p.firstRead = false
	} else {
		time.Sleep(p.pause)
	}
	n := p.chunk
	if n > len(p.buf) {
		n = len(p.buf)
	}
	if n > len(dst) {
		n = len(dst)
	}
	copy(dst, p.buf[:n])
	p.buf = p.buf[n:]
	return n, nil
}

// erroringReader returns n bytes of buf then a caller-supplied error instead
// of EOF — simulating a client that disconnects mid-upload (e.g. r.Body
// surfacing a closed-connection error) rather than one that simply sent a
// short body.
type erroringReader struct {
	buf []byte
	n   int
	err error
}

func (e *erroringReader) Read(dst []byte) (int, error) {
	if e.n <= 0 || len(e.buf) == 0 {
		return 0, e.err
	}
	n := e.n
	if n > len(e.buf) {
		n = len(e.buf)
	}
	if n > len(dst) {
		n = len(dst)
	}
	copy(dst, e.buf[:n])
	e.buf = e.buf[n:]
	e.n -= n
	return n, nil
}

func framedJSON(t *testing.T, raw string) []byte {
	t.Helper()
	buf := make([]byte, 4+len(raw))
	binary.BigEndian.PutUint32(buf[:4], uint32(len(raw)))
	copy(buf[4:], raw)
	return buf
}

func TestRelayWriteFileUploadStreamsExactPayloadAndReply(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	payload := []byte("bounded upload bytes")
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/x","size":20,"mode":420}`)
	body := append(header, payload...)
	done := make(chan error, 1)
	go func() {
		defer guest.Close()
		gotHeader := make([]byte, len(header))
		if _, err := io.ReadFull(guest, gotHeader); err != nil {
			done <- err
			return
		}
		if !bytes.Equal(gotHeader, header) {
			t.Errorf("guest header changed: %q", gotHeader)
			done <- nil
			return
		}
		gotPayload := make([]byte, len(payload))
		if _, err := io.ReadFull(guest, gotPayload); err != nil {
			done <- err
			return
		}
		if !bytes.Equal(gotPayload, payload) {
			t.Errorf("guest payload = %q", gotPayload)
		}
		_, err := guest.Write(framedJSON(t, `{"ok":true}`))
		done <- err
	}()
	reader := bytes.NewReader(body)
	frame, request, err := readWriteFileFrame(reader)
	if err != nil || request == nil {
		t.Fatalf("read upload header: %v", err)
	}
	reply, err := relayWriteFileUploadFrame(relay, frame, *request, reader)
	if err != nil {
		t.Fatalf("relay: %v", err)
	}
	if string(reply[4:]) != `{"ok":true}` {
		t.Fatalf("reply = %q", reply)
	}
	if err := <-done; err != nil {
		t.Fatalf("guest: %v", err)
	}
}

func TestRelayWriteFileUploadRejectsTruncationBeforeAcknowledgement(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/x","size":4}`)
	done := make(chan struct{})
	go func() { defer close(done); _, _ = io.ReadAll(guest) }()
	reader := bytes.NewReader(append(header, 'x'))
	frame, request, err := readWriteFileFrame(reader)
	if err != nil || request == nil {
		t.Fatalf("read upload header: %v", err)
	}
	if _, err := relayWriteFileUploadFrame(relay, frame, *request, reader); err == nil {
		t.Fatal("accepted truncated upload")
	}
	_ = relay.Close()
	<-done
}

func TestReadWriteFileFrameKeepsLegacyLargeNonWriteRPC(t *testing.T) {
	// The existing endpoint historically accepted framed non-file RPCs up to
	// 16 MiB. Only write_file has the compact header cap required for streaming.
	raw := []byte(`{"op":"exec","command":"` + strings.Repeat("x", maxWriteFileHeaderBytes) + `"}`)
	input := framedJSON(t, string(raw))
	frame, request, err := readWriteFileFrame(bytes.NewReader(input))
	if err != nil {
		t.Fatalf("read legacy RPC frame: %v", err)
	}
	if request != nil {
		t.Fatal("non-write RPC was treated as write_file")
	}
	if !bytes.Equal(frame, input) {
		t.Fatal("legacy RPC frame changed")
	}
}

// TestRelayWriteFileUploadHonoursSlowClient covers the vsockrpc ReadTimeout
// change: the /v1/vsock-rpc/ handler used to sit behind a single server-wide
// http.Server.ReadTimeout of 125s covering the whole request, which forced
// every write_file upload to sustain ~1 MiB/s average throughput or fail
// outright. That's replaced by a per-request deadline set via
// http.NewResponseController(w).SetReadDeadline right after auth, sized to
// execVsockDeadline (305s) in production. This test proves the mechanism
// itself at the conn level a production deadline would gate: a client that
// trickles bytes in with brief pauses, and finishes comfortably inside the
// deadline, must still succeed — slow-but-progressing uploads aren't
// penalized just because they aren't delivered in one shot.
func TestRelayWriteFileUploadHonoursSlowClient(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()

	payload := bytes.Repeat([]byte("x"), 256*1024) // 256 KiB, paced in 16 KiB chunks
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/slow","size":`+strconv.Itoa(len(payload))+`}`)

	done := make(chan error, 1)
	go func() {
		defer guest.Close()
		gotHeader := make([]byte, len(header))
		if _, err := io.ReadFull(guest, gotHeader); err != nil {
			done <- err
			return
		}
		gotPayload := make([]byte, len(payload))
		if _, err := io.ReadFull(guest, gotPayload); err != nil {
			done <- err
			return
		}
		if !bytes.Equal(gotPayload, payload) {
			done <- errors.New("guest payload mismatch")
			return
		}
		_, err := guest.Write(framedJSON(t, `{"ok":true}`))
		done <- err
	}()

	// A generous deadline, standing in for execVsockDeadline (305s in prod).
	// The paced body below takes ~200ms (16 x 12.5ms pauses); 2s leaves ample
	// headroom, mirroring how 305s comfortably covers a 128 MiB upload that
	// would have needed ~1 MiB/s to survive the old 125s server-wide cap.
	if err := relay.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}

	body := &pacedReader{buf: append(header, payload...), chunk: 16 * 1024, pause: 12500 * time.Microsecond, firstRead: true}
	frame, request, err := readWriteFileFrame(body)
	if err != nil || request == nil {
		t.Fatalf("read upload header: %v", err)
	}
	reply, err := relayWriteFileUploadFrame(relay, frame, *request, body)
	if err != nil {
		t.Fatalf("relay: %v (a slow-but-on-budget client must not be cut off)", err)
	}
	if string(reply[4:]) != `{"ok":true}` {
		t.Fatalf("reply = %q", reply)
	}
	if err := <-done; err != nil {
		t.Fatalf("guest: %v", err)
	}
}

// TestRelayWriteFileUploadCutsOffBodyThatExceedsDeadline proves the deadline
// is a real, enforced, absolute point in time rather than an idle timer that
// a well-paced drip could dodge indefinitely — the property that bounds a
// slow-body DoS against this handler now that the generous 305s window
// replaces the old 125s one. A body whose total delivery time exceeds a
// short deadline must fail the relay, not hang or silently succeed.
func TestRelayWriteFileUploadCutsOffBodyThatExceedsDeadline(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	go func() { _, _ = io.Copy(io.Discard, guest) }()

	payload := bytes.Repeat([]byte("y"), 64*1024)
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/tooslow","size":`+strconv.Itoa(len(payload))+`}`)

	// Deadline expires well before the paced body can finish delivering.
	if err := relay.SetDeadline(time.Now().Add(150 * time.Millisecond)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}

	body := &pacedReader{buf: append(header, payload...), chunk: 8 * 1024, pause: 100 * time.Millisecond, firstRead: true}
	frame, request, err := readWriteFileFrame(body)
	if err != nil || request == nil {
		t.Fatalf("read upload header: %v", err)
	}
	reply, err := relayWriteFileUploadFrame(relay, frame, *request, body)
	if err == nil {
		t.Fatal("relay succeeded past its deadline")
	}
	if reply != nil {
		t.Fatalf("a deadline-cut relay must not fabricate a reply, got %q", reply)
	}
}

// TestRelayWriteFileUploadClientDisconnectNeverReportsSuccess covers the
// review requirement that a client disconnecting mid-upload must not leave a
// half-written guest file reported as a success. r.Body surfaces a
// disconnect as a read error (not a clean EOF short of size), and
// relayWriteFileUploadFrame must propagate that body-read error without reading
// or returning a guest acknowledgement. A closed guest WRITE is different: it
// may have queued a real refusal, but never earns success for an unsent payload.
func TestRelayWriteFileUploadClientDisconnectNeverReportsSuccess(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	// The guest must never observe a well-formed ack request: it just reads
	// whatever partial bytes arrive and blocks, exactly like a real invm-agent
	// stuck mid io.CopyN(size) with no more bytes coming.
	go func() { _, _ = io.Copy(io.Discard, guest) }()

	payload := bytes.Repeat([]byte("z"), 4096)
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/disconnect","size":`+strconv.Itoa(len(payload))+`}`)
	full := append(header, payload...)

	// Deliver the header and half the payload, then fail as r.Body would on
	// a dropped connection (io.ErrUnexpectedEOF is what net/http's own body
	// reader surfaces for a peer that hangs up mid-request).
	cut := len(header) + len(payload)/2
	reader := &erroringReader{buf: full[:cut], n: cut, err: io.ErrUnexpectedEOF}

	frame, request, err := readWriteFileFrame(reader)
	if err != nil || request == nil {
		t.Fatalf("read upload header: %v", err)
	}
	reply, err := relayWriteFileUploadFrame(relay, frame, *request, reader)
	if err == nil {
		t.Fatal("relay reported success for a disconnected client")
	}
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("relay error = %v, want it to wrap the client disconnect", err)
	}
	if reply != nil {
		t.Fatalf("a disconnected upload must not carry a fabricated ack, got %q", reply)
	}
	_ = relay.Close() // unblocks the guest drain goroutine
}

// TestRelayWriteFileUploadRejectsOversizedAcknowledgement covers the ack
// frame handling: relayWriteFileUploadFrame reads the guest's acknowledgement
// length prefix before trusting it enough to allocate a buffer. A guest (or
// anything speaking its wire format) that claims an oversized ack must be
// rejected rather than have the host allocate an attacker-controlled amount
// of memory.
func TestRelayWriteFileUploadRejectsOversizedAcknowledgement(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()

	payload := []byte("ok")
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/x","size":`+strconv.Itoa(len(payload))+`}`)

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer guest.Close()
		gotHeader := make([]byte, len(header))
		if _, err := io.ReadFull(guest, gotHeader); err != nil {
			return
		}
		gotPayload := make([]byte, len(payload))
		if _, err := io.ReadFull(guest, gotPayload); err != nil {
			return
		}
		// Claim an ack far larger than maxWriteFileHeaderBytes allows.
		oversized := make([]byte, 4)
		binary.BigEndian.PutUint32(oversized, uint32(maxWriteFileHeaderBytes+1))
		_, _ = guest.Write(oversized)
	}()

	reader := bytes.NewReader(append(header, payload...))
	frame, request, err := readWriteFileFrame(reader)
	if err != nil || request == nil {
		t.Fatalf("read upload header: %v", err)
	}
	reply, err := relayWriteFileUploadFrame(relay, frame, *request, reader)
	if err == nil {
		t.Fatal("accepted an oversized guest acknowledgement")
	}
	if reply != nil {
		t.Fatalf("rejected ack must not still return a reply, got %q", reply)
	}
	<-done
}

func TestReadWriteFileFrameRefusesOversizedWriteWithTooLarge(t *testing.T) {
	cases := map[string]int64{
		"payload over the write cap":             maxWriteFileBytes + 1,
		"header plus payload over the proxy cap": int64(vsockRPCMaxRequestBytes),
	}
	for name, size := range cases {
		t.Run(name, func(t *testing.T) {
			raw := `{"op":"write_file","path":"/tmp/big","size":` + strconv.FormatInt(size, 10) + `}`
			_, request, err := readWriteFileFrame(bytes.NewReader(framedJSON(t, raw)))
			if !errors.Is(err, errVsockRPCRequestTooLarge) {
				t.Fatalf("err = %v, want errVsockRPCRequestTooLarge", err)
			}
			if request != nil {
				t.Fatal("oversized write_file was accepted for relay")
			}
		})
	}
}

func TestReadWriteFileFrameAcceptsWriteAtTheCap(t *testing.T) {
	raw := `{"op":"write_file","path":"/tmp/big","size":` + strconv.FormatInt(maxWriteFileBytes, 10) + `}`
	_, request, err := readWriteFileFrame(bytes.NewReader(framedJSON(t, raw)))
	if err != nil || request == nil || request.Size != maxWriteFileBytes {
		t.Fatalf("request = %+v, err = %v; want the 128 MiB write accepted", request, err)
	}
}

func TestReadWriteFileFrameRefusesHeaderLengthOverCap(t *testing.T) {
	var prefix [4]byte
	binary.BigEndian.PutUint32(prefix[:], uint32(vsockRPCMaxRequestBytes))
	_, _, err := readWriteFileFrame(bytes.NewReader(prefix[:]))
	if !errors.Is(err, errVsockRPCRequestTooLarge) {
		t.Fatalf("err = %v, want errVsockRPCRequestTooLarge", err)
	}
}
