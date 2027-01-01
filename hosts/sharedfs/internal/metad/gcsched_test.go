package metad

import (
	"bytes"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The scheduled pass deletes superseded history but keeps what a snapshot
// and a fork read, leaves a retention-managed volume's history alone, trims
// idempotency records, and skips a volume nobody wrote since.
func TestScheduledGC(t *testing.T) {
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	e := newEnv(t, nil)
	write := func(vol string) *tc {
		c := e.dial(vol, "A-"+vol, false, "")
		f := c.ok(create(root, "f")).Inode.Ino
		pub(c, f, "v1")
		pub(c, f, "v2")
		c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "s2"}})
		pub(c, f, "v3")
		c.fork(vol+"-kid", "")
		pub(c, f, "v4")
		pub(c, f, "v5")
		return c
	}
	c := write("sg")
	cr := write("sgr")
	// sgr is managed by the retention pass: it has a clock mark
	k, err := volKeys(e.kv, e.prefix, "sgr", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(cat(k.p, pack("clk", uint64(1))), make([]byte, stampLen))
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	cut := volHead(t, e, "sgr")
	if h := volHead(t, e, "sg"); bytes.Compare(h, cut) > 0 {
		cut = h
	}
	g := &gcSchedStats{}
	del, _, logs, ops, err := GCVolume(e.kv, e.prefix, "sg", cut, g)
	if err != nil || del == 0 || logs == 0 || ops == 0 {
		t.Fatalf("sg: deleted=%d log=%d ops=%d %v", del, logs, ops, err)
	}
	delR, _, logsR, opsR, err := GCVolume(e.kv, e.prefix, "sgr", cut, g)
	if err != nil || delR != 0 || logsR != 0 || opsR == 0 || g.skippedRetain.Load() != 1 {
		t.Fatalf("sgr: deleted=%d log=%d ops=%d skipped=%d %v", delR, logsR, opsR, g.skippedRetain.Load(), err)
	}
	for _, vol := range []string{"sg", "sgr"} {
		if s := e.dialAt(vol, "", "s2"); string(s.look(root, "f").Inline) != "v2" {
			t.Fatalf("%s: snapshot lost its version", vol)
		}
		if k := e.dial(vol+"-kid", "K-"+vol, false, ""); string(k.look(root, "f").Inline) != "v3" {
			t.Fatalf("%s: fork lost its version", vol)
		}
	}
	if string(c.look(root, "f").Inline) != "v5" || string(cr.look(root, "f").Inline) != "v5" {
		t.Fatal("live state changed")
	}
	// nothing written since: skipped
	if d, _, _, _, err := GCVolume(e.kv, e.prefix, "sg", cut, g); err != nil || d != 0 || g.skippedIdle.Load() != 1 {
		t.Fatalf("second pass: deleted=%d idle=%d %v", d, g.skippedIdle.Load(), err)
	}
}

// One pass per period across every metad: the claim is taken once.
func TestGCClaim(t *testing.T) {
	e := newEnv(t, nil)
	now := time.Now()
	if ok, err := gcClaim(e.kv, e.prefix, time.Hour, now); err != nil || !ok {
		t.Fatalf("first claim %v %v", ok, err)
	}
	if ok, _ := gcClaim(e.kv, e.prefix, time.Hour, now.Add(time.Minute)); ok {
		t.Fatal("second claim within the period")
	}
	if ok, _ := gcClaim(e.kv, e.prefix, time.Hour, now.Add(61*time.Minute)); !ok {
		t.Fatal("no claim after the period")
	}
}

// PostgreSQL: StampAtAge answers from the clock marks, and no write after a
// mark's time is at or below it.
func TestPgStampClock(t *testing.T) {
	if os.Getenv("SFS_PG") == "" {
		t.Skip("needs SFS_PG")
	}
	e := newEnv(t, nil)
	pk := e.kv.(*pgKV)
	c := e.dial("clk", "A", false, "")
	c.ok(create(root, "before"))
	t1 := time.Now()
	if err := pk.markClock(t1); err != nil {
		t.Fatal(err)
	}
	m1, err := pk.StampAt(t1.UnixNano())
	if err != nil {
		t.Fatal(err)
	}
	after := c.ok(create(root, "after"))
	st, _ := parseStamp(after.Stamp)
	if bytes.Compare(st, m1) <= 0 {
		t.Fatalf("a write after the mark (%x) is not above it (%x)", st, m1)
	}
	time.Sleep(5 * time.Millisecond)
	t2 := time.Now()
	if err := pk.markClock(t2); err != nil {
		t.Fatal(err)
	}
	m2, _ := pk.StampAt(t2.UnixNano())
	if bytes.Compare(m2, st) < 0 {
		t.Fatalf("a mark after the write (%x) is below it (%x)", m2, st)
	}
	// between the marks: the earlier one
	if m, _ := pk.StampAt(t1.Add(time.Millisecond).UnixNano()); !bytes.Equal(m, m1) {
		t.Fatalf("between the marks: %x, want %x", m, m1)
	}
	// StampAtAge goes through the marks, not ReadVersion
	if a, err := StampAtAge(e.kv, time.Since(t1)); err != nil || bytes.Compare(a, m2) > 0 {
		t.Fatalf("StampAtAge %x %v", a, err)
	}
}
