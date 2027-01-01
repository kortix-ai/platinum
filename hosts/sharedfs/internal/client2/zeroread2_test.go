package client2

import (
	"bytes"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Reads while the reader's stream lags (its applier is stuck at a chosen
// event): a read, lookup or open never returns data or absence older than
// what the reader has been told, and once its stream is known to be behind
// (stuck past the freshness bound) it asks metad instead of its cache.

// gate blocks b's applier at the first event that matches, until released.
type gate struct {
	mu      sync.Mutex
	match   func(e *wire2.Event) bool
	release chan struct{}
	hit     atomic.Bool
}

func installGate(t *testing.T, b *Client) *gate {
	g := &gate{}
	hook := func(c *Client, e *wire2.Event) {
		if c != b {
			return
		}
		g.mu.Lock()
		m, ch := g.match, g.release
		if m != nil && m(e) {
			g.match = nil
			g.mu.Unlock()
			g.hit.Store(true)
			select {
			case <-ch:
			case <-time.After(20 * time.Second):
			}
			return
		}
		g.mu.Unlock()
	}
	testEventHook.Store(&hook)
	t.Cleanup(func() { testEventHook.Store(nil); g.open() })
	return g
}

func (g *gate) arm(m func(e *wire2.Event) bool) {
	g.mu.Lock()
	g.match, g.release = m, make(chan struct{})
	g.hit.Store(false)
	g.mu.Unlock()
}

func (g *gate) open() {
	g.mu.Lock()
	if g.release != nil {
		select {
		case <-g.release:
		default:
			close(g.release)
		}
	}
	g.match = nil
	g.mu.Unlock()
}

type zrRig struct {
	name string
	mk   func(t *testing.T) (a, b *Client)
}

func zrRigs() []zrRig {
	return []zrRig{
		{"shared", func(t *testing.T) (*Client, *Client) { return sharedPair(t) }},
		{"leases", func(t *testing.T) (*Client, *Client) { a, b, _ := realPair(t, nil); return a, b }},
		{"hostd-filtered", func(t *testing.T) (*Client, *Client) {
			r := newFilterRig(t, true)
			return r.guest("a"), r.guest("b")
		}},
	}
}

func content(tag byte) []byte { return bytes.Repeat([]byte{tag}, 4096) }

// swarmEdit: the swarm's edit by a: create tmp, write 4 KiB, fsync, close,
// rename over name. Returns the new inode.
func swarmEdit(t *testing.T, a *Client, dir uint64, name string, data []byte, beforeRename func(ino uint64)) uint64 {
	t.Helper()
	f, _, e := a.Create(dir, "."+name+".tmp", 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	if beforeRename != nil {
		beforeRename(f.Ino)
	}
	if e := f.WriteAt(data, 0); e != 0 {
		t.Fatal(e)
	}
	if e := f.Fsync(); e != 0 {
		t.Fatal(e)
	}
	f.Close()
	if e := a.Rename(dir, "."+name+".tmp", dir, name, 0); e != 0 {
		t.Fatal(e)
	}
	return f.Ino
}

func readName(b *Client, dir uint64, name string) ([]byte, syscall.Errno) {
	f, e := b.OpenName(dir, name, false) // open(2) of the name: once more on ESTALE, as the kernel does
	if e != 0 {
		return nil, e
	}
	defer f.Close()
	got, _, e := f.ReadAll()
	return got, e
}

// carriesData: e publishes x's content (a publish, or under a lease a create
// that a batch folded the first publish into).
func carriesData(e *wire2.Event, x uint64) bool {
	if x == 0 {
		return false
	}
	if e.Kind == wire2.EvPublish && (e.Ino == x || (e.Inode != nil && e.Inode.Ino == x)) {
		return true
	}
	return e.Kind == wire2.EvCreate && e.Inode != nil && e.Inode.Ino == x && e.Inode.Size > 0
}

// past the freshness bound: the reader knows its stream is behind
const zrLag = 250 * time.Millisecond

func TestReadsWithStuckStream(t *testing.T) {
	for _, rig := range zrRigs() {
		rig := rig
		t.Run(rig.name+"/never-seen-held-before-publish", func(t *testing.T) {
			a, b := rig.mk(t)
			g := installGate(t, b)
			d, _ := a.Mkdir(wire2.RootIno, "d", 0o755)
			waitFor(t, func() bool { return pfLookup(b, wire2.RootIno, "d") == 0 })
			b.Readdir(d.Ino) // b: d is empty (complete listing)
			var x atomic.Uint64
			g.arm(func(e *wire2.Event) bool { return carriesData(e, x.Load()) })
			want := content('n')
			swarmEdit(t, a, d.Ino, "f", want, func(ino uint64) { x.Store(ino) })
			waitFor(t, g.hit.Load) // b applied the tmp's create (size 0), stuck before its publish
			time.Sleep(zrLag)
			got, e := readName(b, d.Ino, "f")
			if e != 0 || !bytes.Equal(got, want) {
				t.Fatalf("read f: %d bytes, errno %v (want the published %d)", len(got), e, len(want))
			}
			g.open()
		})
		t.Run(rig.name+"/never-seen-partial-dir-busy-stream", func(t *testing.T) {
			// the cluster's 0-byte read: b knows d only by lookups (no
			// complete listing), so it caches the tmp's inode from its
			// create event (size 0) and f's lookup goes to metad, which
			// returns the published inode; other events keep arriving, so
			// that reply is not cached; the open then trusts the cache
			// (fresh) and reads the create-time record: 0 bytes
			a, b := rig.mk(t)
			g := installGate(t, b)
			d, _ := a.Mkdir(wire2.RootIno, "d", 0o755)
			o, _ := a.Mkdir(wire2.RootIno, "other", 0o755)
			pfNew(t, a, d.Ino, "seen")
			waitFor(t, func() bool { return pfLookup(b, d.Ino, "seen") == 0 })
			b.mu.Lock()
			delete(b.dirs, d.Ino) // as after a resync: d known by lookups only
			b.mu.Unlock()
			pfE(t, "b lookup seen", pfLookup(b, d.Ino, "seen"), 0) // b: d's dirc, incomplete
			testRacedRead.Store(true)
			defer testRacedRead.Store(false)
			stop := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(1)
			go func() { // unrelated events keep arriving at b
				defer wg.Done()
				for i := 0; ; i++ {
					select {
					case <-stop:
						return
					default:
					}
					a.Mkdir(o.Ino, "x"+string(rune('a'+i%26))+string(rune('a'+i/26%26))+string(rune('a'+i/676%26)), 0o755)
				}
			}()
			defer func() { close(stop); wg.Wait() }()
			for round := 0; round < 5; round++ {
				name := "f" + string(rune('0'+round))
				var x atomic.Uint64
				g.arm(func(e *wire2.Event) bool { return carriesData(e, x.Load()) })
				want := content(byte('A' + round))
				swarmEdit(t, a, d.Ino, name, want, func(ino uint64) { x.Store(ino) })
				waitFor(t, g.hit.Load)
				for k := 0; k < 20; k++ {
					got, e := readName(b, d.Ino, name)
					if e == syscall.ENOENT {
						continue // not visible yet: allowed (b was never told)
					}
					if e != 0 || !bytes.Equal(got, want) {
						t.Fatalf("round %d read %d: %d bytes, errno %v (want the published %d)", round, k, len(got), e, len(want))
					}
				}
				g.open()
			}
		})
		t.Run(rig.name+"/never-seen-held-after-rename", func(t *testing.T) {
			a, b := rig.mk(t)
			g := installGate(t, b)
			d, _ := a.Mkdir(wire2.RootIno, "d", 0o755)
			waitFor(t, func() bool { return pfLookup(b, wire2.RootIno, "d") == 0 })
			b.Readdir(d.Ino)
			want := content('r')
			swarmEdit(t, a, d.Ino, "f", want, nil)
			g.arm(func(e *wire2.Event) bool { return true }) // the next event after the rename
			a.Mkdir(d.Ino, "later", 0o755)
			waitFor(t, g.hit.Load)
			time.Sleep(zrLag)
			got, e := readName(b, d.Ino, "f")
			if e != 0 || !bytes.Equal(got, want) {
				t.Fatalf("read f: %d bytes, errno %v", len(got), e)
			}
			g.open()
		})
		t.Run(rig.name+"/replaced-held-before-publish", func(t *testing.T) {
			// b read the old 4 KiB; a replaces f; b's stream is stuck at the
			// new inode's publish: once b knows it is behind, the old
			// content is not an answer any more
			a, b := rig.mk(t)
			g := installGate(t, b)
			d, _ := a.Mkdir(wire2.RootIno, "d", 0o755)
			old := content('o')
			swarmEdit(t, a, d.Ino, "f", old, nil)
			waitFor(t, func() bool { got, e := readName(b, d.Ino, "f"); return e == 0 && bytes.Equal(got, old) })
			var x atomic.Uint64
			g.arm(func(e *wire2.Event) bool { return carriesData(e, x.Load()) })
			want := content('w')
			swarmEdit(t, a, d.Ino, "f", want, func(ino uint64) { x.Store(ino) })
			waitFor(t, g.hit.Load)
			got, e := readName(b, d.Ino, "f") // within the bound: old or new, never empty
			if e != 0 || !(bytes.Equal(got, old) || bytes.Equal(got, want)) {
				t.Fatalf("read f within the bound: %d bytes %q.., errno %v", len(got), got[:min(len(got), 4)], e)
			}
			time.Sleep(zrLag)
			got, e = readName(b, d.Ino, "f")
			if e != 0 || !bytes.Equal(got, want) {
				t.Fatalf("read f with the stream known behind: %d bytes %q.., errno %v (want the new version)", len(got), got[:min(len(got), 4)], e)
			}
			g.open()
		})
		t.Run(rig.name+"/open-handle-in-place-publish", func(t *testing.T) {
			a, b := rig.mk(t)
			g := installGate(t, b)
			d, _ := a.Mkdir(wire2.RootIno, "d", 0o755)
			old := content('1')
			ino := swarmEdit(t, a, d.Ino, "f", old, nil)
			waitFor(t, func() bool { got, e := readName(b, d.Ino, "f"); return e == 0 && bytes.Equal(got, old) })
			rf, e := b.OpenIno(ino, false)
			if e != 0 {
				t.Fatal(e)
			}
			defer rf.Close()
			g.arm(func(e *wire2.Event) bool { return e.Kind == wire2.EvPublish && e.Ino == ino })
			want := content('2')
			wf, e := a.OpenIno(ino, true)
			if e != 0 {
				t.Fatal(e)
			}
			wf.WriteAt(want, 0)
			wf.Fsync()
			wf.Close()
			waitFor(t, g.hit.Load)
			got, _, e := rf.ReadAll() // through the open handle: a whole version, never empty
			if e != 0 || !(bytes.Equal(got, old) || bytes.Equal(got, want)) {
				t.Fatalf("read via open handle: %d bytes, errno %v", len(got), e)
			}
			g.open()
			waitFor(t, func() bool { got, _, e := rf.ReadAll(); return e == 0 && bytes.Equal(got, want) })
		})
	}
}
