package metad

// Usage of a fork.
//
// Counters. A fork starts with its source's files and bytes as of its fork
// stamp. At the head those are the source's counters; at an earlier point
// they are counted from the tree as of it (countAt), up to countScanMax
// inodes. A bigger volume answers what the saved version at that point
// recorded, and is refused when none did.
//
// Stored bytes follow the block volumes' rule (apps/api vol/service.ts
// sweepForkLanding): what several volumes share is counted once, on the
// oldest live one. A fork therefore counts what it wrote itself and not the
// rest, until every volume it was forked from is deleted and it is the
// oldest fork left: then it also counts what it still reads of them.
// "Paid" is how many layers of its chain, its own first, a fork counts.
//
// What the unpaid layers hold is fixed (a fork reads them as of a stamp), so
// the names of their chunks are collected once per fork and kept in a
// bounded cache (viewCache); a chunk the fork names that is among them is
// the source's.

import (
	"bytes"
	"encoding/hex"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var (
	// countScanMax: the most inodes a fork or a snapshot at a point counts.
	countScanMax int64 = 100_000
	// viewCacheMax: chunk names (8 bytes each) kept for all forks of a metad.
	viewCacheMax = 8 << 20
	// payerTTL: how long the fork that pays for a deleted volume is remembered.
	payerTTL = time.Minute

	errTooManyInodes = errors.New("too many inodes to count")
	errTooManyChunks = errors.New("too many chunks to track")
)

// rows one range read of a scan returns (a test shortens it).
var scanPage = 1000

// inodeRow is one inode of a layered view.
type inodeRow struct {
	ino   uint64
	in    *wire2.Inode
	shas  []string // its chunk names (scanView lists)
	xattr []byte   // its xattr row
	// what the layers past own hold for the same inode (scanView below):
	// its small-file content and its xattr row
	inlineBelow, xattrBelow []byte
}

// layerRows reads, in tx, one page of layer l's inode values from inode
// number next on: each inode's newest value at the layer's point (a
// tombstone included). Complete up to the returned number.
func layerRows(tx Tx, l layer, next uint64) (map[uint64][]byte, uint64, error) {
	type row struct {
		ino uint64
		kv  KVPair
	}
	read := func(tag string) ([]row, bool, error) {
		pre := cat(l.k.p, pack(tag))
		_, e := prefixRange(pre)
		kvs := mustRange(tx.SnapGetRange(cat(pre, pack(next)), e, scanPage))
		out := make([]row, len(kvs))
		for i, kv := range kvs {
			ino, _, err := decodeInt(kv.Key[len(pre):])
			if err != nil {
				return nil, false, err
			}
			out[i] = row{ino, kv}
		}
		return out, len(kvs) == scanPage, nil
	}
	upto := ^uint64(0)
	live, full, err := read(kI.cur)
	if err != nil {
		return nil, 0, err
	}
	if full {
		upto = live[len(live)-1].ino
	}
	vals := map[uint64][]byte{}
	if l.at == nil {
		for _, r := range live {
			vals[r.ino] = r.kv.Value
		}
		return vals, upto, nil
	}
	hist, full, err := read(kI.hist)
	if err != nil {
		return nil, 0, err
	}
	var long uint64 // an inode with more versions than a page holds
	if full {
		last := hist[len(hist)-1].ino
		if hist[0].ino != last {
			upto = min(upto, last-1) // the last one's versions go on
		} else {
			long, upto = last, min(upto, last)
		}
	}
	had := map[uint64]bool{}
	for _, r := range hist { // ascending by stamp within an inode
		had[r.ino] = true
		if st := r.kv.Key[len(r.kv.Key)-stampLen:]; bytes.Compare(st, l.at) <= 0 {
			vals[r.ino] = r.kv.Value
		}
	}
	if l.hb {
		for _, r := range live {
			if !had[r.ino] {
				vals[r.ino] = r.kv.Value // collapsed: live holds since before l.at
			}
		}
	}
	if long != 0 {
		hp := l.k.vhist(kI, long)
		delete(vals, long)
		for _, kv := range mustRange(tx.GetRangeRev(hp, cat(hp, l.at, []byte{0x00}), 1)) {
			vals[long] = kv.Value
		}
	}
	return vals, upto, nil
}

// scanView visits every inode of the view ls whose value comes from one of
// its first own layers, each once, a page per read transaction. lists: also
// read each file's chunk names. below: also read what the layers past own
// hold for the same inode.
func (v *Volume) scanView(ls []layer, own int, lists, below bool, fn func(inodeRow) error) error {
	below = below && own < len(ls)
	for next := uint64(0); ; {
		var out []inodeRow
		var upto uint64
		_, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			out, upto = nil, ^uint64(0)
			c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, ls: ls}
			rows := make([]map[uint64][]byte, own)
			for i, l := range ls[:own] {
				m, to, err := layerRows(tx, l, next)
				if err != nil {
					return nil, err
				}
				rows[i], upto = m, min(upto, to)
			}
			vals := map[uint64][]byte{}
			var inos []uint64
			for _, m := range rows { // the nearest layer answers
				for ino, b := range m {
					if _, ok := vals[ino]; !ok && ino <= upto {
						vals[ino] = b
						inos = append(inos, ino)
					}
				}
			}
			sort.Slice(inos, func(i, j int) bool { return inos[i] < inos[j] })
			xused := false
			for _, l := range ls {
				xused = xused || must(tx.SnapGet(l.k.xused())) != nil
			}
			var bc *txc
			if below {
				bc = &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, ls: ls[own:]}
			}
			for _, ino := range inos {
				if isTomb(vals[ino]) {
					continue
				}
				in, err := decInode(vals[ino])
				if err != nil {
					return nil, err
				}
				r := inodeRow{ino: ino, in: in}
				if xused {
					if r.xattr, err = c.vget(kX, ino).Get(); err != nil {
						return nil, err
					}
				}
				if lists && in.Type == "f" && in.NChunks > 0 {
					if r.shas, err = c.listRange(in, 0, in.NChunks); err != nil {
						return nil, err
					}
				}
				if below && r.xattr != nil {
					if r.xattrBelow, err = bc.vget(kX, ino).Get(); err != nil {
						return nil, err
					}
				}
				if below && len(in.Inline) > 0 {
					b, err := bc.vget(kI, ino).Get()
					if err != nil {
						return nil, err
					}
					if was, err := decInode(b); err != nil {
						return nil, err
					} else if was != nil && was.NChunks == 0 {
						r.inlineBelow = was.Inline
					}
				}
				out = append(out, r)
			}
			return nil, nil
		})
		if err != nil {
			return err
		}
		for _, r := range out {
			if err := fn(r); err != nil {
				return err
			}
		}
		if upto == ^uint64(0) {
			return nil
		}
		next = upto + 1
	}
}

// countAt counts the volume's inodes (the root left out) and bytes, file
// sizes and xattrs, as of at: what its counters were then. Past max inodes:
// errTooManyInodes.
func (v *Volume) countAt(at []byte, max int64) (files, nbytes int64, err error) {
	ls := (&txc{v: v, k: v.k, at: at}).layers()
	err = v.scanView(ls, len(ls), false, false, func(r inodeRow) error {
		nbytes += xattrRowBytes(r.xattr)
		if r.ino == wire2.RootIno {
			return nil
		}
		if files++; files > max {
			return errTooManyInodes
		}
		if r.in.Type == "f" {
			nbytes += r.in.Size
		}
		return nil
	})
	return files, nbytes, err
}

// pointCount: the counters a fork or a snapshot at a point starts with.
type pointCount struct{ files, bytes int64 }

// countPoint: the volume's counters as of at, or nil when they are the
// counters of now (the caller reads them in its own transaction). ESTALE
// and the other refusals of a point are the caller's transaction's to make,
// so a point it will refuse is not counted.
func (v *Volume) countPoint(at []byte) (*pointCount, error) {
	if at == nil {
		return nil, nil
	}
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
		head := must(tx.SnapGet(v.k.head()))
		if bytes.Compare(at, head) >= 0 || v.beforeFork(at) ||
			v.checkPoint(tx, at) != nil {
			return nil, nil
		}
		if ch := lastChange(tx, v.k); ch != nil && bytes.Compare(ch, at) <= 0 {
			return nil, nil
		}
		// what a saved version of the same point recorded, if one did
		var rec pointCount
		for _, s := range readSnaps(tx, v.k) {
			if s.Stamp == stampHex(at) && (s.Files != 0 || s.Bytes != 0) {
				rec = pointCount{s.Files, s.Bytes}
			}
		}
		return &rec, nil
	})
	if err != nil || r == nil {
		return nil, err
	}
	rec := r.(*pointCount)
	if rec.files <= countScanMax {
		f, b, err := v.countAt(at, countScanMax)
		if err == nil {
			return &pointCount{f, b}, nil
		}
		if !errors.Is(err, errTooManyInodes) {
			return nil, err
		}
	}
	if rec.files == 0 && rec.bytes == 0 {
		return nil, errTooManyInodes
	}
	return rec, nil
}

func (v *Volume) isFork() bool { return len(v.chain) > 1 }

// beforeFork: at is a point before this volume was forked from its source.
// Nothing in the source keeps what it held then for this volume (its pin is
// the fork stamp), so no fork or snapshot may be made there.
func (v *Volume) beforeFork(at []byte) bool {
	return at != nil && len(v.chain) > 1 && bytes.Compare(at, v.chain[1].fork) < 0
}

// checkPoint refuses a fork or a snapshot at at when its history was
// collected, or when the volume did not exist yet (no root: what was made
// there could never be opened).
func (v *Volume) checkPoint(tx Tx, at []byte) error {
	c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, at: at}
	if err := c.checkHistFloor(); err != nil {
		return err
	}
	if b, err := c.vget(kI, uint64(wire2.RootIno)).Get(); err != nil {
		return err
	} else if b == nil {
		return fail(wire2.EINVAL, "that version is older than this volume")
	}
	return nil
}

const beforeForkDetail = "that version is older than this branch; use the volume it was branched from"

// ---- who pays ----

type payer struct {
	vol string
	at  time.Time
}

// payers remembers, per deleted volume, the fork that pays for what its
// forks still read of it.
type payers struct {
	mu sync.Mutex
	m  map[string]payer
}

// paidLayers: how many layers of v's chain count as its stored bytes.
func (v *Volume) paidLayers() (int, error) {
	n := 1
	for ; n < len(v.chain); n++ {
		gone, err := volumeDropped(v.srv.kv, v.srv.cfg.Prefix, v.chain[n].name)
		if err != nil || !gone {
			return n, err
		}
		p, err := v.srv.payerOf(v.chain[n].name)
		if err != nil || p != v.name {
			return n, err
		}
	}
	return n, nil
}

// payerOf: the oldest live volume forked, directly or not, from the
// deleted volume vol ("" when none is).
func (s *Server) payerOf(vol string) (string, error) {
	s.pay.mu.Lock()
	p, ok := s.pay.m[vol]
	s.pay.mu.Unlock()
	if ok && time.Since(p.at) < payerTTL {
		return p.vol, nil
	}
	name, _, err := s.oldestFork(vol, 0)
	if err != nil {
		return "", err
	}
	s.pay.mu.Lock()
	if s.pay.m == nil || len(s.pay.m) > 100_000 {
		s.pay.m = map[string]payer{}
	}
	s.pay.m[vol] = payer{name, time.Now()}
	s.pay.mu.Unlock()
	return name, nil
}

func (s *Server) oldestFork(vol string, depth int) (string, int64, error) {
	if depth > maxForkDepth {
		return "", 0, errors.New("fork chain too deep")
	}
	k, err := volKeys(s.kv, s.cfg.Prefix, vol, false)
	if errors.Is(err, errNoVolume) {
		return "", 0, nil
	} else if err != nil {
		return "", 0, err
	}
	kids, _, err := readChildren(s.kv, k)
	if err != nil {
		return "", 0, err
	}
	best, born := "", int64(0)
	take := func(name string, at int64) {
		if name != "" && (best == "" || at < born || (at == born && name < best)) {
			best, born = name, at
		}
	}
	for _, kid := range kids {
		gone, err := volumeDropped(s.kv, s.cfg.Prefix, kid)
		if err != nil {
			return "", 0, err
		}
		if gone {
			name, at, err := s.oldestFork(kid, depth+1)
			if err != nil {
				return "", 0, err
			}
			take(name, at)
			continue
		}
		kk, err := volKeys(s.kv, s.cfg.Prefix, kid, false)
		if errors.Is(err, errNoVolume) {
			continue
		} else if err != nil {
			return "", 0, err
		}
		r, err := s.kv.Read(func(tx Tx) (any, error) { return readVolRec(tx, kk) })
		if err != nil {
			return "", 0, err
		}
		if rec, _ := r.(*volRec); rec != nil {
			take(kid, rec.Created)
		}
	}
	return best, born, nil
}

// ---- stored bytes ----

// viewCache keeps the chunk names of forks' unpaid layers (the first 8 bytes
// of each, sorted), oldest out first.
type viewCache struct {
	mu    sync.Mutex
	m     map[string][]uint64
	order []string
	n     int
	// one walk of a source at a time: many forks of one volume come due together
	walk sync.Mutex
}

func (vc *viewCache) get(key string) ([]uint64, bool) {
	vc.mu.Lock()
	defer vc.mu.Unlock()
	s, ok := vc.m[key]
	return s, ok
}

func (vc *viewCache) put(key string, s []uint64) {
	vc.mu.Lock()
	defer vc.mu.Unlock()
	if _, ok := vc.m[key]; ok || len(s) > viewCacheMax {
		return
	}
	if vc.m == nil {
		vc.m = map[string][]uint64{}
	}
	for vc.n+len(s) > viewCacheMax || len(vc.order) >= 10_000 {
		vc.n -= len(vc.m[vc.order[0]])
		delete(vc.m, vc.order[0])
		vc.order = vc.order[1:]
	}
	vc.m[key], vc.order, vc.n = s, append(vc.order, key), vc.n+len(s)
}

func shaHead(sha string) uint64 {
	var n uint64
	b, _ := hex.DecodeString(sha[:min(16, len(sha))])
	for _, x := range b {
		n = n<<8 | uint64(x)
	}
	return n
}

// sharedNames: the chunks the view ls names, a fork's unpaid layers.
func (v *Volume) sharedNames(ls []layer) ([]uint64, error) {
	key := stampHex(ls[0].at) + string(ls[0].k.p)
	vc := &v.srv.views
	if s, ok := vc.get(key); ok {
		return s, nil
	}
	vc.walk.Lock()
	defer vc.walk.Unlock()
	if s, ok := vc.get(key); ok {
		return s, nil
	}
	seen := map[uint64]struct{}{}
	if err := v.scanView(ls, len(ls), true, false, func(r inodeRow) error {
		for _, sha := range r.shas {
			if sha != "" {
				seen[shaHead(sha)] = struct{}{}
			}
		}
		if len(seen) > storedMax {
			return errTooManyChunks
		}
		return nil
	}); err != nil {
		return nil, err
	}
	out := make([]uint64, 0, len(seen))
	for s := range seen {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	vc.put(key, out)
	return out, nil
}

// storedFork: the stored bytes of a fork that pays for paid layers of its
// chain: the distinct chunks, small-file contents and xattrs it reads from
// those layers and the rest of the chain does not hold.
func (v *Volume) storedFork(paid int) (int64, bool, error) {
	ls := (&txc{v: v, k: v.k}).layers()
	var stored int64
	mine := map[string]int64{}
	err := v.scanView(ls, paid, true, true, func(r inodeRow) error {
		if !bytes.Equal(r.xattr, r.xattrBelow) {
			stored += xattrRowBytes(r.xattr)
		}
		if r.in.Type != "f" || r.in.Size <= 0 {
			return nil
		}
		if r.in.NChunks == 0 {
			if !bytes.Equal(r.in.Inline, r.inlineBelow) {
				stored += int64(len(r.in.Inline))
			}
			return nil
		}
		for i, sha := range r.shas {
			if sha == "" {
				continue
			}
			if _, ok := mine[sha]; ok {
				continue
			}
			sz := int64(wire2.ChunkSize)
			if i == r.in.NChunks-1 {
				sz = r.in.Size - int64(i)*wire2.ChunkSize
			}
			mine[sha] = sz
		}
		if len(mine) > storedMax {
			return errTooManyChunks
		}
		return nil
	})
	var shared []uint64
	if err == nil && len(mine) > 0 && paid < len(ls) {
		shared, err = v.sharedNames(ls[paid:])
	}
	if errors.Is(err, errTooManyChunks) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	for sha, sz := range mine {
		h := shaHead(sha)
		if i := sort.Search(len(shared), func(i int) bool { return shared[i] >= h }); i < len(shared) && shared[i] == h {
			continue
		}
		stored += sz
	}
	return stored, true, nil
}
