package metad

import (
	"bytes"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// storeRows counts every row of the store by class: the volume's own rows by
// their first tuple element ("i", "ih", "log", ...), the store-wide ones by
// their first element ("-blob", "-oblob", "-lb", ...).
func storeRows(t *testing.T, kv KV, prefix, vol string) map[string]int {
	t.Helper()
	k := existingKeys(kv, prefix, vol)
	out := map[string]int{}
	// every key of the store under prefix: its own (prefix, ...) and the
	// store-wide (prefix-..., ...) rows
	b := append([]byte{0x02}, prefix...)
	e := append(append([]byte(nil), b...), 0xff)
	for {
		r, err := kv.Read(func(tx Tx) (any, error) { return tx.GetRange(b, e, 5000).Get() })
		if err != nil {
			t.Fatal(err)
		}
		kvs := r.([]KVPair)
		for _, p := range kvs {
			cls := "?"
			if bytes.HasPrefix(p.Key, pack(prefix+"-blob")) {
				cls = "-blob"
			} else if bytes.HasPrefix(p.Key, pack(prefix+"-oblob")) {
				cls = "-oblob"
			} else if bytes.HasPrefix(p.Key, pack(prefix+"-lb")) {
				cls = "-lb" // raw names: a name starting 0xff reads as an escaped NUL to decodeStr
			} else if bytes.HasPrefix(p.Key, pack(prefix+"-gcc")) {
				cls = "-gcc"
			} else if bytes.HasPrefix(p.Key, k.p) {
				if c, _, err := decodeStr(p.Key[len(k.p):]); err == nil {
					cls = c
				}
			} else if c, _, err := decodeStr(p.Key); err == nil {
				cls = strings.TrimPrefix(c, prefix)
			}
			out[cls]++
		}
		if len(kvs) < 5000 {
			return out
		}
		b = cat(kvs[len(kvs)-1].Key, []byte{0x00})
	}
}

func rowsLine(m map[string]int) (int, string) {
	var ks []string
	n := 0
	for k, v := range m {
		ks = append(ks, k)
		n += v
	}
	sort.Strings(ks)
	var sb strings.Builder
	for _, k := range ks {
		fmt.Fprintf(&sb, " %s=%d", k, m[k])
	}
	return n, sb.String()
}

// History GC and the chunk-row sweep bound the metadata store under churn: an import of N small
// files, each rewritten and half of them deleted, is collected by the
// retention pass (Retain, as the control plane drives it) back to the rows
// the live state needs. SFS_GC_N sets N (default 2000).
func TestHistoryGCBoundsChurn(t *testing.T) {
	n := 2000
	if s := os.Getenv("SFS_GC_N"); s != "" {
		n, _ = strconv.Atoi(s)
	}
	saveOp := OpRetain
	OpRetain = 0
	t.Cleanup(func() { OpRetain = saveOp })

	e := newEnv(t, nil)
	c := e.dial("churn", "A", false, "")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	body := func(i, gen int) string { // 65 B .. 8 KiB: a small-file blob
		return fmt.Sprintf("%0200d", i*10+gen)
	}
	measure := func(label string) map[string]int {
		m := storeRows(t, e.kv, e.prefix, "churn")
		tot, line := rowsLine(m)
		t.Logf("%-28s rows=%-7d%s", label, tot, line)
		return m
	}
	before := measure("empty")
	for i := 0; i < n; i++ {
		ino := c.ok(create(d, fmt.Sprint("f", i))).Inode.Ino
		pub(c, ino, body(i, 0)) // write
		pub(c, ino, body(i, 1)) // rewrite
		if i%2 == 1 {
			c.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: fmt.Sprint("f", i)})
		}
	}
	churned := measure(fmt.Sprintf("after churn (N=%d)", n))
	tot0, _ := rowsLine(before)
	tot1, _ := rowsLine(churned)
	t.Logf("rows per file (create+2 writes, half deleted): %.1f", float64(tot1-tot0)/float64(n))

	// the control plane's rules (vol/policy.ts: 50 commits, 7 days), on a
	// given clock: the first pass marks the clock, the one 9 days on collects
	// to that mark
	t0 := time.Now().UnixNano()
	rules := func(at int64) wire2.RetainReq {
		return wire2.RetainReq{KeepLast: 50, Days: 7, Auto: true, GCEveryS: 3600, NowNs: at}
	}
	r0 := c.retain(rules(t0))
	r9 := c.retain(rules(t0 + 9*int64(24*time.Hour)))
	t.Logf("retain day 0: %+v", *r0)
	t.Logf("retain day 9: gc=%v scanned=%d deleted=%d collapsed=%d", r9.GCRan, r9.Scanned, r9.Deleted, r9.Collapsed)
	if !r9.GCRan {
		t.Fatal("history GC did not run")
	}
	// the scheduled pass's TrimOps (gcsched.go GCVolume): head as the cutoff
	ck := existingKeys(e.kv, e.prefix, "churn")
	h, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.SnapGet(ck.head())), nil })
	if _, err := TrimOps(e.kv, e.prefix, "churn", h.([]byte)); err != nil {
		t.Fatal(err)
	}
	measure("after retain + GC")
	// the chunk-row sweep (blobgc.go) collects the small-file blob rows no
	// retained version names
	sw, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("sweep: %+v", sw)
	after := measure("after chunk-row sweep")

	// the same live state written without churn, collected the same way
	e2 := newEnv(t, nil)
	c2 := e2.dial("clean", "B", false, "")
	d2 := c2.ok(mkdir(root, "d")).Inode.Ino
	for i := 0; i < n; i += 2 {
		ino := c2.ok(create(d2, fmt.Sprint("f", i))).Inode.Ino
		pub(c2, ino, body(i, 1))
	}
	c2.retain(rules(t0))
	c2.retain(rules(t0 + 9*int64(24*time.Hour)))
	live := storeRows(t, e2.kv, e2.prefix, "clean")
	ltot, lline := rowsLine(live)
	t.Logf("%-28s rows=%-7d%s", "live-state baseline", ltot, lline)

	for _, cls := range []string{"ih", "dh", "pah", "log", "op"} {
		if after[cls] > live[cls]+2 {
			t.Errorf("%s rows not collected: %d after GC, live state needs %d", cls, after[cls], live[cls])
		}
	}
	// store-wide small-file blob rows (no volume owns them)
	blobs := after["-blob"] + after["-oblob"]
	t.Logf("small-file blob rows after GC: %d (live files %d)", blobs, n/2)
	if blobs > n/2+2 {
		t.Errorf("small-file blob rows not collected: %d stored, %d reachable", blobs, n/2)
	}
	if after["-gcc"] != 0 {
		t.Errorf("claims not trimmed: %d left", after["-gcc"])
	}
}

// The same for chunk-list blocks: N chunked files, each published twice
// (lists of 3 names: one leaf, the root), half of them deleted; after
// history GC and the sweep the list blocks are those of the live files.
func TestListBlocksBoundedChurn(t *testing.T) {
	n := 2000
	if s := os.Getenv("SFS_GC_N"); s != "" {
		n, _ = strconv.Atoi(s)
	}
	e := newEnv(t, nil)
	c := e.dial("lchurn", "A", false, "")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	for i := 0; i < n; i++ {
		ino := c.ok(create(d, fmt.Sprint("f", i))).Inode.Ino
		for gen := 0; gen < 2; gen++ {
			if r := pubList(c, ino, fakeChunks(fmt.Sprint(i, "/", gen), 3)); r.Errno != 0 {
				t.Fatal(r.Detail)
			}
		}
		if i%2 == 1 {
			c.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: fmt.Sprint("f", i)})
		}
	}
	before := storeRows(t, e.kv, e.prefix, "lchurn")
	gcAll(t, e, "lchurn")
	sw, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{})
	if err != nil {
		t.Fatal(err)
	}
	after := storeRows(t, e.kv, e.prefix, "lchurn")
	t.Logf("N=%d: list blocks %d -> %d (live files %d), claims %d -> %d; sweep %+v", n, before["-lb"], after["-lb"], n/2, before["-gcc"], after["-gcc"], sw)
	if after["-lb"] != n/2 || after["-gcc"] != 0 {
		t.Fatalf("list blocks %d (want %d), claims %d", after["-lb"], n/2, after["-gcc"])
	}
	for i := 0; i < n; i += 2 {
		in := c.look(d, fmt.Sprint("f", i))
		if err := listOK(c, in.Ino, fakeChunks(fmt.Sprint(i, "/1"), 3)); err != nil {
			t.Fatal(err)
		}
	}
}
