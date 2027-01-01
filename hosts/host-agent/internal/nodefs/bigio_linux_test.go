package nodefs

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// TestBigIOTransfers: a relay that offers FeatureBigIO gets 1 MiB transfers,
// so 4 MiB written with one write(2) and read back with one direct read(2)
// cross in four WRITEs and four READs (128 KiB transfers took 32 of each),
// and the bytes are intact both ways. (A buffered read moves what the
// guest's readahead window asks for, 128 KiB by default.)
func TestBigIOTransfers(t *testing.T) {
	root, a, b := pair(t, Options{})
	if a.sess.maxIO != nodefswire.BigIO {
		t.Fatalf("session max_write %d, want %d", a.sess.maxIO, nodefswire.BigIO)
	}
	data := bytes.Repeat([]byte("0123456789abcdef"), 4<<20/16)
	data[12345] = 'x'
	w0, r0 := a.sess.Requests(16), b.sess.Requests(15) // WRITE, READ
	fd, err := openFd(a.path("big"), unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeAllFd(fd, data); err != nil {
		t.Fatal(err)
	}
	unix.Close(fd)
	if got, _ := os.ReadFile(filepath.Join(root, "big")); !bytes.Equal(got, data) {
		t.Fatal("host copy differs from what the guest wrote")
	}
	if n := a.sess.Requests(16) - w0; n > 4 {
		t.Errorf("4 MiB write took %d WRITEs, want 4", n)
	}
	rfd, err := openFd(b.path("big"), unix.O_RDONLY|unix.O_DIRECT, 0)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(data)+1<<20) // page aligned (a large allocation), a whole number of pages
	n := 0
	for n < len(got) {
		k, err := unix.Read(rfd, got[n:])
		if err != nil {
			t.Fatal(err)
		}
		if k == 0 {
			break
		}
		n += k
	}
	unix.Close(rfd)
	if !bytes.Equal(got[:n], data) {
		t.Fatal("guest read back differs")
	}
	if n := b.sess.Requests(15) - r0; n > 5 {
		t.Errorf("4 MiB read took %d READs, want 4 (and the one at EOF)", n)
	}
}
