package metad

import (
	"bytes"
	"sort"
)

// wlayer: one op's writes over a transaction other ops share (shared-mode
// group commit, sgroup.go). Reads see the base transaction (and through it
// the ops of the group merged before this one) with this op's own writes on
// top; writes stay in the layer until merge replays them, in order, into
// the base. An op that fails is dropped with its layer: nothing of it
// reaches the transaction except the reads it made (their conflict ranges,
// which can only abort the group spuriously, never let a wrong commit
// through).
//
// Versionstamped writes are not readable before commit (as in FoundationDB:
// a versionstamped key is unknown, a versionstamped value unreadable), so
// the layer only records them for replay.
type wlayer struct {
	base Tx
	m    map[string]*lent
	cr   [][2][]byte // ClearRanges issued, in order
	ops  []wop
}

// lent: a key's state in the layer. fromBase: the value is the base's
// with the atoms applied; otherwise val (nil = cleared) with the atoms.
type lent struct {
	fromBase bool
	val      []byte
	atoms    []atom
}

type atom struct {
	max bool
	v   int64
}

type wop struct {
	kind     byte // s set, c clear, r clear range, a add, m max, k vs key, v vs value
	key, end []byte
	val      []byte
	n        int64
	off      int
}

func newWlayer(base Tx) *wlayer { return &wlayer{base: base, m: map[string]*lent{}} }

func applyAtoms(v []byte, as []atom) []byte {
	for _, a := range as {
		if a.max {
			if v == nil || leInt(v) < a.v {
				v = leBytes(a.v)
			}
		} else {
			v = leBytes(leInt(v) + a.v)
		}
	}
	return v
}

func (l *wlayer) inCleared(k []byte) bool {
	for _, r := range l.cr {
		if bytes.Compare(k, r[0]) >= 0 && bytes.Compare(k, r[1]) < 0 {
			return true
		}
	}
	return false
}

// atomFut: a base read with this layer's atomic ops (as of the read) on top.
type atomFut struct {
	f     Future
	atoms []atom
}

func (f atomFut) Get() ([]byte, error) {
	v, err := f.f.Get()
	if err != nil {
		return nil, err
	}
	return applyAtoms(v, f.atoms), nil
}

func (l *wlayer) get(k []byte, snap bool) Future {
	read := l.base.Get
	if snap {
		read = l.base.SnapGet
	}
	if e := l.m[string(k)]; e != nil {
		if !e.fromBase {
			return readyFut{applyAtoms(e.val, e.atoms)}
		}
		return atomFut{read(k), append([]atom(nil), e.atoms...)}
	}
	if l.inCleared(k) {
		return readyFut{nil}
	}
	return read(k)
}

func (l *wlayer) Get(k []byte) Future     { return l.get(k, false) }
func (l *wlayer) SnapGet(k []byte) Future { return l.get(k, true) }

// cachedAbsent: k is known absent without a read (histcollapse: a new
// key needs no history upkeep).
func (l *wlayer) cachedAbsent(k []byte) bool {
	if e := l.m[string(k)]; e != nil {
		return !e.fromBase && e.val == nil && len(e.atoms) == 0
	}
	if l.inCleared(k) {
		return true
	}
	if b, ok := l.base.(absentCache); ok {
		return b.cachedAbsent(k)
	}
	return false
}

type layerRange struct {
	f         RangeFuture
	b, e      []byte
	limit     int
	fetched   int // limit of the base read (0 = none)
	rev       bool
	keys      []string // layer keys in range at the read, sorted
	vals      map[string]*lent
	cr        [][2][]byte
	baseValue func(string, []byte) []byte
}

func (r *layerRange) Get() ([]KVPair, error) {
	kvs, err := r.f.Get()
	if err != nil {
		return nil, err
	}
	truncated := r.fetched > 0 && len(kvs) >= r.fetched
	var last []byte
	if truncated {
		last = kvs[len(kvs)-1].Key
	}
	inCr := func(k []byte) bool {
		for _, c := range r.cr {
			if bytes.Compare(k, c[0]) >= 0 && bytes.Compare(k, c[1]) < 0 {
				return true
			}
		}
		return false
	}
	out := map[string][]byte{}
	for _, kv := range kvs {
		if _, mine := r.vals[string(kv.Key)]; !mine && inCr(kv.Key) {
			continue
		}
		out[string(kv.Key)] = kv.Value
	}
	for _, k := range r.keys {
		if truncated {
			c := bytes.Compare([]byte(k), last)
			if (!r.rev && c > 0) || (r.rev && c < 0) {
				continue // past what the base read covered
			}
		}
		e := r.vals[k]
		var v []byte
		if e.fromBase {
			v = applyAtoms(out[k], e.atoms)
		} else {
			v = applyAtoms(e.val, e.atoms)
		}
		if v == nil {
			delete(out, k)
		} else {
			out[k] = v
		}
	}
	res := make([]KVPair, 0, len(out))
	for k, v := range out {
		res = append(res, KVPair{Key: []byte(k), Value: v})
	}
	sort.Slice(res, func(i, j int) bool {
		c := bytes.Compare(res[i].Key, res[j].Key)
		if r.rev {
			return c > 0
		}
		return c < 0
	})
	if r.limit > 0 && len(res) > r.limit {
		res = res[:r.limit]
	}
	return res, nil
}

func (l *wlayer) rangeRead(b, e []byte, limit int, rev, snap bool) RangeFuture {
	read := func(lim int) RangeFuture {
		switch {
		case rev:
			return l.base.GetRangeRev(b, e, lim)
		case snap:
			return l.base.SnapGetRange(b, e, lim)
		}
		return l.base.GetRange(b, e, lim)
	}
	var ks []string
	for k := range l.m {
		if k >= string(b) && k < string(e) {
			ks = append(ks, k)
		}
	}
	var crs [][2][]byte
	for _, c := range l.cr {
		if bytes.Compare(c[0], e) < 0 && bytes.Compare(b, c[1]) < 0 {
			crs = append(crs, c)
		}
	}
	if len(ks) == 0 && len(crs) == 0 {
		return read(limit)
	}
	sort.Strings(ks)
	vals := make(map[string]*lent, len(ks))
	for _, k := range ks {
		c := *l.m[k]
		c.atoms = append([]atom(nil), c.atoms...)
		vals[k] = &c
	}
	fetch := 0
	if limit > 0 && len(crs) == 0 {
		// each layer key can hide at most one base row
		fetch = limit + len(ks)
	}
	return &layerRange{f: read(fetch), b: b, e: e, limit: limit, fetched: fetch, rev: rev, keys: ks, vals: vals, cr: crs}
}

func (l *wlayer) GetRange(b, e []byte, limit int) RangeFuture {
	return l.rangeRead(b, e, limit, false, false)
}
func (l *wlayer) GetRangeRev(b, e []byte, limit int) RangeFuture {
	return l.rangeRead(b, e, limit, true, false)
}
func (l *wlayer) SnapGetRange(b, e []byte, limit int) RangeFuture {
	return l.rangeRead(b, e, limit, false, true)
}

func (l *wlayer) AddReadConflictKey(k []byte)      { l.base.AddReadConflictKey(k) }
func (l *wlayer) AddReadConflictRange(b, e []byte) { l.base.AddReadConflictRange(b, e) }

func (l *wlayer) Set(k, v []byte) {
	l.m[string(k)] = &lent{val: v}
	l.ops = append(l.ops, wop{kind: 's', key: k, val: v})
}

func (l *wlayer) Clear(k []byte) {
	l.m[string(k)] = &lent{}
	l.ops = append(l.ops, wop{kind: 'c', key: k})
}

func (l *wlayer) ClearRange(b, e []byte) {
	for k, en := range l.m {
		if k >= string(b) && k < string(e) {
			*en = lent{}
		}
	}
	l.cr = append(l.cr, [2][]byte{b, e})
	l.ops = append(l.ops, wop{kind: 'r', key: b, end: e})
}

func (l *wlayer) atomic(k []byte, a atom) {
	e := l.m[string(k)]
	if e == nil {
		e = &lent{fromBase: !l.inCleared(k)}
		l.m[string(k)] = e
	}
	e.atoms = append(e.atoms, a)
}

func (l *wlayer) Add(k []byte, d int64) {
	l.atomic(k, atom{v: d})
	l.ops = append(l.ops, wop{kind: 'a', key: k, n: d})
}

func (l *wlayer) Max(k []byte, v int64) {
	l.atomic(k, atom{max: true, v: v})
	l.ops = append(l.ops, wop{kind: 'm', key: k, n: v})
}

func (l *wlayer) SetVersionstampedKey(k []byte, off int, v []byte) {
	l.ops = append(l.ops, wop{kind: 'k', key: k, val: v, off: off})
}

func (l *wlayer) SetVersionstampedValue(k []byte, v []byte, off int) {
	l.ops = append(l.ops, wop{kind: 'v', key: k, val: v, off: off})
}

// merge replays the layer's writes into its base, in the order they were
// made.
func (l *wlayer) merge() {
	for _, o := range l.ops {
		switch o.kind {
		case 's':
			l.base.Set(o.key, o.val)
		case 'c':
			l.base.Clear(o.key)
		case 'r':
			l.base.ClearRange(o.key, o.end)
		case 'a':
			l.base.Add(o.key, o.n)
		case 'm':
			l.base.Max(o.key, o.n)
		case 'k':
			l.base.SetVersionstampedKey(o.key, o.off, o.val)
		case 'v':
			l.base.SetVersionstampedValue(o.key, o.val, o.off)
		}
	}
	l.ops, l.m, l.cr = nil, map[string]*lent{}, nil
}

// absentCache: a Tx that may know, without a read, that a key is absent.
type absentCache interface{ cachedAbsent(k []byte) bool }

func (c *cacheTx) cachedAbsent(k []byte) bool {
	e, ok := c.m[string(k)]
	return ok && e.v == nil
}
