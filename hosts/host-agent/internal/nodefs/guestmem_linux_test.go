package nodefs

import (
	"encoding/binary"
	"runtime"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

// One server serves every block volume of a host, so nothing a guest sends
// may grow its memory without bound. These tests are a hostile guest on
// the raw socket.

// A guest that never acknowledges replies loses its own session once they
// pass MaxRetained; another guest on the same hub goes on.
func TestAGuestThatNeverAcksLosesOnlyItsOwnSession(t *testing.T) {
	root := t.TempDir()
	hub := newTestHub(Config{MaxRetained: 4 << 20})
	bad := dialRawOn(t, hub, Options{Root: root})
	good := dialRawOn(t, hub, Options{Root: root})
	bad.noAck = true

	getattr := make([]byte, 40+16)
	binary.LittleEndian.PutUint32(getattr[0:], uint32(len(getattr)))
	binary.LittleEndian.PutUint32(getattr[4:], rawGetattr)
	binary.LittleEndian.PutUint64(getattr[16:], 1)

	ended := false
	const sends = 400 // each reply holds a bufSize buffer: ~80 MiB unacked
	for i := 0; i < sends && !ended; i++ {
		bad.unique++
		binary.LittleEndian.PutUint64(getattr[8:], bad.unique)
		bad.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		bad.seq++
		if _, err := bad.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Request, bad.seq, 0, getattr)); err != nil {
			ended = true
			break
		}
		for {
			bad.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
			h, p, err := nodefswire.ReadFrame(bad.conn, bad.buf)
			if err != nil || h.Type == nodefswire.End {
				ended = true
				break
			}
			if h.Type == nodefswire.Reply && len(p) >= 16 && binary.LittleEndian.Uint64(p[8:]) == bad.unique {
				break
			}
		}
	}
	if !ended {
		t.Fatalf("%d replies left unacknowledged (%d retained) and the session goes on", sends, bad.sess.Retained())
	}
	select {
	case <-bad.sess.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("the session over MaxRetained did not end")
	}

	select {
	case <-good.sess.Done():
		t.Fatal("another guest's session ended too")
	default:
	}
	if errno, _ := good.call(rawGetattr, 1, make([]byte, 16)); errno != 0 {
		t.Fatalf("another guest's GETATTR: %v", errno)
	}
}

// A flood of NoteRenews does not start a goroutine each: at most maxRenews
// are answered at once and the rest wait in the guest's connection. Every
// one is still answered.
func TestANoteRenewFloodIsAnsweredWithBoundedGoroutines(t *testing.T) {
	c := dialRaw(t, Options{Root: t.TempDir()})

	// Hold every renew where it starts, so they pile up if unbounded.
	c.sess.leaseMu.Lock()
	locked := true
	defer func() {
		if locked {
			c.sess.leaseMu.Unlock()
		}
	}()
	base := runtime.NumGoroutine()

	const n = 1000
	var frames []byte
	for i := 1; i <= n; i++ {
		m := nodefswire.NoteMsg{Kind: nodefswire.NoteRenew, Ref: uint64(i)}
		frames = nodefswire.AppendFrame(frames, nodefswire.Note, 0, c.recv, m.Encode())
	}
	wrote := make(chan error, 1)
	go func() {
		c.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
		_, err := c.conn.Write(frames)
		wrote <- err
	}()

	// Give the reader time to take what it will.
	time.Sleep(500 * time.Millisecond)
	if grew := runtime.NumGoroutine() - base; grew > maxRenews+16 {
		t.Fatalf("%d NoteRenews held: %d more goroutines, want at most about %d", n, grew, maxRenews)
	}

	c.sess.leaseMu.Unlock()
	locked = false
	if err := <-wrote; err != nil {
		t.Fatalf("writing the NoteRenews: %v", err)
	}
	got := 0
	for got < n {
		c.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		h, p, err := nodefswire.ReadFrame(c.conn, c.buf)
		if err != nil {
			t.Fatalf("after %d of %d NoteRenewed: %v", got, n, err)
		}
		if h.Type != nodefswire.Note {
			continue
		}
		if m, err := nodefswire.DecodeNote(p); err == nil && m.Kind == nodefswire.NoteRenewed {
			got++
		}
	}
	if errno, _ := c.call(rawGetattr, 1, make([]byte, 16)); errno != 0 {
		t.Fatalf("GETATTR after the flood: %v", errno)
	}
}
