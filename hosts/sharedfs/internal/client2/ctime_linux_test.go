//go:build linux

package client2

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A write changes the file's ctime as it changes its mtime, and the
// publish at close changes no attribute: what fstat showed while the file
// was open is what lstat shows later, on this mount (in shared mode and
// under a lease) and on another one (metad keeps the write's time). git
// records the fstat of each file it checks out and re-reads every file
// whose ctime moved since.
func TestFUSEPublishKeepsTheWritesCtime(t *testing.T) {
	m := fuseMounts(t, 2)
	a, b := m[0], m[1]
	d := filepath.Join(a, "d")
	if err := os.Mkdir(d, 0o755); err != nil {
		t.Fatal(err)
	}
	type rec struct {
		name string
		st   unix.Stat_t
	}
	var recs []rec
	for i := 0; i < 80; i++ { // the first ones in shared mode, then under the lease
		p := filepath.Join(d, fmt.Sprintf("f%02d", i))
		fd, err := unix.Open(p, unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := unix.Write(fd, []byte("some bytes")); err != nil {
			t.Fatal(err)
		}
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			t.Fatal(err)
		}
		unix.Close(fd)
		if ns(st.Ctim) < ns(st.Mtim) {
			t.Errorf("%s: fstat after the write: ctime %d before mtime %d", p, ns(st.Ctim), ns(st.Mtim))
		}
		recs = append(recs, rec{p, st})
		time.Sleep(2 * time.Millisecond)
	}
	time.Sleep(1500 * time.Millisecond) // past the kernel's attribute cache
	check := func(where, root string) {
		// Not the kernel's cached attributes: what the client answers.
		unix.Sync()
		if err := os.WriteFile("/proc/sys/vm/drop_caches", []byte("3"), 0); err != nil {
			t.Fatal(err)
		}
		bad := 0
		for _, r := range recs {
			rel, _ := filepath.Rel(a, r.name)
			var st unix.Stat_t
			if err := unix.Lstat(filepath.Join(root, rel), &st); err != nil {
				t.Fatalf("%s: %v", where, err)
			}
			if st.Ctim != r.st.Ctim || st.Mtim != r.st.Mtim {
				if bad++; bad <= 3 {
					t.Errorf("%s: %s: ctime %d mtime %d, fstat in the open showed %d %d", where, rel,
						ns(st.Ctim), ns(st.Mtim), ns(r.st.Ctim), ns(r.st.Mtim))
				}
			}
		}
		if bad > 0 {
			t.Errorf("%s: %d of %d files' times moved after the close", where, bad, len(recs))
		}
	}
	check("this mount", a)
	// The other mount reads what metad committed (a's lease commits within
	// its batching delay; reads recall nothing).
	last := filepath.Join(b, "d", fmt.Sprintf("f%02d", len(recs)-1))
	for wait := time.Now().Add(10 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		var st unix.Stat_t
		if unix.Lstat(last, &st) == nil && st.Size == 10 {
			break
		}
		if time.Now().After(wait) {
			t.Fatal("the other mount never saw the last file")
		}
	}
	time.Sleep(1500 * time.Millisecond)
	check("the other mount", b)
}

func ns(t unix.Timespec) int64 { return t.Sec*1e9 + t.Nsec }
