package hostd

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Content-addressed small files through hostd: two guests flush small
// compressible files as lease batches (group commit, one mux connection);
// a filtered reader guest gets C1 and the inlined bytes from lookup, getattr
// and readdirplus, the chunk itself from hostd's chunk port (enveloped,
// checked through the codec), and C1 on the create events it is owed.
func TestSmallFilesThroughHostd(t *testing.T) {
	r := filteredRig(t, nil)
	w := r.guest("w", false, nil)
	var emu sync.Mutex
	evC1 := map[uint64]string{}
	rd := r.guest("rd", true, func(es []wire2.Event, _ string) {
		emu.Lock()
		for _, e := range es {
			if e.Kind == wire2.EvCreate && e.Inode != nil {
				evC1[e.Inode.Ino] = e.Inode.C1
			}
		}
		emu.Unlock()
	})
	const holders, files = 6, 20
	type file struct {
		dir  uint64
		name string
		data []byte
	}
	var all []file
	var mu sync.Mutex
	var wg sync.WaitGroup
	for h := 0; h < holders; h++ {
		d := mustOK(t, w, mkdir(fmt.Sprintf("sd%d", h))).Inode.Ino
		mustOK(t, rd, wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 100}}) // rd lists it
		g := r.fguest(t, fmt.Sprintf("sh%d", h), wire2.Hello{})
		l := g.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: d}})
		if l.Errno != 0 {
			t.Fatalf("lease: %+v", l)
		}
		ino := g.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OAllocInos}}).First
		wg.Add(1)
		go func(h int, g *fguest, d, gen, ino uint64) {
			defer wg.Done()
			var reqs []wire2.ReqL
			for i := 0; i < files; i++ {
				data := bytes.Repeat([]byte(fmt.Sprintf("guest %d file %d ", h, i)), 60)
				ino++
				name := fmt.Sprintf("f%d", i)
				reqs = append(reqs, wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: d, Gen: gen,
					Ops: []wire2.Req{{Op: wire2.OCreate, Parent: d, Name: name, Mode: 0o644, Excl: true, NewIno: ino,
						Data: data, Size: int64(len(data))}}})
				mu.Lock()
				all = append(all, file{d, name, data})
				mu.Unlock()
			}
			for i, resp := range g.pipe(reqs...) {
				if resp.Errno != 0 {
					t.Errorf("guest %d batch %d: %d %s", h, i, resp.Errno, resp.Detail)
				}
			}
		}(h, g, d, l.Gen, ino)
	}
	wg.Wait()
	if t.Failed() {
		return
	}
	check := func(what string, in *wire2.Inode, f file) {
		t.Helper()
		sum := sha256.Sum256(f.data)
		sha := hex.EncodeToString(sum[:])
		if in == nil || in.NChunks != 1 || in.C1 != sha || !bytes.Equal(in.Inline, f.data) {
			t.Fatalf("%s %s: inode %+v, want one chunk C1=%.12s with the bytes inlined", what, f.name, in, sha)
		}
	}
	for _, f := range all {
		lk := mustOK(t, rd, wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: f.dir, Name: f.name}})
		check("lookup", lk.Inode, f)
		ga := mustOK(t, rd, wire2.ReqL{Req: wire2.Req{Op: wire2.OGetattr, Ino: lk.Inode.Ino}})
		check("getattr", ga.Inode, f)
		b, code := get("http://" + r.hHTTP + "/chunk/" + lk.Inode.C1)
		raw, err := dedupe.Verify(lk.Inode.C1, b)
		if code != 200 || err != nil || !bytes.Equal(raw, f.data) {
			t.Fatalf("chunk %s via hostd: HTTP %d, %v", lk.Inode.C1, code, err)
		}
		if len(b) >= len(f.data) {
			t.Fatalf("chunk %s was not stored compressed (%d bytes for %d)", lk.Inode.C1, len(b), len(f.data))
		}
		waitFor(t, "create event for "+f.name, func() bool {
			emu.Lock()
			defer emu.Unlock()
			return evC1[lk.Inode.Ino] != ""
		})
		emu.Lock()
		c1 := evC1[lk.Inode.Ino]
		emu.Unlock()
		if c1 != lk.Inode.C1 {
			t.Fatalf("event C1 %.12s, lookup C1 %.12s", c1, lk.Inode.C1)
		}
	}
	// readdirplus carries the same records
	for h := 0; h < holders; h++ {
		d := all[h*files].dir
		rp := mustOK(t, rd, wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 1000}, Plus: true})
		byName := map[string]file{}
		for _, f := range all {
			if f.dir == d {
				byName[f.name] = f
			}
		}
		for i, de := range rp.Dirents {
			check("readdirplus", &rp.Inodes[i], byName[de.Name])
		}
	}
	st := r.mds[0].Stats()
	t.Logf("metad groups=%v group_batches=%v mux_conns=%v", st["groups"], st["group_batches"], st["mux_conns"])
}
