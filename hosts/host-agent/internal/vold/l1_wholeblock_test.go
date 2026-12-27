//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// openL1 is NewL1 once its scan is over. NewL1 leaves the scan running, and
// the last thing it does is to write l1BootFile into dir. A short test had
// ended by then, and its temp dir could not be removed: "directory not empty".
func openL1(t testing.TB, dir string, maxBytes int64, pins ...[2]string) *L1 {
	t.Helper()
	l, err := newL1(dir, maxBytes, pins)
	if err != nil {
		t.Fatal(err)
	}
	l.awaitScan()
	return l
}

func openScanned(t testing.TB, dir string) *L1 {
	t.Helper()
	return openL1(t, dir, 0)
}

func (l *L1) awaitScan() {
	for !l.scanned.Load() {
		time.Sleep(time.Millisecond)
	}
}

// cutShort is a cache as a power loss leaves it: a block stored just before
// has its name and no bytes.
func cutShort(t *testing.T) (dir, sha string, raw []byte) {
	t.Helper()
	dir, raw = t.TempDir(), bytes.Repeat([]byte{7}, BlockSize)
	sha = sum(raw).String()
	p := filepath.Join(dir, "org", sha[:2], sha)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, sha, raw
}

// Such a block is fetched again, once, whether the start scan has come past
// it or not. With the store away the read fails as for any block not cached.
func TestL1FetchesABlockAPowerLossCutShort(t *testing.T) {
	for _, scanned := range []bool{true, false} {
		dir, sha, raw := cutShort(t)
		l := openScanned(t, dir)
		if !scanned {
			l.drop(l1Key("org", sha))
			l.scanned.Store(false)
		}
		got, fetches := make([]byte, 4096), 0
		read := func(l *L1, storeErr error) (bool, error) {
			clear(got)
			return l.ReadAt(context.Background(), "org", sha, got, BlockSize-4096, func(context.Context) ([]byte, error) {
				fetches++
				return raw, storeErr
			})
		}
		away := errors.New("the store is away")
		if miss, err := read(l, away); !miss || !errors.Is(err, away) {
			t.Fatalf("scanned=%v, store away: miss=%v err=%v", scanned, miss, err)
		}
		if miss, err := read(l, nil); !miss || err != nil || !bytes.Equal(got, raw[:4096]) {
			t.Fatalf("scanned=%v: miss=%v err=%v", scanned, miss, err)
		}
		for _, l := range []*L1{l, openScanned(t, dir)} {
			if miss, err := read(l, nil); miss || err != nil || !bytes.Equal(got, raw[:4096]) {
				t.Fatalf("scanned=%v, read again: miss=%v err=%v", scanned, miss, err)
			}
		}
		if fetches != 2 {
			t.Fatalf("scanned=%v: %d fetches, want the failed one and one more", scanned, fetches)
		}
	}
}

// A fast ack counts the cache's file as one of its two copies: it writes the
// block, and does not take the empty file for it.
func TestL1InsertDurableReplacesABlockAPowerLossCutShort(t *testing.T) {
	dir, sha, raw := cutShort(t)
	l := openScanned(t, dir)
	if err := l.InsertDurable("org", sha, raw); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(l.path(l1Key("org", sha))); err != nil || !bytes.Equal(b, raw) {
		t.Fatalf("the acknowledged copy has %d bytes, err=%v", len(b), err)
	}
}

// No block is rightly shorter than BlockSize, a disk's last one and a block
// written in part included: after a restart the cache still has all it stored.
func TestL1KeepsEveryBlockOfACommitOverARestart(t *testing.T) {
	const size = 12 * BlockSize
	for _, cloned := range []bool{false, true} {
		m := newTestMount(t, size)
		if cloned {
			m.d.l1.clone = new(copyClone).clone
		} else {
			noReflink(m)
		}
		commitModel(t, m, size, 21)
		if err := m.writeAt(context.Background(), bytes.Repeat([]byte{9}, 512), size-512); err != nil {
			t.Fatal(err)
		}
		takeEpoch(t, m)
		commitOldest(t, m)
		l, n := openScanned(t, m.d.l1.dir), 0
		for blk, s := range m.ls.Load().base.Range(0, size/BlockSize) {
			if s.IsZero() {
				continue
			}
			if n++; !l.Has("org", s.String()) {
				t.Errorf("cloned=%v: block %d is not in the cache after a restart", cloned, blk)
			}
		}
		if n != 11 {
			t.Fatalf("cloned=%v: the commit stored %d blocks, want 11", cloned, n)
		}
	}
}

func BenchmarkL1ReadHit(b *testing.B) {
	l := openScanned(b, b.TempDir())
	raw := bytes.Repeat([]byte{7}, BlockSize)
	sha := sum(raw).String()
	if err := l.Insert("org", sha, raw); err != nil {
		b.Fatal(err)
	}
	p := make([]byte, 4096)
	for i := 0; b.Loop(); i++ {
		if miss, err := l.ReadAt(context.Background(), "org", sha, p, int64(i%256)*4096, nil); miss || err != nil {
			b.Fatal(miss, err)
		}
	}
}
