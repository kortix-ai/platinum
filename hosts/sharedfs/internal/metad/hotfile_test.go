package metad

import (
	"fmt"
	"io"
	"net/http"
	"sort"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// fileBytes: a small file's bytes (inline, carried by getattr, or its chunk).
func fileBytes(t *testing.T, e *tenv, c *tc, ino uint64) (*wire2.Inode, []byte) {
	t.Helper()
	in := c.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode
	if int64(len(in.Inline)) == in.Size {
		return in, in.Inline
	}
	r, err := http.Get("http://" + e.http + "/chunk/" + in.C1)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(r.Body)
	r.Body.Close()
	raw, err := dedupe.Decode(b)
	if err != nil {
		t.Fatal(err)
	}
	return in, raw
}

// Many writers append to one file at once: metad assigns every append its
// own offset (no overlap, nothing lost or doubled), each writer's appends
// land in its own order, and the (stamp, seq) order of the answers is the
// file order. Hot groups and the single-op path give the same result.
func TestHotAppendManyWriters(t *testing.T) {
	for _, hot := range []bool{true, false} {
		t.Run(fmt.Sprintf("hot=%v", hot), func(t *testing.T) {
			old := hotOn
			hotOn = hot
			t.Cleanup(func() { hotOn = old })
			e := newEnv(t, nil)
			setup := e.dial("hv", "setup", false, "")
			cr := setup.ok(create(wire2.RootIno, "log")).Inode
			ino, ver0 := cr.Ino, cr.Ver
			const writers, per = 16, 25
			type ack struct {
				w, i  int
				data  string
				off   int64
				stamp string
				seq   int
			}
			var mu sync.Mutex
			var acks []ack
			var wg sync.WaitGroup
			for w := 0; w < writers; w++ {
				wg.Add(1)
				go func(w int) {
					defer wg.Done()
					c := e.dial("hv", fmt.Sprintf("w%d", w), false, "")
					for i := 0; i < per; i++ {
						d := fmt.Sprintf("w%02d.%03d;", w, i)
						r := c.do(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte(d)})
						if r.Errno != 0 {
							t.Errorf("append: errno %d %s", r.Errno, r.Detail)
							return
						}
						mu.Lock()
						acks = append(acks, ack{w, i, d, r.Off, r.Stamp, r.Seq})
						mu.Unlock()
					}
				}(w)
			}
			wg.Wait()
			in, b := fileBytes(t, e, setup, ino)
			if want := writers * per * 8; len(b) != want || in.Size != int64(want) {
				t.Fatalf("file has %d bytes (size %d), want %d", len(b), in.Size, want)
			}
			if in.Ver != ver0+uint64(writers*per) {
				t.Fatalf("ver %d, want one per append (%d + %d)", in.Ver, ver0, writers*per)
			}
			seen := map[int64]bool{}
			last := map[int]int64{}
			for _, a := range acks {
				if got := string(b[a.off : a.off+int64(len(a.data))]); got != a.data {
					t.Fatalf("append %q answered offset %d, file has %q there", a.data, a.off, got)
				}
				if seen[a.off] {
					t.Fatalf("offset %d answered twice", a.off)
				}
				seen[a.off] = true
				if p, ok := last[a.w]; ok && a.off <= p {
					t.Fatalf("writer %d: append %d at %d, before its previous one at %d", a.w, a.i, a.off, p)
				}
				last[a.w] = a.off
			}
			sort.Slice(acks, func(i, j int) bool {
				if acks[i].stamp != acks[j].stamp {
					return acks[i].stamp < acks[j].stamp
				}
				return acks[i].seq < acks[j].seq
			})
			for i := 1; i < len(acks); i++ {
				if acks[i].off <= acks[i-1].off {
					t.Fatalf("(stamp, seq) order is not the file order at %d", i)
				}
			}
			if hot {
				t.Logf("hot groups %d for %d ops", hotGroups.Load(), hotOps.Load())
			}
		})
	}
}

// An append whose commit the store does not confirm is retried by metad;
// the idempotency record answers the retry: one copy, the first offset.
func TestHotAppendUnknownCommitOnce(t *testing.T) {
	e := newEnv(t, nil)
	mkv, ok := e.kv.(*memKV)
	if !ok {
		t.Skip("memKV fault hooks")
	}
	c := e.dial("hv", "a", false, "")
	ino := c.ok(create(wire2.RootIno, "log")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("a;")})
	mkv.FailAfterCommit.Store(1)
	r := c.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("b;")})
	c.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("c;")})
	_, b := fileBytes(t, e, c, ino)
	if string(b) != "a;b;c;" || r.Off != 2 {
		t.Fatalf("file %q, b at %d; want a;b;c; with b at 2", b, r.Off)
	}
}

// Appends past the inline limit are refused (EFBIG, nothing done), so the
// client publishes them itself; the file is unchanged.
func TestHotAppendPastInline(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("hv", "a", false, "")
	cr := c.ok(create(wire2.RootIno, "log")).Inode
	ino := cr.Ino
	big := make([]byte, wire2.InlineMax-10)
	for i := range big {
		big[i] = 'x'
	}
	c.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: big})
	c.errno(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("0123456789ab")}, wire2.EFBIG)
	in, b := fileBytes(t, e, c, ino)
	if len(b) != len(big) || in.Ver != cr.Ver+1 {
		t.Fatalf("after EFBIG: %d bytes ver %d", len(b), in.Ver)
	}
	c.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("0123456789")}) // exactly fills it
}

// Compare-and-swap of one small file by many writers: one winner per
// version, nothing lost, and every loser is answered with the current
// version AND its bytes (no getattr to retry): the bytes it is shown for a
// version are the bytes the winner of that version wrote.
func TestHotCASManyWriters(t *testing.T) {
	e := newEnv(t, nil)
	setup := e.dial("hv", "setup", false, "")
	ino := setup.ok(create(wire2.RootIno, "ref")).Inode.Ino
	const writers, per = 12, 15
	var mu sync.Mutex
	won := map[uint64]string{}     // version -> bytes its winner wrote
	shown := map[uint64][]string{} // version -> bytes losers were shown
	stale := 0
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			c := e.dial("hv", fmt.Sprintf("w%d", w), false, "")
			in := c.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode
			base := in.Ver
			for i := 0; i < per; {
				d := fmt.Sprintf("v w%02d.%03d", w, i)
				r := c.do(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: max(base, 1), Size: int64(len(d)), Data: []byte(d)})
				switch {
				case r.Errno == 0:
					mu.Lock()
					if p, dup := won[r.Inode.Ver]; dup {
						t.Errorf("version %d won twice: %q and %q", r.Inode.Ver, p, d)
					}
					won[r.Inode.Ver] = d
					mu.Unlock()
					base = r.Inode.Ver
					i++
				case r.Errno == wire2.ESTALE:
					if r.Inode == nil || r.Inode.Ver == base {
						t.Errorf("ESTALE without the current inode: %+v", r.Inode)
						return
					}
					mu.Lock()
					stale++
					shown[r.Inode.Ver] = append(shown[r.Inode.Ver], string(r.Inode.Inline))
					mu.Unlock()
					base = r.Inode.Ver
				default:
					t.Errorf("publish: errno %d %s", r.Errno, r.Detail)
					return
				}
			}
		}(w)
	}
	wg.Wait()
	in, b := fileBytes(t, e, setup, ino)
	if len(won) != writers*per {
		t.Fatalf("%d updates won, want %d", len(won), writers*per)
	}
	if string(b) != won[in.Ver] {
		t.Fatalf("final %q at ver %d, its winner wrote %q", b, in.Ver, won[in.Ver])
	}
	for v, ss := range shown {
		want, ok := won[v]
		if !ok && v > 1 {
			t.Fatalf("losers shown version %d that nobody won", v)
		}
		for _, s := range ss {
			if ok && s != want {
				t.Fatalf("losers shown %q for version %d, its winner wrote %q", s, v, want)
			}
		}
	}
	t.Logf("%d updates, %d ESTALE answers (%.2f per success), fast-fail %d", len(won), stale, float64(stale)/float64(len(won)), hotFastFail.Load())
}
