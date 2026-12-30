//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// rebootHost makes the cache in dir one from before the host's last boot.
func rebootHost(t *testing.T, dir string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, l1BootFile), []byte("the boot before"), 0o600); err != nil {
		t.Fatal(err)
	}
}

// storeTorn stores a block in the cache in dir and leaves its file as a power
// loss can: of a block's size, with only its last quarter on the disk.
func storeTorn(t *testing.T, dir string, raw []byte) (sha string) {
	t.Helper()
	l := openScanned(t, dir)
	sha = sum(raw).String()
	if err := l.Insert("org", sha, raw); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(l.path(l1Key("org", sha)), os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteAt(make([]byte, BlockSize/4*3), 0); err != nil {
		t.Fatal(err)
	}
	return sha
}

// After a reboot a torn block is fetched again and never served, and a right
// one is served from its file, whether the start scan has come past them or
// not. What is still to be checked outlives a restart of the daemon, and a
// start without a reboot has nothing to check. A cache that does not say in
// which boot it was stored is checked.
func TestL1ChecksBlocksFoundAfterAReboot(t *testing.T) {
	for _, scanned := range []bool{true, false} {
		dir, raws := t.TempDir(), map[string][]byte{}
		right, torn := bytes.Repeat([]byte{1}, BlockSize), bytes.Repeat([]byte{2}, BlockSize)
		if err := openScanned(t, dir).Insert("org", sum(right).String(), right); err != nil {
			t.Fatal(err)
		}
		rightSha, tornSha := sum(right).String(), storeTorn(t, dir, torn)
		raws[rightSha], raws[tornSha] = right, torn
		var l *L1
		open := func(wantUnchecked ...string) {
			t.Helper()
			l = openScanned(t, dir)
			l.scanned.Store(scanned)
			for sha := range raws {
				if !scanned {
					l.drop(l1Key("org", sha))
				}
				want := slices.Contains(wantUnchecked, sha)
				if e, unchecked := l.find(l1Key("org", sha)); e == nil || unchecked != want {
					t.Fatalf("scanned=%v: present=%v, to be checked=%v, want %v", scanned, e != nil, unchecked, want)
				}
			}
		}
		read := func(sha string, wantMiss bool, storeErr error) {
			t.Helper()
			got := make([]byte, 4096)
			miss, err := l.ReadAt(context.Background(), "org", sha, got, 0, func(context.Context) ([]byte, error) { return raws[sha], storeErr })
			if miss != wantMiss || !errors.Is(err, storeErr) || (err == nil && !bytes.Equal(got, raws[sha][:4096])) {
				t.Fatalf("scanned=%v: miss=%v err=%v, first byte %d", scanned, miss, err, got[0])
			}
		}
		open()
		rebootHost(t, dir)
		open(rightSha, tornSha)
		read(rightSha, false, nil)
		open(tornSha)
		read(tornSha, true, errors.New("the store is away"))
		read(tornSha, true, nil)
		open()
		read(rightSha, false, nil)
		read(tornSha, false, nil)
		if err := os.Remove(filepath.Join(dir, l1BootFile)); err != nil { // as an older version leaves it
			t.Fatal(err)
		}
		open(rightSha, tornSha)
	}
}

// Many readers of a torn block all get its right bytes, from one fetch, also
// while a fast ack stores the same block: the copy it acknowledges stays.
func TestL1ChecksATornBlockBesideReadersAndAFastAck(t *testing.T) {
	raw := bytes.Repeat([]byte{3}, BlockSize)
	for round := range 40 {
		dir := t.TempDir()
		sha := storeTorn(t, dir, raw)
		rebootHost(t, dir)
		l, err := NewL1(dir, 0) // its scan runs beside the readers
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(l.awaitScan)
		var fetches atomic.Int32
		var wg sync.WaitGroup
		for i := range 16 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if i == round%16 && round%2 == 0 {
					l.Pin("org", sha)
					if err := l.InsertDurable("org", sha, raw); err != nil {
						t.Error(err)
					}
				}
				got := make([]byte, 4096)
				if _, err := l.ReadAt(context.Background(), "org", sha, got, int64(i)*4096, func(context.Context) ([]byte, error) {
					fetches.Add(1)
					return raw, nil
				}); err != nil || !bytes.Equal(got, raw[:4096]) {
					t.Errorf("round %d: err=%v, first byte %d", round, err, got[0])
				}
			}()
		}
		wg.Wait()
		if n := fetches.Load(); n > 1 {
			t.Errorf("round %d: %d fetches", round, n)
		}
		if b, err := os.ReadFile(l.path(l1Key("org", sha))); err != nil || !bytes.Equal(b, raw) || !l.Has("org", sha) {
			t.Fatalf("round %d: the file is not the block: err=%v, in the cache=%v", round, err, l.Has("org", sha))
		}
	}
}

// logged is called with every line that is logged.
type logged func(line string)

func (f logged) Write(p []byte) (int, error) { f(string(p)); return len(p), nil }

// A block another reader stores between a caller's look for it and its turn to
// fetch it is not fetched again, asked for alone or among many. Here that is
// while the caller says that the copy it had found is torn.
func TestL1FetchesABlockStoredMeanwhileOnce(t *testing.T) {
	defer log.SetOutput(log.Writer())
	ctx, raw := context.Background(), bytes.Repeat([]byte{7}, BlockSize)
	for _, many := range []bool{false, true} {
		dir := t.TempDir()
		sha := storeTorn(t, dir, raw)
		rebootHost(t, dir)
		l, fetches := openScanned(t, dir), 0
		ensure := func() (err error) {
			fetch := func(context.Context) ([]byte, error) { fetches++; return raw, nil }
			if !many {
				_, err = l.Ensure(ctx, "org", sha, fetch)
				return err
			}
			return l.EnsureMany(ctx, "org", []string{sha}, func(ctx context.Context, _ []int, done func(int, []byte, error)) {
				got, err := fetch(ctx)
				done(0, got, err)
			})[0].Err
		}
		log.SetOutput(logged(func(line string) {
			if !strings.Contains(line, sha) {
				return
			}
			if err := ensure(); err != nil { // the other reader
				t.Error(err)
			}
		}))
		if err := ensure(); err != nil || fetches != 1 {
			t.Errorf("many=%v: %d fetches, err=%v", many, fetches, err)
		}
	}
}

// A block that cannot be read at the moment is not served, and not thrown
// away: it may be the only copy. One whose file is gone is absent.
func TestL1KeepsABlockItCannotReadNow(t *testing.T) {
	dir, raw := t.TempDir(), bytes.Repeat([]byte{4}, BlockSize)
	sha := sum(raw).String()
	if err := openScanned(t, dir).InsertDurable("org", sha, raw); err != nil {
		t.Fatal(err)
	}
	rebootHost(t, dir)
	l := openScanned(t, dir)
	e, _ := l.find(l1Key("org", sha))
	f, err := l.file(e)
	if err != nil {
		t.Fatal(err)
	}
	f.Close() // every read of it fails
	if l.lookup(l1Key("org", sha)) != nil {
		t.Fatal("a block that was not read counts as checked")
	}
	away := errors.New("the store is away")
	if _, err := l.Ensure(context.Background(), "org", sha, func(context.Context) ([]byte, error) { return nil, away }); err != away {
		t.Fatalf("a block that was not read is not fetched: %v", err)
	}
	l.mu.Lock()
	e.f = nil
	l.fdLRU.Remove(e.fdEl)
	e.fdEl = nil
	l.mu.Unlock()
	got := make([]byte, 4096)
	if miss, err := l.ReadAt(context.Background(), "org", sha, got, 0, nil); miss || err != nil || !bytes.Equal(got, raw[:4096]) {
		t.Fatalf("read once it can be: miss=%v err=%v", miss, err)
	}

	rebootHost(t, dir)
	l = openScanned(t, dir)
	if err := os.Remove(l.path(l1Key("org", sha))); err != nil {
		t.Fatal(err)
	}
	if l.lookup(l1Key("org", sha)) != nil || l.Has("org", sha) {
		t.Fatal("a block without a file counts as present")
	}
}

// A torn block is found while others store the same block or evict it: one
// just stored is right at once, and one kept because it was pinned meanwhile
// is still to be checked.
func TestL1TellsAStoredBlockFromAFoundOne(t *testing.T) {
	dir, raw := t.TempDir(), bytes.Repeat([]byte{5}, BlockSize)
	sha := storeTorn(t, dir, raw)
	rebootHost(t, dir)
	l, key := openScanned(t, dir), l1Key("org", sha)
	e, _ := l.find(key)
	if _, err := l.file(e); err != nil { // open, as a check beside it has it
		t.Fatal(err)
	}
	l.Pin("org", sha)
	l.mu.Lock()
	victim := l.removeLocked(key) // chosen by EvictTo before the pin
	l.mu.Unlock()
	l.unlinkVictims([]*l1Entry{victim})
	e, unchecked := l.find(key)
	if e == nil || !unchecked {
		t.Fatalf("the pinned victim: present=%v, to be checked=%v", e != nil, unchecked)
	}
	if _, err := l.file(e); err != nil {
		t.Fatal(err)
	}
	if err := writeFileSynced(l.path(key), raw); err != nil { // InsertDurable, past its lookup
		t.Fatal(err)
	}
	l.adopt(key, BlockSize)
	got := make([]byte, 4096)
	if miss, err := l.ReadAt(context.Background(), "org", sha, got, 0, nil); miss || err != nil || !bytes.Equal(got, raw[:4096]) {
		t.Fatalf("the block just stored: miss=%v err=%v, first byte %d", miss, err, got[0])
	}
}

// An acknowledged block that is not in the object store yet, and whose copy
// here is torn, is uploaded from the L2's copy, and this host has a right one
// again. With none there it counts as missing here too, which is what tells an
// operator (fastAckLoop).
func TestL1CheckSendsAFastAckToItsOtherCopy(t *testing.T) {
	for _, inL2 := range []bool{true, false} {
		d, raw, ctx := newTestMount(t, BlockSize).d, bytes.Repeat([]byte{6}, BlockSize), context.Background()
		sha := storeTorn(t, d.l1.dir, raw)
		rebootHost(t, d.l1.dir)
		d.l1 = openScanned(t, d.l1.dir)
		d.l1.Pin("org", sha)
		d.l2 = newL2Tier(d.ctx, &memL2{m: map[string][]byte{}})
		if inL2 {
			if _, err := d.l2.putPinned(ctx, "org", sha, raw, time.Now().Add(time.Hour)); err != nil {
				t.Fatal(err)
			}
		}
		err := d.putFromL1(ctx, "org", sha)
		stored, _ := d.cfg.Store.Get(ctx, "org", sha)
		here, _ := os.ReadFile(d.l1.path(l1Key("org", sha)))
		if (err == nil) != inL2 || bytes.Equal(stored, raw) != inL2 || d.l1.Has("org", sha) != inL2 || bytes.Equal(here, raw) != inL2 {
			t.Fatalf("in the L2=%v: err=%v, uploaded=%v, in the cache=%v, right there=%v", inL2, err, bytes.Equal(stored, raw), d.l1.Has("org", sha), bytes.Equal(here, raw))
		}
	}
}
