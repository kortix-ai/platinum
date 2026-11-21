package metad

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Content-addressed small files committed by ONE group transaction that
// carries batches of several clients (each under its own lease), two of them
// writing identical bytes: every file gets its C1 trailer and the inlined
// bytes on lookup, and the shared bytes are one blob row.
func TestSmallFilesInOneGroup(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL = time.Second })
	const n = 4
	var gs []*gbatch
	var want []struct {
		dir  uint64
		name string
		data []byte
	}
	var v *Volume
	var cl []*tc
	for i := 0; i < n; i++ {
		c := e.dial("v", fmt.Sprintf("G%d", i), false, "")
		cl = append(cl, c)
		d := c.ok(mkdir(root, fmt.Sprintf("g%d", i))).Inode.Ino
		gen := c.mustLease(d)
		first := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
		if v == nil {
			v = e.s.vols["v"]
		}
		var ops []wire2.Req
		for j := 0; j < 3; j++ {
			data := bytes.Repeat([]byte(fmt.Sprintf("client %d file %d ", i, j)), 50)
			if j == 2 {
				data = bytes.Repeat([]byte("same bytes in every client "), 40) // dedupes across batches
			}
			name := fmt.Sprintf("f%d", j)
			ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: d, Name: name, Mode: 0o644, Excl: true,
				NewIno: first + uint64(j), Data: data, Size: int64(len(data))})
			want = append(want, struct {
				dir  uint64
				name string
				data []byte
			}{d, name, data})
		}
		r := &wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: 900 + uint64(i)}, Lease: d, Gen: gen, Ops: ops}
		gs = append(gs, &gbatch{cid: fmt.Sprintf("G%d", i), ep: "e1", r: r, opKey: v.k.op(fmt.Sprintf("G%d", i), "e1", r.ID), done: make(chan struct{})})
	}
	v.runGroup(gs)
	for i, g := range gs {
		if g.res == nil || g.res.Errno != 0 {
			t.Fatalf("batch %d in the group: %+v", i, g.res)
		}
		if g.res.Stamp != gs[0].res.Stamp {
			t.Fatalf("batches of one group with different stamps: %s vs %s", g.res.Stamp, gs[0].res.Stamp)
		}
	}
	for _, w := range want {
		in := cl[0].ok(wire2.Req{Op: wire2.OLookup, Parent: w.dir, Name: w.name}).Inode
		sum := sha256.Sum256(w.data)
		if in.NChunks != 1 || in.C1 != hex.EncodeToString(sum[:]) || !bytes.Equal(in.Inline, w.data) {
			t.Fatalf("%d/%s: %+v", w.dir, w.name, in)
		}
	}
	sum := sha256.Sum256(want[2].data)
	got, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(e.s.blobKey(sum[:]))) != nil, nil })
	if !got.(bool) {
		t.Fatalf("shared small file has no blob row")
	}
}
