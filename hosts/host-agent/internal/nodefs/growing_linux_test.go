package nodefs

import (
	"bytes"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A reader that keeps one fd open on a file another writer appends to, and
// reads it in a loop, only ever gets bytes that were written: never zeros
// for a range that was written after its last read stopped inside a page.
// The guest kernel zero-fills the rest of the page a short READ ends in and
// caches it; a size that grows later must not make those zeros readable.
//
// The writer is the host itself (another host's client of a shared volume
// landing in the root, which no guest notification covers) or a peer guest.
func TestHeldReaderOfAGrowingFileReadsNoZeros(t *testing.T) {
	for _, via := range []string{"host", "guest"} {
		t.Run(via, func(t *testing.T) {
			root, a, b := pair(t, Options{})
			f := "grow.jsonl"
			wpath := filepath.Join(root, f)
			if via == "guest" {
				wpath = a.path(f)
			}
			w, err := openFd(wpath, unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND, 0o644)
			if err != nil {
				t.Fatal(err)
			}
			if err := writeAllFd(w, []byte("start\n")); err != nil {
				t.Fatal(err)
			}
			rfd, err := openFd(b.path(f), unix.O_RDONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(rfd)

			const lines = 1500
			done := make(chan []byte, 1)
			stop := make(chan struct{})
			finished := make(chan struct{})
			defer func() { close(stop); <-finished; unix.Close(w) }()
			go func() {
				defer close(finished)
				var want []byte
				want = append(want, "start\n"...)
				for k := 0; k < lines; k++ {
					l := fmt.Sprintf("{\"k\":%d,\"pad\":%q}\n", k, bytes.Repeat([]byte("y"), k%300))
					select {
					case <-stop:
						return
					default:
					}
					if err := writeAllFd(w, []byte(l)); err != nil {
						t.Error(err)
						break
					}
					want = append(want, l...)
					time.Sleep(time.Duration(k%3) * time.Millisecond)
				}
				done <- want
			}()
			var got []byte
			buf := make([]byte, 1<<20)
			var want []byte
			deadline := time.Now().Add(60 * time.Second)
			for time.Now().Before(deadline) {
				n, err := unix.Read(rfd, buf)
				if err != nil {
					t.Fatal(err)
				}
				if i := bytes.IndexByte(buf[:n], 0); i >= 0 {
					z := i
					for z < n && buf[z] == 0 {
						z++
					}
					t.Fatalf("read %d bytes at offset %d: %d zero bytes at offset %d, none of them written as zero",
						n, len(got), z-i, len(got)+i)
				}
				got = append(got, buf[:n]...)
				if want == nil {
					select {
					case want = <-done:
					default:
					}
				}
				if want != nil && len(got) >= len(want) {
					break
				}
				if n == 0 {
					time.Sleep(200 * time.Microsecond)
				}
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("held fd read %d bytes, want %d (equal prefix: %v)", len(got), len(want), bytes.HasPrefix(want, got))
			}
		})
	}
}
