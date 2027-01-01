package nodefs

import (
	"bytes"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Small WRITEs the relay answers itself (nodefswire.FeatureWriteBehind):
// nothing the guest, another guest or the host may see can tell, and a
// write that fails later is reported.

// behindUsed fails the test if the relay answered no WRITE itself.
func behindUsed(t *testing.T, g *guest) {
	t.Helper()
	if w := g.relay.Writes(); w.Taken == 0 {
		t.Fatalf("the relay answered no write itself: %+v", w)
	}
}

// Every way to look at a file sees the writes made before the look.
func TestWriteBehindIsSeenByEveryLook(t *testing.T) {
	root, a, b := pair(t, Options{})
	piece := bytes.Repeat([]byte("p"), 4<<10)
	const pieces = 25
	want := bytes.Repeat([]byte("p"), pieces*len(piece))
	looks := map[string]func(p, host string, fd int) error{
		"fstat": func(p, host string, fd int) error {
			var st unix.Stat_t
			if err := unix.Fstat(fd, &st); err != nil || st.Size != int64(len(want)) {
				return fmt.Errorf("size %d, want %d (%v)", st.Size, len(want), err)
			}
			return nil
		},
		"stat": func(p, host string, fd int) error {
			var st unix.Stat_t
			if err := unix.Stat(a.path(p), &st); err != nil || st.Size != int64(len(want)) {
				return fmt.Errorf("size %d, want %d (%v)", st.Size, len(want), err)
			}
			return nil
		},
		"direct read": func(p, host string, fd int) error {
			r, err := openFd(a.path(p), unix.O_RDONLY|unix.O_DIRECT, 0)
			if err != nil {
				return err
			}
			defer unix.Close(r)
			got, err := readAllFd(r, p)
			if err != nil || !bytes.Equal(got, want) {
				return fmt.Errorf("read %d bytes, want %d (%v)", len(got), len(want), err)
			}
			return nil
		},
		"fsync, then the host": func(p, host string, fd int) error {
			if err := unix.Fsync(fd); err != nil {
				return err
			}
			return same(host, want)
		},
		"rename, then the host": func(p, host string, fd int) error {
			if err := unix.Rename(a.path(p), a.path(p+".moved")); err != nil {
				return err
			}
			return same(host+".moved", want)
		},
		"lock, then another guest": func(p, host string, fd int) error {
			if err := unix.Flock(fd, unix.LOCK_EX); err != nil {
				return err
			}
			if err := unix.Flock(fd, unix.LOCK_UN); err != nil {
				return err
			}
			got, err := readFile(b.path(p))
			if err != nil || !bytes.Equal(got, want) {
				return fmt.Errorf("read %d bytes, want %d (%v)", len(got), len(want), err)
			}
			return nil
		},
		"truncate, then the host": func(p, host string, fd int) error {
			if err := unix.Ftruncate(fd, 5000); err != nil {
				return err
			}
			return same(host, want[:5000])
		},
		"close, then another guest": func(p, host string, fd int) error {
			unix.Close(fd)
			got, err := readFile(b.path(p))
			if err != nil || !bytes.Equal(got, want) {
				return fmt.Errorf("read %d bytes, want %d (%v)", len(got), len(want), err)
			}
			return nil
		},
	}
	for name, look := range looks {
		t.Run(name, func(t *testing.T) {
			for i := 0; i < 50; i++ {
				p := fmt.Sprintf("f%d-%d", len(name), i)
				fd, err := openFd(a.path(p), unix.O_RDWR|unix.O_CREAT|unix.O_TRUNC, 0o644)
				if err != nil {
					t.Fatal(err)
				}
				for j := 0; j < pieces; j++ {
					if err := writeAllFd(fd, piece); err != nil {
						t.Fatal(err)
					}
				}
				err = look(p, filepath.Join(root, p), fd)
				if !strings.HasPrefix(name, "close") {
					unix.Close(fd)
				}
				if err != nil {
					t.Fatalf("round %d: %v", i, err)
				}
			}
		})
	}
	behindUsed(t, a)
}

func same(p string, want []byte) error {
	got, err := os.ReadFile(p)
	if err != nil {
		return err
	}
	if !bytes.Equal(got, want) {
		return fmt.Errorf("the host has %d bytes of %s, want %d, or other ones", len(got), filepath.Base(p), len(want))
	}
	return nil
}

// Random writes, reads, truncates, stats and syncs through several handles
// of several files at once, with the connection cut every few
// milliseconds, against a copy in memory.
func TestWriteBehindRandomAgainstModel(t *testing.T) {
	for _, cut := range []bool{false, true} {
		t.Run(fmt.Sprintf("cut=%v", cut), func(t *testing.T) {
			root, a, b := pair(t, Options{})
			stop := make(chan struct{})
			var cuts sync.WaitGroup
			if cut {
				cuts.Add(1)
				go func() {
					defer cuts.Done()
					for i := 0; ; i++ {
						select {
						case <-stop:
							return
						case <-time.After(7 * time.Millisecond):
							a.link.kill(i%2 == 0)
						}
					}
				}()
			}
			var wg sync.WaitGroup
			for f := 0; f < 8; f++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					p := fmt.Sprintf("m%d", f)
					if err := modelRun(a.path(p), filepath.Join(root, p), b.path(p), modelSeed+int64(f)); err != nil {
						t.Errorf("file %d: %v", f, err)
					}
				}()
			}
			wg.Wait()
			close(stop)
			cuts.Wait()
			behindUsed(t, a)
			if cut && a.relay.Reconnects() == 0 {
				t.Error("the connection was never cut")
			}
		})
	}
}

// modelSeed: NODEFS_SEED=n runs other sequences.
var modelSeed, _ = strconv.ParseInt(os.Getenv("NODEFS_SEED"), 10, 64)

func modelRun(p, host, other string, seed int64) error {
	rnd := rand.New(rand.NewSource(seed))
	var model []byte
	var fds [2]int
	open := func(i, fl int) (err error) {
		fds[i], err = openFd(p, unix.O_RDWR|unix.O_CREAT|fl, 0o644)
		return err
	}
	if err := errors.Join(open(0, unix.O_TRUNC), open(1, 0)); err != nil {
		return err
	}
	defer func() { unix.Close(fds[0]); unix.Close(fds[1]) }()
	put := func(off int, b []byte) {
		if n := off + len(b); n > len(model) {
			model = append(model, make([]byte, n-len(model))...)
		}
		copy(model[off:], b)
	}
	for op := 0; op < 1500; op++ {
		i := rnd.Intn(2)
		switch k := rnd.Intn(20); {
		case k < 11: // a run of small writes, in order
			off := 0
			if len(model) > 0 && rnd.Intn(3) == 0 {
				off = rnd.Intn(len(model))
			} else {
				off = len(model)
			}
			if off > 2<<20 {
				off = rnd.Intn(1 << 20)
			}
			for j := rnd.Intn(40); j >= 0; j-- {
				b := make([]byte, 1+rnd.Intn(6000))
				rnd.Read(b)
				if n, err := unix.Pwrite(fds[i], b, int64(off)); err != nil || n != len(b) {
					return fmt.Errorf("op %d: pwrite %d: %v", op, n, err)
				}
				put(off, b)
				off += len(b)
			}
		case k < 14: // a read through either handle
			if len(model) == 0 {
				continue
			}
			off := rnd.Intn(len(model))
			b := make([]byte, 1+rnd.Intn(100_000))
			n, err := unix.Pread(fds[i], b, int64(off))
			if err != nil || !bytes.Equal(b[:n], model[off:min(off+len(b), len(model))]) {
				return fmt.Errorf("op %d: pread of %d at %d gave %d bytes, not the file's (%v)", op, len(b), off, n, err)
			}
		case k < 16:
			var st unix.Stat_t
			if err := unix.Fstat(fds[i], &st); err != nil || st.Size != int64(len(model)) {
				return fmt.Errorf("op %d: size %d, want %d (%v)", op, st.Size, len(model), err)
			}
		case k < 17:
			n := rnd.Intn(len(model) + 5000)
			if err := unix.Ftruncate(fds[i], int64(n)); err != nil {
				return fmt.Errorf("op %d: truncate: %v", op, err)
			}
			if n <= len(model) {
				model = model[:n:n]
			} else {
				model = append(model, make([]byte, n-len(model))...)
			}
		case k < 18:
			if err := unix.Fsync(fds[i]); err != nil {
				return fmt.Errorf("op %d: fsync: %v", op, err)
			}
			if err := same(host, model); err != nil {
				return fmt.Errorf("op %d: after fsync %v", op, err)
			}
		default: // close and open again; another guest reads it all
			if err := unix.Close(fds[i]); err != nil {
				return fmt.Errorf("op %d: close: %v", op, err)
			}
			err := open(i, 0)
			if err != nil {
				return err
			}
			if i == 0 {
				if err := unix.Close(fds[1]); err != nil {
					return err
				}
				if err := open(1, 0); err != nil {
					return err
				}
				got, err := readFile(other)
				if err != nil || !bytes.Equal(got, model) {
					return fmt.Errorf("op %d: another guest reads %d bytes after the close, want %d (%v)", op, len(got), len(model), err)
				}
			}
		}
	}
	return nil
}

// A volume that fills up: no writer is ever told its file is whole when it
// is not. Either a write, the fsync or the close fails, or the bytes are on
// the host; the guest reads back what the host has.
func TestWriteBehindReportsAFullVolume(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	if err := unix.Mount("tmpfs", root, "tmpfs", 0, "size=4m"); err != nil {
		t.Skip(err)
	}
	t.Cleanup(func() { unix.Unmount(root, unix.MNT_DETACH) })
	failed, behind := 0, 0
	for _, sync := range []bool{false, true} {
		for i := 0; i < 20; i++ {
			g := mountGuest(t, newTestHub(), Options{Root: root})
			p := "full"
			fd, err := openFd(g.path(p), unix.O_RDWR|unix.O_CREAT|unix.O_TRUNC, 0o644)
			if err != nil {
				t.Fatal(err)
			}
			piece := bytes.Repeat([]byte{byte('a' + i)}, 4000+i)
			var told error
			var n int
			for n = 0; n < 8<<20 && told == nil; n += len(piece) {
				told = writeAllFd(fd, piece)
			}
			wrote := told
			if sync {
				if err := unix.Fsync(fd); err != nil && told == nil {
					told = err
				} else if err == nil && wrote != nil && g.relay.Writes().Taken > 0 {
					t.Errorf("round %d: fsync went well after a write that failed later than it was answered", i)
				}
			}
			cerr := unix.Close(fd)
			if told == nil {
				told = cerr
			}
			if !errors.Is(told, unix.ENOSPC) {
				t.Fatalf("round %d: 8 MiB into a 4 MiB volume: %v, want ENOSPC", i, told)
			}
			failed++
			if g.relay.Writes().Taken > 0 {
				behind++
			}
			host, _ := os.ReadFile(filepath.Join(root, p))
			deadline := time.Now().Add(2 * time.Second)
			for {
				got, err := readFile(g.path(p))
				if err == nil && bytes.Equal(got, host) {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("round %d: the guest reads %d bytes, the host has %d (%v)", i, len(got), len(host), err)
				}
				time.Sleep(time.Millisecond)
			}
			os.Remove(filepath.Join(root, p))
			// The handle's error ends with it.
			// (The space is free once the host has closed the file.)
			for {
				err := writeFile(g.path("after"), []byte("ok"), 0o644)
				if err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("round %d: a new file after the error: %v", i, err)
				}
				time.Sleep(time.Millisecond)
			}
			os.Remove(filepath.Join(root, "after"))
		}
	}
	if behind == 0 {
		t.Fatal("the relay answered no write itself")
	}
	t.Logf("%d rounds failed as they must", failed)
}

// Appends from two guests never overwrite each other, and O_SYNC writes
// are on the host when they return: neither is answered by the relay.
func TestWriteBehindLeavesAppendsAndSyncWritesAlone(t *testing.T) {
	root, a, b := pair(t, Options{})
	var wg sync.WaitGroup
	for i, g := range []*guest{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			fd, err := openFd(g.path("log"), unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND, 0o644)
			if err != nil {
				t.Error(err)
				return
			}
			defer unix.Close(fd)
			for j := 0; j < 500; j++ {
				if err := writeAllFd(fd, []byte(fmt.Sprintf("%d:%04d\n", i, j))); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	wg.Wait()
	if st, err := os.Stat(filepath.Join(root, "log")); err != nil || st.Size() != 2*500*7 {
		t.Fatalf("the log has %v bytes, want %d (%v)", st.Size(), 2*500*7, err)
	}
	fd, err := openFd(a.path("s"), unix.O_WRONLY|unix.O_CREAT|unix.O_DSYNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	for j := 1; j <= 100; j++ {
		if err := writeAllFd(fd, []byte("12345")); err != nil {
			t.Fatal(err)
		}
		if st, err := os.Stat(filepath.Join(root, "s")); err != nil || st.Size() != int64(5*j) {
			t.Fatalf("after %d O_DSYNC writes the host has %v bytes (%v)", j, st.Size(), err)
		}
	}
	if w := a.relay.Writes(); w.Taken != 0 {
		t.Fatalf("the relay answered %d of them", w.Taken)
	}
}

// A host from before the feature never has a WRITE answered for it.
func TestWriteBehindNeedsTheServer(t *testing.T) {
	testNoWriteBehind.Store(true)
	defer testNoWriteBehind.Store(false)
	_, a, _ := pair(t, Options{})
	streamFile(t, a.path("f"), 1<<20, 4<<10)
	if w := a.relay.Writes(); w.Taken != 0 || a.sess.Requests(16) != 256 {
		t.Fatalf("%d writes answered by the relay, %d sent, want 0 and 256", w.Taken, a.sess.Requests(16))
	}
}
