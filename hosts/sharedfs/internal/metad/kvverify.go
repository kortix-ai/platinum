package metad

// VerifyStores checks that two stores serve the same volumes, as metad reads
// them: not a comparison of key scans (a copy and a scan that both miss
// what a backend synthesizes agree with each other), but every volume
// answered through metad's own read paths on each side.
//
// Per volume: its registry, drop, org, quota and trash rows; head and
// volume record; every counter (deltaTags: the keys found by range on
// either side and, on PostgreSQL, in kvd, each read by a point read, which
// folds deltas); the rows of leases, locks, snapshots, fork pins, quota
// holds, lands, op records and the event log; then the whole tree through
// txc.read (getattr with small-file contents, readdir, getxattrs,
// getchunks, statfs) live, as of every snapshot (time travel), and in a fork
// of the volume made on each side in an uncommitted layer (forkTx: the
// fork's own code, nothing written to either store) and read through the
// fork's layers. Every difference is reported.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// VerifyOptions configure VerifyStores.
type VerifyOptions struct {
	Prefixes  []string // metad prefixes (default "sfs")
	NoFork    bool     // skip the fork check
	Parallel  int      // volumes checked at once (default 4)
	MaxReport int      // differences listed (default 50); all are counted
}

// VerifyReport is what VerifyStores checked and found.
type VerifyReport struct {
	Volumes, Dirs, Inodes, Snapshots, Forks, Counters, Rows int64
	Differences                                             int64
	Samples                                                 []string
}

type vside struct {
	name string
	kv   KV
	srv  *Server
}

type verifier struct {
	a, b *vside
	opt  VerifyOptions
	mu   sync.Mutex
	rep  VerifyReport
}

// VerifyStores compares src and dst volume by volume (see the file
// comment). It fails with errStoresDiffer if anything differs. Both stores
// are only read.
func VerifyStores(src, dst KV, opt VerifyOptions) (VerifyReport, error) {
	if len(opt.Prefixes) == 0 {
		opt.Prefixes = []string{"sfs"}
	}
	if opt.Parallel <= 0 {
		opt.Parallel = 4
	}
	if opt.MaxReport <= 0 {
		opt.MaxReport = 50
	}
	vf := &verifier{opt: opt}
	for _, prefix := range opt.Prefixes {
		var err error
		if vf.a, err = newVside("source", src, prefix); err != nil {
			return vf.rep, err
		}
		if vf.b, err = newVside("target", dst, prefix); err != nil {
			vf.a.close()
			return vf.rep, err
		}
		err = vf.prefix(prefix)
		vf.a.close()
		vf.b.close()
		if err != nil {
			return vf.rep, err
		}
	}
	if vf.rep.Differences > 0 {
		return vf.rep, fmt.Errorf("%w: %d differences", errStoresDiffer, vf.rep.Differences)
	}
	return vf.rep, nil
}

// newVside: a metad server over kv that is never served: no listener, no
// background loop, no clock marks; only its read paths are used.
func newVside(name string, kv KV, prefix string) (*vside, error) {
	dir, err := os.MkdirTemp("", "sfs-verify-")
	if err != nil {
		return nil, err
	}
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, dir, false
	cfg.ReadOnlyStore = true // a verify never writes into either store (the source is the rollback point)
	s, err := New(cfg, kv)
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	return &vside{name: name, kv: kv, srv: s}, nil
}

func (s *vside) close() { os.RemoveAll(s.srv.cfg.Chunks) }

func (vf *verifier) diff(f string, a ...any) {
	vf.mu.Lock()
	defer vf.mu.Unlock()
	vf.rep.Differences++
	if len(vf.rep.Samples) < vf.opt.MaxReport {
		vf.rep.Samples = append(vf.rep.Samples, fmt.Sprintf(f, a...))
	}
}

func (vf *verifier) count(p *int64, n int64) { atomic.AddInt64(p, n) }

// read runs fn in a read transaction of s (a KV error inside fn panics out
// of must and is retried by the backend; kvPanic is returned as an error).
func (s *vside) read(fn func(tx Tx) (any, error)) (any, error) {
	return s.kv.Read(func(tx Tx) (r any, err error) {
		defer func() {
			if p := recover(); p != nil {
				if kp, ok := p.(kvPanic); ok {
					r, err = nil, kp.err
					return
				}
				panic(p)
			}
		}()
		return fn(tx)
	})
}

// scan: every row of [b, e) of s, in pages.
func (s *vside) scan(b, e []byte) ([]KVPair, error) {
	var out []KVPair
	for {
		r, err := s.read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, copyPage)), nil })
		if err != nil {
			return nil, err
		}
		page := r.([]KVPair)
		out = append(out, page...)
		if len(page) < copyPage {
			return out, nil
		}
		b = cat(page[len(page)-1].Key, []byte{0x00})
	}
}

// deltaKeyLister: a store that keeps keys outside its range reads (the
// PostgreSQL backend's kvd-only delta keys).
type deltaKeyLister interface {
	deltaKeys(b, e []byte) ([][]byte, error)
}

func (k *pgKV) deltaKeys(b, e []byte) ([][]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	rows, err := k.hi.Query(ctx, `SELECT DISTINCT k FROM kvd WHERE k >= $1 AND k < $2 ORDER BY k`, b, e)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][]byte
	for rows.Next() {
		var x []byte
		if err := rows.Scan(&x); err != nil {
			return nil, err
		}
		out = append(out, x)
	}
	return out, rows.Err()
}

// keysIn: the keys of [b, e) on either side: range reads, and the delta
// keys a store keeps outside them.
func (vf *verifier) keysIn(b, e []byte) ([][]byte, error) {
	set := map[string]bool{}
	for _, s := range []*vside{vf.a, vf.b} {
		rows, err := s.scan(b, e)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", s.name, err)
		}
		for _, r := range rows {
			set[string(r.Key)] = true
		}
		if dl, ok := s.kv.(deltaKeyLister); ok {
			ks, err := dl.deltaKeys(b, e)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", s.name, err)
			}
			for _, k := range ks {
				set[string(k)] = true
			}
		}
	}
	out := make([][]byte, 0, len(set))
	for k := range set {
		out = append(out, []byte(k))
	}
	sort.Slice(out, func(i, j int) bool { return bytes.Compare(out[i], out[j]) < 0 })
	return out, nil
}

// points compares point reads of keys on both sides.
func (vf *verifier) points(what string, keys [][]byte) {
	for len(keys) > 0 {
		n := min(len(keys), 500)
		ks := keys[:n]
		keys = keys[n:]
		get := func(s *vside) ([][]byte, error) {
			r, err := s.read(func(tx Tx) (any, error) {
				fs := make([]Future, len(ks))
				for i, k := range ks {
					fs[i] = tx.Get(k)
				}
				out := make([][]byte, len(ks))
				for i, f := range fs {
					out[i] = must(f)
				}
				return out, nil
			})
			if err != nil {
				return nil, err
			}
			return r.([][]byte), nil
		}
		va, ea := get(vf.a)
		vb, eb := get(vf.b)
		if ea != nil || eb != nil {
			vf.diff("%s: read failed: source %v, target %v", what, ea, eb)
			return
		}
		for i, k := range ks {
			if (va[i] == nil) != (vb[i] == nil) || !bytes.Equal(va[i], vb[i]) {
				vf.diff("%s: key %x (%s): source %s, target %s", what, k, keyTag(k), showVal(va[i]), showVal(vb[i]))
			}
		}
	}
}

func showVal(v []byte) string {
	switch {
	case v == nil:
		return "missing"
	case len(v) == 8:
		return fmt.Sprintf("%x (le %d)", v, leInt(v))
	case len(v) > 64:
		return fmt.Sprintf("%x... (%d bytes)", v[:64], len(v))
	}
	return fmt.Sprintf("%x", v)
}

// rows compares the rows of [b, e) on both sides.
func (vf *verifier) rows(what string, b, e []byte) int64 {
	ra, ea := vf.a.scan(b, e)
	rb, eb := vf.b.scan(b, e)
	if ea != nil || eb != nil {
		vf.diff("%s: scan failed: source %v, target %v", what, ea, eb)
		return 0
	}
	ma := map[string][]byte{}
	for _, r := range ra {
		ma[string(r.Key)] = r.Value
	}
	for _, r := range rb {
		v, ok := ma[string(r.Key)]
		switch {
		case !ok:
			vf.diff("%s: key %x only on the target", what, r.Key)
		case !bytes.Equal(v, r.Value):
			vf.diff("%s: key %x: source %s, target %s", what, r.Key, showVal(v), showVal(r.Value))
		}
		delete(ma, string(r.Key))
	}
	for k := range ma {
		vf.diff("%s: key %x only on the source", what, []byte(k))
	}
	return int64(len(ra))
}

// prefix checks every volume of one metad prefix.
func (vf *verifier) prefix(prefix string) error {
	vf.points(prefix+": volume id counter", [][]byte{vidCounterKey(prefix)})
	b, e := prefixRange(dropFeedPrefix(prefix))
	vf.count(&vf.rep.Rows, vf.rows(prefix+": drop feed", b, e))
	na, err := listVolumes(vf.a, prefix)
	if err != nil {
		return fmt.Errorf("source volumes: %w", err)
	}
	nb, err := listVolumes(vf.b, prefix)
	if err != nil {
		return fmt.Errorf("target volumes: %w", err)
	}
	var names []string
	for n := range na {
		names = append(names, n)
		if !nb[n] {
			vf.diff("%s: volume %s only on the source", prefix, n)
		}
	}
	for n := range nb {
		if !na[n] {
			vf.diff("%s: volume %s only on the target", prefix, n)
		}
	}
	sort.Strings(names)
	work := make(chan string)
	var wg sync.WaitGroup
	for i := 0; i < vf.opt.Parallel; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range work {
				vf.volume(prefix, n)
			}
		}()
	}
	for _, n := range names {
		if nb[n] {
			work <- n
		}
	}
	close(work)
	wg.Wait()
	return nil
}

// listVolumes: the volumes of prefix on s: registered (id-keyed), legacy
// (name-keyed, with a vol record) and dropped.
func listVolumes(s *vside, prefix string) (map[string]bool, error) {
	out := map[string]bool{}
	for _, p := range [][]byte{vidCounterKey(prefix), pack(prefix + "-drop")} {
		b, e := prefixRange(p)
		rows, err := s.scan(b, e)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if n, rest, err := decodeStr(r.Key[len(p):]); err == nil && len(rest) == 0 {
				out[n] = true
			}
		}
	}
	pp := pack(prefix)
	lo, hi := cat(pp, []byte{0x02}), cat(pp, []byte{0x03})
	for {
		r, err := s.read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(lo, hi, 1)), nil })
		if err != nil {
			return nil, err
		}
		kvs := r.([]KVPair)
		if len(kvs) == 0 {
			return out, nil
		}
		n, _, err := decodeStr(kvs[0].Key[len(pp):])
		if err != nil {
			lo = cat(kvs[0].Key, []byte{0x00})
			continue
		}
		vk := newKeys(prefix, n).vol()
		r, err = s.read(func(tx Tx) (any, error) { return must(tx.Get(vk)), nil })
		if err != nil {
			return nil, err
		}
		if r.([]byte) != nil {
			out[n] = true
		}
		lo = prefixEnd(pack(prefix, n))
	}
}

// rowTags: the volume's rows that no read op returns whole, compared as rows.
var rowTags = []string{"lease", "lgen", "lsub", "lby", "cool", "rq", "rqt", "lk", "lkby", "lke", "snap", "snapm", "child",
	"qh", "clk", "lmap", "lland", "lstage", "op", "w", "log"}

func (vf *verifier) volume(prefix, name string) {
	tag := prefix + "/" + name
	vf.count(&vf.rep.Volumes, 1)
	vf.points(tag+": volume rows", [][]byte{vidRegKey(prefix, name), dropKey(prefix, name), vf.a.srv.vorgKey(name),
		quotaKey(prefix, name), trashPendKey(prefix, name), trashClaimKey(prefix, name)})
	gone := false
	for _, s := range []*vside{vf.a, vf.b} {
		d, err := volumeDropped(s.kv, prefix, name)
		if err != nil {
			vf.diff("%s: %s: %v", tag, s.name, err)
			return
		}
		gone = gone || d
	}
	if gone {
		return // deleted: its rows above; its tree is not served
	}
	vols := make([]*Volume, 2)
	for i, s := range []*vside{vf.a, vf.b} {
		k, err := volKeys(s.kv, prefix, name, false)
		if err != nil {
			vf.diff("%s: %s: keys: %v", tag, s.name, err)
			return
		}
		v := &Volume{srv: s.srv, name: name, k: k}
		if err := v.loadChain(); err != nil {
			vf.diff("%s: %s: chain: %v", tag, s.name, err)
			return
		}
		// read outside any transaction, as volumeOpt does: getchunks asks
		// for it inside one
		if _, err := v.org(); err != nil {
			vf.diff("%s: %s: org: %v", tag, s.name, err)
			return
		}
		vols[i] = v
	}
	va, vb := vols[0], vols[1]
	if !bytes.Equal(va.k.p, vb.k.p) {
		vf.diff("%s: key prefix: source %x, target %x", tag, va.k.p, vb.k.p)
		return
	}
	k := va.k
	vf.points(tag+": head and record", [][]byte{k.head(), k.vol(), k.ialloc(), k.xused(), k.gcFloorKey(), k.logFloorKey(), k.opFloor(), k.gcAt(), va.famKey()})
	var dtags []string
	for t := range deltaTags {
		dtags = append(dtags, t)
	}
	sort.Strings(dtags)
	for _, t := range dtags {
		b, e := prefixRange(cat(k.p, pack(t)))
		ks, err := vf.keysIn(b, e)
		if err != nil {
			vf.diff("%s: %s keys: %v", tag, t, err)
			continue
		}
		vf.count(&vf.rep.Counters, int64(len(ks)))
		vf.points(tag+": counters "+t, ks)
	}
	for _, t := range rowTags {
		b, e := prefixRange(cat(k.p, pack(t)))
		vf.count(&vf.rep.Rows, vf.rows(tag+": rows "+t, b, e))
	}

	ha, hb := &vh{s: vf.a, v: va}, &vh{s: vf.b, v: vb}
	vf.walk(tag+" live", ha, hb)

	snaps := func(s *vside, v *Volume) ([]wire2.Snap, error) {
		r, err := s.read(func(tx Tx) (any, error) { return readSnaps(tx, v.k), nil })
		if err != nil {
			return nil, err
		}
		ss, _ := r.([]wire2.Snap)
		return ss, nil
	}
	sa, ea := snaps(vf.a, va)
	sb, eb := snaps(vf.b, vb)
	if ea != nil || eb != nil {
		vf.diff("%s: snapshots: source %v, target %v", tag, ea, eb)
	} else if ja, jb := mustJSON(sa), mustJSON(sb); !bytes.Equal(ja, jb) {
		vf.diff("%s: snapshots: source %s, target %s", tag, ja, jb)
	} else {
		for _, sn := range sa {
			at, err := parseStamp(sn.Stamp)
			if err != nil || at == nil {
				continue
			}
			vf.count(&vf.rep.Snapshots, 1)
			vf.walk(fmt.Sprintf("%s at snapshot %s", tag, sn.Name), &vh{s: vf.a, v: va, at: at}, &vh{s: vf.b, v: vb, at: at})
		}
	}

	if vf.opt.NoFork || !va.mvcc || len(va.chain) >= maxForkDepth {
		return
	}
	var rb [4]byte
	rand.Read(rb[:])
	child := "kvcopy-verify-" + hex.EncodeToString(rb[:])
	fa, ea := layerFork(vf.a, va, child)
	fb, eb := layerFork(vf.b, vb, child)
	if ea != nil || eb != nil {
		vf.diff("%s: fork: source %v, target %v", tag, ea, eb)
		return
	}
	vf.count(&vf.rep.Forks, 1)
	vf.walk(tag+" fork", fa, fb)
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

// vh reads one volume of one side: live, at a stamp, or through a layer of
// uncommitted writes (a fork's).
type vh struct {
	s    *vside
	v    *Volume
	at   []byte
	wrap func(Tx) Tx
}

// ops runs read requests through txc.read in one read transaction.
func (h *vh) ops(reqs []wire2.Req) ([]*wire2.Resp, error) {
	r, err := h.s.read(func(tx Tx) (any, error) {
		if h.wrap != nil {
			tx = h.wrap(tx)
		}
		out := make([]*wire2.Resp, len(reqs))
		for i := range reqs {
			req := reqs[i]
			c := &txc{v: h.v, k: h.v.k, tx: tx, req: &req, cid: "kvcopy-verify", now: time.Now().UnixNano(), at: h.at}
			res, err := c.read()
			out[i] = result(res, err)
		}
		return out, nil
	})
	if err != nil {
		return nil, err
	}
	return r.([]*wire2.Resp), nil
}

func (h *vh) list(dir uint64) ([]wire2.Dirent, error) {
	var out []wire2.Dirent
	cur := ""
	for {
		rs, err := h.ops([]wire2.Req{{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: 1000}})
		if err != nil {
			return nil, err
		}
		if rs[0].Errno != 0 {
			return nil, fmt.Errorf("readdir %d: errno %d %s", dir, rs[0].Errno, rs[0].Detail)
		}
		out = append(out, rs[0].Dirents...)
		if rs[0].Cursor == "" || rs[0].Cursor <= cur {
			return out, nil
		}
		cur = rs[0].Cursor
	}
}

// same compares the answers of reqs on both sides.
func (vf *verifier) same(what string, a, b *vh, reqs []wire2.Req) ([]*wire2.Resp, bool) {
	ra, ea := a.ops(reqs)
	rb, eb := b.ops(reqs)
	if ea != nil || eb != nil {
		vf.diff("%s: read failed: source %v, target %v", what, ea, eb)
		return nil, false
	}
	ok := true
	for i := range reqs {
		ja, jb := mustJSON(ra[i]), mustJSON(rb[i])
		if !bytes.Equal(ja, jb) {
			vf.diff("%s: %s ino %d: source %s, target %s", what, reqs[i].Op, reqs[i].Ino, clip(ja), clip(jb))
			ok = false
		}
	}
	return ra, ok
}

func clip(b []byte) string {
	if len(b) > 400 {
		return string(b[:400]) + "..."
	}
	return string(b)
}

const verifyBatch = 100

// walk compares the trees of a and b from the root: every directory's
// listing, every inode's attributes (small-file contents included),
// xattrs and chunk list, and the volume's statfs.
func (vf *verifier) walk(what string, a, b *vh) {
	vf.same(what, a, b, []wire2.Req{{Op: wire2.OStatfs}, {Op: wire2.OGetattr, Ino: wire2.RootIno}, {Op: wire2.OGetxattrs, Ino: wire2.RootIno}})
	seen := map[uint64]bool{wire2.RootIno: true}
	queue := []uint64{wire2.RootIno}
	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		la, ea := a.list(dir)
		lb, eb := b.list(dir)
		if ea != nil || eb != nil {
			vf.diff("%s: dir %d: source %v, target %v", what, dir, ea, eb)
			continue
		}
		vf.count(&vf.rep.Dirs, 1)
		mb := map[string]wire2.Dirent{}
		for _, d := range lb {
			mb[d.Name] = d
		}
		var both []wire2.Dirent
		for _, d := range la {
			o, ok := mb[d.Name]
			switch {
			case !ok:
				vf.diff("%s: dir %d: %q only on the source", what, dir, d.Name)
			case o != d:
				vf.diff("%s: dir %d: %q: source %+v, target %+v", what, dir, d.Name, d, o)
			default:
				both = append(both, d)
			}
			delete(mb, d.Name)
		}
		for n := range mb {
			vf.diff("%s: dir %d: %q only on the target", what, dir, n)
		}
		var todo []wire2.Dirent
		for _, d := range both {
			if !seen[d.Ino] {
				seen[d.Ino] = true
				todo = append(todo, d)
			}
		}
		for len(todo) > 0 {
			n := min(len(todo), verifyBatch)
			page := todo[:n]
			todo = todo[n:]
			var reqs []wire2.Req
			for _, d := range page {
				reqs = append(reqs, wire2.Req{Op: wire2.OGetattr, Ino: d.Ino}, wire2.Req{Op: wire2.OGetxattrs, Ino: d.Ino})
				if d.Type != "d" {
					reqs = append(reqs, wire2.Req{Op: wire2.OGetChunks, Ino: d.Ino})
				}
			}
			rs, _ := vf.same(what, a, b, reqs)
			vf.count(&vf.rep.Inodes, int64(n))
			for i, d := range page {
				if d.Type == "d" {
					queue = append(queue, d.Ino)
				}
				_ = i
			}
			// chunk lists past one getchunks answer
			for _, r := range rs {
				if r == nil || r.Inode == nil || r.Chunks == nil || r.Inode.NChunks <= len(r.Chunks) {
					continue
				}
				for from := len(r.Chunks); from < r.Inode.NChunks; from += 10000 {
					vf.same(what, a, b, []wire2.Req{{Op: wire2.OGetChunks, Ino: r.Inode.Ino, From: from}})
				}
			}
		}
	}
}

// ---------------- a fork in an uncommitted layer ----------------

// layerFork forks p as child in a layer of writes kept in memory over s's
// store (forkTx, run in a read transaction): the fork is read as metad reads
// a committed one, and nothing is written.
func layerFork(s *vside, p *Volume, child string) (*vh, error) {
	var l *forkLayer
	r, err := s.read(func(tx Tx) (any, error) {
		l = &forkLayer{w: map[string][]byte{}, gone: map[string]bool{}} // a re-run starts over
		o := &layerTx{Tx: tx, l: l}
		res, err := p.forkTx(o, child, nil, nil)
		if err != nil {
			return nil, err
		}
		if rl, ok := res.(*wire2.RespL); !ok || rl.Errno != 0 {
			return nil, fmt.Errorf("fork: %+v", res)
		}
		ck, err := volKeysTx(o, p.srv.cfg.Prefix, child, false)
		if err != nil {
			return nil, err
		}
		cv := &Volume{srv: p.srv, name: child, k: ck}
		ch, err := cv.chainTx(o)
		if err != nil {
			return nil, err
		}
		cv.chain = ch.([]chainLink)
		return cv, nil
	})
	if err != nil {
		return nil, err
	}
	cv := r.(*Volume)
	if _, err := cv.org(); err != nil { // outside the transaction (see volume)
		return nil, err
	}
	return &vh{s: s, v: cv, wrap: func(tx Tx) Tx { return &layerTx{Tx: tx, l: l} }}, nil
}

type forkLayer struct {
	w    map[string][]byte
	gone map[string]bool
	cl   [][2][]byte
}

// layerTx: reads see the layer's writes over tx; writes go to the layer.
type layerTx struct {
	Tx
	l *forkLayer
}

func (o *layerTx) own(k []byte) ([]byte, bool) {
	if v, ok := o.l.w[string(k)]; ok {
		return v, true
	}
	if o.l.gone[string(k)] || inRanges(k, o.l.cl) {
		return nil, true
	}
	return nil, false
}

func (o *layerTx) Get(k []byte) Future {
	if v, ok := o.own(k); ok {
		return doneFut{append([]byte(nil), v...)}
	}
	return o.Tx.Get(k)
}

func (o *layerTx) SnapGet(k []byte) Future { return o.Get(k) }

func (o *layerTx) touches(b, e []byte) bool {
	for _, m := range []map[string]bool{o.l.gone} {
		for k := range m {
			if k >= string(b) && k < string(e) {
				return true
			}
		}
	}
	for k := range o.l.w {
		if k >= string(b) && k < string(e) {
			return true
		}
	}
	for _, c := range o.l.cl {
		if bytes.Compare(c[0], e) < 0 && bytes.Compare(c[1], b) > 0 {
			return true
		}
	}
	return false
}

func (o *layerTx) rng(b, e []byte, limit int, rev bool) RangeFuture {
	if !o.touches(b, e) {
		if rev {
			return o.Tx.GetRangeRev(b, e, limit)
		}
		return o.Tx.GetRange(b, e, limit)
	}
	base, err := o.Tx.GetRange(b, e, 0).Get()
	if err != nil {
		panic(err)
	}
	m := map[string][]byte{}
	for _, kv := range base {
		if _, ok := o.own(kv.Key); !ok {
			m[string(kv.Key)] = kv.Value
		}
	}
	for k, v := range o.l.w {
		if k >= string(b) && k < string(e) {
			m[k] = v
		}
	}
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	if rev {
		for i, j := 0, len(ks)-1; i < j; i, j = i+1, j-1 {
			ks[i], ks[j] = ks[j], ks[i]
		}
	}
	if limit > 0 && len(ks) > limit {
		ks = ks[:limit]
	}
	out := make([]KVPair, len(ks))
	for i, k := range ks {
		out[i] = KVPair{Key: []byte(k), Value: append([]byte(nil), m[k]...)}
	}
	return memRange{out}
}

func (o *layerTx) GetRange(b, e []byte, limit int) RangeFuture     { return o.rng(b, e, limit, false) }
func (o *layerTx) GetRangeRev(b, e []byte, limit int) RangeFuture  { return o.rng(b, e, limit, true) }
func (o *layerTx) SnapGetRange(b, e []byte, limit int) RangeFuture { return o.rng(b, e, limit, false) }
func (o *layerTx) AddReadConflictKey([]byte)                       {}
func (o *layerTx) AddReadConflictRange(_, _ []byte)                {}

func (o *layerTx) Set(k, v []byte) {
	o.l.w[string(k)] = append([]byte{}, v...)
	delete(o.l.gone, string(k))
}

func (o *layerTx) Clear(k []byte) {
	delete(o.l.w, string(k))
	o.l.gone[string(k)] = true
}

func (o *layerTx) ClearRange(b, e []byte) {
	for k := range o.l.w {
		if k >= string(b) && k < string(e) {
			delete(o.l.w, k)
		}
	}
	o.l.cl = append(o.l.cl, [2][]byte{append([]byte(nil), b...), append([]byte(nil), e...)})
}

func (o *layerTx) Add(k []byte, d int64) { o.Set(k, leBytes(leInt(must(o.Get(k)))+d)) }

func (o *layerTx) Max(k []byte, v int64) {
	if cur := must(o.Get(k)); cur != nil && leInt(cur) > v {
		v = leInt(cur)
	}
	o.Set(k, leBytes(v))
}

// versionstamped writes keep the zero stamp: the layer is never committed
func (o *layerTx) SetVersionstampedKey(k []byte, _ int, v []byte) { o.Set(k, v) }

func (o *layerTx) SetVersionstampedValue(k, v []byte, _ int) { o.Set(k, v) }
