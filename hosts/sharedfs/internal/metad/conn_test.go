package metad

import (
	"encoding/binary"
	"encoding/json"
	"runtime"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Ordering of in-flight requests on one connection: per session on a mux
// connection; within a session a lease's batches and release wait only for
// that lease's earlier batches/release (never for shared requests, which may
// be parked in a recall), shared requests wait for conflicting shared
// requests and, unless their sender orders them itself, for earlier batches;
// reads wait only for conflicting shared requests, never for batches
// (conn.go mustWait).
func TestMustWait(t *testing.T) {
	L := func(l uint64) []ckey { return []ckey{{"L" + string(rune('0'+l)), 'W'}} }
	dn := []ckey{{"D1", 'M'}, {"d1/x", 'W'}}
	dn2 := []ckey{{"D2", 'M'}, {"d2/y", 'W'}}
	cases := []struct {
		name   string
		sess   string
		keys   []ckey
		lease  uint64
		read   bool
		f      flight
		expect bool
	}{
		{"batch, same lease, same session", "a", L(1), 1, false, flight{sess: "a", keys: L(1), lease: 1}, true},
		{"batch, other lease, same session", "a", L(2), 2, false, flight{sess: "a", keys: L(1), lease: 1}, false},
		{"batch after a plain op, same session", "a", L(1), 1, false, flight{sess: "a", keys: dn}, false},
		{"unlease after a plain op, same session", "a", L(1), 1, false, flight{sess: "a", keys: dn}, false},
		{"unlease after a batch of its lease", "a", L(1), 1, false, flight{sess: "a", keys: L(1), lease: 1}, true},
		{"plain op after a batch, same session", "a", dn, 0, false, flight{sess: "a", keys: L(1), lease: 1}, true},
		{"unlease after a batch of another lease", "a", L(2), 2, false, flight{sess: "a", keys: L(1), lease: 1}, false},
		{"plain op after an unlease", "a", dn, 0, false, flight{sess: "a", keys: L(1), lease: 1}, true},
		{"conflicting plain ops", "a", dn, 0, false, flight{sess: "a", keys: dn}, true},
		{"independent plain ops", "a", dn2, 0, false, flight{sess: "a", keys: dn}, false},
		{"direct conn: same lease", "", L(1), 1, false, flight{keys: L(1), lease: 1}, true},
		{"direct conn: other lease", "", L(2), 2, false, flight{keys: L(1), lease: 1}, false},
		{"other session, same lease", "b", L(1), 1, false, flight{sess: "a", keys: L(1), lease: 1}, false},
		{"other session, unlease", "b", L(1), 1, false, flight{sess: "a", keys: dn}, false},
		{"other session, conflicting op", "b", dn, 0, false, flight{sess: "a", keys: dn}, false},
		{"read after a batch, same session", "a", []ckey{{"d1/x", 'R'}}, 0, true, flight{sess: "a", keys: L(1), lease: 1}, false},
		{"read after an unlease, direct conn", "", []ckey{{"i5", 'R'}}, 0, true, flight{keys: L(1), lease: 1}, false},
		{"read after a conflicting write", "a", []ckey{{"d1/x", 'R'}}, 0, true, flight{sess: "a", keys: dn}, true},
		{"read after an independent write", "a", []ckey{{"d2/y", 'R'}}, 0, true, flight{sess: "a", keys: dn}, false},
		{"self-ordered op after a batch, same session", "a", dn, 0, true, flight{sess: "a", keys: L(1), lease: 1}, false},
		{"self-ordered op after a conflicting op", "a", dn, 0, true, flight{sess: "a", keys: dn}, true},
	}
	for _, c := range cases {
		f := c.f
		if got := mustWait(c.sess, c.keys, c.lease, c.read, &f); got != c.expect {
			t.Errorf("%s: mustWait = %v, want %v", c.name, got, c.expect)
		}
	}
}

// Mixed builds: only a read whose sender keeps read-your-writes itself
// (ReqL.RB) skips the session's lease batches; an older client's read, and
// RB on anything but a read, are ordered as before.
func TestReadUnorderedNeedsClientFlag(t *testing.T) {
	cases := []struct {
		name   string
		r      wire2.ReqL
		expect bool
	}{
		{"new client lookup", wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup}, RB: true}, true},
		{"new client getattr", wire2.ReqL{Req: wire2.Req{Op: wire2.OGetattr}, RB: true}, true},
		{"older client lookup", wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup}}, false},
		{"older client readdir", wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir}}, false},
		{"new client rename", wire2.ReqL{Req: wire2.Req{Op: wire2.ORename}, RB: true}, false},
	}
	L1 := []ckey{{"L1", 'W'}}
	for _, c := range cases {
		if got := readUnordered(&c.r); got != c.expect {
			t.Errorf("%s: readUnordered = %v, want %v", c.name, got, c.expect)
		}
		// against the session's in-flight batch: an ordered read waits for it
		f := flight{sess: "a", keys: L1, lease: 1}
		if got := mustWait("a", []ckey{{"d1/x", 'R'}}, 0, readUnordered(&c.r), &f); got == c.expect {
			t.Errorf("%s: waits for the session's batch = %v, want %v", c.name, got, !c.expect)
		}
	}
}

// Mixed builds: only a mutation whose sender orders it after the leases it
// depends on (ReqL.SO) skips the session's lease batches; an older client's
// mutation, and SO on anything but a mutation, are ordered as before.
func TestSelfOrderedNeedsClientFlag(t *testing.T) {
	cases := []struct {
		name   string
		r      wire2.ReqL
		expect bool
	}{
		{"new client create", wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate}, SO: true}, true},
		{"new client rename", wire2.ReqL{Req: wire2.Req{Op: wire2.ORename}, SO: true}, true},
		{"new client publish", wire2.ReqL{Req: wire2.Req{Op: wire2.OPublish}, SO: true}, true},
		{"older client create", wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate}}, false},
		{"older client setattr", wire2.ReqL{Req: wire2.Req{Op: wire2.OSetattr}}, false},
		{"SO on a batch", wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, SO: true}, false},
		{"SO on an unlease", wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease}, SO: true}, false},
	}
	L1 := []ckey{{"L1", 'W'}}
	dn := []ckey{{"D1", 'M'}, {"d1/x", 'W'}}
	for _, c := range cases {
		if got := selfOrdered(&c.r); got != c.expect {
			t.Errorf("%s: selfOrdered = %v, want %v", c.name, got, c.expect)
		}
		f := flight{sess: "a", keys: L1, lease: 1}
		if got := mustWait("a", dn, 0, selfOrdered(&c.r), &f); got == c.expect {
			t.Errorf("%s: waits for the session's batch = %v, want %v", c.name, got, !c.expect)
		}
	}
}

// One malformed frame ends only the connection that sent it. A batch whose
// nested data lengths overflow when summed (1, then MaxInt64) used to panic
// in the connection reader (wire2.DecodeBatch sliced past the payload), and
// the reader has no caller to recover it: metad exited, and under
// Restart=always it crash-looped while the sender kept sending.
func TestBadBatchFrameClosesOnlyItsConn(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	b.ok(create(root, "before"))
	js := []byte(`{"id":1,"op":"batch","ls":1,"gen":1,"ops":[{"op":"create","p":1,"n":"x","dl":1},{"op":"create","p":1,"n":"y","dl":9223372036854775807}]}`)
	a.wmu.Lock()
	err := wire.WriteFrame(a.nc, wire2.FReq, json.RawMessage(js), []byte{0})
	a.wmu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-a.dead:
	case <-time.After(10 * time.Second):
		t.Fatal("the sender's connection stayed open")
	}
	// metad is up: the other session and a new one work
	b.ok(create(root, "after"))
	c := e.dial("v", "C", false, "")
	c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "after"})
}

// Whatever else in the reader panics on a frame (a decoder bug not found
// yet) also ends only that connection, logged, never the process.
func TestReaderPanicClosesOnlyItsConn(t *testing.T) {
	e := newEnv(t, nil)
	testHookReaderFrame = func(js []byte) {
		if string(js) == `{"boom":1}` {
			panic("decoder bug")
		}
	}
	t.Cleanup(func() { testHookReaderFrame = nil })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	a.wmu.Lock()
	err := wire.WriteFrame(a.nc, wire2.FReq, json.RawMessage(`{"boom":1}`))
	a.wmu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-a.dead:
	case <-time.After(10 * time.Second):
		t.Fatal("the sender's connection stayed open")
	}
	b.ok(create(root, "after"))
}

// A connection that has not said hello yet holds what it sent, not what its
// first frame's length claims: four bytes announcing MaxFrame (256 MiB) made
// metad allocate that much per connection before any credential was looked
// at, from any source the allow list admits.
func TestHelloFrameMemoryBounded(t *testing.T) {
	e := newEnv(t, nil)
	var before, during runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	const conns = 4
	for i := 0; i < conns; i++ {
		nc := mustDial(t, e.ops)
		defer nc.Close()
		hdr := make([]byte, 9)
		binary.BigEndian.PutUint32(hdr, wire.MaxFrame)
		hdr[4] = wire2.FHello
		if _, err := nc.Write(hdr); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(300 * time.Millisecond) // every handshake is reading its frame
	runtime.ReadMemStats(&during)
	if grew := int64(during.HeapAlloc) - int64(before.HeapAlloc); grew > 64<<20 {
		t.Fatalf("%d stalled hellos announcing %d bytes each: heap grew %d MiB", conns, wire.MaxFrame, grew>>20)
	}
	// a real hello still goes through, a large one too (a client's hello
	// carries every inode it has cached: megabytes)
	big := make([]uint64, 300000)
	for i := range big {
		big[i] = uint64(1_000_000_000 + i)
	}
	c := dialHello(t, mustDial(t, e.ops), wire2.Hello{Volume: "v", ClientID: "A", Epoch: "e1", Create: true, Interest: big})
	c.ok(create(root, "f"))
}

// A self-ordered mutation overtakes its session's batches only while the
// oldest is young and they are few; other sessions' batches do not count.
func TestMayOvertakeBounded(t *testing.T) {
	now := time.Now()
	b := func(sess string, age time.Duration) *flight {
		return &flight{sess: sess, keys: []ckey{{"L1", 'W'}}, lease: 1, at: now.Add(-age)}
	}
	young := []*flight{b("a", 10*time.Millisecond), b("a", 200*time.Millisecond), {sess: "a", keys: []ckey{{"D1", 'M'}}, at: now.Add(-time.Hour)}}
	if !mayOvertake("a", young, now) {
		t.Error("young batches (and an old shared op, not a batch): may overtake")
	}
	if mayOvertake("a", append(young, b("a", soOvertakeAge)), now) {
		t.Error("a batch in flight for soOvertakeAge: must wait")
	}
	if !mayOvertake("a", []*flight{b("b", time.Hour)}, now) {
		t.Error("another session's old batch: may overtake")
	}
	var many []*flight
	for i := 0; i < soOvertakeMax; i++ {
		many = append(many, b("a", time.Millisecond))
	}
	if mayOvertake("a", many, now) {
		t.Errorf("%d batches in flight: must wait", soOvertakeMax)
	}
	if !mayOvertake("a", many[1:], now) {
		t.Errorf("%d batches in flight: may overtake", soOvertakeMax-1)
	}
}
