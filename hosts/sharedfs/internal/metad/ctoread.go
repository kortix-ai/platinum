package metad

import (
	"encoding/hex"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// An open's close-to-open check (getattr with Req.CTO) walks the lease rows
// from the file's dir up to the root before it reads the inode: a lease
// count, the file's parent pointer, then the lease row and parent pointer of
// each level, then the inode, then a small file's blob row. Each of those
// waits for the one before it, so a file three dirs deep cost about seven
// round trips to the store, and a cold walk of many small files pays them
// for every open (the client asks once per open: client2 prepFile).
//
// The client knows the path it opened by (Req.Anc) and the small chunk it
// expects (Req.HC1), so every one of those keys is known up front: they are
// all issued before the first is read, and the store answers them in one
// round trip. The walk itself is unchanged and checks every pointer it
// follows; a key the hints did not cover (a dir moved since the client last
// saw it, a new version) is read as before.

// maxAnc bounds the hinted ancestors (a deeper path is walked as before past
// them).
const maxAnc = 128

// prefTx is a read transaction with some point reads issued ahead: a Get or
// SnapGet of such a key answers with the future issued ahead. Only for
// transactions that write nothing (no own write to overlay); in such a
// transaction a snapshot read and a read are the same.
type prefTx struct {
	Tx
	pre map[string]Future
}

func (t *prefTx) issue(k []byte) {
	if _, ok := t.pre[string(k)]; !ok {
		t.pre[string(k)] = t.Tx.Get(k)
	}
}

func (t *prefTx) Get(k []byte) Future {
	if f, ok := t.pre[string(k)]; ok {
		return f
	}
	return t.Tx.Get(k)
}

func (t *prefTx) SnapGet(k []byte) Future {
	if f, ok := t.pre[string(k)]; ok {
		return f
	}
	return t.Tx.SnapGet(k)
}

// prefetchCTO issues the reads an open's check will make (c.ro, live state:
// c.at == nil) and makes c read through them.
func (c *txc) prefetchCTO(r *wire2.Req) {
	ls := c.layers()
	if ls[0].at != nil {
		return
	}
	k := ls[0].k
	t := &prefTx{Tx: c.tx, pre: make(map[string]Future, 4+3*min(len(r.Anc), maxAnc))}
	t.issue(c.k.nleases())
	t.issue(k.vcur(kI, r.Ino))
	t.issue(k.vcur(kPA, r.Ino))
	for i, d := range r.Anc {
		if i >= maxAnc || d == 0 {
			break
		}
		t.issue(c.k.lease(d))
		t.issue(c.k.lexp(d))
		if d == wire2.RootIno {
			break
		}
		t.issue(k.vcur(kPA, d))
	}
	if r.HC1 != "" {
		if raw, err := hex.DecodeString(r.HC1); err == nil && len(raw) == 32 {
			for _, k := range c.v.srv.blobKeys(c.v.orgName(), raw) {
				t.issue(k)
			}
		}
	}
	c.tx = t
}
