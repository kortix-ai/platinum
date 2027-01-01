package nodefs

import (
	"bytes"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A handover while a guest appends to a file it keeps open: another
// guest's fresh open, at any moment of it, sees every byte whose write had
// returned before the open began (size and bytes), never a size behind
// with an empty tail. Six handovers, a -> b -> ... -> g, each with its old client
// retired after it, as the host agent does.
//
//	NODEFS_SHAREDFS_BIN=/path/to/sharedfs go test ./internal/nodefs -run Sharedfs
func TestSharedfsHandoverUnderAppendLosesNoAckedByte(t *testing.T) {
	start := sharedfsRig(t)
	cur := start("a")
	hub := newTestHub()
	w := mountGuest(t, hub, Options{Root: cur.mnt})
	r := mountGuest(t, hub, Options{Root: cur.mnt})

	rec := func(k int) []byte {
		return []byte(fmt.Sprintf("%08d %s\n", k, bytes.Repeat([]byte{'a' + byte(k%26)}, 40+k%200)))
	}
	wfd, err := openFd(w.path("log"), unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex // want: every byte written, in order
	var want []byte
	var acked atomic.Int64
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var werr atomic.Value
	wg.Add(1)
	go func() {
		defer wg.Done()
		for k := 0; ; k++ {
			select {
			case <-stop:
				return
			default:
			}
			b := rec(k)
			if err := writeAllFd(wfd, b); err != nil {
				werr.Store(err)
				return
			}
			mu.Lock()
			want = append(want, b...)
			acked.Store(int64(len(want)))
			mu.Unlock()
			time.Sleep(500 * time.Microsecond)
		}
	}()

	var opens, short, bad, rerootAt atomic.Int64
	var samples []string
	var smu sync.Mutex
	note := func(s string) {
		smu.Lock()
		if len(samples) < 10 {
			samples = append(samples, s)
		}
		smu.Unlock()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		buf := make([]byte, 0, 4<<20)
		for {
			select {
			case <-stop:
				return
			default:
			}
			before := acked.Load()
			fd, err := openFd(r.path("log"), unix.O_RDONLY, 0)
			if err != nil {
				bad.Add(1)
				note(fmt.Sprintf("open: %v", err))
				time.Sleep(10 * time.Millisecond)
				continue
			}
			var st unix.Stat_t
			unix.Fstat(fd, &st)
			got, err := readAllFd(fd, "log")
			unix.Close(fd)
			opens.Add(1)
			if err != nil {
				bad.Add(1)
				note(fmt.Sprintf("read: %v", err))
				continue
			}
			buf = append(buf[:0], got...)
			if st.Size < before || int64(len(buf)) < before {
				short.Add(1)
				note(fmt.Sprintf("open after %d acked bytes: size %d, read %d, %v after the last handover began",
					before, st.Size, len(buf), time.Duration(time.Now().UnixNano()-rerootAt.Load())))
			}
			mu.Lock()
			n := min(len(buf), len(want))
			at := -1
			for i := 0; i < n; i++ {
				if buf[i] != want[i] {
					at = i
					break
				}
			}
			mu.Unlock()
			if at >= 0 {
				bad.Add(1)
				note(fmt.Sprintf("open after %d acked bytes: read %d bytes, byte %d is %q, not what was written", before, len(buf), at, buf[at]))
			}
		}
	}()

	time.Sleep(2500 * time.Millisecond) // past the open-file publish
	for _, next := range []string{"b", "c", "d", "e", "f", "g"} {
		nc := start(next)
		t0 := time.Now()
		rerootAt.Store(t0.UnixNano())
		st, err := hub.Reroot(cur.mnt, nc.mnt, 10*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("reroot onto %s in %v: %+v (opens so far %d)", next, time.Since(t0).Round(time.Microsecond), st, opens.Load())
		cur.cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-cur.exited:
		case <-time.After(60 * time.Second):
			t.Fatal("the old client did not exit within 60 s of SIGTERM")
		}
		cur = nc
		time.Sleep(2500 * time.Millisecond)
	}
	close(stop)
	wg.Wait()
	unix.Close(wfd)
	if e := werr.Load(); e != nil {
		t.Errorf("writer: %v", e)
	}
	t.Logf("%d fresh opens, %d short, %d bad, %d bytes appended", opens.Load(), short.Load(), bad.Load(), acked.Load())
	for _, s := range samples {
		t.Log(s)
	}
	if short.Load() != 0 || bad.Load() != 0 || opens.Load() == 0 {
		t.Fatalf("%d of %d fresh opens did not see every acknowledged byte, %d read wrong bytes", short.Load(), opens.Load(), bad.Load())
	}
	got, err := readFile(r.path("log"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("after the handovers the file holds %d bytes, %d were written", len(got), len(want))
	}
}
