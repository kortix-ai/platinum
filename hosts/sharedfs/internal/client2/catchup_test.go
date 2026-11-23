package client2

import (
	"encoding/hex"
	"fmt"
	"net"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func catchupPair(t *testing.T) (*Client, *Client, metad.KV) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	kv := metad.NewMemKV()
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	mk := func(id string) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "cu", Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		return c
	}
	a, b := mk("a"), mk("b")
	t.Cleanup(func() { a.Close(); b.Close(); s.Close() })
	return a, b, kv
}

type tenChanges struct {
	d, keep   uint64
	untouched []uint64
	want      map[string]int64 // name -> size after the changes
	last      string           // stamp of the last change
}

// b caches a dir of 20 files; its stream then loses the frames of 10
// changes a makes (as when it lags past the server's cap or falls off a
// hostd ring) and gets FResync at the new head.
func loseTenChanges(t *testing.T, a, b *Client) tenChanges {
	tc := tenChanges{want: map[string]int64{}}
	tc.d = sharedMkdir(t, a, 1, "d")
	inos := map[string]uint64{}
	var st string
	for i := 0; i < 20; i++ {
		name := fmt.Sprintf("f%02d", i)
		ino, _ := a.allocIno()
		r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: tc.d, Name: name, Mode: 0o644, NewIno: ino})
		if errno != 0 {
			t.Fatal(errno)
		}
		inos[name], st, tc.want[name] = r.Inode.Ino, r.Stamp, 0
	}
	waitFor(t, func() bool { return b.appliedReached(st) })
	if _, errno := b.readdir(tc.d); errno != 0 {
		t.Fatal(errno)
	}
	for name := range inos {
		if _, errno := b.lookup(tc.d, name); errno != 0 {
			t.Fatal(errno)
		}
	}
	listNames(t, &node{c: b, ino: tc.d})
	listNames(t, &node{c: b, ino: tc.d})

	b.testRecv.hold() // frames from here on are lost
	do := func(req wire2.Req) *wire2.Resp {
		r, errno := a.call(req)
		if errno != 0 {
			t.Fatalf("%s %s: %v", req.Op, req.Name, errno)
		}
		tc.last = r.Stamp
		return r
	}
	for i := 0; i < 4; i++ { // 4 creates
		name := fmt.Sprintf("n%d", i)
		ino, _ := a.allocIno()
		do(wire2.Req{Op: wire2.OCreate, Parent: tc.d, Name: name, Mode: 0o644, NewIno: ino})
		tc.want[name] = 0
	}
	for i := 0; i < 3; i++ { // 3 unlinks
		name := fmt.Sprintf("f%02d", i)
		do(wire2.Req{Op: wire2.OUnlink, Parent: tc.d, Name: name})
		delete(tc.want, name)
	}
	do(wire2.Req{Op: wire2.ORename, Parent: tc.d, Name: "f03", Parent2: tc.d, Name2: "r03"}) // 1 rename
	delete(tc.want, "f03")
	tc.want["r03"] = 0
	for i := 4; i < 6; i++ { // 2 truncates (size changes)
		name := fmt.Sprintf("f%02d", i)
		do(wire2.Req{Op: wire2.OSetattr, Ino: inos[name], Set: wire2.SetSize, Size: int64(100 * i)})
		tc.want[name] = int64(100 * i)
	}
	for i := 6; i < 20; i++ {
		tc.untouched = append(tc.untouched, inos[fmt.Sprintf("f%02d", i)])
	}
	// the server skips b to the head: the held frames are gone
	b.testRecv.mu.Lock()
	b.testRecv.buf, b.testRecv.on = nil, false
	b.testRecv.mu.Unlock()
	b.pushResync(tc.last)
	waitFor(t, func() bool { return b.caughtUp() >= tc.last && !b.resyncing.Load() })
	return tc
}

func checkTen(t *testing.T, b *Client, tc tenChanges) {
	t.Helper()
	got := listNames(t, &node{c: b, ino: tc.d})
	if len(got) != len(tc.want) {
		t.Fatalf("listing %v, want %v", got, tc.want)
	}
	for name, size := range tc.want {
		if !got[name] {
			t.Fatalf("listing lacks %s", name)
		}
		in, errno := b.lookup(tc.d, name)
		if errno != 0 {
			t.Fatalf("lookup %s: %v", name, errno)
		}
		if in, errno = b.getattr(in.Ino, false); errno != 0 || in.Size != size {
			t.Fatalf("%s: size %d errno %v, want %d", name, in.Size, errno, size)
		}
	}
}

// A client that lost 10 changes catches up by reading exactly them from
// the log: every untouched record stays cached and the dir's dentry cache
// is the same object (kernel-visible identity kept), and no cache is dropped.
func TestCatchupAppliesExactlyTheMissedChanges(t *testing.T) {
	a, b, _ := catchupPair(t)
	r := loseTenChanges(t, a, b)
	if n := b.stats.resyncs.Load(); n != 0 {
		t.Fatalf("caches dropped (%d resyncs)", n)
	}
	if b.stats.catchups.Load() != 1 {
		t.Fatalf("catchups %d", b.stats.catchups.Load())
	}
	if n := b.stats.catchupEvents.Load(); n != 10 {
		t.Fatalf("catch-up applied %d events, want exactly the 10 changes", n)
	}
	b.mu.Lock()
	for _, ino := range r.untouched {
		if b.inodes[ino] == nil {
			b.mu.Unlock()
			t.Fatalf("untouched inode %d was dropped", ino)
		}
	}
	d := b.dirs[r.d]
	b.mu.Unlock()
	if d == nil || !d.complete {
		t.Fatal("the dir's dentry cache was dropped")
	}
	reqs0 := b.stats.reqs.Load()
	checkTen(t, b, r)
	if n := b.stats.reqs.Load() - reqs0; n != 0 {
		t.Fatalf("serving the caught-up state took %d requests to metad", n)
	}
}

// When the log no longer reaches back to the client's position, the
// catch-up gets FResync itself and the client drops its caches (and still
// sees the right state).
func TestCatchupFallsBackWhenLogTrimmed(t *testing.T) {
	a, b, kv := catchupPair(t)
	// the log is trimmed through the new head just before b catches up
	var r tenChanges
	trimmed := false
	testCatchupBefore = func(from, head string) {
		if trimmed {
			return
		}
		trimmed = true
		cut, _ := hex.DecodeString(head)
		if _, err := metad.TrimLog(kv, "sfstest", "cu", cut); err != nil {
			t.Errorf("trim: %v", err)
		}
	}
	defer func() { testCatchupBefore = nil }()
	r = loseTenChanges(t, a, b)
	if b.stats.catchupFails.Load() < 1 || b.stats.resyncs.Load() < 1 || b.stats.catchups.Load() != 0 {
		t.Fatalf("catchup_fails=%d resyncs=%d, want 1 and 1", b.stats.catchupFails.Load(), b.stats.resyncs.Load())
	}
	checkTen(t, b, r)
}

// A gap bigger than what refetching the caches would cost is not read:
// the client drops its caches instead.
func TestCatchupGivesUpOnAHugeGap(t *testing.T) {
	a, b, _ := catchupPair(t)
	old := catchupMinCap
	catchupMinCap = 512
	defer func() { catchupMinCap = old }()
	testCatchupBefore = func(from, head string) {
		b.mu.Lock() // b caches almost nothing by now: refetching is cheap
		b.inodes = map[uint64]*wire2.Inode{1: b.inodes[1]}
		b.dirs = map[uint64]*dirc{}
		b.mu.Unlock()
	}
	defer func() { testCatchupBefore = nil }()
	r := loseTenChanges(t, a, b)
	if b.stats.catchups.Load() != 0 || b.stats.resyncs.Load() < 1 {
		t.Fatalf("catchups=%d resyncs=%d: a huge gap must resync", b.stats.catchups.Load(), b.stats.resyncs.Load())
	}
	checkTen(t, b, r)
}
