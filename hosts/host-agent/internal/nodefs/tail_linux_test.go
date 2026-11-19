package nodefs

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestNodefsTail measures what Development measured between guests on one
// node (create+write+rename, stat hit and miss, a 300-entry listdir,
// open+read of a small file, cross-guest ping-pong with and without a
// listdir loop beside it), as p50/p99 latency distributions. Run it with:
//
//	NODEFS_BENCH=1 go test ./internal/nodefs/ -run TestNodefsTail -v
//
// NODEFS_BENCH_N scales the iteration counts (default 1).
func TestNodefsTail(t *testing.T) {
	if os.Getenv("NODEFS_BENCH") == "" {
		t.Skip("set NODEFS_BENCH=1")
	}
	needFuse(t)
	scale := 1
	fmt.Sscan(os.Getenv("NODEFS_BENCH_N"), &scale)
	root := t.TempDir()
	hub := newTestHub()
	a := mountGuest(t, hub, Options{Root: root})
	b := mountGuest(t, hub, Options{Root: root})
	t.Logf("GOMAXPROCS %d, NumCPU %d", runtime.GOMAXPROCS(0), runtime.NumCPU())

	if err := writeFile(a.path("hot"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	report(t, "B stat hit", trips(t, b, 3000*scale, func(n int) []time.Duration {
		return loop(n, func(int) error {
			var st unix.Stat_t
			return unix.Stat(b.path("hot"), &st)
		})
	}))
	report(t, "B stat miss", loop(3000*scale, func(int) error {
		var st unix.Stat_t
		if err := unix.Stat(b.path("nope"), &st); err != unix.ENOENT {
			return fmt.Errorf("stat miss: %v", err)
		}
		return nil
	}))
	os.Mkdir(a.path("w"), 0o755)
	small := []byte(strings.Repeat("y", 100))
	report(t, "A create+write+rename", trips(t, a, 2000*scale, func(n int) []time.Duration {
		return loop(n, func(i int) error {
			tmp := a.path(fmt.Sprintf("w/.t%d", i))
			if err := writeFile(tmp, small, 0o644); err != nil {
				return err
			}
			return unix.Rename(tmp, a.path(fmt.Sprintf("w/f%d", i)))
		})
	}))
	report(t, "B open+read 1 B", trips(t, b, 3000*scale, func(n int) []time.Duration {
		return loop(n, func(int) error {
			got, err := readFile(b.path("hot"))
			if err == nil && string(got) != "x" {
				err = fmt.Errorf("read %q", got)
			}
			return err
		})
	}))

	os.Mkdir(filepath.Join(root, "d300"), 0o755)
	for i := 0; i < 300; i++ {
		os.WriteFile(filepath.Join(root, "d300", fmt.Sprintf("entry-%05d", i)), nil, 0o644)
	}
	listdir := func(p string) (int, error) {
		fd, err := openFd(p, unix.O_RDONLY|unix.O_DIRECTORY, 0)
		if err != nil {
			return 0, err
		}
		defer unix.Close(fd)
		buf := make([]byte, 32<<10)
		names := 0
		for {
			n, err := unix.Getdents(fd, buf)
			if err != nil {
				return names, err
			}
			if n == 0 {
				return names, nil
			}
			for off := 0; off < n; {
				off += int(buf[off+16]) | int(buf[off+17])<<8
				names++
			}
		}
	}
	report(t, "B listdir 300 entries", trips(t, b, 300*scale, func(n int) []time.Duration {
		return loop(n, func(int) error {
			n, err := listdir(b.path("d300"))
			if err == nil && n != 302 {
				err = fmt.Errorf("listed %d", n)
			}
			return err
		})
	}))
	report(t, "B listdir 300 entries, changed by A each time", trips(t, b, 300*scale, func(n int) []time.Duration {
		d := make([]time.Duration, 0, n)
		for i := 0; i < n; i++ {
			name := a.path(fmt.Sprintf("d300/entry-%05d", i%300))
			if err := unix.Rename(name, name+"x"); err != nil {
				t.Fatal(err)
			}
			if err := unix.Rename(name+"x", name); err != nil {
				t.Fatal(err)
			}
			time.Sleep(5 * time.Millisecond) // past a coarse clock tick
			t0 := time.Now()
			if k, err := listdir(b.path("d300")); err != nil || k != 302 {
				t.Fatalf("listed %d: %v", k, err)
			}
			d = append(d, time.Since(t0))
		}
		return d
	}))
	report(t, "B listdir+lstat 300 entries (ls -l)", trips(t, b, 100*scale, func(n int) []time.Duration {
		return loop(n, func(int) error {
			fd, err := openFd(b.path("d300"), unix.O_RDONLY|unix.O_DIRECTORY, 0)
			if err != nil {
				return err
			}
			defer unix.Close(fd)
			buf := make([]byte, 32<<10)
			for {
				k, err := unix.Getdents(fd, buf)
				if err != nil || k == 0 {
					return err
				}
				for off := 0; off < k; {
					reclen := int(buf[off+16]) | int(buf[off+17])<<8
					name := string(buf[off+19 : off+reclen])
					if i := strings.IndexByte(name, 0); i >= 0 {
						name = name[:i]
					}
					off += reclen
					if name == "." || name == ".." {
						continue
					}
					var st unix.Stat_t
					if err := unix.Lstat(b.path("d300/"+name), &st); err != nil {
						return err
					}
				}
			}
		})
	}))
	report(t, "host listdir 300 entries (baseline)", loop(300*scale, func(int) error {
		_, err := listdir(filepath.Join(root, "d300"))
		return err
	}))

	exists := func(p string) bool { return unix.Access(p, unix.F_OK) == nil }
	poll := func(p string) {
		for !exists(p) {
			time.Sleep(200 * time.Microsecond)
		}
	}
	os.Mkdir(filepath.Join(root, "rtt"), 0o755)
	// A creates ping-i; B, polling, answers pong-i; A polls for it.
	n := 1000 * scale
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < n; i++ {
			poll(b.path(fmt.Sprintf("rtt/ping-%d", i)))
			writeFile(b.path(fmt.Sprintf("rtt/pong-%d", i)), nil, 0o644)
		}
	}()
	rtt := loop(n, func(i int) error {
		if err := writeFile(a.path(fmt.Sprintf("rtt/ping-%d", i)), nil, 0o644); err != nil {
			return err
		}
		poll(a.path(fmt.Sprintf("rtt/pong-%d", i)))
		return nil
	})
	wg.Wait()
	report(t, "ping-pong A->B->A RTT", rtt)

	// A parent lists the directory in a loop and answers every child's
	// file it finds; four children each create one and poll for the answer.
	parent := mountGuest(t, hub, Options{Root: root})
	kids := make([]*guest, 4)
	for i := range kids {
		kids[i] = mountGuest(t, hub, Options{Root: root})
	}
	os.Mkdir(filepath.Join(root, "pc"), 0o755)
	stop := make(chan struct{})
	var pwg sync.WaitGroup
	pwg.Add(1)
	go func() {
		defer pwg.Done()
		answered := map[string]bool{}
		buf := make([]byte, 32<<10)
		for {
			select {
			case <-stop:
				return
			default:
			}
			fd, err := openFd(parent.path("pc"), unix.O_RDONLY|unix.O_DIRECTORY, 0)
			if err != nil {
				continue
			}
			var asks []string
			for {
				k, err := unix.Getdents(fd, buf)
				if err != nil || k == 0 {
					break
				}
				for off := 0; off < k; {
					reclen := int(buf[off+16]) | int(buf[off+17])<<8
					name := string(buf[off+19 : off+reclen])
					if i := strings.IndexByte(name, 0); i >= 0 {
						name = name[:i]
					}
					if strings.HasPrefix(name, "ask-") && !answered[name] {
						asks = append(asks, name)
					}
					off += reclen
				}
			}
			unix.Close(fd)
			for _, name := range asks {
				answered[name] = true
				writeFile(parent.path("pc/ans-"+name[len("ask-"):]), nil, 0o644)
			}
		}
	}()
	m := 250 * scale
	var mu sync.Mutex
	var all []time.Duration
	var kwg sync.WaitGroup
	for k, kid := range kids {
		kwg.Add(1)
		go func() {
			defer kwg.Done()
			d := loop(m, func(i int) error {
				id := fmt.Sprintf("%d-%d", k, i)
				if err := writeFile(kid.path("pc/ask-"+id), nil, 0o644); err != nil {
					return err
				}
				poll(kid.path("pc/ans-" + id))
				return nil
			})
			mu.Lock()
			all = append(all, d...)
			mu.Unlock()
		}()
	}
	kwg.Wait()
	close(stop)
	pwg.Wait()
	report(t, "4 children -> listdir-loop parent RTT", all)
}

var opNames = map[uint32]string{1: "LOOKUP", 3: "GETATTR", 4: "SETATTR", 12: "RENAME", 14: "OPEN",
	15: "READ", 16: "WRITE", 18: "RELEASE", 25: "FLUSH", 27: "OPENDIR", 28: "READDIR",
	29: "RELEASEDIR", 35: "CREATE", 44: "READDIRPLUS", 45: "RENAME2", 2: "FORGET", 42: "BATCH_FORGET"}

// trips runs fn(n) and logs the requests per iteration g's session got.
func trips(t *testing.T, g *guest, n int, fn func(int) []time.Duration) []time.Duration {
	t.Helper()
	var before [64]uint64
	for op := range before {
		before[op] = g.sess.Requests(uint32(op))
	}
	d := fn(n)
	var parts []string
	for op := range before {
		if k := g.sess.Requests(uint32(op)) - before[op]; k > 0 {
			name := opNames[uint32(op)]
			if name == "" {
				name = fmt.Sprint(op)
			}
			parts = append(parts, fmt.Sprintf("%s %.2f", name, float64(k)/float64(n)))
		}
	}
	t.Logf("  requests per op: %s", strings.Join(parts, ", "))
	return d
}
