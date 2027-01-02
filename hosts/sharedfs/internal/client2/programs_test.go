package client2

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Four programs of one sandbox use one file at the same time, alone or beside
// four of another sandbox: some write in place, each in a part of its own, some
// append, and each saves when it likes. The file must end with every program's
// last write, and with every appended record whole, once. A publish waits for
// others and for its answer, and the file goes on meanwhile: appended bytes used
// to be published twice, or with a place, over other bytes.
// SFS_PROGRAMS_SECS: how long each case runs.
func TestProgramsOfAMountOnOneFile(t *testing.T) {
	secs, _ := strconv.Atoi(os.Getenv("SFS_PROGRAMS_SECS"))
	const part = 3000 // each program's own, on both sides of the end of a piece
	region := int(cs) + 4*part
	for _, mounts := range []int{1, 2} {
		for _, leases := range []bool{false, true} {
			t.Run(fmt.Sprintf("mounts=%d,leases=%v", mounts, leases), func(t *testing.T) {
				a, _, mk := realPair(t, nil)
				ino := create(t, a, "f")
				want := make([]byte, region)
				writeAll(t, a, ino, 0, want)
				var fds []*fileData
				for m := range mounts {
					c := mkLeases(t, a, fmt.Sprintf("m%d", m), leases)
					waitFor(t, func() bool { return len(readAll(t, c, "f")) == region })
					fd, _ := c.file(ino)
					fd.mu.Lock()
					fd.writers = 4
					fd.mu.Unlock()
					fds = append(fds, fd)
				}
				type key struct{ program, n uint32 }
				var mu sync.Mutex // want, size
				size := map[key]int{}
				end := time.Now().Add(time.Duration(max(secs, 1)) * time.Second)
				var wg sync.WaitGroup
				for id := range 4 * mounts {
					fd, r := fds[id/4], rand.New(rand.NewSource(int64(id)))
					must := func(what string, err error) {
						if err != nil {
							t.Errorf("program %d: %s: %v", id, what, err)
						}
					}
					save := func() {
						if errno := fd.publish(); errno != 0 {
							must("save", errno)
						}
					}
					inPlace := func(n uint32) {
						off := int64(int(cs) + (id-4)*part)
						b, got := bytes.Repeat([]byte{byte(n) | 1}, 1+r.Intn(part)), make([]byte, part)
						_, err := fd.write(b, off)
						must("write", err)
						k, err := fd.read(got[:len(b)], off)
						must("read", err)
						if !bytes.Equal(got[:k], b) {
							t.Errorf("program %d does not read back what it wrote", id)
						}
						mu.Lock()
						copy(want[off:], b)
						mu.Unlock()
					}
					appends := func(n uint32) {
						l := 12 + r.Intn(200)
						if r.Intn(6) == 0 {
							l += r.Intn(3 * appendChunkMax) // more than one request takes
						}
						b := bytes.Repeat([]byte{byte(id) | 0x80}, l)
						binary.LittleEndian.PutUint32(b, uint32(id))
						binary.LittleEndian.PutUint32(b[4:], n)
						_, err := fd.appendWrite(b)
						must("append", err)
						mu.Lock()
						size[key{uint32(id), n}] = l
						mu.Unlock()
					}
					wg.Go(func() {
						for n := uint32(1); time.Now().Before(end) && !t.Failed(); n++ {
							if id%2 == 0 {
								inPlace(n)
							} else {
								appends(n)
							}
							if r.Intn(3) > 0 {
								save()
							}
						}
						save()
					})
				}
				wg.Wait()
				got := readAll(t, mk("reader"), "f")
				if !bytes.Equal(got[:region], want) {
					t.Error("a write in place is not in the file")
				}
				seen := map[key]bool{}
				for at := region; at < len(got); {
					b, k := got[at:], key{}
					if len(b) >= 12 {
						k = key{binary.LittleEndian.Uint32(b), binary.LittleEndian.Uint32(b[4:])}
					}
					l := size[k]
					if l == 0 || at+l > len(got) || bytes.Count(b[8:l], []byte{byte(k.program) | 0x80}) != l-8 {
						t.Fatalf("no whole record at %d of %d, behind %d good ones", at, len(got), len(seen))
					}
					if seen[k] {
						t.Fatalf("record %d of program %d is there twice", k.n, k.program)
					}
					seen[k] = true
					at += l
				}
				if len(seen) != len(size) {
					t.Errorf("%d of %d records are in the file", len(seen), len(size))
				}
				t.Logf("%d records", len(size))
			})
		}
	}
}

// A merge publish waits until fewer are out. Meanwhile another program saves
// what it was to take, and a third appends: those bytes have no place yet.
func TestMergePublishLooksAgainAfterItsWait(t *testing.T) {
	a, _, mk := realPair(t, nil)
	c, other := mkLeases(t, a, "c", false), mkLeases(t, a, "other", false)
	ino := create(t, a, "f")
	want := rnd(100 << 10)
	writeAll(t, a, ino, 0, want)
	waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "f"), want) && bytes.Equal(readAll(t, other, "f"), want) })
	fd, _ := c.file(ino)
	inPlace, theirs, ours := rnd(100), rnd(300), rnd(200)
	if _, err := fd.write(inPlace, 7); err != nil {
		t.Fatal(err)
	}
	saved := make(chan error)
	fd.mu.Lock()
	for range mergeDepth {
		fd.flights = append(fd.flights, &mflight{out: true})
	}
	go func() {
		fd.mu.Lock()
		errno := fd.publishMerge()
		fd.mu.Unlock()
		saved <- errno
	}()
	fd.mu.Unlock()
	waitFor(t, func() bool { fd.mu.Lock(); defer fd.mu.Unlock(); return fd.mergeCond != nil })

	fd.mu.Lock()
	fd.flights = nil
	c.noMerge.Store(true) // this save holds the file's lock until it is done
	if errno := fd.publishLocked(); errno != 0 {
		t.Error(errno)
	}
	c.noMerge.Store(false)
	fo, _ := other.file(ino)
	if _, err := fo.appendWrite(theirs); err != nil {
		t.Error(err)
	}
	if errno := fo.publish(); errno != 0 {
		t.Error(errno)
	}
	fd.appendOnly, fd.appendBuf = true, ours // as appendWrite
	if _, err := fd.writeLockedL(ours, fd.size, true, false); err != nil {
		t.Error(err)
	}
	fd.mergeCond.Broadcast()
	fd.mu.Unlock()
	if errno := <-saved; errno != syscall.Errno(0) {
		t.Error(errno)
	}
	copy(want[7:], inPlace)
	want = append(append(want, theirs...), ours...)
	if got := readAll(t, mk("reader"), "f"); !bytes.Equal(got, want) {
		t.Errorf("the file has %d bytes, want %d; the other sandbox's append is in it: %v, ours: %v", len(got), len(want), bytes.Contains(got, theirs), bytes.Contains(got, ours))
	}
}
