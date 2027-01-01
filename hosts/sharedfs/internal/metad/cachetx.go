package metad

import (
	"bytes"
	"sort"
)

// cacheTx is a Go-side read-your-writes cache over a Tx. With FoundationDB
// every Get (even one the transaction's own RYW cache answers) is a hop
// through the client's single network thread, and a batch's ops read
// sequentially, so a 1000-op batch paid thousands of dependent hops. cacheTx
// answers repeated point reads, and reads of keys this transaction wrote,
// from a map.
//
// Conflict semantics are unchanged: a key is only served from the map after
// it was read through the real transaction (which recorded the read
// conflict range) or written by it. Range reads, snapshot reads and atomic
// ops go to the real transaction; keys touched by Add / versionstamped value
// writes are dropped from the map so the next read asks the real
// transaction again.
type cacheTx struct {
	Tx
	m    map[string]txcEntry
	snap map[string]txcEntry // snapshot reads (serve only SnapGet)
	// seq counts writes the map cannot track per key (ClearRange, Add,
	// versionstamped value); a read issued before one of them is not cached.
	seq int
}

type txcEntry struct {
	v []byte // nil = known absent
}

func newCacheTx(tx Tx) *cacheTx {
	return &cacheTx{Tx: tx, m: map[string]txcEntry{}, snap: map[string]txcEntry{}}
}

type cfut struct {
	c    *cacheTx
	into map[string]txcEntry
	key  string
	f    Future
	v    []byte
	err  error
	ok   bool
	seq  int
}

func (f *cfut) Get() ([]byte, error) {
	if f.ok {
		return f.v, f.err
	}
	f.v, f.err = f.f.Get()
	f.ok = true
	if f.err == nil {
		if _, have := f.into[f.key]; !have && f.seq == f.c.seq { // no write since the read was issued
			f.into[f.key] = txcEntry{v: f.v}
		}
	}
	return f.v, f.err
}

type readyFut struct{ v []byte }

func (f readyFut) Get() ([]byte, error) { return f.v, nil }

func (c *cacheTx) Get(key []byte) Future {
	if e, ok := c.m[string(key)]; ok {
		return readyFut{e.v}
	}
	return &cfut{c: c, into: c.m, key: string(key), f: c.Tx.Get(key), seq: c.seq}
}

// SnapGet: a key this transaction read or wrote is served from the map (as
// FDB's snapshot reads see the transaction's own writes); otherwise the
// snapshot value is cached for later snapshot reads only, so a later Get
// still records its conflict range.
func (c *cacheTx) SnapGet(key []byte) Future {
	if e, ok := c.m[string(key)]; ok {
		return readyFut{e.v}
	}
	if e, ok := c.snap[string(key)]; ok {
		return readyFut{e.v}
	}
	return &cfut{c: c, into: c.snap, key: string(key), f: c.Tx.SnapGet(key), seq: c.seq}
}

func (c *cacheTx) Set(key, val []byte) {
	delete(c.snap, string(key))
	c.m[string(key)] = txcEntry{v: val} // callers pass fresh buffers they never reuse
	c.Tx.Set(key, val)
}

func (c *cacheTx) Clear(key []byte) {
	delete(c.snap, string(key))
	c.m[string(key)] = txcEntry{}
	c.Tx.Clear(key)
}

func (c *cacheTx) ClearRange(b, e []byte) {
	for k := range c.m {
		if bytes.Compare([]byte(k), b) >= 0 && bytes.Compare([]byte(k), e) < 0 {
			c.m[k] = txcEntry{}
		}
	}
	c.snap = map[string]txcEntry{}
	c.seq++
	c.Tx.ClearRange(b, e)
}

func (c *cacheTx) Add(key []byte, d int64) {
	delete(c.m, string(key))
	delete(c.snap, string(key))
	c.seq++
	c.Tx.Add(key, d)
}

func (c *cacheTx) Max(key []byte, v int64) {
	delete(c.m, string(key))
	delete(c.snap, string(key))
	c.seq++
	c.Tx.Max(key, v)
}

func (c *cacheTx) SetVersionstampedValue(key []byte, val []byte, off int) {
	delete(c.m, string(key))
	delete(c.snap, string(key))
	c.seq++
	c.Tx.SetVersionstampedValue(key, val, off)
}

// mkey is a point read for MultiGet: fam is the length of the key's family
// prefix (the key minus its last tuple element), so keys of one family that
// sort close together can be read as one range.
type mkey struct {
	key []byte
	fam int
}

const (
	multiMinRun = 4   // fewer keys than this in a family: point reads
	multiMaxRun = 512 // keys per range read
	multiMaxGap = 32  // integer families: largest gap inside one range
)

// intGap: the distance between two tuple-int suffixes (0 for non-int
// suffixes, which never split a run).
func intGap(a, b []byte) uint64 {
	x, _, err1 := decodeInt(a)
	y, _, err2 := decodeInt(b)
	if err1 != nil || err2 != nil {
		return 0
	}
	if y < x {
		return x - y
	}
	return y - x
}

// MultiGet reads keys into the cache. Keys of one family are sorted and read
// as ranges [first, last] with a row limit, which costs one storage request
// instead of one per key. The range is a snapshot read and each requested
// key gets an explicit read conflict key, so the conflict set is exactly the
// one the point reads would have had (a range conflict would make batches
// of other leases, whose inodes interleave in one client's inode block,
// abort each other).
// Keys past the covered part (the limit was hit) fall back to point reads.
func (c *cacheTx) MultiGet(ks []mkey) {
	fams := map[string][][]byte{}
	for _, k := range ks {
		if _, ok := c.m[string(k.key)]; ok {
			continue
		}
		f := string(k.key[:k.fam])
		fams[f] = append(fams[f], k.key)
	}
	type rng struct {
		keys [][]byte
		f    RangeFuture
		lim  int
	}
	var rs []rng
	var pts []Future
	for f, keys := range fams {
		sort.Slice(keys, func(i, j int) bool { return bytes.Compare(keys[i], keys[j]) < 0 })
		uniq := keys[:0]
		for i, k := range keys {
			if i == 0 || !bytes.Equal(k, keys[i-1]) {
				uniq = append(uniq, k)
			}
		}
		keys = uniq
		// runs: integer families (inode numbers) split where the gap
		// between neighbours exceeds multiMaxGap, so a range never spans
		// rows other clients write (inode blocks are per client); a
		// string family is one directory's dentries
		var runs [][][]byte
		start := 0
		for i := 1; i <= len(keys); i++ {
			if i == len(keys) || i-start >= multiMaxRun || intGap(keys[i-1][len(f):], keys[i][len(f):]) > multiMaxGap {
				runs = append(runs, keys[start:i])
				start = i
			}
		}
		for _, run := range runs {
			if len(run) >= multiMinRun && intGap(run[0][len(f):], run[len(run)-1][len(f):]) > uint64(8*len(run)) {
				// sparse run: a range would mostly scan rows nobody asked
				// for, so read the keys one by one
				for _, k := range run {
					pts = append(pts, c.Get(k))
				}
				continue
			}
			if len(run) < multiMinRun {
				for _, k := range run {
					pts = append(pts, c.Get(k))
				}
				continue
			}
			lim := 2*len(run) + 64
			rs = append(rs, rng{keys: run, lim: lim,
				f: c.Tx.SnapGetRange(run[0], cat(run[len(run)-1], []byte{0x00}), lim)})
		}
	}
	for _, r := range rs {
		kvs := mustRange(r.f)
		end := cat(r.keys[len(r.keys)-1], []byte{0x00})
		if len(kvs) == r.lim {
			end = cat(kvs[len(kvs)-1].Key, []byte{0x00})
		}
		got := make(map[string][]byte, len(kvs))
		for _, kv := range kvs {
			got[string(kv.Key)] = kv.Value
		}
		for _, k := range r.keys {
			if bytes.Compare(k, end) >= 0 {
				pts = append(pts, c.Get(k))
				continue
			}
			if _, have := c.m[string(k)]; !have {
				// the range was a snapshot read: record the point
				// conflict a Get of k would have
				c.Tx.AddReadConflictKey(k)
				c.m[string(k)] = txcEntry{v: got[string(k)]}
			}
		}
	}
	for _, f := range pts {
		must(f)
	}
}

// histEnd: the exclusive end of the history rows of one key (prefix hp).
func histEnd(hp []byte) []byte { return cat(hp, bytes.Repeat([]byte{0xff}, stampLen+1)) }

// MultiHist answers, for many history prefixes at once, whether any history
// row exists under each (what uncollapse's per-key "limit 1" range read
// asks). Prefixes of one family (one dir's dentry names, a run of inode
// numbers) are read as one snapshot range, and each prefix gets an explicit
// read conflict range [hp+zero stamp, hp+ff...), exactly the range the
// per-key read would have recorded, so the conflict set is unchanged (GC's
// collapse of a row still aborts this transaction or vice versa). Prefixes a
// range did not cover (its row limit hit) are left out of the result; the
// caller reads those one by one.
func (c *cacheTx) MultiHist(hps []mkey) map[string]bool {
	out := make(map[string]bool, len(hps))
	fams := map[string][][]byte{}
	for _, k := range hps {
		f := string(k.key[:k.fam])
		fams[f] = append(fams[f], k.key)
	}
	type rng struct {
		keys [][]byte
		f    RangeFuture
		lim  int
	}
	var rs []rng
	for f, keys := range fams {
		sort.Slice(keys, func(i, j int) bool { return bytes.Compare(keys[i], keys[j]) < 0 })
		start := 0
		for i := 1; i <= len(keys); i++ {
			if i == len(keys) || i-start >= multiMaxRun || intGap(keys[i-1][len(f):], keys[i][len(f):]) > multiMaxGap {
				run := keys[start:i]
				start = i
				lim := 4*len(run) + 64
				rs = append(rs, rng{keys: run, lim: lim,
					f: c.Tx.SnapGetRange(cat(run[0], zeroStamp), histEnd(run[len(run)-1]), lim)})
			}
		}
	}
	for _, r := range rs {
		kvs := mustRange(r.f)
		var covered []byte // every prefix whose rows end at or below this is fully read
		if len(kvs) == r.lim {
			covered = kvs[len(kvs)-1].Key
		}
		have := make(map[string]bool, len(kvs))
		for _, kv := range kvs {
			if len(kv.Key) > stampLen {
				have[string(kv.Key[:len(kv.Key)-stampLen])] = true
			}
		}
		for _, hp := range r.keys {
			if covered != nil && bytes.Compare(histEnd(hp), covered) > 0 && !have[string(hp)] {
				continue // not covered: unknown
			}
			c.Tx.AddReadConflictRange(cat(hp, zeroStamp), histEnd(hp))
			out[string(hp)] = have[string(hp)]
		}
	}
	return out
}
