package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testMiB = 1024 * 1024

// guestFrame serves one framed reply of n JSON bytes from a stand-in guest
// (net.Pipe) and returns the conn the relay reads, and the frame it sends.
func guestFrame(t *testing.T, n int) (net.Conn, []byte) {
	t.Helper()
	frame := make([]byte, 4+n)
	binary.BigEndian.PutUint32(frame, uint32(n))
	for i := 4; i < len(frame); i++ {
		frame[i] = 'a' + byte(i%26)
	}
	relaySide, guestSide := net.Pipe()
	go func() {
		_, _ = guestSide.Write(frame)
		_ = guestSide.Close()
	}()
	t.Cleanup(func() { _ = relaySide.Close() })
	return relaySide, frame
}

// guestStream sends a header for n bytes, then n bytes of 'A' in 1 MiB writes,
// never holding the frame: the relay's memory is all a test measures.
func guestStream(n int) net.Conn {
	relaySide, guestSide := net.Pipe()
	go func() {
		defer guestSide.Close()
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, uint32(n))
		if _, err := guestSide.Write(hdr); err != nil {
			return
		}
		chunk := bytes.Repeat([]byte{'A'}, 1<<20)
		for left := n; left > 0; {
			k := min(left, len(chunk))
			if _, err := guestSide.Write(chunk[:k]); err != nil {
				return
			}
			left -= k
		}
	}()
	return relaySide
}

// discardWriter keeps the status and counts the body.
type discardWriter struct {
	h    http.Header
	code int
	n    atomic.Int64
}

func (d *discardWriter) Header() http.Header {
	if d.h == nil {
		d.h = http.Header{}
	}
	return d.h
}
func (d *discardWriter) WriteHeader(c int) {
	if d.code == 0 {
		d.code = c
	}
}
func (d *discardWriter) Write(p []byte) (int, error) {
	if d.code == 0 {
		d.code = http.StatusOK
	}
	d.n.Add(int64(len(p)))
	return len(p), nil
}

// slowWriter takes every write after a short pause, so streams overlap.
type slowWriter struct{ discardWriter }

func (s *slowWriter) Write(p []byte) (int, error) {
	time.Sleep(200 * time.Microsecond)
	return s.discardWriter.Write(p)
}

// stallWriter takes `after` bytes, then blocks every write until its write
// deadline, as a control plane that stopped reading leaves the socket.
type stallWriter struct {
	discardWriter
	after    int64
	mu       sync.Mutex
	deadline time.Time
}

func (s *stallWriter) SetWriteDeadline(t time.Time) error {
	s.mu.Lock()
	s.deadline = t
	s.mu.Unlock()
	return nil
}
func (s *stallWriter) Write(p []byte) (int, error) {
	if s.n.Load() < s.after {
		return s.discardWriter.Write(p)
	}
	s.mu.Lock()
	d := s.deadline
	s.mu.Unlock()
	time.Sleep(time.Until(d))
	return 0, os.ErrDeadlineExceeded
}

func TestRequestedReplyCap(t *testing.T) {
	for _, c := range []struct {
		header string
		cap    int
		named  bool
	}{
		{"", defaultReplyBytes, false},
		{"lots", defaultReplyBytes, false},
		{"-5", defaultReplyBytes, false},
		{"16777216", defaultReplyBytes, false},
		{"67108864", 64 * testMiB, true},
		{"1073741824", maxLargeReplyBytes, true},
	} {
		h := http.Header{}
		if c.header != "" {
			h.Set(replyCapHeader, c.header)
		}
		if got, named := requestedReplyCap(h); got != c.cap || named != c.named {
			t.Errorf("header %q: cap %d named %v, want %d %v", c.header, got, named, c.cap, c.named)
		}
	}
}

// A call that names no cap is answered exactly as before: 16 MiB, same text, buffered.
func TestRelayFramedReplyWithoutACapIsUnchanged(t *testing.T) {
	streams := &streamBound{max: 64}
	conn, _ := guestFrame(t, 17*testMiB)
	rec := httptest.NewRecorder()
	if err := relayFramedReply(rec, conn, "sbx_x", defaultReplyBytes, false, streams); err != nil || rec.Code != http.StatusBadGateway || rec.Body.String() != "oversized framed reply 17825792\n" {
		t.Fatalf("17 MiB frame, no cap: %v %d %q", err, rec.Code, rec.Body.String())
	}
	conn, frame := guestFrame(t, 1024)
	rec = httptest.NewRecorder()
	if err := relayFramedReply(rec, conn, "sbx_x", defaultReplyBytes, false, streams); err != nil || rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), frame) || rec.Header().Get("Content-Length") != "" {
		t.Fatalf("1 KiB frame: %v %d, %d bytes, content-length %q", err, rec.Code, rec.Body.Len(), rec.Header().Get("Content-Length"))
	}
}

func TestRelayFramedReplyStreamsAFrameUnderItsCap(t *testing.T) {
	streams := &streamBound{max: 64}
	conn, frame := guestFrame(t, 64*testMiB)
	rec := httptest.NewRecorder()
	if err := relayFramedReply(rec, conn, "sbx_x", maxLargeReplyBytes, true, streams); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), frame) || rec.Header().Get("Content-Length") != "67108868" {
		t.Fatalf("64 MiB frame under a 256 MiB cap: %d, %d bytes, content-length %q", rec.Code, rec.Body.Len(), rec.Header().Get("Content-Length"))
	}
	if active, _ := streams.usage(); active != 0 {
		t.Fatalf("%d streams still counted after the reply", active)
	}
}

// A guest that closes the connection before any reply byte (its agent exited:
// an OOM kill on a 512 MB Dev guest, 2026-12-11) is a 502 that keeps the
// control plane's "vsock read header: " prefix and says what the end of file
// means; any other failure keeps the plain text.
func TestRelayFramedReplySaysTheAgentClosedBeforeAnswering(t *testing.T) {
	guest, host := net.Pipe()
	_ = guest.Close()
	rec := httptest.NewRecorder()
	if err := relayFramedReply(rec, host, "sbx_x", defaultReplyBytes, false, &streamBound{max: 64}); err != nil {
		t.Fatal(err)
	}
	want := "vsock read header: EOF: the in-VM agent closed the connection without answering: it exited or was killed (an out-of-memory kill in the guest does this)\n"
	if rec.Code != http.StatusBadGateway || rec.Body.String() != want {
		t.Fatalf("guest closed: %d %q, want 502 %q", rec.Code, rec.Body.String(), want)
	}
	guest, host = net.Pipe()
	defer guest.Close()
	_ = host.SetReadDeadline(time.Now().Add(-time.Second))
	rec = httptest.NewRecorder()
	_ = relayFramedReply(rec, host, "sbx_x", defaultReplyBytes, false, &streamBound{max: 64})
	if rec.Code != http.StatusBadGateway || !strings.HasPrefix(rec.Body.String(), "vsock read header: ") || strings.Contains(rec.Body.String(), "in-VM agent") {
		t.Fatalf("deadline: %d %q", rec.Code, rec.Body.String())
	}
}

func TestRelayFramedReplyNamesTheCapItRefused(t *testing.T) {
	conn, _ := guestFrame(t, 25_000_000)
	rec := httptest.NewRecorder()
	_ = relayFramedReply(rec, conn, "sbx_x", 20*testMiB, true, &streamBound{max: 64})
	if rec.Code != http.StatusBadGateway || rec.Body.String() != "oversized framed reply 25000000 > 20971520\n" {
		t.Fatalf("25 MB frame over a 20 MiB cap: %d %q", rec.Code, rec.Body.String())
	}
}

// The largest read measured: `base64 < f` of a 128 MiB base64-text file is a
// 244,888,525-byte frame (~233.5 MiB). It passes through whole, and the relay
// holds about one chunk of it, not the frame.
func TestRelayFramedReplyStreamsTheLargestReadInAboutOneChunk(t *testing.T) {
	const n = 244_888_525
	conn := guestStream(n)
	defer conn.Close()
	w := &discardWriter{}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	t0 := time.Now()
	if err := relayFramedReply(w, conn, "sbx_x", maxLargeReplyBytes, true, &streamBound{max: 64}); err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	runtime.ReadMemStats(&after)
	alloc := after.TotalAlloc - before.TotalAlloc
	t.Logf("%d B frame relayed in %s, %d B allocated by the relay and its stand-in guest", n, took.Round(time.Millisecond), alloc)
	if w.code != http.StatusOK || w.n.Load() != 4+n {
		t.Fatalf("%d, %d bytes relayed", w.code, w.n.Load())
	}
	if alloc > 4*testMiB {
		t.Fatalf("relaying a %d B frame allocated %d B: it must hold a chunk, not the frame", n, alloc)
	}
}

// gateWriter holds every write of a 200 until gate closes (a control plane
// reading slowly); a refusal's status and body go through at once.
type gateWriter struct {
	discardWriter
	gate <-chan struct{}
}

func (g *gateWriter) Write(p []byte) (int, error) {
	if g.code == 0 || g.code == http.StatusOK {
		<-g.gate
	}
	return g.discardWriter.Write(p)
}

// A slot is taken when a large frame starts, never before, and never waited
// for: frames past the bound are refused at once with 503 before any status,
// saying the command ran, while the ones holding the slots still stream; those
// then pass whole. Nothing is cut after its 200.
func TestLargeStreamsPastTheBoundAreRefusedAtOnceBeforeAnyStatus(t *testing.T) {
	streams := &streamBound{max: 2}
	gate := make(chan struct{})
	writers := make([]*gateWriter, 6)
	errs := make([]error, 6)
	refused := make(chan int, 6)
	var wg sync.WaitGroup
	for i := range writers {
		writers[i] = &gateWriter{gate: gate}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			conn := guestStream(20 * testMiB)
			defer conn.Close()
			errs[i] = relayFramedReply(writers[i], conn, "sbx_x", maxLargeReplyBytes, true, streams)
			if writers[i].code == http.StatusServiceUnavailable {
				refused <- i
			}
		}(i)
	}
	// Four refusals while the two streams are held at their first write: nothing waited for a slot.
	deadline := time.After(2 * time.Second)
	for k := 0; k < 4; k++ {
		select {
		case <-refused:
		case <-deadline:
			t.Fatalf("%d of 4 frames refused within 2 s while 2 streams held the bound", k)
		}
	}
	if active, _ := streams.usage(); active != 2 {
		t.Fatalf("%d streams active while held, want 2", active)
	}
	close(gate)
	wg.Wait()
	ok, busy := 0, 0
	for i, w := range writers {
		switch w.code {
		case http.StatusOK:
			if errs[i] != nil || w.n.Load() != 4+20*testMiB {
				t.Fatalf("frame %d: 200 but %v, %d bytes: cut after its 200", i, errs[i], w.n.Load())
			}
			ok++
		case http.StatusServiceUnavailable:
			if errs[i] != nil || w.Header().Get("Content-Length") != "" {
				t.Fatalf("frame %d: refusal %v, content-length %q", i, errs[i], w.Header().Get("Content-Length"))
			}
			busy++
		default:
			t.Fatalf("frame %d: status %d", i, w.code)
		}
	}
	active, peak := streams.usage()
	if ok != 2 || busy != 4 || peak != 2 || active != 0 {
		t.Fatalf("%d passed, %d refused, peak %d (bound 2), %d active after", ok, busy, peak, active)
	}
}

// The refusal is the text the control plane maps to exec_output_busy
// (invmAgent.ts HOST_LARGE_STREAMS_BUSY): the bound, and that the command ran.
// The slot it never got is not counted, and a freed slot is taken again.
func TestAFrameWithNoStreamSlotIsRefusedWithTheBound(t *testing.T) {
	streams := &streamBound{max: 1}
	held, _, ok := streams.tryTake()
	if !ok {
		t.Fatal("no first slot")
	}
	rec := httptest.NewRecorder()
	conn := guestStream(20 * testMiB)
	defer conn.Close()
	t0 := time.Now()
	if err := relayFramedReply(rec, conn, "sbx_x", maxLargeReplyBytes, true, streams); err != nil {
		t.Fatal(err)
	}
	want := "vsock-rpc: large reply streams busy: 1 of 1 streaming on this host; the command ran, its reply of 20971520 bytes was not kept\n"
	if rec.Code != http.StatusServiceUnavailable || rec.Body.String() != want {
		t.Fatalf("a frame with no slot: %d %q", rec.Code, rec.Body.String())
	}
	if took := time.Since(t0); took > 500*time.Millisecond {
		t.Fatalf("the refusal took %s", took)
	}
	if active, peak := streams.usage(); active != 1 || peak != 1 {
		t.Fatalf("%d active, peak %d", active, peak)
	}
	held()
	held() // idempotent
	conn, frame := guestFrame(t, 20*testMiB)
	rec = httptest.NewRecorder()
	if err := relayFramedReply(rec, conn, "sbx_x", maxLargeReplyBytes, true, streams); err != nil || rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), frame) {
		t.Fatalf("with the slot back: %v %d", err, rec.Code)
	}
	if active, _ := streams.usage(); active != 0 {
		t.Fatalf("%d active after", active)
	}
}

// flushWriter records the response as it stood when it was first flushed.
type flushWriter struct {
	discardWriter
	mu      sync.Mutex
	flushed int64
	code    int
	length  string
}

func (f *flushWriter) Flush() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.code == 0 {
		f.flushed, f.code, f.length = f.n.Load(), f.discardWriter.code, f.h.Get("Content-Length")
	}
}

// The 200 and the frame's length go out before any of its bytes, so the
// control plane decides on its own slot from them without waiting on the guest.
func TestALargeFrameSendsItsLengthBeforeItsBytes(t *testing.T) {
	relaySide, guestSide := net.Pipe()
	defer relaySide.Close()
	go func() {
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, uint32(20*testMiB))
		_, _ = guestSide.Write(hdr)
		time.Sleep(300 * time.Millisecond) // the command's output not sent yet
		_ = guestSide.Close()
	}()
	w := &flushWriter{}
	done := make(chan error, 1)
	go func() {
		done <- relayFramedReply(w, relaySide, "sbx_x", maxLargeReplyBytes, true, &streamBound{max: 1})
	}()
	time.Sleep(100 * time.Millisecond)
	w.mu.Lock()
	code, flushed, length := w.code, w.flushed, w.length
	w.mu.Unlock()
	if code != http.StatusOK || flushed != 4 || length != "20971524" {
		t.Fatalf("before the guest's bytes: status %d, %d bytes flushed, content-length %q", code, flushed, length)
	}
	if err := <-done; !errors.Is(err, errStreamCut) {
		t.Fatalf("a guest gone after its length: %v", err)
	}
}

// hangupWriter takes the 200 and the length, then fails every write, as a
// connection the control plane closed does.
type hangupWriter struct{ discardWriter }

func (h *hangupWriter) Write(p []byte) (int, error) {
	if h.n.Load() >= 4 {
		return 0, errors.New("write: broken pipe")
	}
	return h.discardWriter.Write(p)
}

// A control plane with no slot of its own hangs up once it has the length: the
// host's slot is back at once, never held for a reply nobody takes.
func TestAControlPlaneThatHangsUpAfterTheLengthFreesTheHostSlot(t *testing.T) {
	streams := &streamBound{max: 1}
	conn := guestStream(64 * testMiB)
	defer conn.Close()
	t0 := time.Now()
	err := relayFramedReply(&hangupWriter{}, conn, "sbx_x", maxLargeReplyBytes, true, streams)
	if !errors.Is(err, errStreamCut) {
		t.Fatalf("a control plane gone after the length: %v", err)
	}
	if took := time.Since(t0); took > 500*time.Millisecond {
		t.Fatalf("the hang-up ended the stream after %s", took)
	}
	if active, _ := streams.usage(); active != 0 {
		t.Fatalf("%d slots held after the hang-up", active)
	}
	release, _, ok := streams.tryTake()
	if !ok {
		t.Fatal("the freed slot could not be taken")
	}
	release()
}

// A guest that declares a large frame and trickles it is cut once it has been
// waited on for the window, and its stream ends.
func TestRelayFramedReplyCutsAGuestThatTricklesALargeFrame(t *testing.T) {
	defer func(r int64, w time.Duration) { largeFrameMinBytesPerS, largeFrameRateWindow = r, w }(largeFrameMinBytesPerS, largeFrameRateWindow)
	largeFrameMinBytesPerS, largeFrameRateWindow = 1<<20, 100*time.Millisecond
	relaySide, guestSide := net.Pipe()
	defer relaySide.Close()
	go func() {
		defer guestSide.Close()
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, uint32(20*testMiB))
		if _, err := guestSide.Write(hdr); err != nil {
			return
		}
		for i := 0; i < 1000; i++ { // 1 KiB every 20 ms: ~50 KiB/s
			if _, err := guestSide.Write(make([]byte, 1024)); err != nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	streams := &streamBound{max: 64}
	done := make(chan error, 1)
	go func() {
		done <- relayFramedReply(&discardWriter{}, relaySide, "sbx_x", maxLargeReplyBytes, true, streams)
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errStreamCut) || !strings.Contains(err.Error(), "below the minimum") {
			t.Fatalf("trickled frame: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a guest trickling a 20 MiB frame at ~50 KiB/s held the relay past 3 s")
	}
	if active, _ := streams.usage(); active != 0 {
		t.Fatalf("%d streams still counted after the cut", active)
	}
}

// A control plane that stops reading stalls the stream; past the window it is
// cut, so the guest is no longer read for it (and the caller closes it).
func TestRelayFramedReplyCutsAControlPlaneThatStopsReading(t *testing.T) {
	defer func(w time.Duration) { largeFrameRateWindow = w }(largeFrameRateWindow)
	largeFrameRateWindow = 100 * time.Millisecond
	conn := guestStream(64 * testMiB)
	defer conn.Close()
	w := &stallWriter{after: 4 * testMiB}
	t0 := time.Now()
	err := relayFramedReply(w, conn, "sbx_x", maxLargeReplyBytes, true, &streamBound{max: 64})
	if !errors.Is(err, errStreamCut) || !strings.Contains(err.Error(), "writing to the control plane") {
		t.Fatalf("stalled control plane: %v", err)
	}
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("the stall was cut after %s", took)
	}
}

// Two streams on one host are independent: one whose control plane stopped
// reading does not slow another, which completes while the first still waits.
func TestTwoLargeStreamsOnOneHostAreIndependent(t *testing.T) {
	defer func(w time.Duration) { largeFrameRateWindow = w }(largeFrameRateWindow)
	largeFrameRateWindow = 3 * time.Second
	streams := &streamBound{max: 64}
	stalled := guestStream(64 * testMiB)
	defer stalled.Close()
	stalledDone := make(chan error, 1)
	go func() {
		stalledDone <- relayFramedReply(&stallWriter{after: 2 * testMiB}, stalled, "sbx_a", maxLargeReplyBytes, true, streams)
	}()
	time.Sleep(50 * time.Millisecond)
	other := guestStream(64 * testMiB)
	defer other.Close()
	w := &discardWriter{}
	t0 := time.Now()
	if err := relayFramedReply(w, other, "sbx_b", maxLargeReplyBytes, true, streams); err != nil || w.n.Load() != 4+64*testMiB {
		t.Fatalf("the other stream: %v, %d bytes", err, w.n.Load())
	}
	if took := time.Since(t0); took > time.Second {
		t.Fatalf("the other stream took %s beside a stalled one", took)
	}
	select {
	case <-stalledDone:
		t.Fatal("the stalled stream ended before its window")
	default:
	}
	if err := <-stalledDone; !errors.Is(err, errStreamCut) {
		t.Fatalf("stalled stream: %v", err)
	}
	if active, _ := streams.usage(); active != 0 {
		t.Fatalf("%d streams still counted", active)
	}
}
