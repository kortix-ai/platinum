package client2

import (
	"bytes"
	"sync"
	"testing"
	"time"
)

// bigFile: a writes name with n MiB of random bytes; returns the bytes and
// b's fileData of it, current.
func bigFile(t *testing.T, a, b *Client, name string, n int) ([]byte, *fileData) {
	t.Helper()
	data := rnd(n << 20)
	ino := create(t, a, name)
	writeAll(t, a, ino, 0, data)
	in, errno := b.lookup(1, name)
	if errno != 0 {
		t.Fatal(errno)
	}
	in, errno = b.getattr(in.Ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	fd, _ := b.file(in.Ino)
	fd.observe(in)
	fd.mu.Lock()
	if err := fd.ensureCurrent(); err != nil {
		t.Fatal(err)
	}
	fd.mu.Unlock()
	return data, fd
}

func readAt(t *testing.T, fd *fileData, off int64, n int) []byte {
	t.Helper()
	buf := make([]byte, n)
	got, err := fd.read(buf, off)
	if err != nil {
		t.Fatal(err)
	}
	return buf[:got]
}

// A READ waiting for a slow chunk holds no lock: a READ of a cached chunk
// and an attr overlay of the same inode finish meanwhile.
func TestReadWaitHoldsNoLock(t *testing.T) {
	f, a, b := startPair(t)
	data, fd := bigFile(t, a, b, "f", 12)
	readAt(t, fd, 0, 4096) // chunk 0 cached
	f.GetDelay.Store(int64(400 * time.Millisecond))
	done := make(chan struct{})
	go func() {
		defer close(done)
		if got := readAt(t, fd, 10<<20, 4096); !bytes.Equal(got, data[10<<20:10<<20+4096]) {
			t.Error("slow read: wrong bytes")
		}
	}()
	time.Sleep(50 * time.Millisecond)
	t0 := time.Now()
	if got := readAt(t, fd, 100, 4096); !bytes.Equal(got, data[100:100+4096]) {
		t.Fatal("cached read: wrong bytes")
	}
	if d := time.Since(t0); d > 200*time.Millisecond {
		t.Fatalf("a read of a cached chunk waited %v for another read's fetch", d)
	}
	<-done
}

// A sequential stream gets read-ahead that grows; a READ waits only for its
// own chunk, never for the window.
func TestReadaheadSequential(t *testing.T) {
	f, a, b := startPair(t)
	data, fd := bigFile(t, a, b, "f", 40)
	f.GetDelay.Store(int64(20 * time.Millisecond))
	got := make([]byte, 0, len(data))
	for off := 0; off < len(data); off += 128 << 10 {
		got = append(got, readAt(t, fd, int64(off), 128<<10)...)
	}
	if !bytes.Equal(got, data) {
		t.Fatal("sequential read: wrong bytes")
	}
	st := b.fs
	if st.aheadLand.Load()+st.aheadJoin.Load() < 30 {
		t.Fatalf("read-ahead fetched %d (+%d joined) of 40 chunks", st.aheadLand.Load(), st.aheadJoin.Load())
	}
	if w := fd.streams[0].win; w < 16 {
		t.Fatalf("window after 40 chunks: %d", w)
	}
	// the first chunk was waited for; most of the rest were not
	if st.waits.Load() > 12 {
		t.Fatalf("%d READs waited for a fetch", st.waits.Load())
	}
}

// Two interleaved sequential readers on one file each keep a stream.
func TestReadaheadTwoStreams(t *testing.T) {
	f, a, b := startPair(t)
	data, fd := bigFile(t, a, b, "f", 48)
	f.GetDelay.Store(int64(10 * time.Millisecond))
	p, q := int64(0), int64(24<<20)
	for i := 0; i < 64; i++ {
		if got := readAt(t, fd, p, 128<<10); !bytes.Equal(got, data[p:p+128<<10]) {
			t.Fatal("stream 1: wrong bytes")
		}
		if got := readAt(t, fd, q, 128<<10); !bytes.Equal(got, data[q:q+128<<10]) {
			t.Fatal("stream 2: wrong bytes")
		}
		p += 128 << 10
		q += 128 << 10
	}
	n := 0
	for _, s := range fd.streams {
		if s.live && s.win >= raMinWin {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("%d streams with read-ahead, want 2: %+v", n, fd.streams)
	}
	// both regions had chunks prefetched beyond what was read
	fd.mu.Lock()
	ok1, ok2 := fd.present[9] || fd.inflight[9] != nil, fd.present[33] || fd.inflight[33] != nil
	fd.mu.Unlock()
	if !ok1 || !ok2 {
		t.Fatal("a stream got no read-ahead")
	}
}

// Random 4 KiB reads never read ahead.
func TestRandomNoReadahead(t *testing.T) {
	_, a, b := startPair(t)
	data, fd := bigFile(t, a, b, "f", 32)
	for _, c := range []int{17, 3, 29, 8, 22, 1, 13, 26} {
		off := int64(c)<<20 + 777
		if got := readAt(t, fd, off, 4096); !bytes.Equal(got, data[off:off+4096]) {
			t.Fatal("wrong bytes")
		}
	}
	time.Sleep(50 * time.Millisecond)
	if n := b.fs.aheadLand.Load() + b.fs.aheadJoin.Load(); n != 0 {
		t.Fatalf("random reads prefetched %d chunks", n)
	}
	if n := b.stats.chunkFetch.Load(); n != 8 {
		t.Fatalf("%d chunks fetched for 8 random reads", n)
	}
}

// Two inodes with the same chunk: one GET.
func TestShaSingleFlight(t *testing.T) {
	f, a, b := startPair(t)
	data := rnd(1 << 20)
	for _, n := range []string{"x", "y"} {
		writeAll(t, a, create(t, a, n), 0, data)
	}
	sha := shaHex(data)
	f.GetDelay.Store(int64(200 * time.Millisecond))
	var wg sync.WaitGroup
	for _, n := range []string{"x", "y"} {
		wg.Add(1)
		go func(n string) {
			defer wg.Done()
			if !bytes.Equal(readAll(t, b, n), data) {
				t.Error("wrong bytes")
			}
		}(n)
	}
	wg.Wait()
	if g := f.Gets(sha); g != 1 {
		t.Fatalf("%d GETs of one chunk read through two inodes at once", g)
	}
}

// A local write to a chunk whose read-ahead is in flight wins: the landing
// fetch must not overwrite it.
func TestReadaheadDoesNotOverwriteWrite(t *testing.T) {
	f, a, b := startPair(t)
	data, fd := bigFile(t, a, b, "f", 16)
	readAt(t, fd, 0, 128<<10)
	f.GetDelay.Store(int64(300 * time.Millisecond))
	readAt(t, fd, 128<<10, 128<<10) // chunk 0 present; starts read-ahead of 1..4 (slow)
	fd.mu.Lock()
	if fd.inflight[3] == nil {
		fd.mu.Unlock()
		t.Fatal("no read-ahead of chunk 3 in flight")
	}
	fd.mu.Unlock()
	mine := bytes.Repeat([]byte{0xab}, 1<<20)
	if _, err := fd.write(mine, 3<<20); err != nil { // whole chunk: no fetch
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond) // the read-ahead lands (or is discarded)
	if got := readAt(t, fd, 3<<20, 1<<20); !bytes.Equal(got, mine) {
		t.Fatal("read-ahead overwrote a local write")
	}
	if got := readAt(t, fd, 4<<20, 4096); !bytes.Equal(got, data[4<<20:4<<20+4096]) {
		t.Fatal("chunk 4: wrong bytes")
	}
}

// A newer version adopted while a fetch of the old one is in flight: the
// old bytes are not landed into a chunk the new version renamed.
func TestFetchAcrossVersionChange(t *testing.T) {
	f, a, b := startPair(t)
	_, fd := bigFile(t, a, b, "f", 4)
	f.GetDelay.Store(int64(300 * time.Millisecond))
	done := make(chan []byte)
	go func() {
		buf := make([]byte, 4096)
		n, err := fd.read(buf, 2<<20)
		if err != nil {
			t.Error(err)
		}
		done <- buf[:n]
	}()
	time.Sleep(50 * time.Millisecond)
	f.GetDelay.Store(0)
	data2 := rnd(4 << 20)
	writeAll(t, a, fd.ino, 0, data2)
	in, _ := b.getattr(fd.ino, true)
	fd.observe(in)
	got := <-done
	if len(got) != 4096 {
		t.Fatalf("short read %d", len(got))
	}
	// either version is a valid answer for the racing read; the next one is new
	if got := readAt(t, fd, 2<<20, 4096); !bytes.Equal(got, data2[2<<20:2<<20+4096]) {
		t.Fatal("read after the new version: old bytes")
	}
}
