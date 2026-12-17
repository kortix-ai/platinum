package nodefs

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestReadReplyNeedsNoBigSocketMessage: a READ is answered though the socket
// go-fuse replies on refuses a large message. A host short of contiguous
// memory refuses one with ENOBUFS; here its send buffer is too small for it
// (EMSGSIZE). go-fuse drops a reply it cannot write, and the guest's read
// then never returned.
func TestReadReplyNeedsNoBigSocketMessage(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	want := bytes.Repeat([]byte("0123456789abcde\n"), 3<<16) // 3 MiB
	want = append(want, "tail"...)                           // ends inside a page
	for name, b := range map[string][]byte{"big": want, "small": []byte("x"), "empty": nil} {
		if err := os.WriteFile(filepath.Join(root, name), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	g := mountGuest(t, newTestHub(), Options{Root: root})
	if _, err := os.Stat(g.path("big")); err != nil { // INIT is answered
		t.Fatal(err)
	}
	if err := unix.SetsockoptInt(g.sess.ch.fuseFd, unix.SOL_SOCKET, unix.SO_SNDBUF, 1); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string][]byte{"big": want, "small": []byte("x"), "empty": nil} {
		type result struct {
			b   []byte
			err error
		}
		ch := make(chan result, 1)
		go func() {
			b, err := readFile(g.path(name))
			ch <- result{b, err}
		}()
		select {
		case r := <-ch:
			if r.err != nil || !bytes.Equal(r.b, want) {
				t.Errorf("%s: read %d bytes (%v), want %d", name, len(r.b), r.err, len(want))
			}
		case <-time.After(10 * time.Second):
			g.relay.Close() // lets the reader go
			t.Fatalf("%s: the read never returned", name)
		}
	}
	g.sess.ch.qmu.Lock()
	defer g.sess.ch.qmu.Unlock()
	if n := len(g.sess.ch.reads); n != 0 {
		t.Errorf("%d replies kept after they were sent", n)
	}
}
