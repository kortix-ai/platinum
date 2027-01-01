package metad

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *tc) snap(name, kind, at string, replace bool) *wire2.RespL {
	c.t.Helper()
	return c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: name}, SnapKind: kind, AtStamp: at, Replace: replace})
}

func (c *tc) snaps() map[string]wire2.Snap {
	c.t.Helper()
	r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshots}})
	if r.Errno != 0 {
		c.t.Fatalf("snapshots: %d %s", r.Errno, r.Detail)
	}
	out := map[string]wire2.Snap{}
	for _, s := range r.Snaps {
		out[s.Name] = s
	}
	return out
}

func (c *tc) retain(r wire2.RetainReq) *wire2.RetainResult {
	c.t.Helper()
	resp := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORetain}, Retain: &r})
	if resp.Errno != 0 || resp.Retained == nil {
		c.t.Fatalf("retain: %d %s", resp.Errno, resp.Detail)
	}
	return resp.Retained
}

func TestSnapshotKindsAtAndRemove(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("sk", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	pub(c, f, "one")
	s1 := c.snap("c1", wire2.SnapAPI, "", false)
	if s1.Errno != 0 || len(s1.Snaps) != 1 || s1.Snaps[0].Kind != wire2.SnapAPI || s1.Snaps[0].Ns == 0 {
		t.Fatalf("snapshot: %+v", s1)
	}
	pub(c, f, "two")
	if r := c.snap("c1", wire2.SnapAPI, "", false); r.Errno != wire2.EEXIST {
		t.Fatalf("duplicate name: %d", r.Errno)
	}
	if r := c.snap("c2", "bogus", "", false); r.Errno != wire2.EINVAL {
		t.Fatalf("bad kind: %d", r.Errno)
	}
	// a tag at an earlier point, then moved
	tg := c.snap("tag:v1", wire2.SnapTag, s1.Stamp, false)
	if tg.Errno != 0 || tg.Stamp != s1.Stamp {
		t.Fatalf("tag at stamp: %+v", tg)
	}
	if s := e.dialAt("sk", "", "tag:v1"); string(s.look(root, "f").Inline) != "one" {
		t.Fatal("tag does not read its point")
	}
	now := c.snap("c2", wire2.SnapAPI, "", false)
	if r := c.snap("tag:v1", wire2.SnapTag, now.Stamp, true); r.Errno != 0 {
		t.Fatalf("move tag: %+v", r)
	}
	if s := e.dialAt("sk", "", "tag:v1"); string(s.look(root, "f").Inline) != "two" {
		t.Fatal("moved tag reads the old point")
	}
	if r := c.snap("future", wire2.SnapTag, "ffffffffffffffffffff", false); r.Errno != wire2.EINVAL {
		t.Fatalf("future stamp: %d", r.Errno)
	}
	ss := c.snaps()
	if len(ss) != 3 || ss["c1"].Kind != wire2.SnapAPI || ss["tag:v1"].Stamp != now.Stamp {
		t.Fatalf("list: %+v", ss)
	}
	if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnsnapshot, Name: "c1"}}); r.Errno != 0 {
		t.Fatalf("unsnapshot: %+v", r)
	}
	if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnsnapshot, Name: "c1"}}); r.Errno != wire2.ENOENT {
		t.Fatalf("unsnapshot twice: %d", r.Errno)
	}
	if _, ok := c.snaps()["c1"]; ok {
		t.Fatal("removed snapshot still listed")
	}
	// a time-travel session cannot take or remove snapshots
	if r := e.dialAt("sk", "", "tag:v1").doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnsnapshot, Name: "tag:v1"}}); r.Errno != wire2.EROFS {
		t.Fatalf("unsnapshot from a time-travel session: %d", r.Errno)
	}
}

func TestRetainedSnapsRules(t *testing.T) {
	now := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC).UnixNano()
	min := int64(time.Minute)
	day := int64(24 * time.Hour)
	var ss []wire2.Snap
	st := 1000
	add := func(name, kind string, ago int64) {
		st++
		ss = append(ss, wire2.Snap{Name: name, Kind: kind, Ns: now - ago, Stamp: fmt.Sprintf("%020x", st)})
	}
	add("tag-old", wire2.SnapTag, 30*day)
	add("legacy", "", 20*day)
	add("auto-old", wire2.SnapAuto, 9*day)
	add("api-old", wire2.SnapAPI, 8*day)
	add("auto-2d-a", wire2.SnapAuto, 2*day+3*min)
	add("auto-2d-b", wire2.SnapAuto, 2*day+1*min) // same 10-minute bucket: only the newest stays
	add("api-2d", wire2.SnapAPI, 2*day+2*min)     // never thinned
	add("auto-30m-a", wire2.SnapAuto, 30*min)
	add("auto-30m-b", wire2.SnapAuto, 29*min) // under an hour: kept
	keep := RetainedSnaps(ss, now, 3, 7)
	want := []string{"api-2d", "auto-2d-b", "auto-30m-a", "auto-30m-b", "legacy", "tag-old"}
	var got []string
	for n := range keep {
		got = append(got, n)
	}
	sort.Strings(got)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("kept %v, want %v", got, want)
	}
	// keepLast holds the newest commits past the horizon
	keep = RetainedSnaps(ss[:4], now, 2, 7)
	if !keep["auto-old"] || !keep["api-old"] {
		t.Fatalf("keep_last: %v", keep)
	}
}

// Retention over time: automatic snapshots only when something changed,
// expiry by the rules, history GC to the horizon; tags and the live state
// untouched, an expired point no longer readable.
func TestRetainExpiresAndCollects(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("rv", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	t0 := time.Now().UnixNano()
	day := int64(24 * time.Hour)
	rules := func(at int64) wire2.RetainReq {
		return wire2.RetainReq{KeepLast: 1, Days: 7, Auto: true, NowNs: at}
	}
	pub(c, f, "day0")
	r0 := c.retain(rules(t0))
	if r0.Auto == nil || r0.GCRan {
		t.Fatalf("first pass: %+v", r0)
	}
	if r := c.retain(rules(t0 + 1)); r.Auto != nil {
		t.Fatalf("an unchanged volume got another automatic snapshot: %+v", r.Auto)
	}
	tag := c.snap("tag:keep", wire2.SnapTag, r0.Auto.Stamp, false)
	if tag.Errno != 0 {
		t.Fatal(tag.Detail)
	}
	pub(c, f, "day1")
	r1 := c.retain(rules(t0 + day))
	if r1.Auto == nil {
		t.Fatal("changed volume: no automatic snapshot")
	}
	pub(c, f, "day2")
	c.ok(create(root, "scratch"))
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "scratch"})
	r2 := c.retain(rules(t0 + 2*day))
	// nine days on: day0 and day1 are past the horizon; keep_last 1 holds day2's
	pub(c, f, "day9")
	r9 := c.retain(rules(t0 + 9*day))
	if !r9.GCRan || r9.Deleted == 0 {
		t.Fatalf("no history GC at day 9: %+v", r9)
	}
	ss := c.snaps()
	if _, ok := ss[r0.Auto.Name]; ok {
		t.Fatal("day0's automatic snapshot outlived the horizon")
	}
	if _, ok := ss[r1.Auto.Name]; ok {
		t.Fatal("day1's automatic snapshot outlived the horizon")
	}
	if _, ok := ss[r9.Auto.Name]; !ok {
		t.Fatal("the newest snapshot expired")
	}
	if _, ok := ss["tag:keep"]; !ok {
		t.Fatal("a tag expired")
	}
	if s := e.dialAt("rv", "", "tag:keep"); string(s.look(root, "f").Inline) != "day0" {
		t.Fatal("the tag lost its version")
	}
	// day1's point is below the history floor now and not a pin: refused
	v, _, err := e.s.volume("rv", false)
	if err != nil {
		t.Fatal(err)
	}
	at1, _ := parseStamp(r1.Auto.Stamp)
	if _, err := v.rootAt(at1); err == nil {
		t.Fatal("an expired, collected point is still readable")
	}
	at2, _ := parseStamp(r2.Auto.Stamp)
	if _, err := v.rootAt(at2); err != nil {
		t.Fatalf("a point after the horizon is gone: %v", err)
	}
	if string(c.look(root, "f").Inline) != "day9" {
		t.Fatal("live state changed")
	}
	// GC runs at most every GCEveryS
	pub(c, f, "day10")
	rr := c.retain(wire2.RetainReq{KeepLast: 1, Days: 7, Auto: true, NowNs: t0 + 10*day, GCEveryS: 7 * 86400})
	if rr.GCRan {
		t.Fatal("GC ran again inside gc_every")
	}
}

func histSha(i int) string {
	h := sha256.Sum256([]byte(fmt.Sprint("chunk-", i)))
	return hex.EncodeToString(h[:])
}

// chunksAt: every chunk name the volume's tree holds as read in session s.
func chunksAt(t *testing.T, s *tc, dir uint64, into map[string]bool) {
	t.Helper()
	cur := ""
	for {
		r := s.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: 1000}, Plus: true})
		if r.Errno != 0 {
			t.Fatalf("readdir: %s", r.Detail)
		}
		for i, d := range r.Dirents {
			in := r.Inodes[i]
			switch {
			case d.Type == "d":
				chunksAt(t, s, d.Ino, into)
			case in.NChunks == 1 && in.C1 != "":
				into[in.C1] = true
			case in.NChunks > 0:
				for from := 0; from < in.NChunks; {
					g := s.do(wire2.Req{Op: wire2.OGetChunks, Ino: in.Ino, Ver: in.Ver, From: from, Limit: 4096})
					if g.Errno != 0 || len(g.Chunks) == 0 {
						t.Fatalf("getchunks %d: %d %s", in.Ino, g.Errno, g.Detail)
					}
					for _, sh := range g.Chunks {
						if sh != "" {
							into[sh] = true
						}
					}
					from += len(g.Chunks)
				}
			}
		}
		if r.Cursor == "" {
			return
		}
		cur = r.Cursor
	}
}

// Reach covers every chunk any snapshot, fork stamp or the head names,
// before and after retention collects history.
func TestReachCoversEverySnapshot(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("rch", "A", false, "")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	n := 0
	next := func() string { n++; return histSha(n) }
	big := c.ok(create(d, "big")).Inode.Ino
	small := c.ok(create(root, "small")).Inode.Ino
	publish := func(ino uint64, size int64) {
		k := int((size + wire2.ChunkSize - 1) / wire2.ChunkSize)
		cs := make([]string, k)
		for i := range cs {
			cs[i] = next()
		}
		c.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: size, Chunks: cs})
	}
	t0 := time.Now().UnixNano()
	var names []string
	for i := 0; i < 5; i++ {
		publish(big, 3*wire2.ChunkSize+int64(i))
		publish(small, 5000)
		r := c.snap(fmt.Sprint("s", i), wire2.SnapAPI, "", false)
		names = append(names, fmt.Sprint("s", i))
		if r.Errno != 0 {
			t.Fatal(r.Detail)
		}
	}
	c.fork("rch-kid", "")
	k := e.dial("rch-kid", "K", false, "")
	kb := k.ok(create(root, "kidfile")).Inode.Ino
	kcs := []string{next(), next()}
	k.ok(wire2.Req{Op: wire2.OPublish, Ino: kb, Size: wire2.ChunkSize + 1, Chunks: kcs})
	publish(big, 2*wire2.ChunkSize) // the parent moves on after the fork

	check := func(label string, snapNames []string) {
		t.Helper()
		vols, err := Volumes(e.kv, e.prefix)
		if err != nil || len(vols) != 2 {
			t.Fatalf("volumes %v %v", vols, err)
		}
		reach := map[string]bool{}
		if _, err := ReachAll(e.kv, e.prefix, nil, func(s string) {
			if reach[s] {
				t.Fatalf("chunk %.12s reported twice", s)
			}
			reach[s] = true
		}); err != nil {
			t.Fatal(err)
		}
		want := map[string]bool{}
		chunksAt(t, c, root, want)
		chunksAt(t, k, root, want)
		for _, sn := range snapNames {
			chunksAt(t, e.dialAt("rch", "", sn), root, want)
		}
		for s := range want {
			if !reach[s] {
				t.Fatalf("%s: chunk %.12s is readable but not in the reach", label, s)
			}
		}
		t.Logf("%s: reach %d chunks, %d readable", label, len(reach), len(want))
	}
	check("all history", names)
	// expire all but the newest snapshot and collect everything else
	c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnsnapshot, Name: "s0"}})
	c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnsnapshot, Name: "s1"}})
	before := map[string]bool{}
	Reach(e.kv, e.prefix, "rch", nil, func(s string) { before[s] = true })
	for _, at := range []int64{t0, t0 + 10*int64(24*time.Hour)} {
		c.retain(wire2.RetainReq{KeepLast: 100, Days: 7, NowNs: at})
	}
	after := map[string]bool{}
	Reach(e.kv, e.prefix, "rch", nil, func(s string) { after[s] = true })
	if len(after) >= len(before) {
		t.Fatalf("collecting history did not shrink the reach: %d → %d", len(before), len(after))
	}
	check("after GC", names[2:])
}

// A store may discard and rerun a read callback. Count point reads in each
// attempt so this also catches resolving an entire inode page in one read.
type replayReachKV struct {
	KV
	inside    bool
	maxPoints int
}

type reachTx struct {
	Tx
	points int
}

func (tx *reachTx) SnapGet(key []byte) Future {
	tx.points++
	return tx.Tx.SnapGet(key)
}

func (kv *replayReachKV) Read(fn func(Tx) (any, error)) (any, error) {
	kv.inside = true
	defer func() { kv.inside = false }()
	attempt := func(t Tx) (any, error) {
		tx := &reachTx{Tx: t}
		r, err := fn(tx)
		kv.maxPoints = max(kv.maxPoints, tx.points)
		return r, err
	}
	if _, err := kv.KV.Read(attempt); err != nil {
		return nil, err
	}
	return kv.KV.Read(attempt)
}

func TestReachBoundedAndRetrySafe(t *testing.T) {
	kv := &replayReachKV{KV: NewMemKV()}
	k, err := volKeys(kv, "test", "big", true)
	if err != nil {
		t.Fatal(err)
	}
	// Cross both inode and legacy chunk page boundaries. Each two-chunk
	// file has its own leaf and shares the first chunk with its neighbors.
	const count = 2001
	var last []byte
	_, _, _, err = kv.Update(func(tx Tx) (any, error) {
		for i := 1; i <= count; i++ {
			list := []clist.Hash{sha256.Sum256([]byte("chunk-0")), sha256.Sum256([]byte(fmt.Sprintf("chunk-%d", i)))}
			root, blocks := clist.Build(list)
			last = cat(pack("test-lb"), root[:])
			tx.Set(last, blocks[0].B)
			tx.Set(k.inode(uint64(i)), encInode(&wire2.Inode{Ino: uint64(i), Type: "f", NChunks: 2, LR: root.String()}))
		}
		tx.Set(k.hist(1, 1), encInode(&wire2.Inode{Ino: 1, Ver: 1, Type: "f", NChunks: count}))
		for i := 0; i < count; i++ {
			h := sha256.Sum256([]byte(fmt.Sprintf("chunk-%d", i+count+1)))
			tx.Set(k.chunk(1, 1, i), h[:])
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	inside := false
	st, err := ReachAll(kv, "test", nil, func(s string) { inside = inside || kv.inside; got[s]++ })
	want := ReachStats{Inodes: count + 1, ListBlocks: count, Chunks: 2*count + 1}
	if err != nil || inside || st != want || kv.maxPoints > 128 || kv.maxPoints < 2 {
		t.Fatalf("reach=%+v want=%+v emitted inside transaction=%t max point reads=%d err=%v", st, want, inside, kv.maxPoints, err)
	}
	for i := 0; i <= 2*count; i++ {
		if got[histSha(i)] != 1 {
			t.Fatalf("chunk %d reported %d times", i, got[histSha(i)])
		}
	}
	// Losing even the final list block must fail the restore check.
	if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Clear(last); return nil, nil }); err != nil {
		t.Fatal(err)
	}
	if _, err := ReachAll(kv, "test", nil, func(string) {}); err == nil {
		t.Fatal("missing block passed reach")
	}
}
