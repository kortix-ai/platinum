package metad

import (
	"encoding/hex"
	"fmt"
	"sync"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Chunk lists as trees of list blocks (clist). A chunked version (NChunks
// ≥ 1, not a C1 one-chunk version) names the root block of its chunk list in
// the inode (LR). List blocks are immutable rows (prefix+"-lb", name) →
// block bytes in one keyspace shared by every volume, like the small-file
// blob rows: written in the same transaction as the inode that first names
// them (so a reader never meets a missing block, and a crash never leaves a
// reference to one), never changed, and shared by every version, fork,
// file and volume whose list holds them. A publish writes only the blocks
// its list does not share with the version it patches: a 1 MiB change in a
// 40 GiB file writes one leaf and the root.
//
// Versions written before this (LR == "") keep their ("c", ino, ver, idx)
// rows and are read as before; the next publish or truncate of the file
// writes a tree.

// maxListChunks bounds a version's chunk count (16 TiB at 1 MiB chunks).
const maxListChunks = 1 << 24

// maxListBytesPerTxn bounds the new list-block bytes one transaction writes
// (FDB's limit is 10 MB per transaction): 256k fresh chunk names, a 256 GiB
// file published from nothing at once. Patches write a few blocks.
const maxListBytesPerTxn = 8 << 20

func (s *Server) lbKey(h clist.Hash) []byte { return cat(pack(s.cfg.Prefix+"-lb"), h[:]) }

// lbCache: decoded-at-the-edge list blocks by name (they never change), so
// hot lists cost no store read. Bounded by bytes; dropped whole when full.
type lbCache struct {
	mu    sync.Mutex
	m     map[clist.Hash][]byte
	bytes int
}

const lbCacheMax = 256 << 20

func (l *lbCache) get(h clist.Hash) []byte {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.m[h]
}

func (l *lbCache) put(h clist.Hash, b []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.m == nil || l.bytes+len(b) > lbCacheMax {
		l.m, l.bytes = map[clist.Hash][]byte{}, 0
	}
	if _, ok := l.m[h]; !ok {
		l.m[h] = b
		l.bytes += len(b)
	}
}

// lbGet reads list blocks inside the txn (snapshot reads: blocks never
// change, so they need no read conflict).
func (c *txc) lbGet() clist.Get {
	s := c.v.srv
	return func(h clist.Hash) ([]byte, error) {
		if b := s.lbc.get(h); b != nil {
			return b, nil
		}
		b := must(c.tx.SnapGet(s.lbKey(h)))
		if b == nil {
			return nil, fmt.Errorf("list block %s missing", h)
		}
		if _, _, err := clist.Decode(h, b); err != nil {
			return nil, err
		}
		s.lbc.put(h, b)
		return b, nil
	}
}

// putBlocks writes the blocks the store does not have yet.
func (c *txc) putBlocks(bs []clist.Block) error {
	s := c.v.srv
	n := 0
	fs := make([]Future, len(bs))
	for i, b := range bs {
		fs[i] = c.tx.SnapGet(s.lbKey(b.H))
	}
	for i, b := range bs {
		// every block this version names is claimed, so a sweep keeps it
		// (blobgc.go); one found present may be garbage a sweep is about
		// to delete: its read conflicts with that delete
		c.claim(b.H[:])
		if must(fs[i]) != nil {
			if s.claims {
				c.tx.AddReadConflictKey(s.lbKey(b.H))
			}
			continue
		}
		n += len(b.B)
		if n > maxListBytesPerTxn {
			return fail(wire2.EFBIG, "chunk list: more than %d new list-block bytes in one publish", maxListBytesPerTxn)
		}
		c.tx.Set(s.lbKey(b.H), b.B)
		s.stats.lbWritten.Add(1)
		s.stats.lbBytes.Add(int64(len(b.B)))
	}
	return nil
}

// listRange returns chunk names [from, to) of version in ("" = hole).
func (c *txc) listRange(in *wire2.Inode, from, to int) ([]string, error) {
	if to > in.NChunks {
		to = in.NChunks
	}
	if from >= to {
		return nil, nil
	}
	out := make([]string, to-from)
	switch {
	case c1Only(in):
		out[0] = in.C1
	case in.LR != "":
		root, err := clist.Parse(in.LR)
		if err != nil {
			return nil, err
		}
		hs, err := clist.Range(c.lbGet(), root, in.NChunks, from, to)
		if err != nil {
			return nil, fmt.Errorf("ino %d ver %d: %w", in.Ino, in.Ver, err)
		}
		for i, h := range hs {
			out[i] = clist.Name(h)
		}
	default: // per-chunk rows (versions written before list trees)
		ck := c.chunkKeys(in.Ino, in.Ver)
		cp := ck.chunkPrefix(in.Ino, in.Ver)
		for _, kv := range mustRange(c.tx.GetRange(ck.chunk(in.Ino, in.Ver, from), ck.chunk(in.Ino, in.Ver, to), 0)) {
			idx, _, err := decodeInt(kv.Key[len(cp):])
			if err != nil || int(idx) < from || int(idx) >= to {
				continue
			}
			out[int(idx)-from] = hex.EncodeToString(kv.Value)
		}
	}
	return out, nil
}

// listRoot: the root name of version in's chunk list (computed for C1 and
// row versions); ok false for a version without chunks.
func (c *txc) listRoot(in *wire2.Inode) (clist.Hash, bool, error) {
	if in == nil || in.Type != "f" || in.NChunks == 0 {
		return clist.Zero, false, nil
	}
	if in.LR != "" {
		h, err := clist.Parse(in.LR)
		return h, err == nil, err
	}
	l, err := c.listRange(in, 0, in.NChunks)
	if err != nil {
		return clist.Zero, false, err
	}
	hs, err := parseList(l)
	if err != nil {
		return clist.Zero, false, err
	}
	return clist.Root(hs), true, nil
}

func parseList(l []string) ([]clist.Hash, error) {
	hs := make([]clist.Hash, len(l))
	for i, s := range l {
		h, err := clist.Parse(s)
		if err != nil {
			return nil, err
		}
		hs[i] = h
	}
	return hs, nil
}

// setList gives in (the new version) n chunks: base's list (nil = none)
// cut or extended with holes to n, with ents applied. It sets NChunks, C1
// and LR and writes the new list blocks. c1: a one-chunk result is named by
// the inode (C1, publish) instead of a one-entry list.
func (c *txc) setList(in, base *wire2.Inode, n int, ents []clist.Ent, c1 bool) error {
	if n > maxListChunks {
		return fail(wire2.EFBIG, "%d chunks (max %d)", n, maxListChunks)
	}
	for _, e := range ents {
		if e.I < 0 || e.I >= n {
			return fail(wire2.EINVAL, "chunk index %d of %d", e.I, n)
		}
	}
	in.Inline, in.NChunks, in.C1, in.LR = nil, n, "", ""
	if n == 0 {
		return nil
	}
	var root clist.Hash
	var blocks []clist.Block
	var err error
	if base != nil && base.LR != "" && base.NChunks > 0 {
		old, perr := clist.Parse(base.LR)
		if perr != nil {
			return perr
		}
		root, blocks, err = clist.Patch(c.lbGet(), old, base.NChunks, n, ents)
	} else {
		list := make([]clist.Hash, n)
		if base != nil && base.NChunks > 0 && base.Type == "f" {
			l, lerr := c.listRange(base, 0, min(base.NChunks, n))
			if lerr != nil {
				return lerr
			}
			hs, perr := parseList(l)
			if perr != nil {
				return perr
			}
			copy(list, hs)
		}
		for _, e := range ents {
			list[e.I] = e.H
		}
		if c1 && n == 1 && list[0] != clist.Zero {
			in.C1 = list[0].String() // a one-chunk version: the inode names its chunk
			return nil
		}
		root, blocks = clist.Build(list)
	}
	if err != nil {
		return fail(wire2.EIO, "chunk list: %v", err)
	}
	if c1 && n == 1 {
		// one entry: the leaf is the root; a named chunk goes in C1 instead
		if hs, err := clist.Range(func(h clist.Hash) ([]byte, error) {
			for _, b := range blocks {
				if b.H == h {
					return b.B, nil
				}
			}
			return c.lbGet()(h)
		}, root, 1, 0, 1); err == nil && hs[0] != clist.Zero {
			in.C1 = hs[0].String()
			return nil
		}
	}
	in.LR = root.String()
	return c.putBlocks(blocks)
}

// patchEnts converts a request's patch (or full list) into list entries.
func patchEnts(p []wire2.PatchEnt) ([]clist.Ent, error) {
	out := make([]clist.Ent, len(p))
	for i, e := range p {
		if e.S != "" && !validSha(e.S) {
			return nil, fail(wire2.EINVAL, "bad chunk sha")
		}
		h, err := clist.Parse(e.S)
		if err != nil {
			return nil, fail(wire2.EINVAL, "bad chunk sha")
		}
		out[i] = clist.Ent{I: e.I, H: h}
	}
	return out, nil
}

func fullEnts(l []string) ([]clist.Ent, error) {
	out := make([]clist.Ent, 0, len(l))
	for i, s := range l {
		if s == "" {
			continue
		}
		if !validSha(s) {
			return nil, fail(wire2.EINVAL, "bad chunk sha")
		}
		h, _ := clist.Parse(s)
		out = append(out, clist.Ent{I: i, H: h})
	}
	return out, nil
}
