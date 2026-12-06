package nodefs

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// fill is n bytes that differ by seed and by offset.
func fill(n, seed int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte('a' + (i/7+seed)%26)
	}
	return b
}

// guestRead opens, fstats and reads p to the end, as a program reading a
// file whole does.
func guestRead(t *testing.T, p string) []byte {
	t.Helper()
	fd, err := openFd(p, unix.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		t.Fatal(err)
	}
	got, err := readAllFd(fd, p)
	if err != nil {
		t.Fatal(err)
	}
	if int64(len(got)) != st.Size {
		t.Fatalf("%s: fstat says %d bytes, read %d", p, st.Size, len(got))
	}
	return got
}

// A cold read of a small file is served from bytes the host sent ahead of
// the OPEN reply: no READ. Partial last pages read as the file's bytes, and
// zeros past its end through mmap. Files over storeMax are read as before.
func TestColdReadOfSmallFilesSendsNoRead(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	sizes := []int{1, 100, 4095, 4096, 4097, 8191, 12288, storeMax - 1, storeMax, storeMax + 1, 200 << 10}
	const per = 20
	want := map[string][]byte{}
	small := 0
	for i, sz := range sizes {
		for j := 0; j < per; j++ {
			name := fmt.Sprintf("f%d-%d", i, j)
			b := fill(sz, i*per+j)
			want[name] = b
			if err := os.WriteFile(filepath.Join(root, name), b, 0o644); err != nil {
				t.Fatal(err)
			}
			if sz <= storeMax {
				small++
			}
		}
	}
	time.Sleep(20 * time.Millisecond) // settled
	g := mountGuest(t, newTestHub(), Options{Root: root})
	before := g.sess.ch.opsSnapshot()
	stores := g.sess.stores.Load()
	for name, b := range want {
		if got := guestRead(t, g.path(name)); !bytes.Equal(got, b) {
			t.Fatalf("%s: read %d bytes, not the file's %d", name, len(got), len(b))
		}
	}
	after := g.sess.ch.opsSnapshot()
	reads, stored := after[opRead]-before[opRead], g.sess.stores.Load()-stores
	t.Logf("%d cold reads (%d small): %d stores, %d READs", len(want), small, stored, reads)
	if stored < uint64(small)*9/10 {
		t.Fatalf("%d of %d small files stored", stored, small)
	}
	if reads > uint64(len(want)-small)*2+uint64(small)/10 {
		t.Fatalf("%d READs for %d files over storeMax", reads, len(want)-small)
	}
	// The tail of a stored partial page is zeros (mmap shows it).
	p := g.path("f4-0") // 4097 bytes, fresh node
	fd, err := openFd(p, unix.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	m, err := unix.Mmap(fd, 0, 8192, unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Munmap(m)
	if !bytes.Equal(m[:4097], want["f4-0"]) || !bytes.Equal(m[4097:], make([]byte, 8192-4097)) {
		t.Fatal("mmap of a stored file: bytes or the zeros past its end are wrong")
	}
}

// Bytes stored for one open are dropped by the next open if the file
// changed in between: written by another guest (close-to-open), or
// rewritten on the host with no notification, as a write from another host
// of a shared volume arrives. Each round uses fresh files, so every first
// read is a stored one.
func TestStoredBytesGiveWayToAChange(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const n = 60
	for i := 0; i < n; i++ {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("f%d", i)), fill(1000+i*37, i), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(20 * time.Millisecond)
	hub := newTestHub()
	a, b := mountGuest(t, hub, Options{Root: root}), mountGuest(t, hub, Options{Root: root})
	stores := a.sess.stores.Load()
	for i := 0; i < n; i++ {
		name := fmt.Sprintf("f%d", i)
		if got := guestRead(t, a.path(name)); !bytes.Equal(got, fill(1000+i*37, i)) {
			t.Fatalf("%s: first read wrong", name)
		}
		// Same length on even files (only the bytes and times change).
		next := fill(1000+i*37+(i%2)*(1+i%300), i+1000)
		if i%3 == 0 {
			if err := os.WriteFile(filepath.Join(root, name), next, 0o644); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := os.WriteFile(b.path(name), next, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if got := guestRead(t, a.path(name)); !bytes.Equal(got, next) {
			t.Fatalf("%s: read after a change returned %d bytes, not the new %d", name, len(got), len(next))
		}
	}
	if got := a.sess.stores.Load() - stores; got < n*9/10 {
		t.Fatalf("only %d of %d first reads were stored", got, n)
	}
}

// A change that lands after a file's bytes were read for a store but
// before the store is on the wire (its invalidation may have gone first)
// makes the open drop the stored bytes: the read sees the change.
func TestAChangeWhileAStoreIsSentIsSeen(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const n = 30
	for i := 0; i < n; i++ {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("f%d", i)), fill(3000, i), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(20 * time.Millisecond)
	g := mountGuest(t, newTestHub(), Options{Root: root})
	var mu sync.Mutex
	var cur string
	hook := func() {
		mu.Lock()
		defer mu.Unlock()
		if cur != "" {
			os.WriteFile(filepath.Join(root, cur), fill(3000, 500), 0o644)
			cur = ""
		}
	}
	testStoreSent.Store(&hook)
	defer testStoreSent.Store(nil)
	for i := 0; i < n; i++ {
		name := fmt.Sprintf("f%d", i)
		mu.Lock()
		cur = name
		mu.Unlock()
		if got := guestRead(t, g.path(name)); !bytes.Equal(got, fill(3000, 500)) {
			t.Fatalf("%s: read the bytes stored before a change that landed during the open", name)
		}
	}
}

// Opens of one fresh file by many threads of the guest at once, readers and
// writers, never hang: a store is in the guest's kernel before any handle
// that could hold the file's pages exists. Each round checks the bytes.
func TestStoreUnderConcurrentOpens(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const n, threads = 80, 8
	for i := 0; i < n; i++ {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("f%d", i)), fill(5000, i), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(20 * time.Millisecond)
	g := mountGuest(t, newTestHub(), Options{Root: root})
	done := make(chan struct{})
	errs := make(chan error, n*threads)
	go func() {
		defer close(done)
		for i := 0; i < n; i++ {
			p := g.path(fmt.Sprintf("f%d", i))
			want := fill(5000, i)
			var wg sync.WaitGroup
			for k := 0; k < threads; k++ {
				wg.Add(1)
				go func(k int) {
					defer wg.Done()
					if k%4 == 3 {
						// A writer putting the same bytes back.
						fd, err := openFd(p, unix.O_RDWR, 0)
						if err != nil {
							errs <- err
							return
						}
						unix.Pwrite(fd, want[:1000], 0)
						unix.Close(fd)
						return
					}
					fd, err := openFd(p, unix.O_RDONLY, 0)
					if err != nil {
						errs <- err
						return
					}
					got, err := readAllFd(fd, p)
					unix.Close(fd)
					if err != nil {
						errs <- err
					} else if !bytes.Equal(got, want) {
						errs <- fmt.Errorf("%s: read %d bytes, not the file's", p, len(got))
					}
				}(k)
			}
			wg.Wait()
		}
	}()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatal("concurrent opens hung")
	}
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	t.Logf("%d stores", g.sess.stores.Load())
}

// Only a relay that writes stores in line gets them.
func TestStoreNeedsTheRelayFeature(t *testing.T) {
	s := &Session{}
	s.setFeatures(nodefswire.FeatureOrderedAttrInval)
	if s.storeOK.Load() {
		t.Fatal("a relay without FeatureOrderedStore gets stores")
	}
	s.setFeatures(nodefswire.FeatureOrderedAttrInval | nodefswire.FeatureOrderedStore)
	if !s.storeOK.Load() {
		t.Fatal("a relay with FeatureOrderedStore gets none")
	}
	msg := make([]byte, nodefswire.FuseOutHeaderLen+24)
	if nodefswire.IsStore(msg) {
		t.Fatal("a message with error 0 taken for a store")
	}
	msg[4] = nodefswire.NotifyStore
	if !nodefswire.IsStore(msg) || nodefswire.AttrOnlyInval(msg) {
		t.Fatal("a FUSE_NOTIFY_STORE not recognized")
	}
}
