package metad

import (
	"bytes"
	"net/http"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func TestSmallFilesStoredAsDedupedChunks(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	body := bytes.Repeat([]byte("export const x = require('./y');\n"), 120) // ~4 KiB, compressible
	cr := create(root, "a.js")
	cr.Data, cr.Size = body, int64(len(body))
	a := c.ok(cr).Inode
	if a.NChunks != 1 || a.Inline != nil || a.C1 != shaHex(body) || a.Size != int64(len(body)) || a.Ver != 2 {
		t.Fatalf("create-with-data not staged: %+v", a)
	}
	b := c.ok(create(root, "b.js")).Inode
	pb := c.ok(wire2.Req{Op: wire2.OPublish, Ino: b.Ino, Size: int64(len(body)), Data: body}).Inode
	if pb.C1 != a.C1 || pb.NChunks != 1 {
		t.Fatalf("publish not staged: %+v", pb)
	}
	if g := e.dial("v", "B", false, "").ok(wire2.Req{Op: wire2.OGetattr, Ino: b.Ino}).Inode; g.C1 != a.C1 || g.NChunks != 1 {
		t.Fatalf("stored inode record lost C1: %+v", g)
	}
	gc := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: b.Ino})
	if len(gc.Chunks) != 1 || gc.Chunks[0] != a.C1 {
		t.Fatalf("chunk rows %v", gc.Chunks)
	}
	raw, err := e.s.getChunkRaw(e.s.chunks, "", a.C1)
	if err != nil || !bytes.Equal(raw, body) {
		t.Fatalf("getChunkRaw: %v", err)
	}
	st, err := e.s.getBlob("", a.C1, true)
	if err != nil || len(st) >= len(body) {
		t.Fatalf("blob row: %v, stored %d (raw %d)", err, len(st), len(body))
	}
	if n := e.s.chunks.Stats()["local_chunks"]; n != 0 {
		t.Fatalf("small files wrote %d chunk files", n)
	}
	// served over the chunk HTTP API like any chunk
	resp, err := http.Get("http://" + e.http + "/chunk/" + a.C1)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET blob chunk: %v %v", err, resp)
	}
	resp.Body.Close()
	// replies carry the bytes; the stored record does not
	rp := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: root, Limit: 100}, Plus: true})
	for i, d := range rp.Dirents {
		if d.Name == "a.js" && !bytes.Equal(rp.Inodes[i].Inline, body) {
			t.Fatalf("readdirplus reply lacks the small-file bytes")
		}
	}
	if l := c.look(root, "a.js"); !bytes.Equal(l.Inline, body) || l.NChunks != 1 {
		t.Fatalf("lookup reply %+v", l)
	}
	rec, _ := e.kv.Read(func(tx Tx) (any, error) { return tx.Get(e.s.vols["v"].k.inode(a.Ino)).Get() })
	if st, err := decInode(rec.([]byte)); err != nil || st.Inline != nil || st.C1 != a.C1 {
		t.Fatalf("stored record: %v %+v", err, st)
	}
	// tiny files stay inline; truncate of a staged file clears C1
	ti := create(root, "t")
	ti.Data, ti.Size = []byte("hi"), 2
	if in := c.ok(ti).Inode; string(in.Inline) != "hi" || in.NChunks != 0 || in.C1 != "" {
		t.Fatalf("tiny %+v", in)
	}
	tr := c.ok(wire2.Req{Op: wire2.OSetattr, Ino: b.Ino, Set: wire2.SetSize, Size: 100}).Inode
	if tr.C1 != "" || tr.NChunks != 1 {
		t.Fatalf("truncate %+v", tr)
	}
}

func TestInlineKeepNegativeKeepsOldBehaviour(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.InlineKeep = -1 })
	c := e.dial("v", "A", false, "")
	cr := create(root, "a")
	cr.Data, cr.Size = make([]byte, 5000), 5000
	if in := c.ok(cr).Inode; in.NChunks != 0 || len(in.Inline) != 5000 {
		t.Fatalf("%+v", in)
	}
}
